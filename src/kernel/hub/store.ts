// hub 的数据库（design.md §5.2）：汇总事件日志、投递、委托、审批、发件箱、peer 游标。
// 只放内核概念；领域包的字段放在 JSON 列里。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';
import { BatchWriter, Statements, migrate, openDatabase, transaction, type OpenedDatabase } from '../store/db.ts';
import type { AoEvent, Severity } from '../domain/event.ts';
import type { NoticeExtra } from './interfaces.ts';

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
  // D34：多会话并行，登记会话名、目录、主机
  `ALTER TABLE sessions ADD COLUMN name TEXT;
   ALTER TABLE sessions ADD COLUMN cwd TEXT;
   ALTER TABLE sessions ADD COLUMN host TEXT;`,
  // D35：任务（工作线）。owner 为任务 ID 的事件走 task:<id> 投递队列
  `CREATE TABLE tasks(id TEXT PRIMARY KEY, title TEXT NOT NULL, project TEXT, worktree INTEGER NOT NULL DEFAULT 0,
     branch TEXT, user TEXT NOT NULL, driver TEXT, status TEXT NOT NULL, last_digest_seq INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
   ALTER TABLE sessions ADD COLUMN task TEXT;
   ALTER TABLE duties ADD COLUMN task TEXT;`,
  // 渠道的持久状态（例如飞书话题根消息、按钮令牌）
  `CREATE TABLE channel_kv(channel TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
     PRIMARY KEY(channel, key));`,
  // W2：常设授权、审批超时策略、任务对话记录
  `CREATE TABLE grants(id TEXT PRIMARY KEY, owner TEXT NOT NULL, action TEXT NOT NULL, scope TEXT NOT NULL, condition TEXT,
     max_uses INTEGER, used INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
     revoked_at INTEGER, note TEXT, ended_notified INTEGER NOT NULL DEFAULT 0);
   CREATE INDEX grants_owner ON grants(owner);
   CREATE TABLE agent_messages(id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
     card TEXT, at INTEGER NOT NULL);
   CREATE INDEX agent_messages_task ON agent_messages(task, id);
   ALTER TABLE approvals ADD COLUMN on_timeout TEXT NOT NULL DEFAULT 'deny';
   ALTER TABLE approvals ADD COLUMN timeout_ms INTEGER;
   ALTER TABLE approvals ADD COLUMN reminded INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE approvals ADD COLUMN timed_out_at INTEGER;`,
  // V3：产出（每个版本一行，内容为 JSON；见 artifacts.ts）
  `CREATE TABLE artifacts(id TEXT NOT NULL, version INTEGER NOT NULL, task TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
     payload TEXT NOT NULL, note TEXT, at INTEGER NOT NULL, path TEXT, batch TEXT, PRIMARY KEY(id, version));
   CREATE INDEX artifacts_task ON artifacts(task, at);
   CREATE INDEX artifacts_batch ON artifacts(batch);`,
  // 工作区所在的机器（托管值守：文件在用户电脑的执行节点上，而不是 hub 自己）
  `ALTER TABLE tasks ADD COLUMN exec TEXT;`,
  // D43：file 类产出的文件字节（每版不超过 8 MB；列表不读这一列）
  `ALTER TABLE artifacts ADD COLUMN data BLOB;`,
  // P3 C6：交付状态与关卡报告（每个版本）。旧行 status 为 NULL，视为已交付；新版本写 'draft'
  `ALTER TABLE artifacts ADD COLUMN status TEXT;
   ALTER TABLE artifacts ADD COLUMN gates TEXT;
   ALTER TABLE artifacts ADD COLUMN delivery TEXT;`,
  // 通知的结构化附加内容（字段、可折叠详情），JSON
  `ALTER TABLE outbox ADD COLUMN extra TEXT;`,
  // 消息附件（工作区文件夹里的文件，JSON 数组；旧消息为 NULL）
  `ALTER TABLE agent_messages ADD COLUMN attachments TEXT;`,
  // agent 回答的思考文字与耗时（JSON { text, ms }；旧消息为 NULL）
  `ALTER TABLE agent_messages ADD COLUMN thinking TEXT;`,
  // 审批的白话说明（JSON { what, why, cost?, ifDenied }；旧审批为 NULL）：飞书卡片只显示这几行，不显示命令
  `ALTER TABLE approvals ADD COLUMN explain TEXT;`,
];

export interface Task {
  id: string;
  title: string;
  project: string | undefined;
  /** 工作区文件所在的 exec；未设置时用 hub 自己的 exec，再退到默认 exec。 */
  exec: string | undefined;
  worktree: boolean;
  branch: string | undefined;
  user: string;
  /** 当前主驾驶会话 ID。 */
  driver: string | undefined;
  status: 'active' | 'closed';
  lastDigestSeq: number;
  createdAt: number;
  updatedAt: number;
}

export function isTaskId(owner: string): boolean {
  return owner.startsWith('t_');
}

export interface SessionInfo {
  id: string;
  user: string;
  name: string | undefined;
  cwd: string | undefined;
  host: string | undefined;
  task: string | undefined;
  lastSeen: number;
}

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';
/** 审批超时策略：deny 按拒绝处理；pause 暂停相关的矩阵等并保持等待；remind 到期再提醒一次并延长一次。 */
export type OnTimeout = 'deny' | 'pause' | 'remind';
export const ON_TIMEOUT: readonly OnTimeout[] = ['deny', 'pause', 'remind'];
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
  onTimeout: OnTimeout;
  /** 超时时长（毫秒）；remind 延长时用它。 */
  timeoutMs: number | undefined;
  /** remind：已提醒并延长过一次。 */
  reminded: boolean;
  /** pause：超时的时间；之后保持 pending，等用户回来回答。 */
  timedOutAt: number | undefined;
  /** 白话说明（卡片上的四行）：要做什么、为什么要你批、代价（可无）、不批会怎样。旧审批没有。 */
  what?: string;
  why?: string;
  cost?: string;
  ifDenied?: string;
}

/** 审批的白话说明字段。 */
export const APPROVAL_TEXT_KEYS = ['what', 'why', 'cost', 'ifDenied'] as const;

export interface Duty {
  id: string;
  pack: string;
  title: string;
  owner: string;
  user: string;
  fields: Record<string, unknown>;
  notes: { at: number; by: string; text: string }[];
  status: 'active' | 'closed';
  task: string | undefined;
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
  extra?: NoticeExtra;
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

function explainOf(raw: unknown): Pick<Approval, 'what' | 'why' | 'cost' | 'ifDenied'> {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const out: Pick<Approval, 'what' | 'why' | 'cost' | 'ifDenied'> = {};
    for (const k of APPROVAL_TEXT_KEYS) if (typeof j[k] === 'string' && j[k].length > 0) out[k] = j[k];
    return out;
  } catch {
    return {};
  }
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
    onTimeout: (o(r['on_timeout'], String) ?? 'deny') as OnTimeout,
    timeoutMs: o(r['timeout_ms'], Number),
    reminded: n(r['reminded']) === 1,
    timedOutAt: o(r['timed_out_at'], Number),
    ...explainOf(r['explain']),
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
    task: o(r['task'], String),
    createdAt: n(r['created_at']),
    updatedAt: n(r['updated_at']),
  };
}

function rowToTask(r: Row): Task {
  return {
    id: s(r['id']),
    title: s(r['title']),
    project: o(r['project'], String),
    exec: o(r['exec'], String),
    worktree: n(r['worktree']) === 1,
    branch: o(r['branch'], String),
    user: s(r['user']),
    driver: o(r['driver'], String),
    status: s(r['status']) as Task['status'],
    lastDigestSeq: n(r['last_digest_seq']),
    createdAt: n(r['created_at']),
    updatedAt: n(r['updated_at']),
  };
}

function rowToSession(r: Row): SessionInfo {
  return {
    task: o(r['task'], String),
    id: s(r['id']),
    user: s(r['user']),
    name: o(r['name'], String),
    cwd: o(r['cwd'], String),
    host: o(r['host'], String),
    lastSeen: n(r['last_seen']),
  };
}

/** 去掉 extra 里附件的内容（data、text、images），留下文件名等。 */
const STRIP_ATTACHMENT = `json_set(json_remove(extra, '$.attachment.data', '$.attachment.images'), '$.attachment.text', '')`;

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

  eventsSinceTime(sinceMs: number, limit = 5_000): AoEvent[] {
    return (this.#st.get('SELECT * FROM events WHERE created_at >= ? ORDER BY seq LIMIT ?').all(sinceMs, limit) as Row[]).map(rowToEvent);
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
  claim(consumers: string | readonly string[], limit: number, reclaimMs: number): { batchId: string; events: AoEvent[] } {
    const list = typeof consumers === 'string' ? [consumers] : [...consumers];
    const marks = list.map(() => '?').join(',');
    const batchId = newId('b');
    const now = Date.now();
    return this.tx(() => {
      const rows = this.#st
        .get(
          `SELECT d.event_id, d.consumer FROM deliveries d JOIN events e ON e.id = d.event_id
           WHERE d.consumer IN (${marks}) AND (d.status = 'pending' OR (d.status = 'claimed' AND d.updated_at < ?))
           ORDER BY e.seq LIMIT ?`,
        )
        .all(...list, now - reclaimMs, limit) as { event_id: string; consumer: string }[];
      const events: AoEvent[] = [];
      for (const { event_id, consumer } of rows) {
        this.#st
          .get("UPDATE deliveries SET status = 'claimed', batch_id = ?, attempts = attempts + 1, updated_at = ? WHERE event_id = ? AND consumer = ?")
          .run(batchId, now, event_id, consumer);
        const e = this.event(event_id);
        if (e !== undefined) events.push(e);
      }
      return { batchId, events };
    });
  }

  ack(consumers: string | readonly string[], eventIds: readonly string[]): number {
    const list = typeof consumers === 'string' ? [consumers] : [...consumers];
    let changed = 0;
    this.tx(() => {
      for (const id of eventIds) {
        for (const consumer of list) {
          changed += Number(this.#st.get("UPDATE deliveries SET status = 'done', updated_at = ? WHERE event_id = ? AND consumer = ? AND status != 'done'").run(Date.now(), id, consumer).changes);
        }
      }
    });
    return changed;
  }

  /** 投递给指定消费者（任何状态）的事件 ID：这些事件会以 <ao-events> 逐条送达，摘要里不再重复。 */
  deliveredTo(consumers: readonly string[], eventIds: readonly string[]): Set<string> {
    const out = new Set<string>();
    if (consumers.length === 0 || eventIds.length === 0) return out;
    const q = this.#st.get(`SELECT event_id FROM deliveries WHERE consumer = ? AND event_id = ?`);
    for (const c of consumers) for (const id of eventIds) if (q.get(c, id) !== undefined) out.add(id);
    return out;
  }

  pendingCount(consumer: string): number {
    return (this.#st.get("SELECT count(*) AS c FROM deliveries WHERE consumer = ? AND status IN ('pending','claimed')").get(consumer) as { c: number }).c;
  }

  /** 事件对某个消费者还没处理完（待认领或已认领未确认）。 */
  deliveryPending(eventId: string, consumer: string): boolean {
    return this.#st.get("SELECT 1 FROM deliveries WHERE event_id = ? AND consumer = ? AND status IN ('pending','claimed')").get(eventId, consumer) !== undefined;
  }

  /** 只转移 owner 为指定值的事件（agent 队列是所有任务共享的）。 */
  reassignOwned(from: string, to: string, owner: string): number {
    return Number(
      this.#st
        .get(
          `UPDATE deliveries SET consumer = ?, status = 'pending', updated_at = ?
           WHERE consumer = ? AND status IN ('pending','claimed')
             AND event_id IN (SELECT id FROM events WHERE owner = ?)
             AND NOT EXISTS (SELECT 1 FROM deliveries d2 WHERE d2.event_id = deliveries.event_id AND d2.consumer = ?)`,
        )
        .run(to, Date.now(), from, owner, to).changes,
    );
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
  touchSession(id: string, user: string, meta: { name?: string | undefined; cwd?: string | undefined; host?: string | undefined } = {}): { lastDigestSeq: number } {
    this.#st
      .get(
        `INSERT INTO sessions(id, user, last_seen, name, cwd, host) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
           last_seen = excluded.last_seen, name = COALESCE(excluded.name, sessions.name),
           cwd = COALESCE(excluded.cwd, sessions.cwd), host = COALESCE(excluded.host, sessions.host)`,
      )
      .run(id, user, Date.now(), meta.name ?? null, meta.cwd ?? null, meta.host ?? null);
    const r = this.#st.get('SELECT last_digest_seq FROM sessions WHERE id = ?').get(id) as { last_digest_seq: number };
    return { lastDigestSeq: r.last_digest_seq };
  }

  session(id: string): SessionInfo | undefined {
    const r = this.#st.get('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : rowToSession(r);
  }

  sessions(sinceMs: number): SessionInfo[] {
    return (this.db.prepare('SELECT * FROM sessions WHERE last_seen >= ? ORDER BY last_seen DESC').all(sinceMs) as Row[]).map(rowToSession);
  }

  renameSession(id: string, name: string): void {
    this.#st.get('UPDATE sessions SET name = ? WHERE id = ?').run(name, id);
  }

  setDigestSeq(id: string, seq: number): void {
    this.#st.get('UPDATE sessions SET last_digest_seq = MAX(last_digest_seq, ?) WHERE id = ?').run(seq, id);
  }

  latestSeq(): number {
    return (this.#st.get('SELECT COALESCE(MAX(seq), 0) AS m FROM events').get() as { m: number }).m;
  }

  // channel kv --------------------------------------------------------------
  kvGet(channel: string, key: string): string | undefined {
    const r = this.#st.get('SELECT value FROM channel_kv WHERE channel = ? AND key = ?').get(channel, key) as { value: string } | undefined;
    return r?.value;
  }

  /** 键以 prefix 开头的条目。 */
  kvEntries(channel: string, prefix: string): [string, string][] {
    const rows = this.#st.get('SELECT key, value FROM channel_kv WHERE channel = ? AND substr(key, 1, ?) = ?').all(channel, prefix.length, prefix) as { key: string; value: string }[];
    return rows.map((r) => [r.key, r.value]);
  }

  kvSet(channel: string, key: string, value: string | undefined): void {
    if (value === undefined) this.#st.get('DELETE FROM channel_kv WHERE channel = ? AND key = ?').run(channel, key);
    else this.#st.get('INSERT INTO channel_kv(channel, key, value, updated_at) VALUES(?,?,?,?) ON CONFLICT(channel, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(channel, key, value, Date.now());
  }

  // tasks -------------------------------------------------------------------
  createTask(t: { title: string; project: string | undefined; exec?: string | undefined; worktree: boolean; branch: string | undefined; user: string; driver: string }): Task {
    const id = newId('t');
    const now = Date.now();
    this.#st
      .get("INSERT INTO tasks(id, title, project, exec, worktree, branch, user, driver, status, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?, 'active', ?, ?)")
      .run(id, t.title, t.project ?? null, t.exec ?? null, t.worktree ? 1 : 0, t.branch ?? null, t.user, t.driver, now, now);
    return this.task(id)!;
  }

  task(id: string): Task | undefined {
    const r = this.#st.get('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : rowToTask(r);
  }

  tasks(status?: Task['status']): Task[] {
    const rows = status === undefined ? this.db.prepare('SELECT * FROM tasks ORDER BY updated_at DESC').all() : this.db.prepare('SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC').all(status);
    return (rows as Row[]).map(rowToTask);
  }

  /** 改任务的标题、项目文件夹、所在机器（/ao task set）。只改给出的字段。 */
  updateTask(id: string, patch: { title?: string; project?: string; exec?: string }): void {
    const sets: string[] = [];
    const args: string[] = [];
    if (patch.title !== undefined) (sets.push('title = ?'), args.push(patch.title));
    if (patch.project !== undefined) (sets.push('project = ?'), args.push(patch.project));
    if (patch.exec !== undefined) (sets.push('exec = ?'), args.push(patch.exec));
    if (sets.length === 0) return;
    this.#st.get(`UPDATE tasks SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...args, Date.now(), id);
  }

  setTaskDriver(id: string, driver: string | undefined): void {
    this.#st.get('UPDATE tasks SET driver = ?, updated_at = ? WHERE id = ?').run(driver ?? null, Date.now(), id);
  }

  setTaskStatus(id: string, status: Task['status']): void {
    this.#st.get('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id);
  }

  setTaskDigestSeq(id: string, seq: number): void {
    this.#st.get('UPDATE tasks SET last_digest_seq = MAX(last_digest_seq, ?) WHERE id = ?').run(seq, id);
  }

  bindSession(sessionId: string, taskId: string | undefined): void {
    this.#st.get('UPDATE sessions SET task = ? WHERE id = ?').run(taskId ?? null, sessionId);
  }

  // duties ------------------------------------------------------------------
  createDuty(d: { pack: string; title: string; owner: string; user: string; fields: Record<string, unknown>; task?: string | undefined }): Duty {
    const id = newId('b');
    const now = Date.now();
    this.#st
      .get("INSERT INTO duties(id, pack, title, owner, user, fields, status, created_at, updated_at, task) VALUES(?,?,?,?,?,?, 'active', ?, ?, ?)")
      .run(id, d.pack, d.title, d.owner, d.user, JSON.stringify(d.fields), now, now, d.task ?? null);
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
  createApproval(
    a: Omit<Approval, 'id' | 'status' | 'answerVia' | 'result' | 'createdAt' | 'answeredAt' | 'onTimeout' | 'timeoutMs' | 'reminded' | 'timedOutAt'> & { onTimeout?: OnTimeout; timeoutMs?: number },
  ): Approval {
    const id = newId('a');
    const explain: Record<string, string> = {};
    for (const k of APPROVAL_TEXT_KEYS) if (typeof a[k] === 'string' && a[k].length > 0) explain[k] = a[k];
    this.#st
      .get(
        `INSERT INTO approvals(id, kind, risk, title, action, evidence, requested_by, owner, user, duty, status, created_at, expires_at, on_timeout, timeout_ms, explain)
         VALUES(?,?,?,?,?,?,?,?,?,?, 'pending', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        a.kind,
        a.risk,
        a.title,
        JSON.stringify(a.action),
        JSON.stringify(a.evidence),
        a.requestedBy,
        a.owner,
        a.user,
        a.duty ?? null,
        Date.now(),
        a.expiresAt,
        a.onTimeout ?? 'deny',
        a.timeoutMs ?? null,
        Object.keys(explain).length === 0 ? null : JSON.stringify(explain),
      );
    return this.approval(id)!;
  }

  /** 到期但还没按策略处理过的待审批（pause 超时过的不再返回）。 */
  dueApprovals(now: number): Approval[] {
    return (this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND expires_at <= ? AND timed_out_at IS NULL").all(now) as Row[]).map(rowToApproval);
  }

  /** remind：记下已提醒，并把到期时间延长到 expiresAt。 */
  remindApproval(id: string, expiresAt: number): void {
    this.#st.get("UPDATE approvals SET reminded = 1, expires_at = ? WHERE id = ? AND status = 'pending'").run(expiresAt, id);
  }

  /** pause：记下超时时间，审批保持 pending。 */
  markApprovalTimedOut(id: string, at: number): void {
    this.#st.get("UPDATE approvals SET timed_out_at = ? WHERE id = ? AND status = 'pending'").run(at, id);
  }

  /** 某个 owner 的待审批。 */
  pendingApprovalsFor(owner: string): Approval[] {
    return (this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' AND owner = ? ORDER BY created_at").all(owner) as Row[]).map(rowToApproval);
  }

  /** owner 名下已开始、还没有结束事件的作业数（任务状态汇总用；只看 hub 的事件表，不问 exec）。 */
  runningJobCount(owner: string): number {
    return (
      this.#st
        .get(
          `SELECT count(*) AS c FROM events s WHERE s.owner = ? AND s.type = 'research.job.started'
             AND NOT EXISTS (SELECT 1 FROM events t WHERE t.owner = s.owner AND t.type = 'research.job.terminal'
               AND json_extract(t.subject, '$.job') = json_extract(s.subject, '$.job'))`,
        )
        .get(owner) as { c: number }
    ).c;
  }

  /** owner 名下已开始、还没有结束事件的作业（状态板用；只看 hub 的事件表）：作业 ID、名字、开始时间。 */
  runningJobs(owner: string, limit = 20): { job: string; name: string; startedAt: number }[] {
    const rows = this.#st
      .get(
        `SELECT json_extract(s.subject, '$.job') AS job, json_extract(s.payload, '$.name') AS name, s.created_at AS at FROM events s
           WHERE s.owner = ? AND s.type = 'research.job.started'
             AND NOT EXISTS (SELECT 1 FROM events t WHERE t.owner = s.owner AND t.type = 'research.job.terminal'
               AND json_extract(t.subject, '$.job') = json_extract(s.subject, '$.job'))
           ORDER BY s.seq DESC LIMIT ?`,
      )
      .all(owner, limit) as { job: string | null; name: string | null; at: number }[];
    return rows.filter((r) => r.job !== null).map((r) => ({ job: String(r.job), name: r.name ?? String(r.job), startedAt: Number(r.at) }));
  }

  /** owner 名下 createdAt ≥ sinceMs 的事件（离开期间的摘要）。 */
  eventsForOwnerSinceTime(owner: string, sinceMs: number, limit = 2_000): AoEvent[] {
    return (this.#st.get('SELECT * FROM events WHERE owner = ? AND created_at >= ? ORDER BY seq LIMIT ?').all(owner, sinceMs, limit) as Row[]).map(rowToEvent);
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


  // outbox ------------------------------------------------------------------
  enqueueOutgoing(m: Omit<Outgoing, 'id' | 'status' | 'ref' | 'createdAt'>, status: Outgoing['status'] = 'pending'): Outgoing | undefined {
    const id = newId('o');
    const r = this.#st
      .get(
        `INSERT INTO outbox(id, channel, severity, title, body, dedupe_key, status, owner, created_at, extra)
         VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(channel, dedupe_key) DO NOTHING`,
      )
      .run(id, m.channel, m.severity, m.title, m.body, m.dedupeKey, status, m.owner, Date.now(), m.extra === undefined ? null : JSON.stringify(m.extra));
    if (r.changes === 0) return undefined;
    return { ...m, id, status, ref: undefined, createdAt: Date.now() };
  }

  outbox(status: Outgoing['status'], channel?: string): Outgoing[] {
    const rows = channel === undefined
      ? this.db.prepare('SELECT * FROM outbox WHERE status = ? ORDER BY created_at, rowid').all(status)
      : this.db.prepare('SELECT * FROM outbox WHERE status = ? AND channel = ? ORDER BY created_at, rowid').all(status, channel);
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
      ...(typeof r['extra'] === 'string' ? { extra: JSON.parse(r['extra']) as NoticeExtra } : {}),
    }));
  }

  markOutgoing(id: string, status: Outgoing['status'], ref?: string): void {
    this.#st.get('UPDATE outbox SET status = ?, ref = COALESCE(?, ref), sent_at = ? WHERE id = ?').run(status, ref ?? null, status === 'sent' ? Date.now() : null, id);
    // 发出去以后附件内容就用不着了（更新卡片不重发附件）：只留文件名。否则每个渠道各存一份完整的 base64（一个视频就是几十 MB）
    if (status === 'sent' || status === 'dropped') this.#st.get(`UPDATE outbox SET extra = ${STRIP_ATTACHMENT} WHERE id = ? AND extra LIKE '%"attachment"%'`).run(id);
  }

  /**
   * 定期清理发件箱：已发出 / 丢弃的行去掉附件内容；超过 keepMs 的已发出 / 丢弃的行删除（之后不能再引用回复那么旧的卡片、也不再原地更新它们）。
   * 返回去掉附件的行数和删除的行数。
   */
  pruneOutbox(now: number, keepMs: number): { stripped: number; deleted: number } {
    const stripped = Number(
      this.db
        .prepare(`UPDATE outbox SET extra = ${STRIP_ATTACHMENT} WHERE status IN ('sent', 'dropped') AND extra LIKE '%"attachment"%'
          AND (json_type(extra, '$.attachment.data') IS NOT NULL OR json_type(extra, '$.attachment.images') IS NOT NULL OR length(json_extract(extra, '$.attachment.text')) > 0)`)
        .run().changes,
    );
    const deleted = Number(this.db.prepare(`DELETE FROM outbox WHERE status IN ('sent', 'dropped') AND created_at < ?`).run(now - keepMs).changes);
    return { stripped, deleted };
  }

  /** 数据库文件里空闲页占的字节数（删除大量数据后可以 VACUUM 收回）。 */
  freeBytes(): number {
    const pages = (this.db.prepare('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count;
    const size = (this.db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size;
    return pages * size;
  }

  /** 收回空闲空间（会锁住数据库，数据量小时很快）。 */
  vacuum(): void {
    this.db.exec('VACUUM');
  }

  /** 渠道里的消息 ID → 发出它的那条通知（引用回复时查标题、正文和字段）。 */
  outgoingByRef(channel: string, ref: string): Pick<Outgoing, 'title' | 'body' | 'owner' | 'dedupeKey' | 'extra'> | undefined {
    const r = this.#st.get('SELECT title, body, owner, dedupe_key, extra FROM outbox WHERE channel = ? AND ref = ? ORDER BY created_at DESC LIMIT 1').get(channel, ref) as Row | undefined;
    if (r === undefined) return undefined;
    return { title: s(r['title']), body: s(r['body']), owner: s(r['owner']), dedupeKey: s(r['dedupe_key']), ...(typeof r['extra'] === 'string' ? { extra: JSON.parse(r['extra']) as NoticeExtra } : {}) };
  }
}
