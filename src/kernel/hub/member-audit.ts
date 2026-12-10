// 群成员的审计记录（docs/feishu.md §6.6）：成员的每次请求、成员 agent 的每次工具调用（工具名、参数摘要、结果、时间）、
// 分享、提交、合并主线、沙箱的出站请求、额度拒绝。主人在 pi 里 /ao member log <名字>、在飞书“@机器人 audit @某人”（只发给主人）查看。
// 表在 hub 数据库中（CREATE IF NOT EXISTS，与 questions.ts 相同的做法）；默认保留 30 天（hub.members.auditDays）。

import type { DatabaseSync } from 'node:sqlite';
import type { HubStore } from './store.ts';

export type AuditKind = 'request' | 'tool' | 'share' | 'commit' | 'merge' | 'egress' | 'quota' | 'scope';

export interface AuditEntry {
  id: number;
  at: number;
  task: string;
  /** 成员在渠道里的 ID（飞书 open_id）。 */
  member: string;
  name: string;
  kind: AuditKind;
  /** 工具名或动作（read、write、bash、share_file、merge-main、CONNECT …）。 */
  tool: string;
  /** 参数摘要（路径、命令开头、主机名……；已截断）。 */
  summary: string;
  /** ok | denied | failed | conflict | 退出码 …… */
  status: string;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, task TEXT NOT NULL, member TEXT NOT NULL,
  name TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT NOT NULL, summary TEXT NOT NULL, status TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS member_audit_member ON member_audit(task, member, at);
CREATE INDEX IF NOT EXISTS member_audit_at ON member_audit(at);
`;

/** 默认保留天数。 */
export const AUDIT_KEEP_DAYS = 30;
const SUMMARY_MAX = 300;

type Row = Record<string, string | number | null>;
const toEntry = (r: Row): AuditEntry => ({
  id: Number(r['id']),
  at: Number(r['at']),
  task: String(r['task']),
  member: String(r['member']),
  name: String(r['name']),
  kind: String(r['kind']) as AuditKind,
  tool: String(r['tool']),
  summary: String(r['summary']),
  status: String(r['status']),
});

/** 一行摘要：去掉换行、截断。 */
export function auditSummary(s: string, max = SUMMARY_MAX): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

export class MemberAudit {
  readonly #db: DatabaseSync;
  readonly #keepMs: () => number;
  #prunedAt = 0;

  /** keepDays：保留天数（读配置的函数，改配置不用重启）。 */
  constructor(store: HubStore, opts: { keepDays?: () => number | undefined } = {}) {
    this.#db = store.db;
    this.#db.exec(MIGRATION);
    this.#keepMs = () => Math.max(1, opts.keepDays?.() ?? AUDIT_KEEP_DAYS) * 86_400_000;
  }

  record(e: Omit<AuditEntry, 'id' | 'at' | 'summary'> & { summary?: string; at?: number }): void {
    const at = e.at ?? Date.now();
    this.#db
      .prepare('INSERT INTO member_audit(at, task, member, name, kind, tool, summary, status) VALUES(?,?,?,?,?,?,?,?)')
      .run(at, e.task, e.member, e.name.slice(0, 80), e.kind, e.tool.slice(0, 80), auditSummary(e.summary ?? ''), e.status.slice(0, 80));
    // 顺带清理过期的记录（最多每小时一次）
    if (at - this.#prunedAt > 3_600_000) this.prune(at);
  }

  /** 最近的记录（新的在后）。member 省略时为整个任务；since 为起始时间。 */
  list(task: string, opts: { member?: string; since?: number; limit?: number } = {}): AuditEntry[] {
    const limit = Math.max(1, Math.min(2_000, Math.floor(opts.limit ?? 200)));
    const since = opts.since ?? 0;
    const rows = (
      opts.member === undefined
        ? this.#db.prepare('SELECT * FROM member_audit WHERE task = ? AND at >= ? ORDER BY id DESC LIMIT ?').all(task, since, limit)
        : this.#db.prepare('SELECT * FROM member_audit WHERE task = ? AND member = ? AND at >= ? ORDER BY id DESC LIMIT ?').all(task, opts.member, since, limit)
    ) as Row[];
    return rows.map(toEntry).reverse();
  }

  /** 名字或 ID 前缀 → 这个任务里记过的成员（不区分大小写；多个匹配时取最近的）。 */
  findMember(task: string, nameOrId: string): { member: string; name: string } | undefined {
    const q = nameOrId.trim().replace(/^@/, '').toLowerCase();
    if (q.length === 0) return undefined;
    const rows = this.#db.prepare('SELECT member, name, MAX(at) AS last FROM member_audit WHERE task = ? GROUP BY member, name ORDER BY last DESC').all(task) as Row[];
    const hit = rows.find((r) => String(r['name']).toLowerCase() === q) ?? rows.find((r) => String(r['member']).toLowerCase().startsWith(q)) ?? rows.find((r) => String(r['name']).toLowerCase().includes(q));
    return hit === undefined ? undefined : { member: String(hit['member']), name: String(hit['name']) };
  }

  /** 删掉超过保留期的记录，返回删除条数。 */
  prune(now = Date.now()): number {
    this.#prunedAt = now;
    return Number(this.#db.prepare('DELETE FROM member_audit WHERE at < ?').run(now - this.#keepMs()).changes);
  }
}

const KIND_LABEL: Record<AuditKind, string> = { request: '请求', tool: '工具', share: '分享', commit: '提交', merge: '合并主线', egress: '出站', quota: '额度', scope: '范围' };

/** 给人看的审计记录（飞书卡片、/ao member log）：每条一行 `MM-DD HH:MM [类别] 工具 摘要 → 结果`。 */
export function formatAudit(entries: readonly AuditEntry[], opts: { maxChars?: number } = {}): string {
  const max = opts.maxChars ?? 6_000;
  const pad = (n: number): string => String(n).padStart(2, '0');
  const lines = entries.map((e) => {
    const d = new Date(e.at);
    const when = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${when} [${KIND_LABEL[e.kind] ?? e.kind}] ${e.tool}${e.summary === '' ? '' : ` ${e.summary}`} → ${e.status}`;
  });
  // 超长时保留最新的
  const out: string[] = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    size += lines[i]!.length + 1;
    if (size > max) {
      out.unshift(`（更早的 ${i + 1} 条省略）`);
      break;
    }
    out.unshift(lines[i]!);
  }
  return out.join('\n');
}
