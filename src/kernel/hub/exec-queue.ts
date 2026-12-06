// 离线队列（T3）：派发到主动连出的电脑（relay exec）的工作，电脑离线时先存在 hub 数据库里，
// 电脑重新上线后按先后顺序派发，并在任务对话 / 通知里说明“因电脑离线，推迟到 HH:MM 执行”。
// 三类：action（工作区 agent 或审批通过的动作：提交作业、开始 / 续跑批次、写文件）、
// submit（run.submit 的作业请求）、timer（到点的 command 定时器；同一个定时器只排一次）。
// 表由本模块自建（IF NOT EXISTS），不占 hub 的迁移序号。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';

export type QueuedKind = 'action' | 'submit' | 'timer';

export interface QueuedWork {
  id: string;
  exec: string;
  kind: QueuedKind;
  payload: Record<string, unknown>;
  owner: string;
  user: string;
  /** 给人看的说明（例如“批次「三班作文」”）。 */
  title: string;
  createdAt: number;
}

/** 电脑离线时的统一说法（查询类返回 -32005 时的消息）。 */
export const EXEC_OFFLINE_MESSAGE = '电脑离线：结果在电脑上，电脑开机后可查看';

type Row = { id: string; exec: string; kind: string; payload: string; owner: string; user: string; title: string; created_at: number };

export class ExecQueue {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS exec_queue(id TEXT PRIMARY KEY, exec TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
      owner TEXT NOT NULL, user TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL, dedupe TEXT UNIQUE)`);
  }

  /** 加入队列；dedupe 相同的已在队列里时返回已有的那条（例如同一个定时器离线期间到点多次）。 */
  add(w: Omit<QueuedWork, 'id' | 'createdAt'> & { dedupe?: string }, now = Date.now()): { work: QueuedWork; duplicate: boolean } {
    if (w.dedupe !== undefined) {
      const r = this.#db.prepare('SELECT * FROM exec_queue WHERE dedupe = ?').get(w.dedupe) as Row | undefined;
      if (r !== undefined) return { work: fromRow(r), duplicate: true };
    }
    const id = newId('q', now);
    this.#db
      .prepare('INSERT INTO exec_queue(id, exec, kind, payload, owner, user, title, created_at, dedupe) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, w.exec, w.kind, JSON.stringify(w.payload), w.owner, w.user, w.title, now, w.dedupe ?? null);
    return { work: this.get(id)!, duplicate: false };
  }

  get(id: string): QueuedWork | undefined {
    const r = this.#db.prepare('SELECT * FROM exec_queue WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : fromRow(r);
  }

  /** 某台 exec 的待派发工作（先进先出）。 */
  pending(exec: string): QueuedWork[] {
    return (this.#db.prepare('SELECT * FROM exec_queue WHERE exec = ? ORDER BY created_at, id').all(exec) as Row[]).map(fromRow);
  }

  count(exec: string): number {
    return Number((this.#db.prepare('SELECT COUNT(*) AS n FROM exec_queue WHERE exec = ?').get(exec) as { n: number }).n);
  }

  remove(id: string): void {
    this.#db.prepare('DELETE FROM exec_queue WHERE id = ?').run(id);
  }
}

function fromRow(r: Row): QueuedWork {
  return {
    id: r.id,
    exec: r.exec,
    kind: r.kind as QueuedKind,
    payload: JSON.parse(r.payload) as Record<string, unknown>,
    owner: r.owner,
    user: r.user,
    title: r.title,
    createdAt: r.created_at,
  };
}
