// exec 角色的数据库与仓储（design.md §5.2）。只由 exec 进程打开。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../../kernel/common/ids.ts';
import { BatchWriter, Statements, migrate, openDatabase, transaction, type OpenedDatabase } from '../../../kernel/store/db.ts';
import type { AoEvent, NewEvent } from '../../../kernel/domain/event.ts';
import type { FailureClass, JobCategory, JobKind, JobRecord, JobState, RunSpec, Verdict, WatchSpec } from '../domain/job.ts';

export const EXEC_MIGRATIONS: readonly string[] = [
  `CREATE TABLE jobs(
     id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, category TEXT NOT NULL,
     spec TEXT NOT NULL, state TEXT NOT NULL, verdict TEXT, failure TEXT, failure_evidence TEXT,
     run_dir TEXT, handle TEXT, attempt INTEGER NOT NULL DEFAULT 1,
     owner TEXT NOT NULL, user TEXT NOT NULL, brief TEXT, matrix_id TEXT, cell TEXT,
     created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER,
     exit_code INTEGER, summary TEXT, stop_requested INTEGER NOT NULL DEFAULT 0,
     forgotten_at INTEGER);
   CREATE INDEX jobs_state ON jobs(state);
   CREATE TABLE job_sources(job_id TEXT NOT NULL, source TEXT NOT NULL, path TEXT NOT NULL,
     kind TEXT NOT NULL, cursor TEXT, PRIMARY KEY(job_id, source));
   CREATE TABLE job_metrics(job_id TEXT PRIMARY KEY, progress TEXT, metrics TEXT, phase TEXT,
     self_report TEXT, updated_at INTEGER);
   CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
     dedupe_key TEXT NOT NULL UNIQUE, type TEXT NOT NULL, severity TEXT NOT NULL,
     subject TEXT NOT NULL, payload TEXT NOT NULL, owner TEXT NOT NULL, user TEXT NOT NULL,
     created_at INTEGER NOT NULL);`,
];

interface JobRow {
  id: string;
  name: string;
  kind: string;
  category: string;
  spec: string;
  state: string;
  verdict: string | null;
  failure: string | null;
  failure_evidence: string | null;
  run_dir: string | null;
  handle: string | null;
  attempt: number;
  owner: string;
  user: string;
  brief: string | null;
  matrix_id: string | null;
  cell: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  exit_code: number | null;
  summary: string | null;
  stop_requested: number;
}

const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

function rowToJob(row: JobRow): JobRecord & { stopRequested: boolean } {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as JobKind,
    category: row.category as JobCategory,
    spec: JSON.parse(row.spec) as RunSpec | WatchSpec,
    state: row.state as JobState,
    verdict: opt(row.verdict) as Verdict | undefined,
    failure: opt(row.failure) as FailureClass | undefined,
    failureEvidence: opt(row.failure_evidence),
    runDir: opt(row.run_dir),
    handle: row.handle === null ? undefined : (JSON.parse(row.handle) as Record<string, string | number>),
    attempt: row.attempt,
    owner: row.owner,
    user: row.user,
    brief: opt(row.brief),
    matrix: row.matrix_id === null ? undefined : { id: row.matrix_id, cell: row.cell ?? '' },
    createdAt: row.created_at,
    startedAt: opt(row.started_at),
    endedAt: opt(row.ended_at),
    exitCode: opt(row.exit_code),
    summary: opt(row.summary),
    stopRequested: row.stop_requested === 1,
  };
}

export type StoredJob = ReturnType<typeof rowToJob>;

interface EventRow {
  seq: number;
  id: string;
  dedupe_key: string;
  type: string;
  severity: string;
  subject: string;
  payload: string;
  owner: string;
  user: string;
  created_at: number;
}

export interface JobPatch {
  state?: JobState;
  verdict?: Verdict;
  failure?: FailureClass;
  failureEvidence?: string;
  runDir?: string;
  handle?: Record<string, string | number>;
  startedAt?: number;
  endedAt?: number;
  exitCode?: number;
  summary?: string;
  stopRequested?: boolean;
}

const PATCH_COLUMNS: Record<keyof JobPatch, string> = {
  state: 'state',
  verdict: 'verdict',
  failure: 'failure',
  failureEvidence: 'failure_evidence',
  runDir: 'run_dir',
  handle: 'handle',
  startedAt: 'started_at',
  endedAt: 'ended_at',
  exitCode: 'exit_code',
  summary: 'summary',
  stopRequested: 'stop_requested',
};

export class ExecStore {
  readonly opened: OpenedDatabase;
  readonly db: DatabaseSync;
  readonly writer: BatchWriter;
  readonly #stmts: Statements;
  readonly origin: string;
  readonly #listeners = new Set<(event: AoEvent) => void>();

  constructor(path: string, origin: string) {
    this.opened = openDatabase(path);
    this.db = this.opened.db;
    migrate(this.db, EXEC_MIGRATIONS);
    this.writer = new BatchWriter(this.db);
    this.#stmts = new Statements(this.db);
    this.origin = origin;
  }

  close(): void {
    this.writer.close();
    this.db.close();
  }

  /** 新事件写入后通知订阅者（在事务提交之后调用）。 */
  onEvent(listener: (event: AoEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  insertJob(job: Omit<JobRecord, 'createdAt'> & { createdAt?: number }): void {
    this.#stmts
      .get(
        `INSERT INTO jobs(id, name, kind, category, spec, state, run_dir, handle, attempt, owner, user, brief, matrix_id, cell, created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        job.id,
        job.name,
        job.kind,
        job.category,
        JSON.stringify(job.spec),
        job.state,
        job.runDir ?? null,
        job.handle === undefined ? null : JSON.stringify(job.handle),
        job.attempt,
        job.owner,
        job.user,
        job.brief ?? null,
        job.matrix?.id ?? null,
        job.matrix?.cell ?? null,
        job.createdAt ?? Date.now(),
      );
  }

  patchJob(id: string, patch: JobPatch): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    for (const [key, value] of Object.entries(patch) as [keyof JobPatch, unknown][]) {
      if (value === undefined) continue;
      sets.push(`${PATCH_COLUMNS[key]} = ?`);
      if (key === 'handle') values.push(JSON.stringify(value));
      else if (key === 'stopRequested') values.push(value === true ? 1 : 0);
      else values.push(value as string | number);
    }
    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  getJob(id: string): StoredJob | undefined {
    const row = this.#stmts.get('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row === undefined ? undefined : rowToJob(row);
  }

  listJobs(filter: { active?: boolean; limit?: number } = {}): StoredJob[] {
    const where = filter.active === true ? "WHERE state IN ('admitting','running','exiting') AND forgotten_at IS NULL" : 'WHERE forgotten_at IS NULL';
    const rows = this.db.prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`).all(filter.limit ?? 200) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  forgetJob(id: string): void {
    this.#stmts.get('UPDATE jobs SET forgotten_at = ? WHERE id = ?').run(Date.now(), id);
  }

  setSource(jobId: string, source: string, path: string, kind: string): void {
    this.#stmts
      .get('INSERT INTO job_sources(job_id, source, path, kind) VALUES(?,?,?,?) ON CONFLICT(job_id, source) DO UPDATE SET path = excluded.path, kind = excluded.kind')
      .run(jobId, source, path, kind);
  }

  sources(jobId: string): { source: string; path: string; kind: string; cursor: string | null }[] {
    return this.#stmts.get('SELECT source, path, kind, cursor FROM job_sources WHERE job_id = ? ORDER BY rowid').all(jobId) as unknown as {
      source: string;
      path: string;
      kind: string;
      cursor: string | null;
    }[];
  }

  saveCursor(jobId: string, source: string, cursor: unknown): void {
    this.#stmts.get('UPDATE job_sources SET cursor = ? WHERE job_id = ? AND source = ?').run(JSON.stringify(cursor), jobId, source);
  }

  saveMetrics(jobId: string, data: { progress?: unknown; metrics?: unknown; phase?: string; selfReport?: unknown }): void {
    const current = this.metrics(jobId);
    const merged = {
      progress: data.progress ?? current?.progress,
      metrics: data.metrics ?? current?.metrics,
      phase: data.phase ?? current?.phase,
      selfReport: data.selfReport ?? current?.selfReport,
    };
    this.#stmts
      .get(
        `INSERT INTO job_metrics(job_id, progress, metrics, phase, self_report, updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(job_id) DO UPDATE SET progress = excluded.progress, metrics = excluded.metrics, phase = excluded.phase,
           self_report = excluded.self_report, updated_at = excluded.updated_at`,
      )
      .run(
        jobId,
        merged.progress === undefined ? null : JSON.stringify(merged.progress),
        merged.metrics === undefined ? null : JSON.stringify(merged.metrics),
        merged.phase ?? null,
        merged.selfReport === undefined ? null : JSON.stringify(merged.selfReport),
        Date.now(),
      );
  }

  metrics(jobId: string): { progress?: unknown; metrics?: unknown; phase?: string; selfReport?: unknown; updatedAt: number } | undefined {
    const row = this.#stmts.get('SELECT * FROM job_metrics WHERE job_id = ?').get(jobId) as
      | { progress: string | null; metrics: string | null; phase: string | null; self_report: string | null; updated_at: number }
      | undefined;
    if (row === undefined) return undefined;
    const out: { progress?: unknown; metrics?: unknown; phase?: string; selfReport?: unknown; updatedAt: number } = { updatedAt: row.updated_at };
    if (row.progress !== null) out.progress = JSON.parse(row.progress);
    if (row.metrics !== null) out.metrics = JSON.parse(row.metrics);
    if (row.phase !== null) out.phase = row.phase;
    if (row.self_report !== null) out.selfReport = JSON.parse(row.self_report);
    return out;
  }

  /**
   * 追加事件。dedupeKey 已存在时忽略并返回 undefined。
   * 调用方若需要与状态更新原子，应在同一个 transaction() 内调用，并在提交后调用 publish()。
   */
  appendEvent(event: NewEvent): AoEvent | undefined {
    const id = newId('e');
    const createdAt = event.createdAt ?? Date.now();
    const result = this.#stmts
      .get(
        `INSERT INTO events(id, dedupe_key, type, severity, subject, payload, owner, user, created_at)
         VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(id, event.dedupeKey, event.type, event.severity, JSON.stringify(event.subject), JSON.stringify(event.payload), event.owner, event.user, createdAt);
    if (result.changes === 0) return undefined;
    return { ...event, id, origin: this.origin, seq: Number(result.lastInsertRowid), createdAt };
  }

  publish(event: AoEvent | undefined): void {
    if (event === undefined) return;
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // 订阅者自己的错误不影响写入方
      }
    }
  }

  /** 在一个事务里更新作业并追加事件，提交后发布。 */
  commitJobEvent(jobId: string, patch: JobPatch, event: NewEvent | undefined): AoEvent | undefined {
    const appended = transaction(this.db, () => {
      this.patchJob(jobId, patch);
      return event === undefined ? undefined : this.appendEvent(event);
    });
    this.publish(appended);
    return appended;
  }

  eventsSince(seq: number, limit = 500): AoEvent[] {
    const rows = this.#stmts.get('SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?').all(seq, limit) as unknown as EventRow[];
    return rows.map((r) => ({
      seq: r.seq,
      id: r.id,
      origin: this.origin,
      dedupeKey: r.dedupe_key,
      type: r.type,
      severity: r.severity as AoEvent['severity'],
      subject: JSON.parse(r.subject) as AoEvent['subject'],
      payload: JSON.parse(r.payload) as Record<string, unknown>,
      owner: r.owner,
      user: r.user,
      createdAt: r.created_at,
    }));
  }
}
