// 定时器与规则版报告（design.md §15）：follow-up（到点叫醒一次）、schedule（cron 周期叫醒）、report（早报 / 周报）、
// command（到点在某个 exec 上运行一条命令，不叫醒 agent；替代旧插件的 bg_schedule）。
// 表在 hub 数据库中；错过的多次触发合并为一次（coalesceDue）。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';
import { coalesceDue, nextRun, validateCron } from '../domain/cron.ts';
import { EventTypes, type AoEvent } from '../domain/event.ts';
import type { HubStore } from './store.ts';

export type TimerKind = 'followup' | 'schedule' | 'report' | 'command';

/** command 定时器要运行的命令。 */
export interface TimerCommand {
  exec?: string;
  command: string | string[];
  cwd: string;
  category?: 'prep' | 'check' | 'analysis';
}

export interface TimerRow {
  id: string;
  owner: string;
  user: string;
  kind: TimerKind;
  dueAt: number;
  cron: string | undefined;
  tz: string;
  /** followup/schedule：叫醒说明；report：daily | weekly。 */
  text: string;
  status: 'active' | 'paused' | 'done';
  createdAt: number;
  /** kind = command 时的命令。 */
  command?: TimerCommand;
  /** command 定时器最近一次提交的作业（用于跳过重叠的运行）。 */
  lastJob?: { exec: string; id: string };
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS timers(id TEXT PRIMARY KEY, owner TEXT NOT NULL, user TEXT NOT NULL, kind TEXT NOT NULL,
  due_at INTEGER NOT NULL, cron TEXT, tz TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, fired_at INTEGER);
CREATE INDEX IF NOT EXISTS timers_due ON timers(status, due_at);
`;

const MAX_ACTIVE_PER_OWNER = 64;

type Row = Record<string, string | number | null>;
const toTimer = (r: Row): TimerRow => {
  const t = toTimerBase(r);
  if (typeof r['command'] === 'string') t.command = JSON.parse(r['command']) as TimerCommand;
  if (typeof r['last_job'] === 'string') t.lastJob = JSON.parse(r['last_job']) as { exec: string; id: string };
  return t;
};
const toTimerBase = (r: Row): TimerRow => ({
  id: String(r['id']),
  owner: String(r['owner']),
  user: String(r['user']),
  kind: String(r['kind']) as TimerKind,
  dueAt: Number(r['due_at']),
  cron: r['cron'] === null ? undefined : String(r['cron']),
  tz: String(r['tz']),
  text: String(r['text']),
  status: String(r['status']) as TimerRow['status'],
  createdAt: Number(r['created_at']),
});

/** "30m"、"2h"、"1d"、"90s" → 毫秒。 */
export function parseDelay(text: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(text.trim());
  if (m === null) throw new Error(`invalid delay ${text}; use e.g. 30m, 2h, 1d`);
  const n = Number(m[1]);
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's' | 'm' | 'h' | 'd'];
  return Math.round(n * unit);
}

export class Timers {
  readonly #db: DatabaseSync;
  readonly tz: string;

  constructor(store: HubStore, tz = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    this.#db = store.db;
    this.#db.exec(MIGRATION);
    const cols = new Set((this.#db.prepare('PRAGMA table_info(timers)').all() as { name: string }[]).map((c) => c.name));
    if (!cols.has('command')) this.#db.exec('ALTER TABLE timers ADD COLUMN command TEXT');
    if (!cols.has('last_job')) this.#db.exec('ALTER TABLE timers ADD COLUMN last_job TEXT');
    this.tz = tz;
  }

  create(t: { owner: string; user: string; kind: TimerKind; in?: string; at?: number; cron?: string; tz?: string; text: string; command?: TimerCommand }, now = Date.now()): TimerRow {
    if (t.kind === 'command' && t.command === undefined) throw new Error('command timer needs a command');
    const active = (this.#db.prepare("SELECT count(*) AS c FROM timers WHERE owner = ? AND status = 'active'").get(t.owner) as { c: number }).c;
    if (active >= MAX_ACTIVE_PER_OWNER) throw new Error(`too many active timers (${active}); delete some first`);
    const tz = t.tz ?? this.tz;
    let dueAt: number;
    if (t.cron !== undefined) {
      validateCron(t.cron, tz);
      dueAt = nextRun(t.cron, now, tz);
    } else if (t.in !== undefined) dueAt = now + parseDelay(t.in);
    else if (t.at !== undefined) dueAt = t.at;
    else throw new Error('timer needs in, at or cron');
    const id = newId('t');
    this.#db
      .prepare("INSERT INTO timers(id, owner, user, kind, due_at, cron, tz, text, status, created_at, command) VALUES(?,?,?,?,?,?,?,?, 'active', ?, ?)")
      .run(id, t.owner, t.user, t.kind, dueAt, t.cron ?? null, tz, t.text, now, t.command === undefined ? null : JSON.stringify(t.command));
    return this.get(id)!;
  }

  get(id: string): TimerRow | undefined {
    const r = this.#db.prepare('SELECT * FROM timers WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toTimer(r);
  }

  list(owner?: string): TimerRow[] {
    const rows = owner === undefined ? this.#db.prepare("SELECT * FROM timers WHERE status != 'done' ORDER BY due_at").all() : this.#db.prepare("SELECT * FROM timers WHERE owner = ? AND status != 'done' ORDER BY due_at").all(owner);
    return (rows as Row[]).map(toTimer);
  }

  setLastJob(id: string, job: { exec: string; id: string }): void {
    this.#db.prepare('UPDATE timers SET last_job = ? WHERE id = ?').run(JSON.stringify(job), id);
  }

  /** 作业 ID → 提交它的 command 定时器（用于标记定时运行的结束事件）。 */
  timerForJob(jobId: string): TimerRow | undefined {
    const r = this.#db.prepare("SELECT * FROM timers WHERE kind = 'command' AND json_extract(last_job, '$.id') = ?").get(jobId) as Row | undefined;
    return r === undefined ? undefined : toTimer(r);
  }

  setStatus(id: string, status: TimerRow['status']): void {
    this.#db.prepare('UPDATE timers SET status = ? WHERE id = ?').run(status, id);
  }

  /** 确保内置报告定时器存在（daily / weekly），按配置的 cron。 */
  ensureReport(name: 'daily' | 'weekly', cron: string | undefined, owner: string, user: string, now = Date.now()): void {
    const existing = this.#db.prepare("SELECT * FROM timers WHERE kind = 'report' AND text = ? AND owner = ?").get(name, owner) as Row | undefined;
    if (cron === undefined) {
      if (existing !== undefined) this.setStatus(String(existing['id']), 'paused');
      return;
    }
    if (existing === undefined) {
      this.create({ owner, user, kind: 'report', cron, text: name }, now);
    } else if (existing['cron'] !== cron || existing['status'] !== 'active') {
      this.#db.prepare("UPDATE timers SET cron = ?, due_at = ?, status = 'active' WHERE id = ?").run(cron, nextRun(cron, now, this.tz), String(existing['id']));
    }
  }

  /** 取出到期的定时器并推进（同一事务外调用即可；单写者）。 */
  takeDue(now: number): TimerRow[] {
    const due = (this.#db.prepare("SELECT * FROM timers WHERE status = 'active' AND due_at <= ? ORDER BY due_at").all(now) as Row[]).map(toTimer);
    for (const t of due) {
      if (t.cron !== undefined) {
        const adv = coalesceDue(t.cron, t.dueAt, now, t.tz);
        this.#db.prepare('UPDATE timers SET due_at = ?, fired_at = ? WHERE id = ?').run(adv.nextDueMs, now, t.id);
      } else {
        this.#db.prepare("UPDATE timers SET status = 'done', fired_at = ? WHERE id = ?").run(now, t.id);
      }
    }
    return due;
  }
}

/** 规则版报告：统计 since 之后的事件（不需要 LLM）。 */
export function buildReport(events: readonly AoEvent[], pendingApprovals: number, label: (owner: string) => string, title: string): { title: string; body: string } {
  const terminal = events.filter((e) => e.type === EventTypes.jobTerminal);
  const byState: Record<string, number> = {};
  for (const e of terminal) byState[String(e.payload['state'])] = (byState[String(e.payload['state'])] ?? 0) + 1;
  const failures = terminal.filter((e) => e.payload['state'] === 'failed' || e.payload['state'] === 'lost');
  const alerts = events.filter((e) => e.type === EventTypes.jobAlert && e.payload['cleared'] !== true);
  const matrices = events.filter((e) => e.type === EventTypes.matrixDone);
  const lines: string[] = [];
  lines.push(`需要你决定：${pendingApprovals > 0 ? `${pendingApprovals} 项待审批（/ao approvals）` : '无'}`);
  lines.push(`作业结束：${Object.entries(byState).map(([k, v]) => `${k} ${v}`).join('，') || '无'}`);
  for (const e of failures.slice(0, 8)) {
    lines.push(`  ✗ [${label(e.owner)}] ${String(e.payload['name'])}${e.payload['failure'] === undefined ? '' : `（${String(e.payload['failure'])}）`}${e.payload['evidence'] === undefined ? '' : ` ${String(e.payload['evidence']).slice(0, 80)}`}`);
  }
  if (failures.length > 8) lines.push(`  … 另有 ${failures.length - 8} 个失败`);
  for (const e of matrices.slice(0, 5)) lines.push(`  矩阵 ${String(e.payload['name'])}：完成 ${String(e.payload['completed'] ?? '?')}/${String(e.payload['total'] ?? '?')}`);
  if (alerts.length > 0) lines.push(`告警：${alerts.length} 条（${[...new Set(alerts.map((e) => String(e.payload['rule'] ?? '')))].join('、')}）`);
  return { title, body: lines.join('\n') };
}
