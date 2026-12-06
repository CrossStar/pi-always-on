// 监测与触发（ao-desk design/plugins.md §3 C8，D47）。
// 触发源：
//   - 文件（watch.glob，相对工作区文件夹的通配，例如 评审意见/*.docx、价格库/*.xlsx）：每隔 N 秒（默认 60）在工作区所在的
//     执行节点上取一次快照（exec.agent.fs.snapshot：大小、修改时间、内容哈希；大小与时间没变的沿用上次的哈希），只有内容
//     真的变了（新增、修改、删除）才算；只是 touch 不算。电脑离线时跳过，重新上线后的第一次快照与离线前比较。
//   - 插件工具（watch.tool，例如“设备价格超过阈值”）：按 every（默认 1h）运行一个 read / compute 工具，输入
//     { trigger, previous, workspace }，输出 { changed, summary, data? }；data 下次作为 previous 传回。
//   - 数值阈值（watch.value，平台能力）：按 every（默认 1h）用平台的 core-docs data_values 读数据文件（xlsx / csv，可带通配）里的
//     单元格或某一列（key 区分各行，latest 取同一 key 的最新一行），与基线比较，任一值的相对变化超过 threshold 就触发；
//     没触发时基线不动（只补新出现的行，避免小幅变化逐次累积而漏报），触发后以当前值为新基线。
//   - 网址（watch.url）：按 every（不少于 1h，默认 6h）GET，带 ETag / Last-Modified，按可读文字的哈希判断变化；
//     走出站代理，SSRF 防护同 web_fetch（每一跳核对，hub.agent.web.allowPrivate 放开）。
//   - 定时：已有（ws_timer）。
// 来源：插件清单里的 triggers（启用插件的工作区各一份，只能暂停不能删除），或 agent（ws_trigger）/ 用户（triggers.create）
// 按工作区新建。
// 触发：对话里一张 trigger 卡片，并以系统消息“[触发] <标题>：<发生了什么>” + 触发器的 say 叫醒工作区 agent（经 AgentWake：
// 计入没有用户消息时的连续自动叫醒上限，宿主照常计每日唤醒上限与预算）；同一变化只触发一次；一个触发器同时最多一条
// 没被 agent 处理的唤醒（处理前不再检查，之后的变化在下一次检查里合并）。agent 没有启用时改为通知用户。
// 内核模块：不依赖领域包。

import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parseDelay } from './timers.ts';
import { agentToolName, parseWatch, type TriggerWatch } from '../plugins/manifest.ts';
import type { PluginStore } from '../plugins/store.ts';
import { webPoll, type WebConfig, type WebDeps } from '../net/web.ts';
import type { HubStore } from './store.ts';
import type { MessageRole } from './conversation.ts';
import type { AgentNotice } from './interfaces.ts';
import type { Severity } from '../domain/event.ts';

export type TriggerKind = 'glob' | 'tool' | 'url' | 'value';
export type TriggerStatus = 'active' | 'paused';

export interface Trigger {
  id: string;
  task: string;
  /** 插件声明的触发器：插件 ID 与清单里的触发器 ID。 */
  plugin?: string;
  declId?: string;
  title: string;
  kind: TriggerKind;
  watch: TriggerWatch;
  say: string;
  everyMs: number;
  status: TriggerStatus;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  lastCheckAt?: number;
  lastFiredAt?: number;
  lastError?: string;
  fires: number;
}

export interface TriggerConfig {
  /** 文件监测的默认间隔（毫秒，默认 60 秒）。 */
  pollMs?: number;
  /** 网址监测的最小间隔（默认 1 小时）与默认间隔（默认 6 小时）。 */
  minUrlEveryMs?: number;
  defaultUrlEveryMs?: number;
  /** 工具监测的最小间隔（默认 1 分钟）与默认间隔（默认 1 小时）。 */
  minToolEveryMs?: number;
  defaultToolEveryMs?: number;
}

export interface TriggersHub {
  readonly store: HubStore;
  readonly plugins: PluginStore;
  workspaceExec(task: string): string;
  execOffline(exec: string): boolean;
  callExec<T = unknown>(exec: string, method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  say(task: string, role: MessageRole, text: string, card?: Record<string, unknown>): unknown;
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string }): void;
  changed(id: string): void;
  /** 叫醒工作区 agent（AgentWake.wakeFor）。 */
  wake(task: string, notice: AgentNotice, key: string): { status: 'posted' | 'capped' | 'disabled' | 'duplicate'; event?: string };
  /** 这条叫醒 agent 还没处理完。 */
  wakePending(eventId: string): boolean;
  web(): { cfg: WebConfig; deps: WebDeps };
  log?(line: string): void;
}

interface FileEntry {
  size: number;
  mtimeMs: number;
  hash?: string;
}

interface State {
  baseline?: boolean;
  files?: Record<string, FileEntry>;
  data?: unknown;
  etag?: string;
  lastModified?: string;
  hash?: string;
  text?: string;
  lastSig?: string;
  pending?: string;
}

type Row = Record<string, string | number | null>;

const MAX_URL_TEXT = 100_000;
const SYNC_EVERY_MS = 10_000;

export class TriggerError extends Error {}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 24);
}

function kindOf(w: TriggerWatch): TriggerKind {
  return 'glob' in w ? 'glob' : 'tool' in w ? 'tool' : 'value' in w ? 'value' : 'url';
}

function fmtNum(x: number): string {
  return Number.isInteger(x) ? String(x) : String(Math.round(x * 10_000) / 10_000);
}

function names(list: string[], max = 8): string {
  return list.length <= max ? list.join('、') : `${list.slice(0, max).join('、')} 等 ${list.length} 个`;
}

export class TriggerEngine {
  readonly #db: DatabaseSync;
  readonly #hub: TriggersHub;
  readonly #cfg: () => TriggerConfig;
  readonly #now: () => number;
  readonly #inflight = new Map<string, Promise<CheckResult>>();
  #lastSync = 0;

  constructor(hub: TriggersHub, cfg: () => TriggerConfig = () => ({}), now: () => number = Date.now) {
    this.#hub = hub;
    this.#db = hub.store.db;
    this.#cfg = cfg;
    this.#now = now;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS triggers(id TEXT PRIMARY KEY, task TEXT NOT NULL, plugin TEXT, decl_id TEXT, title TEXT NOT NULL,
      watch TEXT NOT NULL, say TEXT NOT NULL, every_ms INTEGER NOT NULL, status TEXT NOT NULL, state TEXT NOT NULL DEFAULT '{}',
      created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_check_at INTEGER, last_fired_at INTEGER,
      last_error TEXT, fires INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS triggers_task ON triggers(task);`);
  }

  #log(line: string): void {
    this.#hub.log?.(line);
  }

  #every(w: TriggerWatch): number {
    const c = this.#cfg();
    const given = w.every === undefined ? undefined : parseDelay(w.every);
    if ('glob' in w) return Math.max(1_000, given ?? c.pollMs ?? 60_000);
    if ('tool' in w || 'value' in w) return Math.max(c.minToolEveryMs ?? 60_000, given ?? c.defaultToolEveryMs ?? 3_600_000);
    return Math.max(c.minUrlEveryMs ?? 3_600_000, given ?? c.defaultUrlEveryMs ?? 6 * 3_600_000);
  }

  #toTrigger(r: Row): Trigger {
    const watch = JSON.parse(String(r['watch'])) as TriggerWatch;
    const t: Trigger = {
      id: String(r['id']),
      task: String(r['task']),
      title: String(r['title']),
      kind: kindOf(watch),
      watch,
      say: String(r['say']),
      everyMs: Number(r['every_ms']),
      status: r['status'] === 'paused' ? 'paused' : 'active',
      createdBy: String(r['created_by']),
      createdAt: Number(r['created_at']),
      updatedAt: Number(r['updated_at']),
      fires: Number(r['fires'] ?? 0),
    };
    if (typeof r['plugin'] === 'string') t.plugin = r['plugin'];
    if (typeof r['decl_id'] === 'string') t.declId = r['decl_id'];
    if (typeof r['last_check_at'] === 'number') t.lastCheckAt = r['last_check_at'];
    if (typeof r['last_fired_at'] === 'number') t.lastFiredAt = r['last_fired_at'];
    if (typeof r['last_error'] === 'string') t.lastError = r['last_error'];
    return t;
  }

  #row(id: string): Row | undefined {
    return this.#db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) as Row | undefined;
  }

  get(id: string): Trigger | undefined {
    const r = this.#row(id);
    return r === undefined ? undefined : this.#toTrigger(r);
  }

  resolve(raw: string, task?: string): string | undefined {
    const rows = (task === undefined ? this.#db.prepare('SELECT id FROM triggers').all() : this.#db.prepare('SELECT id FROM triggers WHERE task = ?').all(task)) as Row[];
    const ids = rows.map((r) => String(r['id']));
    if (ids.includes(raw)) return raw;
    const hits = ids.filter((id) => id.startsWith(raw) || id.endsWith(raw));
    return hits.length === 1 ? hits[0] : undefined;
  }

  #state(id: string): State {
    const r = this.#row(id);
    return r === undefined ? {} : (JSON.parse(String(r['state'] ?? '{}')) as State);
  }

  #setState(id: string, s: State): void {
    this.#db.prepare('UPDATE triggers SET state = ? WHERE id = ?').run(JSON.stringify(s), id);
  }

  /** 插件声明的触发器：启用插件的工作区各一份（插件升级时同步标题、watch 与 say；停用插件后删除）。 */
  sync(force = false): void {
    const now = this.#now();
    if (!force && now - this.#lastSync < SYNC_EVERY_MS) return;
    this.#lastSync = now;
    const want = new Set<string>();
    for (const t of this.#hub.store.tasks('active')) {
      let decls: ReturnType<PluginStore['triggersFor']>;
      try {
        decls = this.#hub.plugins.triggersFor(t.id);
      } catch {
        continue;
      }
      for (const { plugin, trigger } of decls) {
        const id = `trg_${sha(`${t.id}\0${plugin}\0${trigger.id}`).slice(0, 14)}`;
        want.add(id);
        const every = this.#every(trigger.watch);
        const existing = this.#row(id);
        if (existing === undefined) {
          this.#db
            .prepare("INSERT INTO triggers(id, task, plugin, decl_id, title, watch, say, every_ms, status, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?, 'active', ?, ?, ?)")
            .run(id, t.id, plugin, trigger.id, trigger.title, JSON.stringify(trigger.watch), trigger.say, every, `plugin:${plugin}`, now, now);
          this.#hub.changed(id);
        } else if (existing['title'] !== trigger.title || existing['watch'] !== JSON.stringify(trigger.watch) || existing['say'] !== trigger.say || Number(existing['every_ms']) !== every) {
          const watchChanged = existing['watch'] !== JSON.stringify(trigger.watch);
          this.#db.prepare('UPDATE triggers SET title = ?, watch = ?, say = ?, every_ms = ?, updated_at = ? WHERE id = ?').run(trigger.title, JSON.stringify(trigger.watch), trigger.say, every, now, id);
          if (watchChanged) this.#setState(id, {});
          this.#hub.changed(id);
        }
      }
    }
    for (const r of this.#db.prepare('SELECT id FROM triggers WHERE plugin IS NOT NULL').all() as Row[]) {
      const id = String(r['id']);
      if (want.has(id)) continue;
      this.#db.prepare('DELETE FROM triggers WHERE id = ?').run(id);
      this.#hub.changed(id);
    }
  }

  list(task?: string): Trigger[] {
    this.sync(true);
    return this.#rows(task);
  }

  #rows(task?: string): Trigger[] {
    const rows = (task === undefined ? this.#db.prepare('SELECT * FROM triggers ORDER BY created_at, rowid').all() : this.#db.prepare('SELECT * FROM triggers WHERE task = ? ORDER BY created_at, rowid').all(task)) as Row[];
    return rows.map((r) => this.#toTrigger(r));
  }

  /** 工作区里能用作 watch.tool 的插件工具：<插件>__<工具>，只读或计算类。 */
  #wsTool(task: string, name: string): { plugin: string; tool: string } | string {
    for (const { id } of this.#hub.plugins.enabledFor(task)) {
      for (const t of this.#hub.plugins.get(id).manifest.tools ?? []) {
        if (agentToolName(id, t.name) !== name && `${id}.${t.name}` !== name) continue;
        if (t.risk === 'write') return `${name} 会改写文件（risk write），不能用来监测`;
        return { plugin: id, tool: t.name };
      }
    }
    return `不是本工作区启用的插件工具（写成 <插件>__<工具>，例如 power_econ__price_check）`;
  }

  /** 新建（agent 或用户）。 */
  create(task: string, input: { title?: unknown; watch?: unknown; say?: unknown }, by: string): Trigger {
    const t = this.#hub.store.task(task);
    if (t === undefined) throw new TriggerError(`unknown task ${task}`);
    const title = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : '';
    if (title.length === 0) throw new TriggerError('title is required (a short name, e.g. “评审意见放进来”)');
    const say = typeof input.say === 'string' ? input.say.trim().slice(0, 2_000) : '';
    if (say.length === 0) throw new TriggerError('say is required: what the agent should do when it fires (e.g. “逐条按评审意见修改报告，改完列出修改位置”)');
    const watch = parseWatch(input.watch, (name) => {
      const r = this.#wsTool(task, name);
      return typeof r === 'string' ? r : undefined;
    });
    if (typeof watch === 'string') throw new TriggerError(`watch ${watch}`);
    if (('glob' in watch || 'value' in watch) && t.project === undefined) throw new TriggerError('this workspace has no folder to watch; set one first');
    if ('url' in watch && watch.every !== undefined && parseDelay(watch.every) < (this.#cfg().minUrlEveryMs ?? 3_600_000)) {
      throw new TriggerError(`a URL is checked at most every ${Math.round((this.#cfg().minUrlEveryMs ?? 3_600_000) / 60_000)} minutes; use every: "1h" or longer`);
    }
    const dup = this.list(task).find((x) => JSON.stringify(x.watch) === JSON.stringify(watch) && x.status === 'active');
    if (dup !== undefined) throw new TriggerError(`this workspace already watches that (${dup.id}「${dup.title}」)`);
    const now = this.#now();
    const id = `trg_${now.toString(36)}${randomBytes(3).toString('hex')}`;
    this.#db
      .prepare("INSERT INTO triggers(id, task, title, watch, say, every_ms, status, created_by, created_at, updated_at) VALUES(?,?,?,?,?,?, 'active', ?, ?, ?)")
      .run(id, task, title, JSON.stringify(watch), say, this.#every(watch), by, now, now);
    this.#hub.changed(id);
    return this.get(id)!;
  }

  /** 删除（插件声明的触发器只能暂停）。 */
  remove(id: string): { ok: boolean; id: string } {
    const t = this.get(id);
    if (t === undefined) throw new TriggerError(`unknown trigger ${id}`);
    if (t.plugin !== undefined) throw new TriggerError(`trigger ${id} comes from plugin ${t.plugin}; pause it instead (or disable the plugin)`);
    this.#db.prepare('DELETE FROM triggers WHERE id = ?').run(id);
    this.#hub.changed(id);
    return { ok: true, id };
  }

  setStatus(id: string, status: TriggerStatus): Trigger {
    const t = this.get(id);
    if (t === undefined) throw new TriggerError(`unknown trigger ${id}`);
    this.#db.prepare('UPDATE triggers SET status = ?, updated_at = ? WHERE id = ?').run(status, this.#now(), id);
    this.#hub.changed(id);
    return this.get(id)!;
  }

  /** hub 每次 tick 调用：到点的触发器各检查一次（同一个触发器不并发；不等结果）。 */
  tick(now = this.#now()): void {
    this.sync();
    for (const t of this.#rows()) {
      if (t.status !== 'active' || this.#inflight.has(t.id)) continue;
      if (t.lastCheckAt !== undefined && now - t.lastCheckAt < t.everyMs) continue;
      if (this.#hub.store.task(t.task)?.status !== 'active') continue;
      void this.check(t.id).catch((error: unknown) => this.#log(`[trigger] ${t.id}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  /** 立即检查一次（tick 与测试用）。 */
  check(id: string): Promise<CheckResult> {
    let p = this.#inflight.get(id);
    if (p === undefined) {
      p = this.#check(id).finally(() => this.#inflight.delete(id));
      this.#inflight.set(id, p);
    }
    return p;
  }

  async #check(id: string): Promise<CheckResult> {
    const t = this.get(id);
    if (t === undefined) return { status: 'gone' };
    const state = this.#state(id);
    // 上一次的叫醒还没被 agent 处理：先不检查，之后的变化在下一次里合并
    if (state.pending !== undefined && this.#hub.wakePending(state.pending)) return { status: 'pending' };
    const now = this.#now();
    let outcome: { changed: boolean; summary?: string; sig?: string; next: State } | 'skipped';
    try {
      outcome = await this.#probe(t, state);
    } catch (error) {
      const msg = clip(error instanceof Error ? error.message : String(error), 1_000);
      this.#db.prepare('UPDATE triggers SET last_check_at = ?, last_error = ? WHERE id = ?').run(now, msg, id);
      if (t.lastError !== msg) this.#hub.changed(id);
      return { status: 'error', error: msg };
    }
    if (outcome === 'skipped') return { status: 'skipped' };
    this.#db.prepare('UPDATE triggers SET last_check_at = ?, last_error = NULL WHERE id = ?').run(now, id);
    const next: State = { ...outcome.next, baseline: true };
    if (!outcome.changed || outcome.summary === undefined) {
      this.#setState(id, { ...next, ...(state.lastSig === undefined ? {} : { lastSig: state.lastSig }) });
      return { status: state.baseline === true ? 'unchanged' : 'baseline' };
    }
    const sig = outcome.sig ?? sha(outcome.summary);
    if (sig === state.lastSig) {
      this.#setState(id, { ...next, lastSig: sig });
      return { status: 'duplicate' };
    }
    const fired = this.#fire(t, outcome.summary, now);
    this.#setState(id, { ...next, lastSig: sig, ...(fired.event === undefined ? {} : { pending: fired.event }) });
    return { status: 'fired', summary: outcome.summary, wake: fired.status };
  }

  /** 取一次当前状态并与上次比较；电脑离线时跳过。 */
  async #probe(t: Trigger, s: State): Promise<{ changed: boolean; summary?: string; sig?: string; next: State } | 'skipped'> {
    const w = t.watch;
    const task = this.#hub.store.task(t.task);
    if (task === undefined) throw new TriggerError(`workspace ${t.task} no longer exists`);
    if ('glob' in w) {
      if (task.project === undefined) throw new TriggerError('this workspace has no folder');
      const exec = this.#hub.workspaceExec(t.task);
      if (this.#hub.execOffline(exec)) return 'skipped';
      const r = await this.#hub.callExec<{ ok: boolean; files?: (FileEntry & { path: string })[]; message?: string }>(exec, 'exec.agent.fs.snapshot', { path: task.project, roots: [task.project], pattern: w.glob, known: s.files ?? {} });
      if (!r.ok) throw new TriggerError(r.message ?? 'snapshot failed');
      const files: Record<string, FileEntry> = {};
      for (const f of r.files ?? []) files[f.path] = { size: f.size, mtimeMs: f.mtimeMs, ...(f.hash === undefined ? {} : { hash: f.hash }) };
      if (s.baseline !== true || s.files === undefined) return { changed: false, next: { files } };
      const prev = s.files;
      const added = Object.keys(files).filter((p) => prev[p] === undefined).sort();
      const removed = Object.keys(prev).filter((p) => files[p] === undefined).sort();
      const modified = Object.keys(files)
        .filter((p) => {
          const a = prev[p];
          const b = files[p]!;
          if (a === undefined) return false;
          if (a.hash !== undefined && b.hash !== undefined) return a.hash !== b.hash;
          return a.size !== b.size || a.mtimeMs !== b.mtimeMs;
        })
        .sort();
      if (added.length + removed.length + modified.length === 0) return { changed: false, next: { files } };
      const parts = [added.length > 0 ? `新增 ${names(added)}` : '', modified.length > 0 ? `修改 ${names(modified)}` : '', removed.length > 0 ? `删除 ${names(removed)}` : ''].filter((x) => x !== '');
      const sig = sha(JSON.stringify([added.map((p) => [p, files[p]!.hash ?? files[p]!.size]), modified.map((p) => [p, files[p]!.hash ?? files[p]!.mtimeMs]), removed]));
      return { changed: true, summary: parts.join('；'), sig, next: { files } };
    }
    if ('tool' in w) {
      let plugin: string;
      let tool: string;
      if (t.plugin !== undefined) {
        plugin = t.plugin;
        tool = w.tool;
      } else {
        const r = this.#wsTool(t.task, w.tool);
        if (typeof r === 'string') throw new TriggerError(`watch.tool ${r}`);
        plugin = r.plugin;
        tool = r.tool;
      }
      if (task.project === undefined) throw new TriggerError('this workspace has no folder; plugin tools run inside it');
      const exec = this.#hub.workspaceExec(t.task);
      if (this.#hub.execOffline(exec)) return 'skipped';
      const r = await this.#hub.plugins.runTool({
        exec,
        task: t.task,
        plugin,
        tool,
        input: { trigger: { id: t.id, title: t.title }, previous: s.data ?? null, workspace: { task: t.task, title: task.title, folder: task.project } },
        cwd: task.project,
      });
      if (!r.ok) throw new TriggerError(`工具 ${plugin}.${tool} 失败：${r.error ?? 'unknown error'}`);
      const out = (r.output ?? {}) as { changed?: unknown; summary?: unknown; data?: unknown };
      if (typeof out.changed !== 'boolean') throw new TriggerError(`工具 ${plugin}.${tool} 的输出必须是 { changed: boolean, summary: string, data? }`);
      const next: State = out.data === undefined ? {} : { data: out.data };
      if (!out.changed) return { changed: false, next };
      const summary = clip(typeof out.summary === 'string' && out.summary.trim() !== '' ? out.summary.trim() : '数据有变化', 1_000);
      return { changed: true, summary, sig: sha(JSON.stringify([summary, out.data ?? null])), next };
    }
    if ('value' in w) {
      if (task.project === undefined) throw new TriggerError('this workspace has no folder');
      const exec = this.#hub.workspaceExec(t.task);
      if (this.#hub.execOffline(exec)) return 'skipped';
      const input: Record<string, unknown> = { path: w.value };
      for (const k of ['sheet', 'cell', 'column', 'key', 'latest'] as const) if (w[k] !== undefined) input[k] = w[k];
      const r = await this.#hub.plugins.runTool({ exec, task: t.task, plugin: 'core-docs', tool: 'data_values', input, cwd: task.project });
      if (!r.ok) throw new TriggerError(`读取 ${w.value} 失败：${r.error ?? 'unknown error'}`);
      const now = ((r.output ?? {}) as { values?: Record<string, unknown> }).values ?? {};
      const values: Record<string, number> = {};
      for (const [k, v] of Object.entries(now)) if (typeof v === 'number' && Number.isFinite(v)) values[k] = v;
      const prev = (s.data as { values?: Record<string, number> } | undefined)?.values;
      if (s.baseline !== true || prev === undefined) return { changed: false, next: { data: { values } } };
      const changes: { key: string; old: number; now: number; rate: number }[] = [];
      for (const [k, v] of Object.entries(values)) {
        const old = prev[k];
        if (old === undefined) continue;
        const rate = old === 0 ? (v === 0 ? 0 : Infinity) : (v - old) / Math.abs(old);
        if (Math.abs(rate) > w.threshold) changes.push({ key: k, old, now: v, rate });
      }
      if (changes.length === 0) {
        // 基线不动，只补新出现的键
        const kept: Record<string, number> = { ...prev };
        for (const [k, v] of Object.entries(values)) if (kept[k] === undefined) kept[k] = v;
        return { changed: false, next: { data: { values: kept } } };
      }
      const th = Math.round(w.threshold * 10_000) / 100;
      const parts = changes.slice(0, 8).map((c) => `${c.key} ${fmtNum(c.old)}→${fmtNum(c.now)}（${Number.isFinite(c.rate) ? `${c.rate > 0 ? '+' : ''}${Math.round(c.rate * 1000) / 10}%` : '原值为 0'}）`);
      const summary = `${changes.length} 项变化超过 ${th}%：${parts.join('；')}${changes.length > 8 ? ` 等` : ''}`;
      return { changed: true, summary, sig: sha(JSON.stringify(changes.map((c) => [c.key, c.now]))), next: { data: { values } } };
    }
    const { cfg, deps } = this.#hub.web();
    const r = await webPoll(w.url, { ...(s.etag === undefined ? {} : { etag: s.etag }), ...(s.lastModified === undefined ? {} : { lastModified: s.lastModified }) }, cfg, deps);
    const keep: State = { ...(s.hash === undefined ? {} : { hash: s.hash }), ...(s.text === undefined ? {} : { text: s.text }) };
    const meta: State = { ...(r.etag === undefined ? {} : { etag: r.etag }), ...(r.lastModified === undefined ? {} : { lastModified: r.lastModified }) };
    if (r.notModified) return { changed: false, next: { ...keep, ...meta } };
    const norm = r.text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
    const hash = sha(norm);
    const next: State = { ...meta, hash, text: norm.slice(0, MAX_URL_TEXT) };
    if (s.baseline !== true || s.hash === undefined || s.hash === hash) return { changed: false, next };
    const old = new Set((s.text ?? '').split('\n').map((l) => l.trim()));
    const fresh = norm
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !old.has(l));
    const summary = `${r.title === '' ? w.url : `「${clip(r.title, 80)}」`}有更新${fresh.length === 0 ? '' : `，新增内容：${clip(fresh.slice(0, 5).join(' / '), 400)}`}`;
    return { changed: true, summary, sig: hash, next };
  }

  #fire(t: Trigger, summary: string, now: number): { status: string; event?: string } {
    const head = `[触发] ${t.title}：${summary}`;
    this.#hub.say(t.task, 'system', head, { type: 'trigger', trigger: t.id, title: t.title, summary, kind: t.kind, ...(t.plugin === undefined ? {} : { plugin: t.plugin }) });
    this.#db.prepare('UPDATE triggers SET last_fired_at = ?, fires = fires + 1 WHERE id = ?').run(now, t.id);
    const text = `${head}\n${t.say}\n（触发器 ${t.id}${t.plugin === undefined ? '' : `，插件 ${t.plugin}`}。按上面的要求处理；需要用户确认的改动走审批或交付关卡，做完用一两句话告诉用户结果。）`;
    const w = this.#hub.wake(t.task, { ref: t.id, kind: 'trigger', text }, `${t.id}:${t.fires + 1}`);
    if (w.status === 'disabled') {
      this.#hub.notify({ severity: 'info', title: `触发：${t.title}`, body: summary, dedupeKey: `trigger:${t.id}:${t.fires + 1}`, owner: t.task });
    }
    this.#hub.changed(t.id);
    this.#log(`[trigger] ${t.id} fired (${t.kind}): ${clip(summary, 200)} → ${w.status}`);
    return w;
  }
}

export type CheckResult =
  | { status: 'gone' | 'pending' | 'skipped' | 'baseline' | 'unchanged' | 'duplicate' }
  | { status: 'error'; error: string }
  | { status: 'fired'; summary: string; wake: string };
