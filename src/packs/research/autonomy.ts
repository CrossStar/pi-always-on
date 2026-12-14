// 自主模式 L0–L3（design.md §13.3、D28、D29、research-needs.md §10）。
// 自主权是一份有范围的授权：等级、时间窗口、预算、预先批准的队列、探索范围。
// 只能在 pi 中确认；飞书只能一键复用已确认的配置（D33）。窗口结束自动回到 L0。
// 规则全部确定性；不因等级放宽底线（作业数上限、不碰非自主创建的作业、不取消分配、正式实验必须过 gate）。

import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import type { PackContext } from '../../kernel/hub/interfaces.ts';
import type { JobCategory, RunSpec } from './domain/job.ts';
import type { MatrixScheduler } from './matrix.ts';

export type Level = 'L0' | 'L1' | 'L2' | 'L3';

export type QueueItem =
  | { matrix: string }
  | { brief: string }
  | { name: string; spec: RunSpec; category?: JobCategory; exec?: string; brief?: string };

export interface EngineParamRule {
  /** 不影响结果的参数名，例如 micro_batch_size（Hydra 风格 key=value 追加到命令）。 */
  key: string;
  initial: number;
  min?: number;
  /** 需要同时调整以保持等式的参数，例如 grad_accum（等效 batch 不变）。 */
  pair?: string;
  pairInitial?: number;
}

export interface ExploreSpace {
  exec?: string;
  project: string;
  base: RunSpec;
  space: Record<string, (string | number)[]>;
  maxRuns: number;
  stopOwnIfDiverged?: boolean;
  brief?: string;
}

export interface AutonomyProfile {
  level: Level;
  /** "HH:MM-HH:MM"，本地时间，可跨午夜。 */
  window: string;
  budget: { gpuHours: number; maxConcurrent?: number };
  queue?: QueueItem[];
  engineParams?: EngineParamRule[];
  explore?: ExploreSpace;
  wakeMeIf?: string[];
  /** 授权归属（任务或会话）；通知与事件发给它。 */
  owner?: string;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS research_autonomy_profiles(hash TEXT PRIMARY KEY, profile TEXT NOT NULL, owner TEXT NOT NULL,
  user TEXT NOT NULL, confirmed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS research_autonomy_state(id INTEGER PRIMARY KEY CHECK(id = 1), hash TEXT, armed INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 0, window_start INTEGER, window_end INTEGER, gpu_hours REAL NOT NULL DEFAULT 0,
  queue_pos INTEGER NOT NULL DEFAULT 0, explore_done TEXT NOT NULL DEFAULT '[]', jobs TEXT NOT NULL DEFAULT '{}',
  reminded_for INTEGER, budget_noticed INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS research_autonomy_log(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, action TEXT NOT NULL,
  detail TEXT NOT NULL, gpu_hours REAL NOT NULL DEFAULT 0);
`;

const LEVELS: Level[] = ['L0', 'L1', 'L2', 'L3'];
export const levelAtLeast = (l: Level, min: Level): boolean => LEVELS.indexOf(l) >= LEVELS.indexOf(min);

/** 项目路径在执行节点上解释，执行节点未必与 hub 同一平台：POSIX 与 Windows 绝对路径都接受。 */
const isAbsolutePath = (p: string): boolean => posix.isAbsolute(p) || win32.isAbsolute(p);

/** 校验配置；返回错误列表。 */
export function validateProfile(p: AutonomyProfile): string[] {
  const errors: string[] = [];
  if (!LEVELS.includes(p.level) || p.level === 'L0') errors.push('level must be L1, L2 or L3');
  if (!/^\d{1,2}:\d{2}-\d{1,2}:\d{2}$/.test(p.window ?? '')) errors.push('window must look like 23:00-08:30');
  if (!(p.budget?.gpuHours > 0)) errors.push('budget.gpuHours must be > 0');
  if (p.level === 'L3' && p.explore === undefined) errors.push('L3 needs an explore space');
  if (p.explore !== undefined) {
    if (!isAbsolutePath(p.explore.project)) errors.push('explore.project must be absolute');
    if (Object.keys(p.explore.space ?? {}).length === 0) errors.push('explore.space is empty');
    if (!(p.explore.maxRuns > 0)) errors.push('explore.maxRuns must be > 0');
  }
  for (const r of p.engineParams ?? []) if (!(r.initial > 0)) errors.push(`engineParams ${r.key}: initial must be > 0`);
  return errors;
}

export function profileHash(p: AutonomyProfile): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  return createHash('sha256').update(JSON.stringify(canon(p))).digest('hex').slice(0, 16);
}

/** 计算下一个（或当前）窗口的起止时间（本地时区）。 */
export function windowAround(window: string, now: number): { start: number; end: number } {
  const [a = '0:0', b = '0:0'] = window.split('-');
  const parse = (t: string, base: Date): number => {
    const [h = '0', m = '0'] = t.split(':');
    const d = new Date(base);
    d.setHours(Number(h), Number(m), 0, 0);
    return d.getTime();
  };
  const today = new Date(now);
  let start = parse(a, today);
  let end = parse(b, today);
  if (end <= start) end += 86_400_000; // 跨午夜
  // 当前时间可能落在昨天开始的窗口里
  if (now < start && now < end - 86_400_000) {
    start -= 86_400_000;
    end -= 86_400_000;
  }
  if (now >= end) {
    start += 86_400_000;
    end += 86_400_000;
  }
  return { start, end };
}

/** 探索空间的组合（确定性顺序）。 */
export function combinations(space: Record<string, (string | number)[]>): Record<string, string | number>[] {
  let out: Record<string, string | number>[] = [{}];
  for (const key of Object.keys(space).sort()) {
    const values = space[key] ?? [];
    out = out.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
  }
  return out;
}

/** 把 key=value 覆盖追加到命令（Hydra 风格）。 */
export function appendOverrides(command: string[] | string, overrides: Record<string, string | number>): string[] | string {
  const args = Object.entries(overrides).map(([k, v]) => `${k}=${v}`);
  return typeof command === 'string' ? `${command} ${args.join(' ')}` : [...command, ...args];
}

function gpusOf(spec: RunSpec): number {
  const m = /:(\d+)$/.exec(spec.sbatch?.gres ?? '');
  return m === null ? 1 : Number(m[1]);
}

interface StateRow {
  hash: string | null;
  armed: number;
  active: number;
  window_start: number | null;
  window_end: number | null;
  gpu_hours: number;
  queue_pos: number;
  explore_done: string;
  jobs: string;
  reminded_for: number | null;
  budget_noticed: number;
}

/** 自主模式创建的作业：jobId → 元数据。 */
interface AutoJob {
  kind: 'queue' | 'explore' | 'retry' | 'oom';
  gpus: number;
  startedAt: number;
  matrix?: string;
  oomStep?: number;
}

export class Autonomy {
  #db!: DatabaseSync;
  readonly #matrices: MatrixScheduler;

  constructor(matrices: MatrixScheduler) {
    this.#matrices = matrices;
  }

  init(ctx: PackContext): void {
    this.#db = ctx.store.db;
    this.#db.exec(MIGRATION);
    this.#db.prepare('INSERT OR IGNORE INTO research_autonomy_state(id, updated_at) VALUES(1, ?)').run(Date.now());
  }

  #state(): StateRow {
    return this.#db.prepare('SELECT * FROM research_autonomy_state WHERE id = 1').get() as unknown as StateRow;
  }

  #update(patch: Partial<StateRow>): void {
    const keys = Object.keys(patch) as (keyof StateRow)[];
    if (keys.length === 0) return;
    this.#db.prepare(`UPDATE research_autonomy_state SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = 1`).run(...keys.map((k) => patch[k] as string | number | null), Date.now());
  }

  log(action: string, detail: Record<string, unknown>, gpuHours = 0): void {
    this.#db.prepare('INSERT INTO research_autonomy_log(at, action, detail, gpu_hours) VALUES(?,?,?,?)').run(Date.now(), action, JSON.stringify(detail), gpuHours);
  }

  profile(hash?: string): { profile: AutonomyProfile; owner: string; user: string; hash: string } | undefined {
    const h = hash ?? this.#state().hash;
    if (h === null || h === undefined) return undefined;
    const r = this.#db.prepare('SELECT * FROM research_autonomy_profiles WHERE hash = ?').get(h) as { profile: string; owner: string; user: string; hash: string } | undefined;
    return r === undefined ? undefined : { profile: JSON.parse(r.profile) as AutonomyProfile, owner: r.owner, user: r.user, hash: r.hash };
  }

  /** 当前生效的等级（窗口外为 L0）。 */
  level(): Level {
    const st = this.#state();
    if (st.active !== 1) return 'L0';
    return this.profile()?.profile.level ?? 'L0';
  }

  isAutoJob(jobId: string): boolean {
    return jobId in (JSON.parse(this.#state().jobs) as Record<string, AutoJob>);
  }

  #jobs(): Record<string, AutoJob> {
    return JSON.parse(this.#state().jobs) as Record<string, AutoJob>;
  }

  #trackJob(jobId: string, job: AutoJob): void {
    const jobs = this.#jobs();
    jobs[jobId] = job;
    this.#update({ jobs: JSON.stringify(jobs) });
  }

  // ---------------------------------------------------------------------------
  // 确认、复用、关闭

  draft(profile: AutonomyProfile): { hash: string; errors: string[]; summary: string } {
    const errors = validateProfile(profile);
    const combos = profile.explore === undefined ? 0 : Math.min(profile.explore.maxRuns, combinations(profile.explore.space).length);
    const summary = [
      `等级 ${profile.level}，窗口 ${profile.window}，预算 ${profile.budget.gpuHours} GPU 小时`,
      `队列 ${profile.queue?.length ?? 0} 项${profile.engineParams?.length ? `，可调引擎参数：${profile.engineParams.map((r) => r.key).join('、')}` : ''}`,
      profile.explore === undefined ? '无探索范围' : `探索：最多 ${combos} 组（${Object.keys(profile.explore.space).join('、')}）${profile.explore.stopOwnIfDiverged === true ? '，允许停掉自己创建的发散作业' : ''}`,
    ].join('\n');
    return { hash: profileHash(profile), errors, summary };
  }

  /** 只能从 pi 会话调用（由 hub-pack 的 handler 保证）。确认即为当晚窗口布防。 */
  confirm(profile: AutonomyProfile, owner: string, user: string, now = Date.now()): { hash: string; window: { start: number; end: number } } {
    const errors = validateProfile(profile);
    if (errors.length > 0) throw new Error(errors.join('; '));
    const hash = profileHash(profile);
    this.#db
      .prepare('INSERT INTO research_autonomy_profiles(hash, profile, owner, user, confirmed_at) VALUES(?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET confirmed_at = excluded.confirmed_at')
      .run(hash, JSON.stringify(profile), profile.owner ?? owner, user, now);
    const w = windowAround(profile.window, now);
    this.#update({ hash, armed: 1, window_start: w.start, window_end: w.end, gpu_hours: 0, queue_pos: 0, budget_noticed: 0 });
    this.log('confirm', { hash, level: profile.level, window: profile.window, owner });
    return { hash, window: w };
  }

  /** 复用已确认的配置（飞书一键）：只接受已存在的哈希。 */
  rearm(hash: string, now = Date.now()): { window: { start: number; end: number } } {
    const p = this.profile(hash);
    if (p === undefined) throw new Error(`unknown or unconfirmed autonomy profile ${hash}`);
    const w = windowAround(p.profile.window, now);
    this.#update({ hash, armed: 1, window_start: w.start, window_end: w.end, gpu_hours: 0, queue_pos: 0, budget_noticed: 0 });
    this.log('rearm', { hash });
    return { window: w };
  }

  /** 收紧权限：任何客户端都可以（D33）。 */
  off(reason: string): void {
    this.#update({ armed: 0, active: 0 });
    this.log('off', { reason });
  }

  status(now = Date.now()): Record<string, unknown> {
    const st = this.#state();
    const p = this.profile();
    const log = (this.#db.prepare('SELECT * FROM research_autonomy_log ORDER BY id DESC LIMIT 20').all() as { at: number; action: string; detail: string; gpu_hours: number }[]).map((r) => ({
      at: r.at,
      action: r.action,
      detail: JSON.parse(r.detail) as unknown,
      gpuHours: r.gpu_hours,
    }));
    return {
      level: this.level(),
      armed: st.armed === 1,
      active: st.active === 1,
      window: st.window_start === null ? undefined : { start: st.window_start, end: st.window_end },
      gpuHoursUsed: Math.round(st.gpu_hours * 100) / 100,
      budget: p?.profile.budget,
      queue: { position: st.queue_pos, total: p?.profile.queue?.length ?? 0 },
      exploreDone: (JSON.parse(st.explore_done) as unknown[]).length,
      profile: p === undefined ? undefined : { hash: p.hash, level: p.profile.level, window: p.profile.window },
      log,
      now,
    };
  }

  // ---------------------------------------------------------------------------
  // 周期推进

  /**
   * 记账用的时间：最近一次 tick 的时间（hub 每 2 秒 tick 一次），没有 tick 过时用系统时间。
   * 事件处理里不直接用 Date.now()，否则与 tick 的时间线不一致（测试里的“某个夜晚”会和真实日期混在一起）。
   */
  #lastTick: number | undefined;
  #now(): number {
    return this.#lastTick ?? Date.now();
  }

  async tick(ctx: PackContext, now: number): Promise<void> {
    this.#lastTick = now;
    const st = this.#state();
    const p = this.profile();
    if (p === undefined) return;
    const { profile } = p;
    // 睡前提醒：窗口开始前 10 分钟，若未布防，提供一键复用（运维审批卡片）
    const next = windowAround(profile.window, now);
    if (st.armed !== 1 && now >= next.start - 10 * 60_000 && now < next.start && st.reminded_for !== next.start) {
      this.#update({ reminded_for: next.start });
      const forecast = this.#forecast();
      ctx.requestApproval({
        kind: 'ops',
        risk: 'spend',
        title: `按上次确认的配置开启自主模式 ${profile.level}（${profile.window}）`,
        action: { type: 'autonomy.rearm', hash: p.hash },
        evidence: [forecast, `预算 ${profile.budget.gpuHours} GPU 小时`],
        what: `今晚 ${profile.window} 按上次确认过的设置开启自主模式（${profile.level}）`,
        why: '自主模式会在你不在时自动处理失败、提交排队的作业，每晚开启前要你点头',
        cost: `最多用 ${profile.budget.gpuHours} GPU 小时`,
        ifDenied: '今晚不开自主模式，失败和排队的作业等你回来处理',
        requestedBy: 'rule:research.autonomy',
        owner: p.owner,
        user: p.user,
        ttlMs: 30 * 60_000,
      });
    }
    if (st.armed !== 1) return;
    const inWindow = st.window_start !== null && st.window_end !== null && now >= st.window_start && now < st.window_end;
    if (inWindow && st.active !== 1) {
      this.#update({ active: 1 });
      this.log('window.start', { level: profile.level });
      ctx.log(`[autonomy] window started (${profile.level})`);
    }
    if (!inWindow && st.active === 1) {
      this.#endWindow(ctx, p.owner, p.user);
      return;
    }
    if (!inWindow) return;
    // 预算
    const used = this.#gpuHours(now);
    if (used >= profile.budget.gpuHours) {
      if (st.budget_noticed !== 1) {
        this.#update({ budget_noticed: 1 });
        this.log('budget.exhausted', { used, budget: profile.budget.gpuHours });
        ctx.notify({ severity: profile.wakeMeIf?.includes('budget_exhausted') === true ? 'error' : 'warn', title: '自主模式预算已用尽', body: `已用 ${used.toFixed(1)} / ${profile.budget.gpuHours} GPU 小时；不再主动提交，运行中的作业不受影响`, dedupeKey: `autonomy:budget:${st.window_start}`, owner: p.owner });
      }
      return;
    }
    // L1：队列补位（当前没有待提交的格子时启动下一项）
    if (levelAtLeast(profile.level, 'L1') && this.#idle()) {
      if (await this.#startNextQueueItem(ctx, profile, p.owner, p.user, now)) return;
      // L3：队列跑空后在探索范围内生成实验
      if (levelAtLeast(profile.level, 'L3') && profile.explore !== undefined) await this.#explore(ctx, profile, p.owner, p.user, now);
    }
  }

  /** 没有待提交或运行中的自主格子，且活动矩阵都没有待提交的格子。 */
  #idle(): boolean {
    for (const m of this.#matrices.matrices('active')) {
      const c = this.#matrices.counts(m.id);
      if (c.pending > 0) return false;
    }
    const running = Object.entries(this.#jobs()).filter(([, j]) => j.startedAt > 0 && (j as AutoJob & { endedAt?: number }).endedAt === undefined).length;
    return running === 0 || this.#underConcurrency(running);
  }

  #underConcurrency(running: number): boolean {
    const max = this.profile()?.profile.budget.maxConcurrent;
    return max === undefined ? running < 8 : running < max;
  }

  #forecast(): string {
    const pending = this.#matrices.matrices('active').reduce((s, m) => s + this.#matrices.counts(m.id).pending, 0);
    const queue = this.profile()?.profile.queue?.length ?? 0;
    const pos = this.#state().queue_pos;
    return pending === 0 && pos >= queue ? '当前队列已空：夜里 GPU 可能整晚空闲' : `待提交格子 ${pending}，队列剩余 ${Math.max(0, queue - pos)} 项`;
  }

  async #startNextQueueItem(ctx: PackContext, profile: AutonomyProfile, owner: string, user: string, now: number): Promise<boolean> {
    const st = this.#state();
    const queue = profile.queue ?? [];
    if (st.queue_pos >= queue.length) return false;
    const item = queue[st.queue_pos]!;
    this.#update({ queue_pos: st.queue_pos + 1 });
    try {
      if ('matrix' in item) {
        this.#matrices.setStatus(item.matrix, 'active');
        this.log('queue.matrix', { matrix: item.matrix });
      } else if ('brief' in item && !('spec' in item)) {
        const duty = ctx.store.duty(item.brief);
        const stages = (duty?.fields as { stages?: unknown[] } | undefined)?.stages;
        if (stages === undefined) throw new Error(`brief ${item.brief} has no stages`);
        this.#matrices.startPipeline(item.brief, stages as Parameters<MatrixScheduler['startPipeline']>[1], owner, user);
        this.#matrices.advance(ctx);
        this.log('queue.pipeline', { brief: item.brief });
      } else {
        const exec = item.exec ?? ctx.defaultExec;
        const req: Record<string, unknown> = { name: item.name, category: item.category ?? 'formal', spec: item.spec, owner, user };
        if (item.brief !== undefined) req['brief'] = item.brief;
        const job = await ctx.call<{ id: string }>(exec, 'exec.submit', req);
        ctx.store.indexJob(job.id, exec);
        this.#trackJob(job.id, { kind: 'queue', gpus: gpusOf(item.spec), startedAt: now });
        this.log('queue.job', { job: job.id, name: item.name });
      }
      return true;
    } catch (error) {
      this.log('queue.error', { item, error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  async #explore(ctx: PackContext, profile: AutonomyProfile, owner: string, user: string, now: number): Promise<void> {
    const e = profile.explore!;
    const done = JSON.parse(this.#state().explore_done) as string[];
    if (done.length >= e.maxRuns) return;
    const next = combinations(e.space).find((c) => !done.includes(JSON.stringify(c)));
    if (next === undefined) return;
    const date = new Date(now).toISOString().slice(0, 10);
    const name = `explore-${Object.entries(next).map(([k, v]) => `${k}=${v}`).join(',')}`;
    const spec: RunSpec = {
      ...e.base,
      cwd: e.base.cwd ?? e.project,
      command: appendOverrides(e.base.command, next),
      env: { ...(e.base.env ?? {}), AO_EXPLORE: '1', AO_OUTPUT_DIR: `${e.project}/outputs/agent/${date}/${name.replace(/[^\w.=,-]+/g, '_')}` },
    };
    const exec = e.exec ?? ctx.defaultExec;
    const req: Record<string, unknown> = { name, category: 'explore', spec, owner, user };
    if (e.brief !== undefined) req['brief'] = e.brief;
    this.#update({ explore_done: JSON.stringify([...done, JSON.stringify(next)]) });
    try {
      const job = await ctx.call<{ id: string }>(exec, 'exec.submit', req);
      ctx.store.indexJob(job.id, exec);
      this.#trackJob(job.id, { kind: 'explore', gpus: gpusOf(spec), startedAt: now });
      this.log('explore.submit', { job: job.id, combo: next, reason: `探索范围内第 ${done.length + 1} 组（确定性顺序）` });
    } catch (error) {
      this.log('explore.error', { combo: next, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** 已用 GPU 小时：已结束作业的实际用时 + 运行中作业到现在的用时。 */
  #gpuHours(now: number): number {
    const st = this.#state();
    let running = 0;
    for (const j of Object.values(this.#jobs()) as (AutoJob & { endedAt?: number })[]) {
      // 时长不能为负：开始时间与 now 可能来自不同时钟（时钟回拨、测试里注入的 now），负数会把预算“退”回去
      if (j.endedAt === undefined) running += (j.gpus * Math.max(0, now - j.startedAt)) / 3_600_000;
    }
    return st.gpu_hours + running;
  }

  #endWindow(ctx: PackContext, owner: string, user: string): void {
    const st = this.#state();
    const used = this.#gpuHours(this.#now());
    const rows = this.#db.prepare('SELECT action, count(*) AS c FROM research_autonomy_log WHERE at >= ? GROUP BY action').all(st.window_start ?? 0) as { action: string; c: number }[];
    this.#update({ active: 0, armed: 0 });
    this.log('window.end', { gpuHours: used });
    const body = `用掉 ${used.toFixed(1)} GPU 小时\n${rows.map((r) => `· ${r.action} ×${r.c}`).join('\n')}\n决策日志：/ao autonomy status`;
    ctx.notify({ severity: 'info', title: '自主窗口结束，已回到 L0', body, dedupeKey: `autonomy:end:${st.window_start}`, owner });
    void user;
  }

  // ---------------------------------------------------------------------------
  // 事件：作业结束（记账）、L2 引擎参数调整、L3 停掉自己创建的发散作业

  async onEvent(event: AoEvent, ctx: PackContext): Promise<void> {
    const jobId = event.subject.job;
    if (jobId === undefined) return;
    const jobs = this.#jobs() as Record<string, AutoJob & { endedAt?: number }>;
    const tracked = jobs[jobId];
    const profile = this.profile()?.profile;
    if (event.type === EventTypes.jobTerminal && tracked !== undefined && tracked.endedAt === undefined) {
      const ended = this.#now();
      const hours = (tracked.gpus * Math.max(0, ended - tracked.startedAt)) / 3_600_000;
      tracked.endedAt = ended;
      this.#update({ jobs: JSON.stringify(jobs), gpu_hours: this.#state().gpu_hours + hours });
      this.log('job.end', { job: jobId, state: event.payload['state'], failure: event.payload['failure'] }, hours);
    }
    if (profile === undefined || this.level() === 'L0') return;
    // L2：OOM → 只调声明过的引擎参数并保持等式，然后重跑
    if (
      event.type === EventTypes.jobTerminal &&
      levelAtLeast(profile.level, 'L2') &&
      event.payload['failure'] === 'resource' &&
      /out of memory|OutOfMemory|OOM/i.test(String(event.payload['evidence'] ?? '')) &&
      (profile.engineParams?.length ?? 0) > 0
    ) {
      const step = (tracked?.oomStep ?? 0) + 1;
      const overrides: Record<string, number> = {};
      for (const r of profile.engineParams ?? []) {
        const v = Math.floor(r.initial / 2 ** step);
        if (v < (r.min ?? 1)) return this.log('oom.give_up', { job: jobId, key: r.key, reason: 'below minimum' });
        overrides[r.key] = v;
        if (r.pair !== undefined && r.pairInitial !== undefined) overrides[r.pair] = r.pairInitial * 2 ** step;
      }
      try {
        const detail = await ctx.call<{ job: { name: string; category: JobCategory; spec: RunSpec; attempt: number; owner: string; user: string; brief?: string; matrix?: { id: string; cell: string } } }>(event.origin, 'exec.job', { id: jobId });
        const j = detail.job;
        const req: Record<string, unknown> = { name: j.name, category: j.category, spec: { ...j.spec, command: appendOverrides(j.spec.command, overrides) }, owner: j.owner, user: j.user, attempt: j.attempt + 1 };
        if (j.brief !== undefined) req['brief'] = j.brief;
        if (j.matrix !== undefined) req['matrix'] = j.matrix;
        const job = await ctx.call<{ id: string }>(event.origin, 'exec.submit', req);
        ctx.store.indexJob(job.id, event.origin);
        if (j.matrix !== undefined) this.#matrices.rebindCell(j.matrix.id, j.matrix.cell, job.id);
        this.#trackJob(job.id, { kind: 'oom', gpus: gpusOf(j.spec), startedAt: this.#now(), oomStep: step });
        this.log('oom.adjust', { job: jobId, next: job.id, overrides, note: '只改引擎参数，等效 batch 不变' });
      } catch (error) {
        this.log('oom.error', { job: jobId, error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    // L3：自己创建的探索作业发散 → 停掉（配置中的显式授权）
    if (
      event.type === EventTypes.jobAlert &&
      event.payload['cleared'] !== true &&
      tracked?.kind === 'explore' &&
      tracked.endedAt === undefined &&
      profile.explore?.stopOwnIfDiverged === true &&
      ['nonfinite', 'spike'].includes(String(event.payload['rule'] ?? ''))
    ) {
      try {
        await ctx.call(event.origin, 'exec.stop', { id: jobId, approved: true });
        this.log('explore.stop', { job: jobId, rule: event.payload['rule'], msg: event.payload['msg'] });
      } catch (error) {
        this.log('explore.stop_error', { job: jobId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** 自主窗口内 infra 失败是否自动重跑（L1 起）。 */
  autoRetry(): boolean {
    return levelAtLeast(this.level(), 'L1');
  }
}
