// 分工（docs/feishu.md §6.6“分工”）：任务主人（或“完全”权限的人）把一件事分给群里某个人；按任务编号（#1、#2……）。
// 群里“@机器人 assign @某人 <内容>”记一条，“assign”列出，“done <编号>”由被分配的人或主人标记完成；pi 里 /ao members assign / done。
// 开发成员的沙箱 agent 每次收到请求时看得到自己未完成的分工（memberAssignmentsPrompt）。表在 hub 数据库中（CREATE IF NOT EXISTS）。

import type { DatabaseSync } from 'node:sqlite';

export interface Assignment {
  task: string;
  /** 任务内的编号（从 1 开始）。 */
  no: number;
  /** 被分配的人在渠道里的 ID（飞书 open_id）。 */
  assignee: string;
  assigneeName: string;
  text: string;
  /** 谁分配的（名字）。 */
  by: string;
  status: 'open' | 'done';
  createdAt: number;
  doneAt?: number;
  doneBy?: string;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_assignments(task TEXT NOT NULL, no INTEGER NOT NULL, assignee TEXT NOT NULL, assignee_name TEXT NOT NULL,
  text TEXT NOT NULL, by TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, done_at INTEGER, done_by TEXT, PRIMARY KEY(task, no));
`;

type Row = Record<string, string | number | null>;
const toRow = (r: Row): Assignment => ({
  task: String(r['task']),
  no: Number(r['no']),
  assignee: String(r['assignee']),
  assigneeName: String(r['assignee_name']),
  text: String(r['text']),
  by: String(r['by']),
  status: r['status'] === 'done' ? 'done' : 'open',
  createdAt: Number(r['created_at']),
  ...(r['done_at'] === null || r['done_at'] === undefined ? {} : { doneAt: Number(r['done_at']) }),
  ...(r['done_by'] === null || r['done_by'] === undefined ? {} : { doneBy: String(r['done_by']) }),
});

export class Assignments {
  readonly #db: DatabaseSync;

  /** 同一个数据库只建一次表（openAssignments 之类的便捷函数也用它）。 */
  static for(db: DatabaseSync): Assignments {
    let a = CACHE.get(db);
    if (a === undefined) {
      a = new Assignments(db);
      CACHE.set(db, a);
    }
    return a;
  }

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(MIGRATION);
  }

  create(a: { task: string; assignee: string; assigneeName: string; text: string; by: string }, now = Date.now()): Assignment {
    const text = a.text.trim().slice(0, 2_000);
    if (text.length === 0) throw new Error('分工内容不能为空');
    const max = this.#db.prepare('SELECT MAX(no) AS n FROM member_assignments WHERE task = ?').get(a.task) as { n: number | null } | undefined;
    const no = Number(max?.n ?? 0) + 1;
    this.#db
      .prepare('INSERT INTO member_assignments(task, no, assignee, assignee_name, text, by, status, created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(a.task, no, a.assignee, a.assigneeName.slice(0, 80), text, a.by.slice(0, 80), 'open', now);
    return this.get(a.task, no)!;
  }

  get(task: string, no: number): Assignment | undefined {
    const r = this.#db.prepare('SELECT * FROM member_assignments WHERE task = ? AND no = ?').get(task, no) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  list(task: string, status?: 'open' | 'done'): Assignment[] {
    const rows = (status === undefined
      ? this.#db.prepare('SELECT * FROM member_assignments WHERE task = ? ORDER BY no').all(task)
      : this.#db.prepare('SELECT * FROM member_assignments WHERE task = ? AND status = ? ORDER BY no').all(task, status)) as Row[];
    return rows.map(toRow);
  }

  /** 标记完成；已完成的返回原样。 */
  done(task: string, no: number, by: string, now = Date.now()): Assignment | undefined {
    const a = this.get(task, no);
    if (a === undefined || a.status === 'done') return a;
    this.#db.prepare("UPDATE member_assignments SET status = 'done', done_at = ?, done_by = ? WHERE task = ? AND no = ?").run(now, by.slice(0, 80), task, no);
    return this.get(task, no);
  }

  /** 某人在这个任务上未完成的分工。 */
  openAssignments(task: string, member: string): Assignment[] {
    return this.list(task, 'open').filter((a) => a.assignee === member);
  }
}

/** 一行显示：#3 顾晨曦：补 eval 的 seed 参数（主人 05-21 分配）。 */
export function assignmentLine(a: Assignment, opts: { withName?: boolean } = {}): string {
  const d = new Date(a.createdAt);
  const when = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `#${a.no} ${opts.withName === false ? '' : `${a.assigneeName}：`}${a.text.replace(/\s+/g, ' ').slice(0, 120)}${a.status === 'done' ? ' ✓' : `（${a.by} ${when} 分配）`}`;
}

/** 给其他模块用：某人在这个任务上未完成的分工（hub 数据库；例如 hub.store.db）。 */
export function openAssignments(db: DatabaseSync, task: string, member: string): Assignment[] {
  return Assignments.for(db).openAssignments(task, member);
}

const CACHE = new WeakMap<DatabaseSync, Assignments>();

/** 给开发成员的沙箱 agent 的一段上下文：他在这个任务上未完成的分工（没有时为空串）。 */
export function memberAssignmentsPrompt(list: readonly Assignment[]): string {
  if (list.length === 0) return '';
  return [
    '[你的分工（任务主人分配给你、还没完成的事；只是背景，这一次照用户的请求做）]',
    ...list.slice(0, 20).map((a) => `- ${assignmentLine(a, { withName: false })}`),
    '做完某一项时，提醒用户在群里发“@机器人 done <编号>”。',
    '[分工结束]',
  ].join('\n');
}
