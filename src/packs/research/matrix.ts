// 矩阵与阶段（design.md §9.1、§9.3、§9.5）：在 hub 上逐格提交、排队补位、阶段依赖推进。
// 表存放在 hub 数据库中，以 research_ 为前缀。确定性逻辑，不需要 LLM。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../../kernel/common/ids.ts';
import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import type { PackContext } from '../../kernel/hub/interfaces.ts';
import type { JobCategory, RunSpec } from './domain/job.ts';
import { isFormalMatrixCommand, matrixNameFromCommand } from './exec/projects.ts';

export interface CellDef {
  key: string;
  /** 覆盖基础命令；省略时用基础命令，并注入环境变量 AO_CELL。 */
  command?: string[] | string;
  env?: Record<string, string>;
}

export interface MatrixDef {
  name: string;
  exec: string;
  owner: string;
  user: string;
  brief?: string | undefined;
  category: JobCategory;
  base: RunSpec;
  cells: CellDef[];
  concurrency: number;
  stage?: string | undefined;
}

export interface StageDef {
  name: string;
  after?: string[];
  exec?: string;
  category?: JobCategory;
  spec: RunSpec;
  cells?: CellDef[];
  concurrency?: number;
  /** 前一阶段部分失败时仍继续（只对完成的格子有意义的场合）。 */
  partialOk?: boolean;
  /** external：整个 matrix.py 作为一个作业提交，格子来自 manifest（design.md §9.2）。 */
  mode?: MatrixMode;
}

export type MatrixMode = 'ao' | 'external';

type CellState = 'pending' | 'running' | 'completed' | 'failed' | 'lost' | 'killed';

export interface CellRow {
  matrixId: string;
  key: string;
  ord: number;
  def: CellDef;
  state: CellState;
  jobId: string | undefined;
  attempts: number;
  /** 从 checkpoint 续跑时的来源作业（D26）；报告与结果表中标出。 */
  resumedFrom: string | undefined;
}

export interface MatrixRow {
  id: string;
  name: string;
  exec: string;
  owner: string;
  user: string;
  brief: string | undefined;
  category: JobCategory;
  base: RunSpec;
  concurrency: number;
  status: 'active' | 'paused' | 'done';
  pausedReason: string | undefined;
  stage: string | undefined;
  createdAt: number;
  mode: MatrixMode;
  /** external 模式：当前的 matrix.py 作业。 */
  extJob: string | undefined;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS research_matrices(id TEXT PRIMARY KEY, name TEXT NOT NULL, exec TEXT NOT NULL, owner TEXT NOT NULL,
  user TEXT NOT NULL, brief TEXT, category TEXT NOT NULL, base TEXT NOT NULL, concurrency INTEGER NOT NULL,
  status TEXT NOT NULL, paused_reason TEXT, stage TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS research_cells(matrix_id TEXT NOT NULL, key TEXT NOT NULL, ord INTEGER NOT NULL, def TEXT NOT NULL,
  state TEXT NOT NULL, job_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  PRIMARY KEY(matrix_id, key));
CREATE INDEX IF NOT EXISTS research_cells_job ON research_cells(job_id);
CREATE TABLE IF NOT EXISTS research_stages(brief TEXT NOT NULL, name TEXT NOT NULL, def TEXT NOT NULL, state TEXT NOT NULL,
  matrix_id TEXT, owner TEXT NOT NULL, user TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(brief, name));
`;

type Row = Record<string, string | number | null>;

function toMatrix(r: Row): MatrixRow {
  return {
    id: String(r['id']),
    name: String(r['name']),
    exec: String(r['exec']),
    owner: String(r['owner']),
    user: String(r['user']),
    brief: r['brief'] === null ? undefined : String(r['brief']),
    category: String(r['category']) as JobCategory,
    base: JSON.parse(String(r['base'])) as RunSpec,
    concurrency: Number(r['concurrency']),
    status: String(r['status']) as MatrixRow['status'],
    pausedReason: r['paused_reason'] === null ? undefined : String(r['paused_reason']),
    stage: r['stage'] === null ? undefined : String(r['stage']),
    createdAt: Number(r['created_at']),
    mode: r['mode'] === 'external' ? 'external' : 'ao',
    extJob: r['ext_job'] === null || r['ext_job'] === undefined ? undefined : String(r['ext_job']),
  };
}

function toCell(r: Row): CellRow {
  return {
    matrixId: String(r['matrix_id']),
    key: String(r['key']),
    ord: Number(r['ord']),
    def: JSON.parse(String(r['def'])) as CellDef,
    state: String(r['state']) as CellState,
    jobId: r['job_id'] === null ? undefined : String(r['job_id']),
    attempts: Number(r['attempts']),
    resumedFrom: r['resumed_from'] === null || r['resumed_from'] === undefined ? undefined : String(r['resumed_from']),
  };
}

/** 旧库补列（列不存在时才 ALTER）。 */
function addColumn(db: DatabaseSync, table: string, column: string, decl: string): void {
  const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/** manifest 中的格子状态 → 格子状态。 */
function manifestCellState(status: string): CellState {
  switch (status) {
    case 'complete':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'running':
      return 'running';
    default:
      return 'pending';
  }
}

export class MatrixScheduler {
  #db: DatabaseSync | undefined;
  /** 逐格提交前对 spec 的处理（例如展开监控规则）。 */
  prepareSpec: (spec: RunSpec, brief: string | undefined) => RunSpec = (spec) => spec;
  /** 每个 exec 的容量缓存（避免每 tick 都 squeue）。 */
  readonly #capacity = new Map<string, { at: number; active: number | undefined; cap: number | undefined }>();

  init(ctx: PackContext): void {
    this.#db = ctx.store.db;
    this.#db.exec(MIGRATION);
    addColumn(this.#db, 'research_matrices', 'mode', "TEXT NOT NULL DEFAULT 'ao'");
    addColumn(this.#db, 'research_matrices', 'ext_job', 'TEXT');
    addColumn(this.#db, 'research_cells', 'resumed_from', 'TEXT');
  }

  get db(): DatabaseSync {
    if (this.#db === undefined) throw new Error('matrix scheduler not initialised');
    return this.#db;
  }

  create(def: MatrixDef): MatrixRow {
    if (def.cells.length === 0) throw new Error('a matrix needs at least one cell');
    const keys = new Set<string>();
    for (const c of def.cells) {
      if (typeof c.key !== 'string' || c.key.length === 0) throw new Error('every cell needs a key');
      if (keys.has(c.key)) throw new Error(`duplicate cell key ${c.key}`);
      keys.add(c.key);
    }
    const id = newId('m');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO research_matrices(id, name, exec, owner, user, brief, category, base, concurrency, status, stage, created_at, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?, 'active', ?, ?, ?)`,
      )
      .run(id, def.name, def.exec, def.owner, def.user, def.brief ?? null, def.category, JSON.stringify(def.base), Math.max(1, def.concurrency), def.stage ?? null, now, now);
    def.cells.forEach((c, i) => {
      this.db.prepare("INSERT INTO research_cells(matrix_id, key, ord, def, state, updated_at) VALUES(?,?,?,?, 'pending', ?)").run(id, c.key, i, JSON.stringify(c), now);
    });
    return this.matrix(id)!;
  }

  matrix(id: string): MatrixRow | undefined {
    const r = this.db.prepare('SELECT * FROM research_matrices WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toMatrix(r);
  }

  matrices(status?: MatrixRow['status']): MatrixRow[] {
    const rows = status === undefined ? this.db.prepare('SELECT * FROM research_matrices ORDER BY created_at DESC').all() : this.db.prepare('SELECT * FROM research_matrices WHERE status = ? ORDER BY created_at').all(status);
    return (rows as Row[]).map(toMatrix);
  }

  cells(matrixId: string): CellRow[] {
    return (this.db.prepare('SELECT * FROM research_cells WHERE matrix_id = ? ORDER BY ord').all(matrixId) as Row[]).map(toCell);
  }

  counts(matrixId: string): Record<CellState | 'total', number> {
    const out: Record<CellState | 'total', number> = { pending: 0, running: 0, completed: 0, failed: 0, lost: 0, killed: 0, total: 0 };
    for (const c of this.cells(matrixId)) {
      out[c.state] += 1;
      out.total += 1;
    }
    return out;
  }

  setStatus(id: string, status: MatrixRow['status'], reason?: string): void {
    this.db.prepare('UPDATE research_matrices SET status = ?, paused_reason = ?, updated_at = ? WHERE id = ?').run(status, reason ?? null, Date.now(), id);
  }

  /** 重跑或续跑提交了新作业时，把格子指向新作业。 */
  /** 作业所在的矩阵（格子的当前作业，或 external 矩阵的 matrix.py 作业）。 */
  matrixOfJob(jobId: string): MatrixRow | undefined {
    const r = this.db.prepare('SELECT matrix_id FROM research_cells WHERE job_id = ? LIMIT 1').get(jobId) as { matrix_id: string } | undefined;
    return r === undefined ? this.externalByJob(jobId) : this.matrix(r.matrix_id);
  }

  rebindCell(matrixId: string, key: string, jobId: string): void {
    this.db.prepare("UPDATE research_cells SET job_id = ?, state = 'running', attempts = attempts + 1, updated_at = ? WHERE matrix_id = ? AND key = ?").run(jobId, Date.now(), matrixId, key);
    // 重跑被批准时矩阵可能已判为结束：重新激活
    this.db.prepare("UPDATE research_matrices SET status = 'active', updated_at = ? WHERE id = ? AND status = 'done'").run(Date.now(), matrixId);
  }

  /** 续跑（D26）或从头重跑后记录格子的来源；undefined 表示从头跑，清除标记。 */
  markResumed(matrixId: string, key: string, fromJob: string | undefined): void {
    this.db.prepare('UPDATE research_cells SET resumed_from = ?, updated_at = ? WHERE matrix_id = ? AND key = ?').run(fromJob ?? null, Date.now(), matrixId, key);
  }

  // -------------------------------------------------------------------------
  // external 模式（design.md §9.2）：整个 matrix.py 是一个作业，格子来自 exec 转发的 manifest 快照

  readonly #submitting = new Set<string>();

  /** 登记 external 矩阵；命令省略时用 `uv run python tools/matrix.py <名称> --jobs <concurrency>`。作业由 submitExternal / tick 提交。 */
  createExternal(def: Omit<MatrixDef, 'cells'> & { cells?: CellDef[] }): MatrixRow {
    const given = def.base.command;
    const hasCommand = typeof given === 'string' ? given.trim().length > 0 : Array.isArray(given) && given.length > 0;
    const command = hasCommand ? given : ['uv', 'run', 'python', 'tools/matrix.py', def.name, '--jobs', String(Math.max(1, def.concurrency))];
    if (!isFormalMatrixCommand(command)) throw new Error('an external matrix runs a formal `tools/matrix.py <name>` command (no --smoke / --dry-run)');
    const name = matrixNameFromCommand(command) ?? def.name;
    const id = newId('m');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO research_matrices(id, name, exec, owner, user, brief, category, base, concurrency, status, stage, created_at, updated_at, mode)
         VALUES(?,?,?,?,?,?, 'formal', ?, ?, 'active', ?, ?, ?, 'external')`,
      )
      .run(id, name, def.exec, def.owner, def.user, def.brief ?? null, JSON.stringify({ ...def.base, command }), Math.max(1, def.concurrency), def.stage ?? null, now, now);
    return this.matrix(id)!;
  }

  externalByJob(jobId: string | undefined): MatrixRow | undefined {
    if (jobId === undefined) return undefined;
    const r = this.db.prepare("SELECT * FROM research_matrices WHERE mode = 'external' AND ext_job = ?").get(jobId) as Row | undefined;
    return r === undefined ? undefined : toMatrix(r);
  }

  /** external 矩阵换到新的 matrix.py 作业（首次提交或补跑），并重新激活。 */
  setExtJob(matrixId: string, jobId: string): void {
    this.db.prepare("UPDATE research_matrices SET ext_job = ?, status = 'active', paused_reason = NULL, updated_at = ? WHERE id = ?").run(jobId, Date.now(), matrixId);
  }

  /** 提交 external 矩阵的 matrix.py 作业（formal：exec 的 gate 生效）。throwOnError 时把错误交给调用方。 */
  async submitExternal(ctx: PackContext, m: MatrixRow, throwOnError = false): Promise<{ id: string } | undefined> {
    if (this.#submitting.has(m.id)) return undefined;
    this.#submitting.add(m.id);
    try {
      const request: Record<string, unknown> = {
        name: `${m.name} (matrix.py)`,
        category: 'formal',
        spec: this.prepareSpec(m.base, m.brief),
        owner: m.owner,
        user: m.user,
        matrix: { id: m.id, cell: '*' },
        attempt: 1,
      };
      if (m.brief !== undefined) request['brief'] = m.brief;
      const job = await ctx.call<{ id: string }>(m.exec, 'exec.submit', request);
      ctx.store.indexJob(job.id, m.exec);
      this.setExtJob(m.id, job.id);
      return job;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if ((error as { code?: number }).code === -32009 && !throwOnError) return undefined; // 作业上限：下一 tick 再试
      this.setStatus(m.id, 'paused', msg);
      ctx.emit({
        type: EventTypes.matrixProgress,
        severity: 'error',
        dedupeKey: `matrix:${m.id}:paused:${Date.now()}`,
        subject: { matrix: m.id, ...(m.brief === undefined ? {} : { brief: m.brief }) },
        payload: { name: m.name, mode: 'external', status: 'paused', reason: msg },
        owner: m.owner,
        user: m.user,
      });
      if (throwOnError) throw error;
      return undefined;
    } finally {
      this.#submitting.delete(m.id);
    }
  }

  /** exec 转发的 manifest 快照 → 格子。返回是否属于某个 external 矩阵。 */
  mirrorExternal(event: AoEvent): boolean {
    const id = event.subject.matrix;
    if (id === undefined) return false;
    const m = this.matrix(id);
    if (m?.mode !== 'external') return false;
    if (m.extJob !== undefined && event.subject.job !== m.extJob) return true; // 旧作业迟到的快照
    const cells = event.payload['cells'];
    if (!Array.isArray(cells)) return true;
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO research_cells(matrix_id, key, ord, def, state, job_id, attempts, updated_at) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(matrix_id, key) DO UPDATE SET state = excluded.state, job_id = excluded.job_id, attempts = excluded.attempts, updated_at = excluded.updated_at`,
    );
    (cells as { key?: unknown; status?: unknown; attempt?: unknown }[]).forEach((c, i) => {
      const key = String(c.key ?? i);
      const ord = /^\d+$/.test(key) ? Number(key) : i;
      stmt.run(m.id, key, ord, JSON.stringify({ key }), manifestCellState(String(c.status ?? 'pending')), event.subject.job ?? null, Number(c.attempt ?? 1), now);
    });
    return true;
  }

  /** matrix.py 作业结束 → 未到终态的格子按作业结果收尾，矩阵结束并发 matrix.done。 */
  #externalTerminal(m: MatrixRow, event: AoEvent, ctx: PackContext): MatrixRow | undefined {
    const state = String(event.payload['state'] ?? 'failed');
    const leftover: CellState = state === 'killed' ? 'killed' : state === 'lost' ? 'lost' : 'failed';
    const now = Date.now();
    if (this.cells(m.id).length === 0) {
      // 没有读到 manifest（例如 matrix.py 在写 manifest 前就拒绝了）：用一个占位格子记录结果，避免空矩阵被当成全部完成
      this.db
        .prepare('INSERT INTO research_cells(matrix_id, key, ord, def, state, job_id, attempts, updated_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(m.id, 'matrix.py', 0, JSON.stringify({ key: 'matrix.py' }), state === 'completed' ? 'completed' : leftover, event.subject.job ?? null, Number(event.payload['attempt'] ?? 1), now);
    } else {
      this.db.prepare("UPDATE research_cells SET state = ?, updated_at = ? WHERE matrix_id = ? AND state IN ('pending','running')").run(leftover, now, m.id);
    }
    const counts = this.counts(m.id);
    const failed = counts.failed + counts.lost + counts.killed;
    const subject: AoEvent['subject'] = { matrix: m.id };
    if (m.brief !== undefined) subject.brief = m.brief;
    this.setStatus(m.id, 'done');
    ctx.emit({
      type: EventTypes.matrixDone,
      severity: failed > 0 ? 'warn' : 'info',
      dedupeKey: `matrix:${m.id}:done:${event.subject.job ?? ''}:${counts.completed}:${failed}`,
      subject,
      payload: { name: m.name, mode: 'external', job: event.subject.job, jobState: state, ...counts, stage: m.stage },
      owner: m.owner,
      user: m.user,
    });
    return m;
  }

  async #capacityOf(ctx: PackContext, exec: string, now: number): Promise<{ active: number | undefined; cap: number | undefined }> {
    const cached = this.#capacity.get(exec);
    if (cached !== undefined && now - cached.at < 30_000) return cached;
    try {
      const r = await ctx.call<{ active?: number; cap?: number }>(exec, 'exec.capacity', {});
      const entry = { at: now, active: r.active, cap: r.cap };
      this.#capacity.set(exec, entry);
      return entry;
    } catch {
      return { active: undefined, cap: undefined };
    }
  }

  /** 排队补位：每个活动矩阵在并发上限与调度器作业上限内提交下一批格子。 */
  async tick(ctx: PackContext, now: number): Promise<void> {
    for (const m of this.matrices('active')) {
      if (m.mode === 'external') {
        // external：只提交一次 matrix.py，补位由它自己负责
        if (m.extJob === undefined) await this.submitExternal(ctx, m);
        continue;
      }
      const cells = this.cells(m.id);
      const running = cells.filter((c) => c.state === 'running').length;
      let free = m.concurrency - running;
      if (free <= 0) continue;
      const usesSchedulerJob = m.base.launcher === 'sbatch';
      if (usesSchedulerJob) {
        const cap = await this.#capacityOf(ctx, m.exec, now);
        if (cap.cap !== undefined && cap.active !== undefined) free = Math.min(free, cap.cap - cap.active);
        if (free <= 0) continue;
      }
      for (const cell of cells.filter((c) => c.state === 'pending').slice(0, free)) {
        const ok = await this.#submitCell(ctx, m, cell);
        if (!ok) break;
        if (usesSchedulerJob) {
          const cap = this.#capacity.get(m.exec);
          if (cap?.active !== undefined) cap.active += 1;
        }
      }
    }
  }

  async #submitCell(ctx: PackContext, m: MatrixRow, cell: CellRow): Promise<boolean> {
    let spec: RunSpec = { ...m.base, env: { ...(m.base.env ?? {}), ...(cell.def.env ?? {}), AO_CELL: cell.key, AO_MATRIX: m.name } };
    if (cell.def.command !== undefined) spec.command = cell.def.command;
    spec = this.prepareSpec(spec, m.brief);
    const request: Record<string, unknown> = {
      name: `${m.name}[${cell.key}]`,
      category: m.category,
      spec,
      owner: m.owner,
      user: m.user,
      matrix: { id: m.id, cell: cell.key },
      attempt: cell.attempts + 1,
    };
    if (m.brief !== undefined) request['brief'] = m.brief;
    try {
      const job = await ctx.call<{ id: string }>(m.exec, 'exec.submit', request);
      ctx.store.indexJob(job.id, m.exec);
      this.rebindCell(m.id, cell.key, job.id);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: number }).code;
      if (code === -32009) return false; // 作业上限：下一 tick 再试
      // gate 失败或其他错误：暂停矩阵并告诉你（不自动重试）
      this.setStatus(m.id, 'paused', msg);
      ctx.emit({
        type: EventTypes.matrixProgress,
        severity: 'error',
        dedupeKey: `matrix:${m.id}:paused:${Date.now()}`,
        subject: { matrix: m.id, ...(m.brief === undefined ? {} : { brief: m.brief }) },
        payload: { name: m.name, status: 'paused', reason: msg },
        owner: m.owner,
        user: m.user,
      });
      return false;
    }
  }

  /** 作业终态 → 更新格子；全部结束 → matrix.done。返回结束的矩阵（若有）。 */
  onTerminal(event: AoEvent, ctx: PackContext): MatrixRow | undefined {
    const jobId = event.subject.job;
    if (jobId === undefined) return undefined;
    const ext = this.externalByJob(jobId);
    if (ext !== undefined) return this.#externalTerminal(ext, event, ctx);
    const r = this.db.prepare('SELECT * FROM research_cells WHERE job_id = ?').get(jobId) as Row | undefined;
    if (r === undefined) return undefined;
    const cell = toCell(r);
    const state = String(event.payload['state'] ?? 'failed') as CellState;
    this.db.prepare('UPDATE research_cells SET state = ?, updated_at = ? WHERE matrix_id = ? AND key = ?').run(state, Date.now(), cell.matrixId, cell.key);
    const m = this.matrix(cell.matrixId);
    if (m === undefined) return undefined;
    const counts = this.counts(m.id);
    const subject: AoEvent['subject'] = { matrix: m.id };
    if (m.brief !== undefined) subject.brief = m.brief;
    const done = counts.pending + counts.running === 0;
    ctx.emit({
      type: EventTypes.matrixProgress,
      severity: 'info',
      dedupeKey: `matrix:${m.id}:progress:${counts.completed}:${counts.failed + counts.lost + counts.killed}:${counts.running}`,
      subject,
      payload: { name: m.name, ...counts },
      owner: m.owner,
      user: m.user,
    });
    if (!done) return undefined;
    const failed = counts.failed + counts.lost + counts.killed;
    this.setStatus(m.id, 'done');
    ctx.emit({
      type: EventTypes.matrixDone,
      severity: failed > 0 ? 'warn' : 'info',
      dedupeKey: `matrix:${m.id}:done:${counts.completed}:${failed}`,
      subject,
      payload: { name: m.name, ...counts, stage: m.stage },
      owner: m.owner,
      user: m.user,
    });
    return m;
  }

  // -------------------------------------------------------------------------
  // 阶段（design.md §9.5）

  startPipeline(brief: string, stages: StageDef[], owner: string, user: string): void {
    const names = new Set(stages.map((s) => s.name));
    for (const s of stages) {
      for (const dep of s.after ?? []) if (!names.has(dep)) throw new Error(`stage ${s.name} depends on unknown stage ${dep}`);
    }
    const now = Date.now();
    for (const s of stages) {
      this.db
        .prepare("INSERT INTO research_stages(brief, name, def, state, owner, user, updated_at) VALUES(?,?,?, 'waiting', ?, ?, ?) ON CONFLICT(brief, name) DO NOTHING")
        .run(brief, s.name, JSON.stringify(s), owner, user, now);
    }
  }

  stages(brief: string): { name: string; def: StageDef; state: string; matrixId: string | undefined }[] {
    return (this.db.prepare('SELECT * FROM research_stages WHERE brief = ? ORDER BY rowid').all(brief) as Row[]).map((r) => ({
      name: String(r['name']),
      def: JSON.parse(String(r['def'])) as StageDef,
      state: String(r['state']),
      matrixId: r['matrix_id'] === null ? undefined : String(r['matrix_id']),
    }));
  }

  /** 推进：依赖全部完成（或允许部分失败）的等待阶段建矩阵开跑；矩阵结束的阶段标记完成。 */
  advance(ctx: PackContext): void {
    const briefs = (this.db.prepare("SELECT DISTINCT brief FROM research_stages WHERE state IN ('waiting','running')").all() as { brief: string }[]).map((r) => r.brief);
    for (const brief of briefs) {
      const all = this.stages(brief);
      const meta = this.db.prepare('SELECT owner, user FROM research_stages WHERE brief = ? LIMIT 1').get(brief) as { owner: string; user: string };
      // 运行中的阶段：矩阵结束则判定
      for (const s of all.filter((x) => x.state === 'running' && x.matrixId !== undefined)) {
        const m = this.matrix(s.matrixId!);
        if (m?.status !== 'done') continue;
        const c = this.counts(m.id);
        const ok = c.completed === c.total;
        const state = ok ? 'done' : c.completed > 0 && s.def.partialOk === true ? 'partial' : 'failed';
        this.db.prepare('UPDATE research_stages SET state = ?, updated_at = ? WHERE brief = ? AND name = ?').run(state, Date.now(), brief, s.name);
        s.state = state;
        if (state === 'failed') {
          ctx.emit({
            type: EventTypes.matrixDone,
            severity: 'error',
            dedupeKey: `stage:${brief}:${s.name}:failed`,
            subject: { brief, matrix: m.id },
            payload: { name: `阶段 ${s.name}`, stage: s.name, status: 'failed', msg: `阶段 ${s.name} 有失败的格子；后续阶段暂不启动，等你决定`, ...c },
            owner: meta.owner,
            user: meta.user,
          });
        }
      }
      const finished = new Map(all.map((s) => [s.name, s.state]));
      for (const s of all.filter((x) => x.state === 'waiting')) {
        const ready = (s.def.after ?? []).every((d) => finished.get(d) === 'done' || (finished.get(d) === 'partial'));
        if (!ready) continue;
        const def: MatrixDef = {
          name: s.name,
          exec: s.def.exec ?? ctx.defaultExec,
          owner: meta.owner,
          user: meta.user,
          brief,
          category: s.def.category ?? 'formal',
          base: s.def.spec,
          cells: s.def.cells ?? [{ key: 'main' }],
          concurrency: s.def.concurrency ?? s.def.cells?.length ?? 1,
          stage: s.name,
        };
        const m = s.def.mode === 'external' ? this.createExternal(def) : this.create(def);
        this.db.prepare("UPDATE research_stages SET state = 'running', matrix_id = ?, updated_at = ? WHERE brief = ? AND name = ?").run(m.id, Date.now(), brief, s.name);
        ctx.log(`[research] stage ${s.name} of ${brief} started as matrix ${m.id}`);
      }
    }
  }
}
