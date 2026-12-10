// 成员改动的审阅（docs/feishu.md §6.6“审阅与合并”）：一次“提交审阅”一条记录；审阅卡（只发给主人）带【合并】【退回】。
// 状态：open（等主人处理）→ merged（已合并）/ returned（已退回，意见交给成员的 agent）/ conflict（有冲突，交给主人的 pi）/
// superseded（同一成员又提交了一次，旧卡作废）。表在 hub 数据库中（CREATE IF NOT EXISTS）。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';

export type ReviewStatus = 'open' | 'merged' | 'returned' | 'conflict' | 'superseded';

export interface MemberReview {
  id: string;
  task: string;
  member: string;
  name: string;
  branch: string;
  status: ReviewStatus;
  /** 谁发起的：成员自己“提交审阅”，或主人“审阅 @某人”。 */
  requestedBy: 'member' | 'owner';
  /** 发起时成员分支的提交（短 SHA）。 */
  head: string;
  commits: number;
  files: number;
  /** 合并结果（提交 SHA）、退回意见、冲突文件或上一次失败的原因。 */
  note?: string;
  /** 上一次操作没成功（卡片仍可操作）时的原因。 */
  error?: string;
  createdAt: number;
  updatedAt: number;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_reviews(id TEXT PRIMARY KEY, task TEXT NOT NULL, member TEXT NOT NULL, name TEXT NOT NULL, branch TEXT NOT NULL,
  status TEXT NOT NULL, requested_by TEXT NOT NULL, head TEXT NOT NULL, commits INTEGER NOT NULL, files INTEGER NOT NULL, note TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS member_reviews_task ON member_reviews(task, status);
`;

type Row = Record<string, string | number | null>;
const toRow = (r: Row): MemberReview => ({
  id: String(r['id']),
  task: String(r['task']),
  member: String(r['member']),
  name: String(r['name']),
  branch: String(r['branch']),
  status: String(r['status']) as ReviewStatus,
  requestedBy: r['requested_by'] === 'owner' ? 'owner' : 'member',
  head: String(r['head']),
  commits: Number(r['commits']),
  files: Number(r['files']),
  ...(r['note'] === null || r['note'] === undefined ? {} : { note: String(r['note']) }),
  ...(r['error'] === null || r['error'] === undefined ? {} : { error: String(r['error']) }),
  createdAt: Number(r['created_at']),
  updatedAt: Number(r['updated_at']),
});

export class MemberReviews {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(MIGRATION);
  }

  create(r: Pick<MemberReview, 'task' | 'member' | 'name' | 'branch' | 'requestedBy' | 'head' | 'commits' | 'files'>, now = Date.now()): MemberReview {
    const id = newId('rv');
    this.#db
      .prepare('INSERT INTO member_reviews(id, task, member, name, branch, status, requested_by, head, commits, files, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, r.task, r.member, r.name, r.branch, 'open', r.requestedBy, r.head, r.commits, r.files, now, now);
    return this.get(id)!;
  }

  get(id: string): MemberReview | undefined {
    const r = this.#db.prepare('SELECT * FROM member_reviews WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  list(task: string, statuses?: readonly ReviewStatus[]): MemberReview[] {
    const rows = (this.#db.prepare('SELECT * FROM member_reviews WHERE task = ? ORDER BY created_at').all(task) as Row[]).map(toRow);
    return statuses === undefined ? rows : rows.filter((r) => statuses.includes(r.status));
  }

  /** 改状态；note / error 给 null 表示清掉，省略表示不变。 */
  update(id: string, patch: { status?: ReviewStatus; note?: string | null; error?: string | null }, now = Date.now()): MemberReview | undefined {
    const cur = this.get(id);
    if (cur === undefined) return undefined;
    const note = patch.note === undefined ? (cur.note ?? null) : patch.note;
    const error = patch.error === undefined ? (cur.error ?? null) : patch.error;
    this.#db.prepare('UPDATE member_reviews SET status = ?, note = ?, error = ?, updated_at = ? WHERE id = ?').run(patch.status ?? cur.status, note === null ? null : note.slice(0, 4_000), error === null ? null : error.slice(0, 1_000), now, id);
    return this.get(id);
  }
}

/** 卡片上的状态行。 */
export function reviewStatusLine(r: MemberReview): string | undefined {
  switch (r.status) {
    case 'open':
      return r.error === undefined ? undefined : `上次没有成功：${r.error}`;
    case 'merged':
      return `✓ 已合并${r.note === undefined ? '' : `（${r.note}）`}`;
    case 'returned':
      return `↩ 已退回：${r.note ?? ''}`;
    case 'conflict':
      return `⚠ 合并有冲突，已交给 pi 处理${r.note === undefined ? '' : `：${r.note}`}`;
    case 'superseded':
      return '这次审阅已被同一成员新的“submit”取代';
  }
}
