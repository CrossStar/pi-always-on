// exec 运行中监控（design.md §10）：指标阈值（§10.1）、停滞检测（§10.2）、资源检查（§10.3）、时限预警（§10.4）。
// 每个 tick 在对账之后由 ExecService 调用。只发事件，不停止、不取消任何东西。
//
// 去重：每条告警对应一个"情节"（条件从不成立变为成立）。去重键带情节起点（数据版本或最后活动时间），
// 条件持续成立时不会重复发；条件消失时发一条 cleared（severity info），之后再次成立才会再发。

import { statSync } from 'node:fs';
import { EventTypes } from '../../../kernel/domain/event.ts';
import type { JobCategory, RunSpec } from '../domain/job.ts';
import { MetricHistory, evaluateRules, flattenMetrics, type WatchFinding, type WatchRule } from '../domain/watch.ts';
import type { ExecMonitor, MonitorContext } from './monitor-api.ts';
import { runCommand as defaultRunCommand, type CommandRunner } from './slurm.ts';
import type { StoredJob } from './store.ts';

export interface MonitorOptions {
  /** 运行目录根，用于磁盘配额检查。 */
  runsRoot: string;
  /** 每个作业保留的指标历史：最长时间与最多点数。 */
  historyMaxAgeMs?: number;
  historyMaxPoints?: number;
  /** §10.2：默认停滞阈值（分钟）与默认适用的作业类别；作业的 watch 里写了 stalled 时按它的 minutes，且不论类别。 */
  stallMinutes?: number;
  stallCategories?: readonly JobCategory[];
  /** §10.4 */
  walltimeMargin?: number;
  walltimeMinRunMinutes?: number;
  walltimeQueryIntervalMs?: number;
  /** 已告警后，预计超出比例再恶化到这个倍数才再告警一次。 */
  walltimeWorsenFactor?: number;
  /** §10.3 */
  resourceIntervalMs?: number;
  idleAllocationHours?: number;
  quotaThreshold?: number;
  staleAdmittingMinutes?: number;
  /** 查询 BeeGFS 配额（命令不存在时自动关闭）。 */
  beegfsQuota?: boolean;
  user?: string;
  runCommand?: CommandRunner;
  /** 读取文件大小与修改时间；不存在时返回 undefined。 */
  statFile?: (path: string) => { size: number; mtimeMs: number } | undefined;
}

const MIN = 60_000;
const HOUR = 3_600_000;

const defaultStat = (path: string): { size: number; mtimeMs: number } | undefined => {
  try {
    const st = statSync(path);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  }
};

interface FindingState {
  active: boolean;
  /** 当前情节的起点（数据版本），用于去重键。 */
  episode: number;
}

interface JobWatch {
  history: MetricHistory;
  lastVersion: number | undefined;
  findings: Map<string, FindingState>;
  stall: { signature: string; lastActivity: number; alertedFor: number | undefined } | undefined;
  walltime: { level: number; ratio: number };
}

interface Progress {
  done?: number;
  total?: number;
  rate?: number;
  eta?: number;
}

const isRunSpec = (job: StoredJob): boolean => job.kind === 'run';
const watchRules = (job: StoredJob): WatchRule[] => (isRunSpec(job) ? ((job.spec as RunSpec).watch ?? []).filter((r) => r.disabled !== true) : []);
const slurmIdOf = (job: StoredJob): string | undefined => {
  const id = job.handle?.['slurmJobId'];
  return id === undefined ? undefined : String(id);
};
const minutes = (ms: number): number => Math.round(ms / MIN);
const hours = (ms: number): number => Math.round((ms / HOUR) * 10) / 10;

/** 由进度估计剩余秒数：eta（秒）优先；其次 (total-done)/rate；再次按已运行时间线性外推。 */
export function estimateRemainingSec(progress: Progress | undefined, elapsedSec: number): number | undefined {
  if (progress === undefined) return undefined;
  if (typeof progress.eta === 'number' && Number.isFinite(progress.eta) && progress.eta >= 0) return progress.eta;
  const { done, total, rate } = progress;
  if (typeof done !== 'number' || typeof total !== 'number' || !(total > 0)) return undefined;
  const left = Math.max(0, total - done);
  if (typeof rate === 'number' && rate > 0) return left / rate;
  if (done > 0 && elapsedSec > 0) return (elapsedSec * left) / done;
  return undefined;
}

/** `df -P <path>` 的输出：取第一行数据的使用率。 */
export function parseDf(text: string): { filesystem: string; usedRatio: number; mount: string } | undefined {
  for (const line of text.split(/\r?\n/).slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 6) continue;
    const pct = /^(\d+)%$/.exec(f[4] ?? '');
    if (pct === null) continue;
    return { filesystem: f[0] ?? '', usedRatio: Number(pct[1]) / 100, mount: f.slice(5).join(' ') };
  }
  return undefined;
}

/** `beegfs-ctl --getquota --uid <user> --csv`：name,id,size,hard,files,hard。返回空间与文件数的使用率（无上限时省略）。 */
export function parseBeegfsQuota(text: string): { space?: number; files?: number; usedBytes?: number; hardBytes?: number } | undefined {
  for (const line of text.split(/\r?\n/)) {
    const f = line.trim().split(',').map((s) => s.trim());
    if (f.length < 6 || !/^\d+$/.test(f[1] ?? '')) continue;
    const out: { space?: number; files?: number; usedBytes?: number; hardBytes?: number } = {};
    const used = Number(f[2]);
    const hard = Number(f[3]);
    if (Number.isFinite(used) && Number.isFinite(hard) && hard > 0) {
      out.space = used / hard;
      out.usedBytes = used;
      out.hardBytes = hard;
    }
    const files = Number(f[4]);
    const filesHard = Number(f[5]);
    if (Number.isFinite(files) && Number.isFinite(filesHard) && filesHard > 0) out.files = files / filesHard;
    return out;
  }
  return undefined;
}

export class Monitor implements ExecMonitor {
  readonly #o: Required<Omit<MonitorOptions, 'user'>> & { user: string | undefined };
  readonly #jobs = new Map<string, JobWatch>();
  #queueAt: number | undefined;
  readonly #timeLeft = new Map<string, { sec: number | undefined; at: number }>();
  #resourceAt: number | undefined;
  #beegfs: boolean;
  /** 配额告警情节：目标 → 起点。 */
  readonly #quota = new Map<string, number>();

  constructor(options: MonitorOptions) {
    this.#o = {
      runsRoot: options.runsRoot,
      historyMaxAgeMs: options.historyMaxAgeMs ?? 4 * HOUR,
      historyMaxPoints: options.historyMaxPoints ?? 2_000,
      stallMinutes: options.stallMinutes ?? 30,
      stallCategories: options.stallCategories ?? ['formal', 'explore'],
      walltimeMargin: options.walltimeMargin ?? 0.1,
      walltimeMinRunMinutes: options.walltimeMinRunMinutes ?? 15,
      walltimeQueryIntervalMs: options.walltimeQueryIntervalMs ?? 5 * MIN,
      walltimeWorsenFactor: options.walltimeWorsenFactor ?? 1.5,
      resourceIntervalMs: options.resourceIntervalMs ?? HOUR,
      idleAllocationHours: options.idleAllocationHours ?? 6,
      quotaThreshold: options.quotaThreshold ?? 0.9,
      staleAdmittingMinutes: options.staleAdmittingMinutes ?? 10,
      beegfsQuota: options.beegfsQuota ?? true,
      user: options.user ?? process.env['USER'] ?? process.env['LOGNAME'],
      runCommand: options.runCommand ?? defaultRunCommand,
      statFile: options.statFile ?? defaultStat,
    };
    this.#beegfs = this.#o.beegfsQuota;
  }

  async onTick(ctx: MonitorContext): Promise<void> {
    const active = new Set(ctx.activeJobs.map((j) => j.id));
    for (const id of [...this.#jobs.keys()]) if (!active.has(id)) this.#jobs.delete(id);
    for (const job of ctx.activeJobs) {
      try {
        this.#watchMetrics(ctx, job);
        this.#checkStall(ctx, job);
      } catch {
        // 单个作业的问题不影响其他作业
      }
    }
    await this.#checkWalltime(ctx).catch(() => undefined);
    if (this.#resourceAt === undefined || ctx.now - this.#resourceAt >= this.#o.resourceIntervalMs) {
      this.#resourceAt = ctx.now;
      await this.#checkIdleAllocations(ctx).catch(() => undefined);
      await this.#checkQuota(ctx).catch(() => undefined);
      this.#checkStaleAdmitting(ctx);
    }
  }

  #state(job: StoredJob): JobWatch {
    let s = this.#jobs.get(job.id);
    if (s === undefined) {
      s = {
        history: new MetricHistory(this.#o.historyMaxAgeMs, this.#o.historyMaxPoints),
        lastVersion: undefined,
        findings: new Map(),
        stall: undefined,
        walltime: { level: 0, ratio: 0 },
      };
      this.#jobs.set(job.id, s);
    }
    return s;
  }

  // ---- §10.1 指标阈值

  #watchMetrics(ctx: MonitorContext, job: StoredJob): void {
    const rules = watchRules(job);
    if (rules.length === 0) return;
    const snap = ctx.store.metrics(job.id);
    if (snap === undefined || snap.metrics === undefined) return;
    const s = this.#state(job);
    if (s.lastVersion === snap.updatedAt) return;
    s.lastVersion = snap.updatedAt;
    s.history.push({ t: ctx.now, version: snap.updatedAt, values: flattenMetrics(snap.metrics) });
    for (const f of evaluateRules(rules, s.history.points)) this.#transition(ctx, job, s, f);
  }

  #transition(ctx: MonitorContext, job: StoredJob, s: JobWatch, f: WatchFinding): void {
    const prev = s.findings.get(f.key);
    const payload = (extra: Record<string, unknown>): Record<string, unknown> => ({
      name: job.name,
      rule: f.rule,
      metric: f.metric,
      signal: f.signal,
      msg: `${job.name}: ${f.msg}`,
      value: Number.isFinite(f.value) ? f.value : String(f.value),
      baseline: f.baseline,
      threshold: f.threshold,
      windowMinutes: f.windowMs === undefined ? undefined : minutes(f.windowMs),
      ...extra,
    });
    if (f.active && prev?.active !== true) {
      s.findings.set(f.key, { active: true, episode: f.version });
      ctx.emit(job, EventTypes.jobAlert, 'warn', `job:${job.id}:alert:${f.key}:${f.version}`, payload({}));
    } else if (!f.active && prev?.active === true) {
      s.findings.set(f.key, { active: false, episode: prev.episode });
      ctx.emit(job, EventTypes.jobAlert, 'info', `job:${job.id}:alert:${f.key}:${prev.episode}:cleared`, payload({ cleared: true }));
    } else if (prev === undefined) {
      s.findings.set(f.key, { active: f.active, episode: f.version });
    }
  }

  // ---- §10.2 停滞

  #checkStall(ctx: MonitorContext, job: StoredJob): void {
    if (job.state !== 'running' || job.startedAt === undefined || !isRunSpec(job)) return;
    const rule = watchRules(job).find((r) => r.rule === 'stalled');
    if (rule === undefined && !this.#o.stallCategories.includes(job.category)) return;
    const thresholdMs = (rule?.minutes ?? this.#o.stallMinutes) * MIN;
    const parts: string[] = [];
    let latest = job.startedAt;
    for (const src of ctx.store.sources(job.id)) {
      const st = this.#o.statFile(src.path);
      parts.push(st === undefined ? `${src.source}:-` : `${src.source}:${st.size}:${st.mtimeMs}`);
      if (st !== undefined) latest = Math.max(latest, st.mtimeMs);
    }
    const snap = ctx.store.metrics(job.id);
    if (snap !== undefined) {
      parts.push(`m:${snap.updatedAt}`);
      latest = Math.max(latest, snap.updatedAt);
    }
    const signature = parts.join('|');
    const s = this.#state(job);
    if (s.stall === undefined) {
      // 首次观察：用文件与指标自身的时间（重启后去重键不变）
      s.stall = { signature, lastActivity: Math.min(latest, ctx.now), alertedFor: undefined };
    } else if (s.stall.signature !== signature) {
      const alerted = s.stall.alertedFor;
      if (alerted !== undefined) {
        ctx.emit(job, EventTypes.jobAlert, 'info', `job:${job.id}:alert:stalled:${alerted}:cleared`, {
          name: job.name,
          rule: 'stalled',
          cleared: true,
          msg: `${job.name}: output resumed after ${minutes(ctx.now - s.stall.lastActivity)} min`,
        });
      }
      s.stall = { signature, lastActivity: ctx.now, alertedFor: undefined };
      return;
    }
    const idle = ctx.now - s.stall.lastActivity;
    if (idle >= thresholdMs && s.stall.alertedFor === undefined) {
      s.stall.alertedFor = s.stall.lastActivity;
      ctx.emit(job, EventTypes.jobAlert, 'warn', `job:${job.id}:alert:stalled:${s.stall.lastActivity}`, {
        name: job.name,
        rule: 'stalled',
        msg: `${job.name}: no log or metric update for ${minutes(idle)} min while running`,
        idleMinutes: minutes(idle),
        thresholdMinutes: minutes(thresholdMs),
        lastActivityAt: s.stall.lastActivity,
      });
    }
  }

  // ---- §10.4 时限

  async #checkWalltime(ctx: MonitorContext): Promise<void> {
    const minRun = this.#o.walltimeMinRunMinutes * MIN;
    const candidates = ctx.activeJobs.filter(
      (j) => j.state === 'running' && isRunSpec(j) && slurmIdOf(j) !== undefined && j.startedAt !== undefined && ctx.now - j.startedAt >= minRun,
    );
    if (candidates.length === 0) return;
    if (this.#queueAt === undefined || ctx.now - this.#queueAt >= this.#o.walltimeQueryIntervalMs) {
      this.#queueAt = ctx.now;
      const ids = [...new Set(candidates.map((j) => slurmIdOf(j) as string))];
      const rows = await ctx.slurm.queue(ids);
      this.#timeLeft.clear();
      for (const r of rows) this.#timeLeft.set(r.id, { sec: r.timeLeftSec, at: ctx.now });
    }
    for (const job of candidates) {
      const left = this.#timeLeft.get(slurmIdOf(job) as string);
      if (left?.sec === undefined) continue;
      const timeLeftSec = left.sec - (ctx.now - left.at) / 1000;
      if (timeLeftSec <= 0) continue;
      const progress = ctx.store.metrics(job.id)?.progress as Progress | undefined;
      const etaSec = estimateRemainingSec(progress, (ctx.now - (job.startedAt as number)) / 1000);
      if (etaSec === undefined) continue;
      const margin = watchRules(job).find((r) => r.rule === 'walltime')?.margin ?? this.#o.walltimeMargin;
      if (etaSec <= timeLeftSec * (1 - margin)) continue;
      const ratio = etaSec / timeLeftSec;
      const s = this.#state(job);
      if (s.walltime.level > 0 && ratio < s.walltime.ratio * this.#o.walltimeWorsenFactor) continue;
      s.walltime = { level: s.walltime.level + 1, ratio };
      ctx.emit(job, EventTypes.jobAlert, 'warn', `job:${job.id}:alert:walltime:${s.walltime.level}`, {
        name: job.name,
        rule: 'walltime',
        msg: `${job.name}: estimated ${minutes(etaSec * 1000)} min to finish but only ${minutes(timeLeftSec * 1000)} min of walltime left`,
        etaSec: Math.round(etaSec),
        timeLeftSec: Math.round(timeLeftSec),
        etaAt: Math.round(ctx.now + etaSec * 1000),
        deadlineAt: Math.round(ctx.now + timeLeftSec * 1000),
        margin,
        slurmJobId: slurmIdOf(job),
      });
    }
  }

  // ---- §10.3 资源

  async #checkIdleAllocations(ctx: MonitorContext): Promise<void> {
    const idleMs = this.#o.idleAllocationHours * HOUR;
    const lookback = Math.max(7 * 24 * HOUR, idleMs * 2);
    const allocs = new Map<string, { lastUsed: number; busy: boolean; job: StoredJob }>();
    for (const job of ctx.store.listJobs({ limit: 1_000 })) {
      const alloc = slurmIdOf(job);
      if (alloc === undefined || job.handle?.['launcher'] === undefined || !isRunSpec(job)) continue;
      const busy = ctx.activeJobs.some((a) => a.id === job.id);
      const used = busy ? ctx.now : (job.endedAt ?? job.startedAt ?? job.createdAt);
      const cur = allocs.get(alloc);
      if (cur === undefined) allocs.set(alloc, { lastUsed: used, busy, job });
      else {
        if (used > cur.lastUsed) {
          cur.lastUsed = used;
          cur.job = job;
        }
        cur.busy ||= busy;
      }
    }
    const idle = [...allocs.entries()].filter(([, a]) => !a.busy && ctx.now - a.lastUsed >= idleMs && ctx.now - a.lastUsed <= lookback);
    if (idle.length === 0) return;
    const rows = await ctx.slurm.queue(idle.map(([id]) => id));
    for (const [id, a] of idle) {
      if (!rows.some((r) => r.id === id && r.state === 'RUNNING')) continue;
      const h = hours(ctx.now - a.lastUsed);
      ctx.emit(a.job, EventTypes.resourceReminder, 'info', `resource:idle_allocation:${id}:${a.lastUsed}`, {
        name: a.job.name,
        rule: 'idle_allocation',
        allocation: id,
        idleHours: h,
        lastUsedAt: a.lastUsed,
        msg: `allocation ${id} has been running for ${h} h without any task (last: ${a.job.name}); release it if no longer needed`,
      });
    }
  }

  async #checkQuota(ctx: MonitorContext): Promise<void> {
    const threshold = this.#o.quotaThreshold;
    const report = (target: string, ratio: number, extra: Record<string, unknown>): void => {
      if (ratio < threshold) {
        this.#quota.delete(target);
        return;
      }
      let since = this.#quota.get(target);
      if (since === undefined) {
        since = ctx.now;
        this.#quota.set(target, since);
      }
      const pct = Math.round(ratio * 1000) / 10;
      ctx.emit(undefined, EventTypes.resourceReminder, 'info', `resource:quota:${target}:${since}`, {
        name: target,
        rule: 'quota',
        usedPercent: pct,
        thresholdPercent: Math.round(threshold * 1000) / 10,
        msg: `${target} is ${pct}% full (threshold ${Math.round(threshold * 100)}%)`,
        ...extra,
      });
    };
    try {
      const df = parseDf(await this.#o.runCommand('df', ['-P', this.#o.runsRoot]));
      if (df !== undefined) report(`df:${df.mount}`, df.usedRatio, { path: this.#o.runsRoot, filesystem: df.filesystem, mount: df.mount });
    } catch {
      // df 失败（路径尚不存在等）时跳过
    }
    if (this.#beegfs && this.#o.user !== undefined) {
      try {
        const q = parseBeegfsQuota(await this.#o.runCommand('beegfs-ctl', ['--getquota', '--uid', this.#o.user, '--csv']));
        if (q?.space !== undefined) report(`beegfs:${this.#o.user}:space`, q.space, { usedBytes: q.usedBytes, hardBytes: q.hardBytes });
        if (q?.files !== undefined) report(`beegfs:${this.#o.user}:files`, q.files, {});
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') this.#beegfs = false; // 没有 beegfs-ctl
      }
    }
  }

  #checkStaleAdmitting(ctx: MonitorContext): void {
    const limit = this.#o.staleAdmittingMinutes * MIN;
    for (const job of ctx.activeJobs) {
      if (job.state !== 'admitting' || ctx.now - job.createdAt < limit) continue;
      ctx.emit(job, EventTypes.resourceReminder, 'info', `job:${job.id}:stale_run`, {
        name: job.name,
        rule: 'stale_run',
        admittingMinutes: minutes(ctx.now - job.createdAt),
        msg: `${job.name} has been admitting for ${minutes(ctx.now - job.createdAt)} min without starting`,
      });
    }
  }
}

export function createMonitor(options: MonitorOptions): ExecMonitor {
  return new Monitor(options);
}
