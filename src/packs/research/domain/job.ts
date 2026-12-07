// 科研包领域模型：作业、类别、判定与失败分类（design.md §4.1、§4.4、§4.9、§7.5、§8.1）。纯逻辑。

export type JobKind = 'run' | 'watch';
export type JobCategory = 'prep' | 'check' | 'smoke' | 'formal' | 'analysis' | 'explore';
export type JobState = 'admitting' | 'running' | 'exiting' | 'completed' | 'failed' | 'killed' | 'lost';
export type Verdict =
  | 'consistent'
  | 'self_reported_failure'
  | 'exit_contradicts_result'
  | 'scheduler_only'
  | 'allocation_gone_without_exit'
  | 'exec_vanished'
  | 'launch_failed'
  | 'stopped';
export type FailureClass = 'infra' | 'resource' | 'numeric' | 'code' | 'unknown';

export const JOB_CATEGORIES: readonly JobCategory[] = ['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'];
export const TERMINAL: ReadonlySet<JobState> = new Set(['completed', 'failed', 'killed', 'lost']);

export function isTerminal(state: JobState): boolean {
  return TERMINAL.has(state);
}

export interface RunSpec {
  command: string[] | string;
  cwd: string;
  env?: Record<string, string>;
  launcher: string; // 'local' | 'sbatch' | 模板名
  launcherArgs?: Record<string, string>;
  sbatch?: { partition?: string; gres?: string; time?: string; cpus?: number; mem?: string; extra?: string[] };
  timeoutSeconds?: number;
  /** 额外登记的日志文件（绝对路径或相对 cwd）。 */
  logs?: string[];
  /** 由 hub 的续跑动作设置（D26）：本次运行从哪个作业的 checkpoint 续跑。报告中据此标出。 */
  resumedFrom?: { jobId: string; runDir?: string };
  /** 由 hub 从交代单展开的监控规则（design.md §10.1）。 */
  watch?: import('./watch.ts').WatchRule[];
}

export interface WatchSpec {
  slurm?: { jobId: string; arrayTaskId?: number };
  runDir?: string;
  files?: string[];
  keyPattern?: string;
}

export interface JobRecord {
  id: string;
  name: string;
  kind: JobKind;
  category: JobCategory;
  spec: RunSpec | WatchSpec;
  state: JobState;
  verdict: Verdict | undefined;
  failure: FailureClass | undefined;
  failureEvidence: string | undefined;
  runDir: string | undefined;
  /** 调度句柄，例如 { pid, startTimeMs } 或 { slurmJobId }。 */
  handle: Record<string, string | number> | undefined;
  attempt: number;
  owner: string; // 提交它的会话或客户端
  user: string;
  brief: string | undefined;
  matrix: { id: string; cell: string } | undefined;
  createdAt: number;
  startedAt: number | undefined;
  endedAt: number | undefined;
  exitCode: number | undefined;
  summary: string | undefined;
}

// ---------------------------------------------------------------------------
// §7.5 交叉核对

export interface ExitEvidence {
  exitCode: number | null;
  signal: string | null;
  termination: string | null;
  childAlive: boolean;
}

export interface SelfReport {
  /** running：runkit 的 run_meta.json 仍是 running（或其他非终态），程序没有给出最终结果。 */
  status: 'succeeded' | 'failed' | 'running';
  summary?: string;
}

export interface SchedulerEvidence {
  /** 调度器认为执行环境是否还在：sbatch 作业在队列中、分配存活、本地进程存活。 */
  alive: boolean;
  /** sbatch 已结束时的 sacct 状态。 */
  finalState?: string;
  finalExitCode?: number;
}

export interface VerdictInput {
  exit: ExitEvidence | undefined;
  self: SelfReport | undefined;
  scheduler: SchedulerEvidence;
  /** alive 心跳距今的毫秒数；没有 alive 文件时为 undefined。 */
  aliveAgeMs: number | undefined;
  /** 是否由用户或系统主动停止。 */
  stopRequested: boolean;
  /** launcher 是 sbatch（可以用 sacct 兜底）。 */
  schedulerHasAccounting: boolean;
  /** 作业启动后经过的毫秒数（用于宽限）。 */
  sinceStartMs: number;
}

export interface VerdictResult {
  state: JobState | 'waiting';
  verdict?: Verdict;
  exitCode?: number;
  reason?: string;
}

export const EXEC_VANISHED_AFTER_MS = 3 * 60_000;

/** 按 design.md §7.5 的判定表给出结论；还不能判定时返回 waiting。 */
export function decideVerdict(input: VerdictInput): VerdictResult {
  const { exit, self, scheduler } = input;
  if (exit !== undefined) {
    if (input.stopRequested || exit.termination !== null) {
      return { state: 'killed', verdict: 'stopped', reason: `terminated by ${exit.termination ?? 'request'}` };
    }
    const code = exit.exitCode;
    if (code === null) {
      return { state: 'failed', verdict: 'consistent', reason: `killed by ${exit.signal ?? 'signal'}` };
    }
    // §7.5：A 为 0，但 B 为 failed，或 runkit 状态不是 complete
    if (code === 0 && self !== undefined && self.status !== 'succeeded') {
      return { state: 'failed', verdict: 'self_reported_failure', exitCode: code, reason: self.summary ?? 'program reported failure' };
    }
    if (code !== 0 && self?.status === 'succeeded') {
      return { state: 'failed', verdict: 'exit_contradicts_result', exitCode: code, reason: `exit ${code} but program reported success` };
    }
    return { state: code === 0 ? 'completed' : 'failed', verdict: 'consistent', exitCode: code };
  }
  // 没有 exit.json
  if (!scheduler.alive) {
    if (input.schedulerHasAccounting && scheduler.finalState !== undefined) {
      const ok = scheduler.finalState === 'COMPLETED' && (scheduler.finalExitCode ?? 0) === 0;
      const out: VerdictResult = {
        state: ok ? 'completed' : scheduler.finalState === 'CANCELLED' ? 'killed' : 'failed',
        verdict: 'scheduler_only',
        reason: `no exit record; scheduler state ${scheduler.finalState}`,
      };
      if (scheduler.finalExitCode !== undefined) out.exitCode = scheduler.finalExitCode;
      return out;
    }
    if (input.schedulerHasAccounting) return { state: 'waiting' }; // sacct 还没给出终态
    if (input.stopRequested) return { state: 'killed', verdict: 'stopped', reason: 'stopped; execution environment ended without an exit record' };
    return { state: 'lost', verdict: 'allocation_gone_without_exit', reason: 'execution environment ended without an exit record' };
  }
  if (input.aliveAgeMs !== undefined && input.aliveAgeMs > EXEC_VANISHED_AFTER_MS) {
    return { state: 'lost', verdict: 'exec_vanished', reason: `heartbeat stale for ${Math.round(input.aliveAgeMs / 1000)}s` };
  }
  if (input.aliveAgeMs === undefined && input.sinceStartMs > EXEC_VANISHED_AFTER_MS && !input.schedulerHasAccounting) {
    return { state: 'lost', verdict: 'exec_vanished', reason: 'no heartbeat after start' };
  }
  return { state: 'waiting' };
}

// ---------------------------------------------------------------------------
// §8.1 失败分类（规则，确定性）

export interface ClassifyInput {
  verdict: Verdict | undefined;
  schedulerState: string | undefined;
  /** 日志末尾若干行（stderr、stdout、run.log）。 */
  logTail: readonly string[];
  /** 指标中出现 NaN/Inf。 */
  nonfiniteMetric: boolean;
  selfSummary: string | undefined;
  exitCode: number | undefined;
  /** 项目扩展的文本特征：类别 → 正则源码列表。 */
  extraPatterns?: Partial<Record<FailureClass, readonly string[]>>;
}

export interface Classification {
  failure: FailureClass;
  evidence: string;
}

const INFRA_STATES = new Set(['NODE_FAIL', 'PREEMPTED', 'BOOT_FAIL']);
/** 文件系统、网络、节点通信类错误：与代码无关，可以原样重跑（例如 BeeGFS 的 Errno 70）。 */
const INFRA_TEXT = [
  /Communication error on send|\[Errno 70\]/i,
  /Stale file handle|\[Errno 116\]/i,
  /Transport endpoint is not connected|\[Errno 107\]/i,
  /NCCL[^\n]{0,80}(Watchdog caught collective operation timeout|unhandled system error|remote process exited)/i,
  /slurm_load_jobs error: Socket timed out/i,
];
const RESOURCE_STATES = new Set(['OUT_OF_MEMORY', 'OUT_OF_ME', 'TIMEOUT', 'DEADLINE']);
const RESOURCE_TEXT = [/CUDA out of memory/i, /OutOfMemoryError/, /No space left on device/i, /Killed\s*$/, /oom-kill/i, /DUE TO TIME LIMIT/i];
const NUMERIC_TEXT = [/\bloss\b[^\n]{0,40}\bnan\b/i, /\bnan\b[^\n]{0,20}\bloss\b/i, /\binf\b[^\n]{0,20}(loss|grad)/i];
const CODE_TEXT = [/^Traceback \(most recent call last\)/, /^\s*\w+(Error|Exception): /, /: line \d+: .*(command not found|syntax error)/, /^panic: /];

function firstMatch(lines: readonly string[], patterns: readonly RegExp[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? '';
    if (patterns.some((p) => p.test(line))) return line.trim().slice(0, 300);
  }
  return undefined;
}

/** 按顺序匹配：infra → resource → numeric → code → unknown。 */
export function classifyFailure(input: ClassifyInput): Classification {
  const extra = (cls: FailureClass): RegExp[] => (input.extraPatterns?.[cls] ?? []).map((s) => new RegExp(s, 'i'));
  if (input.schedulerState !== undefined && INFRA_STATES.has(input.schedulerState)) {
    return { failure: 'infra', evidence: `sacct State=${input.schedulerState}` };
  }
  if (input.verdict === 'allocation_gone_without_exit') return { failure: 'infra', evidence: 'allocation ended without exit record' };
  const infraText = firstMatch(input.logTail, [...INFRA_TEXT, ...extra('infra')]);
  if (infraText !== undefined) return { failure: 'infra', evidence: infraText };
  if (input.schedulerState !== undefined && RESOURCE_STATES.has(input.schedulerState)) {
    return { failure: 'resource', evidence: `sacct State=${input.schedulerState}` };
  }
  const resourceText = firstMatch(input.logTail, [...RESOURCE_TEXT, ...extra('resource')]);
  if (resourceText !== undefined) return { failure: 'resource', evidence: resourceText };
  if (input.nonfiniteMetric) return { failure: 'numeric', evidence: 'non-finite metric value' };
  const numericText = firstMatch(input.logTail, [...NUMERIC_TEXT, ...extra('numeric')]);
  if (numericText !== undefined) return { failure: 'numeric', evidence: numericText };
  if (input.selfSummary !== undefined && /\b(nan|inf)\b/i.test(input.selfSummary)) return { failure: 'numeric', evidence: input.selfSummary };
  const codeText = firstMatch(input.logTail, [...CODE_TEXT, ...extra('code')]);
  if (codeText !== undefined && (input.exitCode ?? 1) !== 0) return { failure: 'code', evidence: codeText };
  if (codeText !== undefined && input.verdict === 'self_reported_failure') return { failure: 'code', evidence: codeText };
  return { failure: 'unknown', evidence: input.selfSummary ?? (input.exitCode !== undefined ? `exit ${input.exitCode}` : 'no evidence') };
}

/** 只有 infra 可以自动原样重跑；其他类别在代码里写死不允许（design.md §8.2）。 */
export function autoRetryAllowed(failure: FailureClass): boolean {
  return failure === 'infra';
}
