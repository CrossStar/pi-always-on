// SQLite 打开方式、文件系统检测、迁移与批量提交（design.md §5.1）。
// 每个角色只由自己的进程打开自己的数据库；这里不做跨进程协调，单写者由 lock.ts 保证。

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { mkdirSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';

export type FsKind = 'local' | 'network';

/** statfs f_type 魔数 → 网络或并行文件系统。BeeGFS 在 `stat -f` 中显示为 fhgfs。 */
const NETWORK_FS_MAGIC: ReadonlyMap<number, string> = new Map([
  [0x19830326, 'beegfs'],
  [0x6969, 'nfs'],
  [0x517b, 'smb'],
  [0xff534d42, 'cifs'],
  [0xfe534d42, 'smb2'],
  [0x0bd00bd0, 'lustre'],
  [0x47504653, 'gpfs'],
  [0x00c36400, 'ceph'],
  [0x65735546, 'fuse'],
  [0x01021997, 'v9fs'],
  [0x5346414f, 'afs'],
  [0x7461636f, 'ocfs2'],
  [0x01161970, 'gfs2'],
  [0x13661366, 'orangefs'],
]);

export interface FsInfo {
  kind: FsKind;
  /** 识别出的文件系统名；未知时为 hex 魔数。 */
  name: string;
}

/** 检测目录所在文件系统。Windows 上 UNC 路径按网络处理。 */
export function detectFs(dir: string): FsInfo {
  if (process.platform === 'win32') {
    return dir.startsWith('\\\\') ? { kind: 'network', name: 'unc' } : { kind: 'local', name: 'ntfs' };
  }
  try {
    const type = statfsSync(dir).type >>> 0;
    const name = NETWORK_FS_MAGIC.get(type);
    if (name !== undefined) return { kind: 'network', name };
    return { kind: 'local', name: `0x${type.toString(16)}` };
  } catch {
    return { kind: 'local', name: 'unknown' };
  }
}

export interface OpenedDatabase {
  db: DatabaseSync;
  fs: FsInfo;
  journalMode: string;
}

export interface OpenOptions {
  /** 强制文件系统判定（用于诊断），默认自动检测。 */
  forceFs?: FsKind;
}

/** 打开数据库并按文件系统设置 PRAGMA。 */
export function openDatabase(path: string, options: OpenOptions = {}): OpenedDatabase {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const detected = detectFs(dir);
  const fs: FsInfo = options.forceFs !== undefined ? { kind: options.forceFs, name: detected.name } : detected;
  const db = new DatabaseSync(path, { timeout: 5_000 });
  if (fs.kind === 'network') {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;');
  } else {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
  }
  db.exec('PRAGMA foreign_keys=ON;');
  const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string } | undefined;
  return { db, fs, journalMode: row?.journal_mode ?? 'unknown' };
}

/** 一个迁移就是一段 SQL；下标 + 1 即 schema 版本号。 */
export function migrate(db: DatabaseSync, migrations: readonly string[]): number {
  db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)');
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  let version = row === undefined ? 0 : Number(row.value);
  for (let i = version; i < migrations.length; i += 1) {
    transaction(db, () => {
      db.exec(migrations[i] ?? '');
      db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(i + 1));
    });
    version = i + 1;
  }
  return version;
}

/** 同步立即事务。回调抛错则回滚。 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 事务可能已被 SQLite 自动回滚
    }
    throw error;
  }
}

interface Pending {
  run: () => unknown;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

/**
 * 批量提交：同一 tick 内排队的写入合并到一个事务（group commit）。
 * BeeGFS 上单事务约 16–28ms，逐条提交会成为瓶颈。
 * 单个写入抛错时，只让那一个写入失败，其余写入仍在同一事务中提交。
 */
export class BatchWriter {
  readonly #db: DatabaseSync;
  readonly #tickMs: number;
  #queue: Pending[] = [];
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(db: DatabaseSync, tickMs = 200) {
    this.#db = db;
    this.#tickMs = tickMs;
  }

  /** 排队一个写入，在下一个 tick 的事务中执行。 */
  enqueue<T>(run: () => T): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('BatchWriter is closed'));
    return new Promise<T>((resolve, reject) => {
      this.#queue.push({ run, resolve: resolve as (value: unknown) => void, reject });
      this.#timer ??= setTimeout(() => this.flush(), this.#tickMs);
    });
  }

  /** 立即提交所有排队的写入。 */
  flush(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    const batch = this.#queue;
    this.#queue = [];
    if (batch.length === 0) return;
    const outcomes: { ok: boolean; value: unknown }[] = [];
    try {
      transaction(this.#db, () => {
        for (const item of batch) {
          this.#db.exec('SAVEPOINT item');
          try {
            outcomes.push({ ok: true, value: item.run() });
            this.#db.exec('RELEASE item');
          } catch (error) {
            this.#db.exec('ROLLBACK TO item');
            this.#db.exec('RELEASE item');
            outcomes.push({ ok: false, value: error });
          }
        }
      });
    } catch (error) {
      for (const item of batch) item.reject(error);
      return;
    }
    batch.forEach((item, i) => {
      const outcome = outcomes[i];
      if (outcome === undefined) item.reject(new Error('missing outcome'));
      else if (outcome.ok) item.resolve(outcome.value);
      else item.reject(outcome.value);
    });
  }

  close(): void {
    this.flush();
    this.#closed = true;
  }
}

/** 预编译语句缓存，避免重复 prepare。 */
export class Statements {
  readonly #db: DatabaseSync;
  readonly #cache = new Map<string, StatementSync>();

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get(sql: string): StatementSync {
    let stmt = this.#cache.get(sql);
    if (stmt === undefined) {
      stmt = this.#db.prepare(sql);
      this.#cache.set(sql, stmt);
    }
    return stmt;
  }
}
