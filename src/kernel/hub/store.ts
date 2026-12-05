// hub 的数据库（design.md §5.2）：汇总事件日志、投递、委托、审批、发件箱、peer 游标。
// 只放内核概念；领域包的字段放在 JSON 列里。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';
import { BatchWriter, Statements, migrate, openDatabase, transaction, type OpenedDatabase } from '../store/db.ts';
import type { AoEvent, Severity } from '../domain/event.ts';

export const HUB_MIGRATIONS: readonly string[] = [
  `CREATE TABLE peers(name TEXT PRIMARY KEY, cursor_seq INTEGER NOT NULL DEFAULT 0, state TEXT,
     last_ok_at INTEGER, last_error TEXT);
   CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, origin TEXT NOT NULL,
     origin_seq INTEGER NOT NULL, dedupe_key TEXT NOT NULL, type TEXT NOT NULL, severity TEXT NOT NULL,
     subject TEXT NOT NULL, payload TEXT NOT NULL, owner TEXT NOT NULL, user TEXT NOT NULL, created_at INTEGER NOT NULL,
     UNIQUE(origin, dedupe_key));
   CREATE INDEX events_owner ON events(owner, seq);
   CREATE TABLE deliveries(event_id TEXT NOT NULL, consumer TEXT NOT NULL, status TEXT NOT NULL,
     batch_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
     PRIMARY KEY(event_id, consumer));
   CREATE INDEX deliveries_consumer ON deliveries(consumer, status);
   CREATE TABLE duties(id TEXT PRIMARY KEY, pack TEXT NOT NULL, title TEXT NOT NULL, owner TEXT NOT NULL,
     user TEXT NOT NULL, fields TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   CREATE TABLE approvals(id TEXT PRIMARY KEY, kind TEXT NOT NULL, risk TEXT NOT NULL, title TEXT NOT NULL,
     action TEXT NOT NULL, evidence TEXT NOT NULL, requested_by TEXT NOT NULL, owner TEXT NOT NULL, user TEXT NOT NULL,
     duty TEXT, status TEXT NOT NULL, answer_via TEXT, result TEXT, created_at INTEGER NOT NULL,
     expires_at INTEGER NOT NULL, answered_at INTEGER);
   CREATE TABLE outbox(id TEXT PRIMARY KEY, channel TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL,
     body TEXT NOT NULL, dedupe_key TEXT NOT NULL, status TEXT NOT NULL, ref TEXT, owner TEXT NOT NULL,
     created_at INTEGER NOT NULL, sent_at INTEGER, UNIQUE(channel, dedupe_key));
   CREATE TABLE job_index(job_id TEXT PRIMARY KEY, exec TEXT NOT NULL);
   CREATE TABLE sessions(id TEXT PRIMARY KEY, user TEXT NOT NULL, last_seen INTEGER NOT NULL, last_digest_seq INTEGER NOT NULL DEFAULT 0);`,
];

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';
export type Risk = 'read' | 'notify' | 'reversible' | 'spend' | 'irreversible' | 'external';

export interface Approval {
  id: string;
  kind: 'ops' | 'research';
  risk: Risk;
  title: string;
  action: Record<string, unknown>;
  evidence: string[];
  requestedBy: string;
  owner: string;
  user: string;
  duty: string | undefined;
  status: ApprovalStatus;
  answerVia: string | undefined;
  result: unknown;
  createdAt: number;
  expiresAt: number;
  answeredAt: number | undefined;
}

export interface Duty {
  id: string;
  pack: string;
  title: string;
  owner: string;
  user: string;
  fields: Record<string, unknown>;
  notes: { at: number; by: string; text: string }[];
  status: 'active' | 'closed';
  createdAt: number;
  updatedAt: number;
}

export interface Outgoing {
  id: string;
  channel: string;
  severity: Severity;
  title: string;
  body: string;
  dedupeKey: string;
  status: 'pending' | 'sent' | 'held' | 'dropped';
  ref: string | undefined;
  owner: string;
  createdAt: number;
}

type Row = Record<string, string | number | null>;
const s = (v: string | number | null | undefined): string => (v === null || v === undefined ? '' : String(v));
const n = (v: string | number | null | undefined): number => Number(v ?? 0);
const o = <T>(v: string | number | null | undefined, f: (x: string | number) => T): T | undefined => (v === null || v === undefined ? undefined : f(v));

function rowToEvent(r: Row): AoEvent {
  return {
    seq: n(r['seq']),
    id: s(r['id']),
    origin: s(r['origin']),
    dedupeKey: s(r['dedupe_key']),
    type: s(r['type']),
    severity: s(r['severity']) as Severity,
    subject: JSON.parse(s(r['subject'])) as AoEvent['subject'],
    payload: JSON.parse(s(r['payload'])) as Record<string, unknown>,
    owner: s(r['owner']),
    user: s(r['user']),
    createdAt: n(r['created_at']),
  };
}

function rowToApproval(r: Row): Approval {
  return {
    id: s(r['id']),
    kind: s(r['kind']) as Approval['kind'],
    risk: s(r['risk']) as Risk,
    title: s(r['title']),
    action: JSON.parse(s(r['action'])) as Record<string, unknown>,
    evidence: JSON.parse(s(r['evidence'])) as string[],
    requestedBy: s(r['requested_by']),
    owner: s(r['owner']),
    user: s(r['user']),
    duty: o(r['duty'], String),
    status: s(r['status']) as ApprovalStatus,
    answerVia: o(r['answer_via'], String),
    result: r['result'] === null || r['result'] === undefined ? undefined : (JSON.parse(String(r['result'])) as unknown),
    createdAt: n(r['created_at']),
    expiresAt: n(r['expires_at']),
    answeredAt: o(r['answered_at'], Number),
  };
}

function rowToDuty(r: Row): Duty {
  return {
    id: s(r['id']),
    pack: s(r['pack']),
    title: s(r['title']),
    owner: s(r['owner']),
    user: s(r['user']),
    fields: JSON.parse(s(r['fields'])) as Record<string, unknown>,
    notes: JSON.parse(s(r['notes'])) as Duty['notes'],
    status: s(r['status']) as Duty['status'],
    createdAt: n(r['created_at']),
    updatedAt: n(r['updated_at']),
  };
}

export class HubStore {
  readonly opened: OpenedDatabase;
  readonly db: DatabaseSync;
  readonly writer: BatchWriter;
  readonly #st: Statements;

  constructor(path: string) {
    this.opened = openDatabase(path);
    this.db = this.opened.db;
    migrate(this.db, HUB_MIGRATIONS);
    this.writer = new BatchWriter(this.db);
    this.#st = new Statements(this.db);
  }

  close(): void {
    this.writer.close();
    this.db.close();
  }

  tx<T>(fn: () => T): T {
    return transaction(this.db, fn);
  }

  // peers -------------------------------------------------------------------
  cursor(peer: string): number {
    const r = this.#st.get('SELECT cursor_seq FROM peers WHERE name = ?').get(peer) as { cursor_seq: number } | undefined;
    return r?.cursor_seq ?? 0;
  }

  setPeerState(peer: string, state: string, error?: string): void {
    this.#st
      .get(
        `INSERT INTO peers(name, state, last_ok_at, last_error) VALUES(?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET state = excluded.state,
           last_ok_at = COALESCE(excluded.last_ok_at, peers.last_ok_at), last_error = excluded.last_error`,
      )
      .run(peer, state, state === 'connected' ? Date.now() : null, error ?? null);
  }

  peers(): { name: string; cursor: number; state: string; lastOkAt: number | undefined; lastError: string | undefined }[] {
    return (this.db.prepare('SELECT * FROM peers ORDER BY name').all() as Row[]).map((r) => ({
      name: s(r['name']),
      cursor: n(r['cursor_seq']),
      state: s(r['state']),
      lastOkAt: o(r['last_ok_at'], Number),
      lastError: o(r['last_error'], String),
    }));
  }

  /**
   * 导入一批来自 peer 的事件；与游标前移在同一个事务里。返回新导入的事件（按 hub seq）。
   * 去重以 (origin, dedupeKey) 为准。
   */
  importEvents(peer: string, events: readonly AoEvent[]): AoEvent[] {
    if (events.length === 0) return [];
    return this.tx(() => {
      const imported: AoEvent[] = [];
      let maxSeq = this.cursor(peer);
      for (const e of events) {
        if (e.seq <= maxSeq) continue;
        maxSeq = e.seq;
        const r = this.#st
          .get(
            `INSERT INTO events(id, origin, origin_seq, dedupe_key, type, severity, subject, payload, owner, user, created_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
          )
          .run(e.id, peer, e.seq, e.dedupeKey, e.type, e.severity, JSON.stringify(e.subject), JSON.stringify(e.payload), e.owner, e.user, e.createdAt);
        if (r.changes > 0) {
          imported.push({ ...e, origin: peer, seq: Number(r.lastInsertRowid) });
          if (e.subject.job !== undefined) this.#st.get('INSERT OR IGNORE INTO job_index(job_id, exec) VALUES(?,?)').run(e.subject.job, peer);
        }
      }
      this.#st
        .get('INSERT INTO peers(name, cursor_seq, state) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET cursor_seq = excluded.cursor_seq')
        .run(peer, maxSeq, 'connected');
      return imported;
    });
  }

  /** hub 自己产生的事件（审批、定时器等）。 */
  appendLocalEvent(e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>): AoEvent | undefined {
    const id = newId('e');
    const createdAt = Date.now();
    const r = this.#st
      .get(
        `INSERT INTO events(id, origin, origin_seq, dedupe_key, type, severity, subject, payload, owner, user, created_at)
         VALUES(?, 'hub', 0, ?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      )
      .run(id, e.dedupeKey, e.type, e.severity, JSON.stringify(e.subject), JSON.stringify(e.payload), e.owner, e.user, createdAt);
    if (r.changes === 0) return undefined;
    return { ...e, id, origin: 'hub', seq: Number(r.lastInsertRowid), createdAt };
  }

  event(id: string): AoEvent | undefined {
    const r = this.#st.get('SELECT * FROM events WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : rowToEvent(r);
  }

  eventsSince(seq: number, limit = 500): AoEvent[] {
    return (this.#st.get('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit) as Row[]).map(rowToEvent);
  }

  eventsForOwner(owner: string, sinceSeq: number, limit = 200): AoEvent[] {
    return (this.#st.get('SELECT * FROM events WHERE owner = ? AND seq > ? ORDER BY seq LIMIT ?').all(owner, sinceSeq, limit) as Row[]).map(rowToEvent);
  }

  execForJob(jobId: string): string | undefined {
    const r = this.#st.get('SELECT exec FROM job_index WHERE job_id = ?').get(jobId) as { exec: string } | undefined;
    return r?.exec;
  }

  indexJob(jobId: string, exec: string): void {
    this.#st.get('INSERT OR REPLACE INTO job_index(job_id, exec) VALUES(?,?)').run(jobId, exec);
  }

  // deliveries --------------------------------------------------------------
  addDelivery(eventId: string, consumer: string): void {
    this.#st
      .get("INSERT INTO deliveries(event_id, consumer, status, updated_at) VALUES(?,?, 'pending', ?) ON CONFLICT DO NOTHING")
      .run(eventId, consumer, Date.now());
  }

  /** 认领待投递事件；超过 reclaimMs 未确认的 claimed 视为待投递。 */
  claim(consumer: string, limit: number, reclaimMs: number): { batchId: string; events: AoEvent[] } {
    const batchId = newId('b');
    const now = Date.now();
    return this.tx(() => {
      const rows = this.#st
        .get(
          `SELECT d.event_id FROM deliveries d JOIN events e ON e.id = d.event_id
           WHERE d.consumer = ? AND (d.status = 'pending' OR (d.status = 'claimed' AND d.updated_at < ?))
           ORDER BY e.seq LIMIT ?`,
        )
        .all(consumer, now - reclaimMs, limit) as { event_id: string }[];
      const events: AoEvent[] = [];
      for (const { event_id } of rows) {
        this.#st
          .get("UPDATE deliveries SET status = 'claimed', batch_id = ?, attempts = attempts + 1, updated_at = ? WHERE event_id = ? AND consumer = ?")
          .run(batchId, now, event_id, consumer);
        const e = this.event(event_id);
        if (e !== undefined) events.push(e);
      }
      return { batchId, events };
    });
  }

  ack(consumer: string, eventIds: readonly string[]): number {
    let changed = 0;
    this.tx(() => {
      for (const id of eventIds) {
        changed += Number(this.#st.get("UPDATE deliveries SET status = 'done', updated_at = ? WHERE event_id = ? AND consumer = ?").run(Date.now(), id, consumer).changes);
      }
    });
    return changed;
  }

  pendingCount(consumer: string): number {
    return (this.#st.get("SELECT count(*) AS c FROM deliveries WHERE consumer = ? AND status IN ('pending','claimed')").get(consumer) as { c: number }).c;
  }

  /** 把某个消费者的未完成投递转给另一个消费者（会话离线 → agent，或收回）。 */
  reassign(from: string, to: string): number {
    return Number(
      this.#st
        .get(
          `UPDATE deliveries SET consumer = ?, status = 'pending', updated_at = ?
           WHERE consumer = ? AND status IN ('pending','claimed')
             AND NOT EXISTS (SELECT 1 FROM deliveries d2 WHERE d2.event_id = deliveries.event_id AND d2.consumer = ?)`,
        )
        .run(to, Date.now(), from, to).changes,
    );
  }

  // sessions ----------------------------------------------------------------
  touchSession(id: string, user: string): { lastDigestSeq: number } {
    this.#st
      .get('INSERT INTO sessions(id, user, last_seen) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen')
      .run(id, user, Date.now());
    const r = this.#st.get('SELECT last_digest_seq FROM sessions WHERE id = ?').get(id) as { last_digest_seq: number };
    return { lastDigestSeq: r.last_digest_seq };
  }

  setDigestSeq(id: string, seq: number): void {
    this.#st.get('UPDATE sessions SET last_digest_seq = MAX(last_digest_seq, ?) WHERE id = ?').run(seq, id);
  }

  latestSeq(): number {
    return (this.#st.get('SELECT COALESCE(MAX(seq), 0) AS m FROM events').get() as { m: number }).m;
  }

  // duties ------------------------------------------------------------------
  createDuty(d: { pack: string; title: string; owner: string; user: string; fields: Record<string, unknown> }): Duty {
    const id = newId('b');
    const now = Date.now();
    this.#st
      .get("INSERT INTO duties(id, pack, title, owner, user, fields, status, created_at, updated_at) VALUES(?,?,?,?,?,?, 'active', ?, ?)")
      .run(id, d.pack, d.title, d.owner, d.user, JSON.stringify(d.fields), now, now);
    return this.duty(id)!;
  }

  duty(id: string): Duty | undefined {
    const r = this.#st.get('SELECT * FROM duties WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : rowToDuty(r);
  }

  duties(status?: Duty['status']): Duty[] {
    const rows = status === undefined ? this.db.prepare('SELECT * FROM duties ORDER BY created_at DESC').all() : this.db.prepare('SELECT * FROM duties WHERE status = ? ORDER BY created_at DESC').all(status);
    return (rows as Row[]).map(rowToDuty);
  }

  updateDuty(id: string, patch: { title?: string; fields?: Record<string, unknown>; status?: Duty['status']; note?: { by: string; text: string } }): Duty {
    const d = this.duty(id);
    if (d === undefined) throw new Error(`unknown duty ${id}`);
    const notes = patch.note === undefined ? d.notes : [...d.notes, { at: Date.now(), ...patch.note }];
    this.#st
      .get('UPDATE duties SET title = ?, fields = ?, status = ?, notes = ?, updated_at = ? WHERE id = ?')
      .run(patch.title ?? d.title, JSON.stringify({ ...d.fields, ...(patch.fields ?? {}) }), patch.status ?? d.status, JSON.stringify(notes), Date.now(), id);
    return this.duty(id)!;
  }

  // approvals ---------------------------------------------------------------
  createApproval(a: Omit<Approval, 'id' | 'status' | 'answerVia' | 'result' | 'createdAt' | 'answeredAt'>): Approval {
    const id = newId('a');
    this.#st
      .get(
        `INSERT INTO approvals(id, kind, risk, title, action, evidence, requested_by, owner, user, duty, status, created_at, expires_at)
         VALUES(?,?,?,?,?,?,?,?,?,?, 'pending', ?, ?)`,
      )
      .run(id, a.kind, a.risk, a.title, JSON.stringify(a.action), JSON.stringify(a.evidence), a.requestedBy, a.owner, a.user, a.duty ?? null, Date.now(), a.expiresAt);
    return this.approval(id)!;
  }

  approval(id: string): Approval | undefined {
    const r = this.#st.get('SELECT * FROM approvals WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : rowToApproval(r);
  }

  approvals(status?: ApprovalStatus): Approval[] {
    const rows = status === undefined ? this.db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200').all() : this.db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at').all(status);
    return (rows as Row[]).map(rowToApproval);
  }

  /** 只有 pending 能被回答；返回是否由本次调用改变了状态（防止重复执行）。 */
  answerApproval(id: string, status: Exclude<ApprovalStatus, 'pending'>, via: string): boolean {
    return (
      Number(this.#st.get("UPDATE approvals SET status = ?, answer_via = ?, answered_at = ? WHERE id = ? AND status = 'pending'").run(status, via, Date.now(), id).changes) === 1
    );
  }

  setApprovalResult(id: string, result: unknown): void {
    this.#st.get('UPDATE approvals SET result = ? WHERE id = ?').run(JSON.stringify(result ?? null), id);
  }

  expireApprovals(now: number): Approval[] {
    const due = (this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ?").all(now) as Row[]).map(rowToApproval);
    for (const a of due) this.answerApproval(a.id, 'expired', 'timeout');
    return due;
  }

  // outbox ------------------------------------------------------------------
  enqueueOutgoing(m: Omit<Outgoing, 'id' | 'status' | 'ref' | 'createdAt'>, status: Outgoing['status'] = 'pending'): Outgoing | undefined {
    const id = newId('o');
    const r = this.#st
      .get(
        `INSERT INTO outbox(id, channel, severity, title, body, dedupe_key, status, owner, created_at)
         VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(channel, dedupe_key) DO NOTHING`,
      )
      .run(id, m.channel, m.severity, m.title, m.body, m.dedupeKey, status, m.owner, Date.now());
    if (r.changes === 0) return undefined;
    return { ...m, id, status, ref: undefined, createdAt: Date.now() };
  }

  outbox(status: Outgoing['status'], channel?: string): Outgoing[] {
    const rows = channel === undefined
      ? this.db.prepare('SELECT * FROM outbox WHERE status = ? ORDER BY created_at').all(status)
      : this.db.prepare('SELECT * FROM outbox WHERE status = ? AND channel = ? ORDER BY created_at').all(status, channel);
    return (rows as Row[]).map((r) => ({
      id: s(r['id']),
      channel: s(r['channel']),
      severity: s(r['severity']) as Severity,
      title: s(r['title']),
      body: s(r['body']),
      dedupeKey: s(r['dedupe_key']),
      status: s(r['status']) as Outgoing['status'],
      ref: o(r['ref'], String),
      owner: s(r['owner']),
      createdAt: n(r['created_at']),
    }));
  }

  markOutgoing(id: string, status: Outgoing['status'], ref?: string): void {
    this.#st.get('UPDATE outbox SET status = ?, ref = COALESCE(?, ref), sent_at = ? WHERE id = ?').run(status, ref ?? null, status === 'sent' ? Date.now() : null, id);
  }
}
