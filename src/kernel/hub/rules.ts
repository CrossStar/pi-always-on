// 规则记忆（ao-desk design/plugins.md §3 C7，D47）。
// 每条规则：{ id, task（null = 所有工作区；带 plugin 时为启用了该插件的所有工作区）, plugin?, text, scope?（适用范围的说明）,
//   source: { kind: conversation | demonstration | manual, messageId? }, status: proposed | active | disabled | rejected }。
// 流程：agent 在用户纠正或演示之后用 ws_rule propose 提议 → 对话里一张 rule 卡片 + 一张运维审批（手机能批）→
// 用户接受（可改写文字，rules.answer）后生效 → 生效的规则进这个工作区 agent 的系统提示（总长有上限），此后自动遵守。
// 权限：规则不放宽风险，手机可以接受 / 拒绝提议、停用规则；新建、改文字、重新启用、删除只限本人级调用方。
// 内核模块：表在 hub.db（CREATE TABLE IF NOT EXISTS）。

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type RuleStatus = 'proposed' | 'active' | 'disabled' | 'rejected';
export const RULE_STATUSES: readonly RuleStatus[] = ['proposed', 'active', 'disabled', 'rejected'];
export type RuleSourceKind = 'conversation' | 'demonstration' | 'manual';

export interface Rule {
  id: string;
  /** 所属工作区；null 表示所有工作区（plugin 不为空时：启用了该插件的工作区）。 */
  task: string | null;
  plugin?: string;
  text: string;
  scope?: string;
  /** agent 提议时的理由。 */
  reason?: string;
  source: { kind: RuleSourceKind; messageId?: number };
  status: RuleStatus;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  /** 提议对应的审批（proposed 时）。 */
  approval?: string;
}

/** 进系统提示的规则总长上限（字符）。 */
export const RULES_PROMPT_CHARS = 4_000;
export const MAX_RULE_TEXT = 500;

type Row = Record<string, string | number | null>;

function toRule(r: Row): Rule {
  const out: Rule = {
    id: String(r['id']),
    task: typeof r['task'] === 'string' ? r['task'] : null,
    text: String(r['text']),
    source: JSON.parse(String(r['source'])) as Rule['source'],
    status: String(r['status']) as RuleStatus,
    createdAt: Number(r['created_at']),
    updatedAt: Number(r['updated_at']),
    createdBy: String(r['created_by']),
  };
  if (typeof r['plugin'] === 'string') out.plugin = r['plugin'];
  if (typeof r['scope'] === 'string') out.scope = r['scope'];
  if (typeof r['reason'] === 'string') out.reason = r['reason'];
  if (typeof r['approval'] === 'string') out.approval = r['approval'];
  return out;
}

export class RuleError extends Error {}

export function ruleText(raw: unknown, what = 'text'): string {
  if (typeof raw !== 'string' || raw.trim().length < 2) throw new RuleError(`${what} is required: the rule in one or two sentences, e.g. “估算里送出工程按业主自建计”`);
  const t = raw.trim().replace(/\s+\n/g, '\n');
  if (t.length > MAX_RULE_TEXT) throw new RuleError(`${what} is longer than ${MAX_RULE_TEXT} characters; keep a rule short and specific`);
  return t;
}

export class RuleStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY, task TEXT, plugin TEXT, text TEXT NOT NULL, scope TEXT, reason TEXT,
      source TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_by TEXT NOT NULL, approval TEXT);
      CREATE INDEX IF NOT EXISTS rules_task ON rules(task, status);`);
  }

  create(r: { task: string | null; plugin?: string | undefined; text: string; scope?: string | undefined; reason?: string | undefined; source: Rule['source']; status: RuleStatus; createdBy: string }): Rule {
    const at = this.#now();
    const id = `rule_${at.toString(36)}${randomBytes(3).toString('hex')}`;
    this.#db
      .prepare('INSERT INTO rules(id, task, plugin, text, scope, reason, source, status, created_at, updated_at, created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, r.task, r.plugin ?? null, ruleText(r.text), r.scope?.slice(0, 200) ?? null, r.reason?.slice(0, 600) ?? null, JSON.stringify(r.source), r.status, at, at, r.createdBy);
    return this.get(id)!;
  }

  get(id: string): Rule | undefined {
    const r = this.#db.prepare('SELECT * FROM rules WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toRule(r);
  }

  /** 解析完整 ID 或唯一的前缀 / 后缀。 */
  resolve(raw: string): string | undefined {
    if (this.get(raw) !== undefined) return raw;
    const hits = (this.#db.prepare('SELECT id FROM rules').all() as Row[]).map((r) => String(r['id'])).filter((id) => id.startsWith(raw) || id.endsWith(raw));
    return hits.length === 1 ? hits[0] : undefined;
  }

  update(id: string, patch: { text?: string; status?: RuleStatus; scope?: string | null; approval?: string | null }): Rule {
    const r = this.get(id);
    if (r === undefined) throw new RuleError(`unknown rule ${id}`);
    const text = patch.text === undefined ? r.text : ruleText(patch.text);
    const status = patch.status ?? r.status;
    const scope = patch.scope === undefined ? (r.scope ?? null) : patch.scope;
    const approval = patch.approval === undefined ? (r.approval ?? null) : patch.approval;
    this.#db.prepare('UPDATE rules SET text = ?, status = ?, scope = ?, approval = ?, updated_at = ? WHERE id = ?').run(text, status, scope, approval, this.#now(), id);
    return this.get(id)!;
  }

  remove(id: string): boolean {
    return Number(this.#db.prepare('DELETE FROM rules WHERE id = ?').run(id).changes) > 0;
  }

  /**
   * 列出：给了 task 时为这个工作区看得到的规则（本工作区的 + 全局的 + 启用插件的）；没给时全部。
   * enabledPlugins：这个工作区启用的插件（决定插件级规则是否适用）。
   */
  list(q: { task?: string; enabledPlugins?: readonly string[]; status?: RuleStatus } = {}): Rule[] {
    const rows = (this.#db.prepare('SELECT * FROM rules ORDER BY created_at, rowid').all() as Row[]).map(toRule);
    return rows.filter((r) => {
      if (q.status !== undefined && r.status !== q.status) return false;
      if (q.task === undefined) return true;
      if (r.task !== null) return r.task === q.task;
      return r.plugin === undefined || (q.enabledPlugins ?? []).includes(r.plugin);
    });
  }

  /** 系统提示里的“工作规则”段（只含生效的规则；超出上限时注明省略了几条）。 */
  prompt(task: string, enabledPlugins: readonly string[]): string | undefined {
    const active = this.list({ task, enabledPlugins, status: 'active' });
    if (active.length === 0) return undefined;
    const lines: string[] = ['## 工作规则（用户确认过，必须遵守）', '下面每条都是用户确认过的做法；与插件技能文档或你自己的习惯冲突时以这里为准。用户在对话里明确要求例外时照用户说的做。'];
    let used = lines.join('\n').length;
    let shown = 0;
    for (const r of active) {
      const line = `- [${r.id}]${r.scope === undefined ? '' : `（${r.scope}）`} ${r.text}`;
      if (used + line.length + 1 > RULES_PROMPT_CHARS) break;
      lines.push(line);
      used += line.length + 1;
      shown += 1;
    }
    if (shown < active.length) lines.push(`…（还有 ${active.length - shown} 条规则因长度上限没有列出；用 ws_rule list 查看全部）`);
    return lines.join('\n');
  }
}
