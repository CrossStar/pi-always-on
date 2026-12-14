// exec 角色：提交、跟踪、交叉核对、失败分类、发出事件（design.md §7、§8）。

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { newId } from '../../../kernel/common/ids.ts';
import { currentUser } from '../../../kernel/common/os-user.ts';
import { readJsonIfComplete, writeFileAtomic } from '../../../kernel/common/atomic-file.ts';
import { EventTypes, type AoEvent, type NewEvent, type Severity } from '../../../kernel/domain/event.ts';
import { RpcError, RpcErrorCode, type Handler, type RpcPeer } from '../../../kernel/rpc/peer.ts';
import { collapseCarriageReturns, readRange, stripAnsi } from '../../../runtime/log-sources.ts';
import {
  JOB_CATEGORIES,
  classifyFailure,
  decideVerdict,
  isTerminal,
  type ExitEvidence,
  type JobCategory,
  type JobState,
  type RunSpec,
  type SchedulerEvidence,
  type SelfReport,
  type WatchSpec,
} from '../domain/job.ts';
import { RUN_CONTRACT, RUN_FILES, type RunExitFile, type RunSpecFile, type RunStartFile } from '../run-contract.ts';
import { JobAdapters, inferCategory, type MatrixSnapshot } from './adapters.ts';
import { LocalLauncher, SbatchLauncher, TemplateLauncher, type AoExecCommand, type Launcher, type TemplateConfig } from './launchers.ts';
import { Slurm, jobOutcome, validJobId } from './slurm.ts';
import type { ExecMonitor } from './monitor-api.ts';
import { checkGate, matrixNameFromCommand, projectCapabilities, retryCellsCommand } from './projects.ts';
import { appendLedger, readProjectFile, readProjectFileBase64 } from './files.ts';
import { ExecStore, type StoredJob } from './store.ts';
import { readMetricSeries } from './series.ts';

export interface ExecConfig {
  /** 本 exec 在系统中的名字（事件的 origin）。 */
  origin: string;
  dbPath: string;
  runsRoot: string;
  /** 同时活动的调度器作业上限（含插件外的作业）；undefined 表示不检查。 */
  maxActiveSchedulerJobs?: number;
  launchers?: Record<string, TemplateConfig>;
  aoExec: AoExecCommand;
  logLibDir: string;
  tickMs?: number;
  /** exit 记录出现后等待最终日志落盘的时间。 */
  settleMs?: number;
  /** sbatch / 模板作业的调度器查询间隔。 */
  probeIntervalMs?: number;
  slurm?: Slurm;
  /** 每个 tick 对账后调用的监控（design.md §10）。 */
  monitor?: ExecMonitor;
  now?: () => number;
}

interface Tracking {
  adapters: JobAdapters;
  settleSince?: number | undefined;
  lastProbeAt: number;
  evidence: SchedulerEvidence;
  selfReport?: SelfReport;
  nonfinite: boolean;
}

export interface SubmitRequest {
  name: string;
  category?: JobCategory;
  spec: RunSpec;
  owner: string;
  user?: string;
  brief?: string;
  matrix?: { id: string; cell: string };
  attempt?: number;
  runDir?: string;
  /**
   * 凭据跟着工作走：hub 在提交时把这个作业需要的机密变量（模型 key）一起送来。
   * exec 只把它注入这次启动的子进程环境，不写 spec.json、作业库、事件或日志；
   * exec 重启后已在跑的本地作业（脱离的子进程）照常持有它；重新提交（续跑、重试）要由 hub 再送一次。
   */
  secretEnv?: Record<string, string>;
}

export interface AttachRequest {
  name: string;
  watch: WatchSpec;
  owner: string;
  user?: string;
  brief?: string;
}

/** external 矩阵的单格补跑（D25）：在项目中运行 `tools/matrix.py <名称> --retry-failed`。 */
export interface RetryCellsRequest {
  cwd: string;
  /** matrix.py 的矩阵名。 */
  matrix: string;
  jobs?: number;
  /** 原 matrix.py 作业的 spec（沿用 launcher、资源与命令前缀）。 */
  spec?: RunSpec;
  name?: string;
  owner: string;
  user?: string;
  brief?: string;
  /** hub 矩阵的关联（subject.matrix）。 */
  link?: { id: string; cell: string };
  attempt?: number;
}

/** 校验 secretEnv：变量名合法、值是字符串；空对象视为没有。报错里只提变量名，不提值。 */
export function checkSecretEnv(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RpcError(RpcErrorCode.invalidParams, 'secretEnv must be an object of environment variables');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new RpcError(RpcErrorCode.invalidParams, `secretEnv: invalid variable name ${JSON.stringify(k)}`);
    if (typeof v !== 'string' || v.length === 0) throw new RpcError(RpcErrorCode.invalidParams, `secretEnv.${k} must be a non-empty string`);
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 把文字里出现的机密值换成 ***（启动失败的报错会写进作业记录与事件）。 */
export function redactSecrets(text: string, secrets: Record<string, string> | undefined): string {
  let out = text;
  for (const v of Object.values(secrets ?? {})) if (v.length >= 4) out = out.split(v).join('***');
  return out;
}

export class ExecService {
  readonly store: ExecStore;
  readonly config: ExecConfig;
  readonly #slurm: Slurm;
  readonly #launchers = new Map<string, Launcher>();
  readonly #tracking = new Map<string, Tracking>();
  readonly #now: () => number;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;

  constructor(config: ExecConfig) {
    this.config = config;
    this.store = new ExecStore(config.dbPath, config.origin);
    this.#slurm = config.slurm ?? new Slurm();
    this.#now = config.now ?? Date.now;
    this.#launchers.set('local', new LocalLauncher());
    this.#launchers.set('sbatch', new SbatchLauncher(this.#slurm));
    for (const [name, tpl] of Object.entries(config.launchers ?? {})) this.#launchers.set(name, new TemplateLauncher(name, tpl, this.#slurm));
    mkdirSync(config.runsRoot, { recursive: true, mode: 0o700 });
  }

  start(): void {
    this.#timer ??= setInterval(() => void this.tick(), this.config.tickMs ?? 2_000);
  }

  stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #closed = false;

  close(): void {
    this.#closed = true;
    this.stop();
    this.store.close();
  }

  launcherNames(): string[] {
    return [...this.#launchers.keys()];
  }

  // -------------------------------------------------------------------------
  // 提交

  async submit(req: SubmitRequest): Promise<StoredJob> {
    const launcher = this.#launchers.get(req.spec.launcher);
    if (launcher === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown launcher ${req.spec.launcher}`);
    const category = req.category ?? inferCategory(req.spec.command);
    if (category === undefined) {
      throw new RpcError(RpcErrorCode.invalidParams, 'cannot infer job category; specify one of ' + JOB_CATEGORIES.join(', '));
    }
    if (!JOB_CATEGORIES.includes(category)) throw new RpcError(RpcErrorCode.invalidParams, `invalid category ${category}`);
    const secretEnv = checkSecretEnv(req.secretEnv);
    if (secretEnv !== undefined && launcher.name === 'sbatch') throw new RpcError(RpcErrorCode.invalidParams, 'secretEnv needs a launcher that does not write the environment to disk (local or a template), not sbatch');
    if (!isAbsolute(req.spec.cwd)) throw new RpcError(RpcErrorCode.invalidParams, 'spec.cwd must be absolute');
    this.#requireDir(req.spec.cwd, 'spec.cwd');
    if (category === 'formal' && (await onAgentBranch(req.spec.cwd))) {
      // D29：自主改代码只发生在 agent/* 分支；基于它的运行只能是探索实验
      throw new RpcError(RpcErrorCode.denied, 'runs from an agent/* branch can only be explore runs (D29); merge after review first');
    }
    if (category === 'formal') {
      // research-experiment-code 项目的 gate（design.md §6.4）；其他项目不适用
      const gate = await checkGate(req.spec.cwd, matrixNameFromCommand(req.spec.command));
      if (gate.applicable && !gate.ok) {
        throw new RpcError(RpcErrorCode.denied, `formal-run gate failed: ${gate.reasons.join('; ')}`, gate);
      }
    }
    if (launcher.consumesSchedulerJob && this.config.maxActiveSchedulerJobs !== undefined) {
      const active = await this.#slurm.activeJobCount();
      if (active >= this.config.maxActiveSchedulerJobs) {
        throw new RpcError(RpcErrorCode.conflict, `scheduler job cap reached (${active}/${this.config.maxActiveSchedulerJobs})`, { active, cap: this.config.maxActiveSchedulerJobs });
      }
    }
    const jobId = newId('j');
    const runId = newId('r');
    const runDir = req.runDir !== undefined ? resolve(req.runDir) : join(this.config.runsRoot, runId);
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const specFile: RunSpecFile = {
      contract: RUN_CONTRACT,
      runId,
      jobId,
      name: req.name,
      category,
      command: req.spec.command,
      cwd: req.spec.cwd,
      launcher: req.spec.launcher,
      createdAt: new Date(this.#now()).toISOString(),
      attempt: req.attempt ?? 1,
    };
    if (req.brief !== undefined) specFile.brief = req.brief;
    if (req.matrix !== undefined) specFile.matrix = req.matrix;
    if (req.spec.resumedFrom !== undefined) specFile.resumedFrom = req.spec.resumedFrom;
    writeFileAtomic(join(runDir, RUN_FILES.spec), JSON.stringify(specFile, null, 2));
    const user = req.user ?? currentUser();
    this.store.insertJob({
      id: jobId,
      name: req.name,
      kind: 'run',
      category,
      spec: req.spec,
      state: 'admitting',
      verdict: undefined,
      failure: undefined,
      failureEvidence: undefined,
      runDir,
      handle: undefined,
      attempt: req.attempt ?? 1,
      owner: req.owner,
      user,
      brief: req.brief,
      matrix: req.matrix,
      createdAt: this.#now(),
      startedAt: undefined,
      endedAt: undefined,
      exitCode: undefined,
      summary: undefined,
    });
    for (const [source, file] of [
      ['stdout', RUN_FILES.stdout],
      ['stderr', RUN_FILES.stderr],
      ['run.log', 'run.log'],
    ] as const) {
      this.store.setSource(jobId, source, join(runDir, file), 'file');
    }
    if (launcher.name === 'sbatch') this.store.setSource(jobId, 'slurm', join(runDir, 'slurm.out'), 'file');
    for (const extra of req.spec.logs ?? []) {
      const path = isAbsolute(extra) ? extra : resolve(req.spec.cwd, extra);
      this.store.setSource(jobId, extra.split(/[\\/]/).pop() || extra, path, 'file');
    }
    try {
      const handle = await launcher.launch({
        jobId,
        name: req.name,
        runId,
        runDir,
        spec: req.spec,
        aoExec: this.config.aoExec,
        logLibDir: this.config.logLibDir,
        ...(secretEnv === undefined ? {} : { secretEnv }),
      });
      this.store.patchJob(jobId, { handle, state: 'running' });
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error), secretEnv);
      this.#finish(this.store.getJob(jobId)!, { state: 'failed', verdict: 'launch_failed', reason: message }, undefined);
      throw new RpcError(RpcErrorCode.internal, `launch failed: ${message}`, { jobId });
    }
    return this.store.getJob(jobId)!;
  }

  attach(req: AttachRequest): StoredJob {
    if (req.watch.slurm === undefined && req.watch.runDir === undefined && (req.watch.files?.length ?? 0) === 0) {
      throw new RpcError(RpcErrorCode.invalidParams, 'attach needs slurm, runDir or files');
    }
    const jobId = newId('j');
    const handle: Record<string, string | number> = {};
    if (req.watch.slurm !== undefined) handle['slurmJobId'] = req.watch.slurm.jobId;
    this.store.insertJob({
      id: jobId,
      name: req.name,
      kind: 'watch',
      category: 'formal',
      spec: req.watch,
      state: 'running',
      verdict: undefined,
      failure: undefined,
      failureEvidence: undefined,
      runDir: req.watch.runDir,
      handle,
      attempt: 1,
      owner: req.owner,
      user: req.user ?? currentUser(),
      brief: req.brief,
      matrix: undefined,
      createdAt: this.#now(),
      startedAt: this.#now(),
      endedAt: undefined,
      exitCode: undefined,
      summary: undefined,
    });
    for (const f of req.watch.files ?? []) this.store.setSource(jobId, f.split(/[\\/]/).pop() || f, f, 'file');
    return this.store.getJob(jobId)!;
  }

  /**
   * attach 前置校验（RPC 入口使用）：这台 exec 上确实能看到要跟踪的东西，否则直接报错，不创建作业。
   * - slurm：sacct/squeue 必须存在，且能查到该作业；
   * - runDir：必须存在；
   * - files：全部不存在且没有 slurm/runDir 时报错；部分不存在只给出警告（日志可能稍后才生成）。
   */
  async checkAttach(watch: WatchSpec): Promise<string[]> {
    const where = `exec ${this.config.origin}`;
    const warnings: string[] = [];
    if (watch.slurm !== undefined) {
      const id = String(watch.slurm.jobId);
      if (!validJobId(id)) throw new RpcError(RpcErrorCode.invalidParams, `invalid Slurm job id ${id}`);
      let found = false;
      try {
        const [queue, acct] = await Promise.all([this.#slurm.queue([id]), this.#slurm.accounting([id]).catch(() => [])]);
        found = [...queue, ...acct].some((r) => r.id === id || r.id.startsWith(`${id}_`) || r.id.startsWith(`${id}.`));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new RpcError(RpcErrorCode.invalidParams, `${where} has no Slurm (squeue/sacct not found); attach on the exec that runs on the cluster, e.g. a peer configured with ssh`);
        }
        throw new RpcError(RpcErrorCode.internal, `${where}: cannot query Slurm: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!found) throw new RpcError(RpcErrorCode.invalidParams, `Slurm job ${id} is not visible on ${where} (not in squeue or sacct)`);
    }
    if (watch.runDir !== undefined && !existsSync(watch.runDir)) throw new RpcError(RpcErrorCode.invalidParams, `runDir ${watch.runDir} does not exist on ${where}`);
    const files = watch.files ?? [];
    const missing = files.filter((f) => !existsSync(f));
    if (missing.length > 0) {
      if (missing.length === files.length && watch.slurm === undefined && watch.runDir === undefined) {
        throw new RpcError(RpcErrorCode.invalidParams, `none of the files exist on ${where}: ${missing.join(', ')}`);
      }
      warnings.push(`not found yet on ${where} (will be followed once created): ${missing.join(', ')}`);
    }
    return warnings;
  }

  /**
   * 工作目录必须在本 exec 所在机器上存在。否则 spawn 会报 “spawn <node> ENOENT”，看起来像 node 路径错了；
   * 最常见的原因是把一台机器上的路径提交到了另一台（例如默认 exec 是 moon，路径却是本机的）。
   */
  #requireDir(dir: string, field: string): void {
    let ok = false;
    try {
      ok = statSync(dir).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new RpcError(
        RpcErrorCode.invalidParams,
        `${field} does not exist on exec "${this.config.origin}" (${hostname()}): ${dir}. If the path is on another machine, pass exec (use "local" for the hub's own machine).`,
      );
    }
  }

  /** 补跑 external 矩阵中未完成的格子：作为新的 formal 作业提交（gate 照常生效）。 */
  async retryCells(req: RetryCellsRequest): Promise<StoredJob> {
    if (typeof req.cwd !== 'string' || !isAbsolute(req.cwd)) throw new RpcError(RpcErrorCode.invalidParams, 'cwd must be absolute');
    this.#requireDir(req.cwd, 'cwd');
    if (typeof req.matrix !== 'string' || !/^[A-Za-z0-9_-]+$/.test(req.matrix)) throw new RpcError(RpcErrorCode.invalidParams, 'invalid matrix name');
    const caps = projectCapabilities(req.cwd);
    if (!caps.retryCell) {
      throw new RpcError(RpcErrorCode.invalidParams, 'project does not declare retryCell (tools/matrix.py has no --retry-failed); report instead of retrying');
    }
    const base: RunSpec = req.spec ?? { command: [], cwd: req.cwd, launcher: 'local' };
    const spec: RunSpec = { ...base, cwd: req.cwd, command: retryCellsCommand(req.matrix, req.jobs, req.spec?.command) };
    const submit: SubmitRequest = { name: req.name ?? `${req.matrix} (retry-failed)`, category: 'formal', spec, owner: req.owner, attempt: req.attempt ?? 2 };
    if (req.user !== undefined) submit.user = req.user;
    if (req.brief !== undefined) submit.brief = req.brief;
    if (req.link !== undefined) submit.matrix = req.link;
    return this.submit(submit);
  }

  /** 停止。非 local 的作业必须带 approved（由 hub 完成审批）。watch 只停止观察。 */
  async stopJob(id: string, approved: boolean): Promise<StoredJob> {
    const job = this.store.getJob(id);
    if (job === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown job ${id}`);
    if (isTerminal(job.state)) return job;
    if (job.kind === 'watch') {
      this.#finish(job, { state: 'killed', verdict: 'stopped', reason: 'monitoring stopped (the job itself is not cancelled)' }, undefined);
      return this.store.getJob(id)!;
    }
    const spec = job.spec as RunSpec;
    const launcher = this.#launchers.get(spec.launcher);
    if (launcher === undefined) throw new RpcError(RpcErrorCode.internal, `launcher ${spec.launcher} missing`);
    if (launcher.name !== 'local' && !approved) {
      throw new RpcError(RpcErrorCode.denied, 'stopping scheduler jobs or tasks in an allocation requires approval');
    }
    this.store.patchJob(id, { stopRequested: true });
    if (job.handle !== undefined) {
      try {
        await launcher.stop(job.handle);
      } catch (error) {
        // 没有停下来：撤销标记，否则之后的正常结束会被误记为 stopped
        this.store.patchJob(id, { stopRequested: false });
        throw error;
      }
    }
    return this.store.getJob(id)!;
  }

  // -------------------------------------------------------------------------
  // 跟踪循环

  async tick(): Promise<void> {
    if (this.#ticking || this.#closed) return;
    this.#ticking = true;
    try {
      for (const job of this.store.listJobs({ active: true, limit: 1_000 })) {
        try {
          await this.#reconcile(job);
        } catch (error) {
          // 单个作业的读取错误不影响其他作业；下一轮重试
          void error;
        }
      }
      const monitor = this.config.monitor;
      if (monitor !== undefined) {
        try {
          await monitor.onTick({
            store: this.store,
            slurm: this.#slurm,
            now: this.#now(),
            activeJobs: this.store.listJobs({ active: true, limit: 1_000 }),
            emit: (job, type, severity, dedupeKey, payload) => {
              const ev: NewEvent =
                job === undefined
                  ? { type, severity, dedupeKey, subject: {}, payload, owner: 'system', user: currentUser() }
                  : this.#event(job, type, severity, dedupeKey, payload);
              this.store.publish(this.store.appendEvent(ev));
            },
          });
        } catch {
          // 监控错误不影响对账
        }
      }
    } finally {
      this.#ticking = false;
    }
  }

  #track(job: StoredJob): Tracking {
    let t = this.#tracking.get(job.id);
    if (t === undefined) {
      t = { adapters: new JobAdapters(cwdOf(job), job.kind === 'run' ? (job.spec as RunSpec).command : undefined), lastProbeAt: 0, evidence: { alive: true }, nonfinite: false };
      this.#tracking.set(job.id, t);
    }
    return t;
  }

  async #reconcile(job: StoredJob): Promise<void> {
    if (job.state === 'admitting') return;
    const t = this.#track(job);
    const now = this.#now();
    const runDir = job.runDir;

    // 程序自己的记录
    const declared = this.store.sources(job.id).filter((s) => s.kind === 'dir').map((s) => s.path);
    const poll = t.adapters.poll(runDir, [...declared, ...((job.spec as RunSpec).logs ?? [])]);
    for (const src of poll.declaredSources) {
      const abs = isAbsolute(src.path) ? src.path : resolve(cwdOf(job), src.path);
      let kind = 'file';
      try {
        if (statSync(abs).isDirectory()) kind = 'dir';
      } catch {
        // 文件可能稍后才出现
      }
      this.store.setSource(job.id, src.name, abs, kind);
    }
    if (poll.selfReport !== undefined) t.selfReport = poll.selfReport;
    if (poll.nonfinite === true) t.nonfinite = true;
    if (poll.metrics !== undefined || poll.progress !== undefined || poll.phase !== undefined || poll.selfReport !== undefined) {
      const data: { progress?: unknown; metrics?: unknown; phase?: string; selfReport?: unknown } = {};
      if (poll.progress !== undefined) data.progress = poll.progress;
      if (poll.metrics !== undefined) data.metrics = { ...((this.store.metrics(job.id)?.metrics as Record<string, number> | undefined) ?? {}), ...poll.metrics };
      if (poll.phase !== undefined) data.phase = poll.phase;
      if (poll.selfReport !== undefined) data.selfReport = poll.selfReport;
      this.store.saveMetrics(job.id, data);
    }
    if (poll.matrix !== undefined) this.#matrixProgress(job, poll.matrix);
    for (const log of poll.logEvents) {
      const event = this.store.appendEvent(this.#event(job, EventTypes.jobLog, log.level === 'error' ? 'warn' : 'info', `job:${job.id}:${log.key}`, {
        name: job.name,
        level: log.level,
        phase: log.phase,
        msg: log.msg,
      }));
      this.store.publish(event);
    }

    if (job.kind === 'watch') {
      await this.#reconcileWatch(job, t, now);
      return;
    }

    // 运行目录证据
    const exitFile0 = runDir === undefined ? undefined : readJsonIfComplete<RunExitFile>(join(runDir, RUN_FILES.exit));
    const startFile = runDir === undefined ? undefined : readJsonIfComplete<RunStartFile>(join(runDir, RUN_FILES.start));
    let aliveAgeMs: number | undefined;
    if (runDir !== undefined) {
      try {
        aliveAgeMs = now - statSync(join(runDir, RUN_FILES.alive)).mtimeMs;
      } catch {
        aliveAgeMs = undefined;
      }
    }
    if (startFile !== undefined && job.startedAt === undefined) {
      const startedAt = Date.parse(startFile.startedAt);
      const ev = this.store.commitJobEvent(
        job.id,
        { startedAt: Number.isFinite(startedAt) ? startedAt : now },
        this.#event(job, EventTypes.jobStarted, 'info', `job:${job.id}:started`, { name: job.name, host: startFile.host, slurm: startFile.slurm }),
      );
      void ev;
    }

    // 调度器证据
    const spec = job.spec as RunSpec;
    const launcher = this.#launchers.get(spec.launcher);
    if (launcher === undefined) return;
    const probeEvery = launcher.name === 'local' ? 0 : (this.config.probeIntervalMs ?? 20_000);
    if (job.handle !== undefined && (now - t.lastProbeAt >= probeEvery || exitFile0 !== undefined)) {
      try {
        t.evidence = await launcher.probe(job.handle);
        t.lastProbeAt = now;
      } catch {
        // 查询失败：保留上一次证据
      }
    }
    // ao-exec 先写 exit.json 再退出：若读 exit.json 之后、查询调度器之前进程刚好结束，
    // 必须重读一次，否则会把正常结束的作业误判为 allocation_gone_without_exit
    const exitFile =
      exitFile0 === undefined && !t.evidence.alive && runDir !== undefined
        ? readJsonIfComplete<RunExitFile>(join(runDir, RUN_FILES.exit))
        : exitFile0;

    const exit: ExitEvidence | undefined =
      exitFile === undefined
        ? undefined
        : { exitCode: exitFile.exitCode, signal: exitFile.signal, termination: exitFile.termination, childAlive: exitFile.childAlive };
    const result = decideVerdict({
      exit,
      self: t.selfReport,
      scheduler: t.evidence,
      aliveAgeMs,
      stopRequested: job.stopRequested,
      schedulerHasAccounting: launcher.hasAccounting,
      sinceStartMs: now - (job.startedAt ?? job.createdAt),
    });
    if (result.state === 'waiting') {
      t.settleSince = undefined;
      return;
    }
    // 落盘窗口：exit 记录出现后再等一会儿读完最终日志
    const settleMs = this.config.settleMs ?? 10_000;
    if (exit !== undefined && settleMs > 0) {
      t.settleSince ??= now;
      if (now - t.settleSince < settleMs) return;
      const final = t.adapters.poll(runDir, declared);
      if (final.matrix !== undefined) this.#matrixProgress(job, final.matrix);
      if (final.selfReport !== undefined) t.selfReport = final.selfReport;
      if (final.nonfinite === true) t.nonfinite = true;
      const again = decideVerdict({
        exit,
        self: t.selfReport,
        scheduler: t.evidence,
        aliveAgeMs,
        stopRequested: job.stopRequested,
        schedulerHasAccounting: launcher.hasAccounting,
        sinceStartMs: now - (job.startedAt ?? job.createdAt),
      });
      if (again.state !== 'waiting') Object.assign(result, again);
    }
    this.#finish(job, result as { state: JobState; verdict?: StoredJob['verdict']; exitCode?: number; reason?: string }, t);
  }

  async #reconcileWatch(job: StoredJob, t: Tracking, now: number): Promise<void> {
    const watch = job.spec as WatchSpec;
    if (watch.slurm === undefined) return; // 只看文件的 watch 由用户停止
    if (now - t.lastProbeAt < (this.config.probeIntervalMs ?? 20_000)) return;
    t.lastProbeAt = now;
    const id = watch.slurm.arrayTaskId === undefined ? watch.slurm.jobId : `${watch.slurm.jobId}_${watch.slurm.arrayTaskId}`;
    const outcome = jobOutcome(await this.#slurm.accounting([id]), id);
    if (!outcome.terminal) return;
    const ok = outcome.state === 'COMPLETED' && (outcome.exitCode ?? 0) === 0;
    const result: { state: JobState; verdict: StoredJob['verdict']; exitCode?: number; reason: string } = {
      state: ok ? 'completed' : outcome.state === 'CANCELLED' ? 'killed' : 'failed',
      verdict: 'scheduler_only',
      reason: `sacct State=${outcome.state}`,
    };
    if (outcome.exitCode !== undefined) result.exitCode = outcome.exitCode;
    t.evidence = { alive: false, ...(outcome.state === undefined ? {} : { finalState: outcome.state }) };
    this.#finish(job, result, t);
  }

  #finish(
    job: StoredJob,
    result: { state: JobState; verdict?: StoredJob['verdict']; exitCode?: number; reason?: string },
    t: Tracking | undefined,
  ): void {
    const now = this.#now();
    let failure: ReturnType<typeof classifyFailure> | undefined;
    if (result.state === 'failed' || result.state === 'lost') {
      failure = classifyFailure({
        verdict: result.verdict,
        schedulerState: t?.evidence.finalState,
        logTail: this.#logTail(job, 200),
        nonfiniteMetric: t?.nonfinite ?? false,
        selfSummary: t?.selfReport?.summary,
        exitCode: result.exitCode,
      });
    }
    const severity: Severity = result.state === 'failed' || result.state === 'lost' ? 'error' : result.state === 'killed' ? 'warn' : 'info';
    const metrics = this.store.metrics(job.id);
    const patch: Parameters<ExecStore['patchJob']>[1] = { state: result.state, endedAt: now };
    if (result.verdict !== undefined) patch.verdict = result.verdict;
    if (result.exitCode !== undefined) patch.exitCode = result.exitCode;
    if (failure !== undefined) {
      patch.failure = failure.failure;
      patch.failureEvidence = failure.evidence;
    }
    const summary = t?.selfReport?.summary ?? result.reason;
    if (summary !== undefined) patch.summary = summary;
    const spec = job.spec as RunSpec & WatchSpec;
    this.store.commitJobEvent(
      job.id,
      patch,
      this.#event(job, EventTypes.jobTerminal, severity, `job:${job.id}:terminal`, {
        name: job.name,
        category: job.category,
        state: result.state,
        verdict: result.verdict,
        exitCode: result.exitCode,
        reason: result.reason,
        failure: failure?.failure,
        evidence: failure?.evidence,
        summary,
        selfReport: t?.selfReport,
        runDir: job.runDir,
        launcher: spec.launcher ?? 'watch',
        handle: job.handle,
        attempt: job.attempt,
        durationMs: now - (job.startedAt ?? job.createdAt),
        ...this.#noticeTail(job, result.state),
        metrics: metrics?.metrics,
        series: this.#series(job),
        schedulerState: t?.evidence.finalState,
        resumedFrom: spec.resumedFrom,
      }),
    );
    this.#tracking.delete(job.id);
  }

  /** external 矩阵的 manifest 快照 → research.matrix.progress（按作业、完成数、失败数、manifest 状态去重）。 */
  #matrixProgress(job: StoredJob, snap: MatrixSnapshot): void {
    const severity: Severity = snap.status === 'incomplete' ? 'warn' : 'info';
    const ev = this.store.appendEvent(
      this.#event(job, EventTypes.matrixProgress, severity, `job:${job.id}:matrix:${snap.completed}:${snap.failed}:${snap.status}`, {
        name: snap.name,
        mode: 'external',
        status: snap.status,
        commit: snap.commit,
        expected: snap.expected,
        completed: snap.completed,
        failed: snap.failed,
        running: snap.running,
        pending: snap.pending,
        cells: snap.cells,
        manifest: snap.manifest,
        attempt: job.attempt,
      }),
    );
    if (ev !== undefined) this.store.publish(ev);
  }

  #event(job: StoredJob, type: string, severity: Severity, dedupeKey: string, payload: Record<string, unknown>): NewEvent {
    const subject: AoEvent['subject'] = { job: job.id };
    if (job.brief !== undefined) subject.brief = job.brief;
    if (job.matrix !== undefined) subject.matrix = job.matrix.id;
    return { type, severity, dedupeKey, subject, payload: dropUndefined(payload), owner: job.owner, user: job.user };
  }

  /** 训练曲线（通知卡片与早报画图用）：运行目录与程序声明的目录里的逐步指标；没有时为 undefined。 */
  #series(job: StoredJob): ReturnType<typeof readMetricSeries> | undefined {
    try {
      const dirs = [...(job.runDir === undefined ? [] : [job.runDir]), ...this.store.sources(job.id).filter((s) => s.kind === 'dir').map((s) => s.path)];
      const s = readMetricSeries([...new Set(dirs)]);
      return s.length > 0 ? s : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 通知用的日志末尾：失败时优先 stderr（没有内容再用 stdout），成功时用 stdout；
   * 进度条已折叠、颜色已去掉，最多 15 行、每行 200 字符。
   */
  #noticeTail(job: StoredJob, state: string): { logTail?: string[]; logSource?: string } {
    const sources = this.store.sources(job.id).filter((x) => x.kind === 'file');
    const order = state === 'completed' ? ['stdout', 'run.log', 'stderr'] : ['stderr', 'stdout', 'run.log'];
    const ranked = [...sources].sort((a, b) => (order.indexOf(a.source) + 1 || 99) - (order.indexOf(b.source) + 1 || 99));
    for (const src of ranked) {
      try {
        const text = readRange(src.path, -32 * 1024, 32 * 1024).text;
        const lines = stripAnsi(collapseCarriageReturns(text))
          .split('\n')
          .map((l) => l.replace(/\s+$/, ''))
          .filter((l, i, arr) => l.length > 0 || i < arr.length - 1);
        while (lines.length > 0 && lines.at(-1) === '') lines.pop();
        if (lines.length === 0) continue;
        return { logTail: lines.slice(-15).map((l) => (l.length > 200 ? `${l.slice(0, 199)}…` : l)), logSource: src.source };
      } catch {
        // 文件不存在，试下一个
      }
    }
    return {};
  }

  #logTail(job: StoredJob, lines: number): string[] {
    const out: string[] = [];
    for (const s of this.store.sources(job.id)) {
      if (s.kind !== 'file') continue;
      try {
        const text = readRange(s.path, -64 * 1024, 64 * 1024).text;
        out.push(...stripAnsi(collapseCarriageReturns(text)).split('\n').slice(-lines));
      } catch {
        // 不存在
      }
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // 查询

  jobDetail(id: string): Record<string, unknown> {
    const job = this.store.getJob(id);
    if (job === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown job ${id}`);
    const files: string[] = [];
    if (job.runDir !== undefined) {
      try {
        files.push(...readdirSync(job.runDir));
      } catch {
        // 目录不可读
      }
    }
    return {
      job,
      metrics: this.store.metrics(id),
      sources: this.store.sources(id).map((s) => ({ source: s.source, path: s.path, kind: s.kind })),
      adapters: this.#tracking.get(id)?.adapters.kinds() ?? [],
      runFiles: files,
      exec: this.config.origin,
    };
  }

  readLog(id: string, source: string | undefined, offset: number | undefined, maxBytes: number | undefined): Record<string, unknown> {
    const job = this.store.getJob(id);
    if (job === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown job ${id}`);
    const sources = this.store.sources(id).filter((s) => s.kind === 'file');
    const chosen = source === undefined ? (sources.find((s) => s.source === 'stdout') ?? sources[0]) : sources.find((s) => s.source === source);
    if (chosen === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown log source ${source ?? ''}; available: ${sources.map((s) => s.source).join(', ')}`);
    try {
      const r = readRange(chosen.path, offset ?? -16_384, Math.min(maxBytes ?? 16_384, 262_144));
      return { source: chosen.source, path: chosen.path, text: collapseCarriageReturns(stripAnsi(r.text)), nextOffset: r.nextOffset, size: r.size, eof: r.eof };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { source: chosen.source, path: chosen.path, text: '', nextOffset: 0, size: 0, eof: true };
      throw error;
    }
  }

  info(): Record<string, unknown> {
    return {
      origin: this.config.origin,
      host: hostname(),
      pid: process.pid,
      launchers: this.launcherNames(),
      fs: this.store.opened.fs,
      journalMode: this.store.opened.journalMode,
      runsRoot: this.config.runsRoot,
      maxActiveSchedulerJobs: this.config.maxActiveSchedulerJobs,
    };
  }

  // -------------------------------------------------------------------------
  // RPC

  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    h.set('exec.info', () => this.info());
    h.set('exec.capacity', async () => {
      let active: number | undefined;
      let error: string | undefined;
      try {
        active = await this.#slurm.activeJobCount();
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      return { active, cap: this.config.maxActiveSchedulerJobs, error };
    });
    h.set('exec.fileRead', (p) => {
      const { project, path, maxBytes } = p as { project: string; path: string; maxBytes?: number };
      try {
        return readProjectFile(project, path, maxBytes);
      } catch (error) {
        throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
      }
    });
    // 整个文件的字节（file 类产出，D43）：与 exec.fileRead 同样的越界检查；经中继时大结果自动分段
    h.set('exec.fileReadBase64', (p) => {
      const { project, path, maxBytes } = p as { project: string; path: string; maxBytes?: number };
      try {
        return readProjectFileBase64(project, path, maxBytes);
      } catch (error) {
        throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
      }
    });
    h.set('exec.ledgerAppend', (p) => {
      const { project, text, model, file } = p as { project: string; text: string; model: string; file?: string };
      try {
        return appendLedger(project, text, model, file);
      } catch (error) {
        throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
      }
    });
    h.set('exec.capabilities', (p) => projectCapabilities((p as { cwd: string }).cwd));
    h.set('exec.retryCells', async (p) => this.retryCells(p as RetryCellsRequest));
    h.set('exec.gate', (p) => {
      const { cwd, matrix } = p as { cwd: string; matrix?: string };
      return checkGate(cwd, matrix);
    });
    h.set('exec.submit', async (p) => this.submit(p as SubmitRequest));
    h.set('exec.attach', async (p) => {
      const req = p as AttachRequest;
      const warnings = await this.checkAttach(req.watch ?? {});
      return { ...this.attach(req), warnings };
    });
    h.set('exec.stop', async (p) => {
      const { id, approved } = p as { id: string; approved?: boolean };
      return this.stopJob(id, approved === true);
    });
    h.set('exec.forget', (p) => {
      const { id } = p as { id: string };
      const job = this.store.getJob(id);
      if (job !== undefined && !isTerminal(job.state)) throw new RpcError(RpcErrorCode.conflict, 'only terminal jobs can be forgotten');
      this.store.forgetJob(id);
      return { ok: true };
    });
    h.set('exec.jobs', (p) => this.store.listJobs((p ?? {}) as { active?: boolean; limit?: number }));
    h.set('exec.job', (p) => this.jobDetail((p as { id: string }).id));
    h.set('exec.logs', (p) => {
      const { id, source, offset, maxBytes } = p as { id: string; source?: string; offset?: number; maxBytes?: number };
      return this.readLog(id, source, offset, maxBytes);
    });
    h.set('events.since', (p) => {
      const { sinceSeq, limit } = p as { sinceSeq: number; limit?: number };
      return this.store.eventsSince(sinceSeq, limit ?? 500);
    });
    h.set('events.subscribe', (p, ctx) => subscribe(this.store, ctx.peer, (p as { sinceSeq?: number }).sinceSeq ?? 0));
    return h;
  }
}

/**
 * 订阅：先补发 sinceSeq 之后的历史，再推送新事件。推送用通知 `events.push`，
 * 订阅者按 seq 自己去重（补发与实时推送可能重叠）。
 */
export function subscribe(store: { eventsSince(seq: number, limit?: number): AoEvent[]; onEvent(l: (e: AoEvent) => void): () => void }, peer: RpcPeer, sinceSeq: number): { ok: true } {
  const previous = peer.state.get('unsubscribe') as (() => void) | undefined;
  previous?.();
  let cursor = sinceSeq;
  const flush = (): void => {
    if (peer.isClosed) return;
    for (;;) {
      let batch: AoEvent[];
      try {
        batch = store.eventsSince(cursor, 500);
      } catch {
        return; // exec 正在关闭（数据库已关闭）
      }
      if (batch.length === 0) return;
      cursor = batch[batch.length - 1]?.seq ?? cursor;
      peer.notify('events.push', batch);
    }
  };
  const unsubscribe = store.onEvent(() => flush());
  peer.state.set('unsubscribe', unsubscribe);
  peer.once('close', unsubscribe);
  setImmediate(flush);
  return { ok: true };
}

/** 工作目录当前 git 分支是否为 agent/*（自主改代码的独立分支，D29）。 */
function onAgentBranch(cwd: string): Promise<boolean> {
  // 异步：exec 与 hub 同进程时不阻塞事件循环
  return new Promise((resolveP) => {
    execFile('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', timeout: 10_000, windowsHide: true }, (error, stdout) => {
      resolveP(error === null && String(stdout).trim().startsWith('agent/'));
    });
  });
}

function cwdOf(job: StoredJob): string {
  const spec = job.spec as RunSpec;
  return typeof spec.cwd === 'string' ? spec.cwd : (job.runDir ?? process.cwd());
}

function dropUndefined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
