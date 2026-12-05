// ao.run.v1 运行目录契约（design.md §7.1）。exec 角色与 ao-exec 共用这些类型。
// 只放类型与常量，不做 IO。

export const RUN_CONTRACT = 'ao.run.v1';

/** 运行目录中的固定文件名。 */
export const RUN_FILES = {
  spec: 'spec.json',
  start: 'start.json',
  stdout: 'stdout.log',
  stderr: 'stderr.log',
  alive: 'alive',
  exit: 'exit.json',
} as const;

/** 注入到被执行程序的环境变量。 */
export const RUN_ENV = {
  runDir: 'PI_AO_RUN_DIR',
  runId: 'PI_AO_RUN_ID',
  logLib: 'PI_AO_LOG_LIB',
} as const;

/** ao-exec 每隔多久 touch 一次 alive（毫秒）。 */
export const ALIVE_INTERVAL_MS = 30_000;
/** 收到 SIGTERM 后必须在多久内写出 exit.json（毫秒）。 */
export const TERM_EXIT_RECORD_DEADLINE_MS = 4_000;

/** spec.json：由 exec 在启动前写入。 */
export interface RunSpecFile {
  contract: typeof RUN_CONTRACT;
  runId: string;
  jobId: string;
  name: string;
  category: string;
  command: string[] | string;
  cwd: string;
  launcher: string;
  createdAt: string; // ISO 8601
  brief?: string;
  matrix?: { id: string; cell: string };
  /** 从 checkpoint 续跑时的来源作业（D26）。 */
  resumedFrom?: { jobId: string; runDir?: string };
  attempt: number;
}

/** start.json：ao-exec 启动子进程后原子写入。 */
export interface RunStartFile {
  contract: typeof RUN_CONTRACT;
  runId: string;
  host: string;
  /** ao-exec 自身的 pid。 */
  pid: number;
  /** 子进程（被包装命令）的 pid。 */
  childPid: number;
  startedAt: string; // ISO 8601
  platform: NodeJS.Platform;
  /** SLURM_JOB_ID、SLURM_STEP_ID、SLURM_NODELIST 等，存在才记录。 */
  slurm?: Record<string, string>;
}

/** exit.json：子进程结束（或收到终止信号后的期限内）原子写入。 */
export interface RunExitFile {
  contract: typeof RUN_CONTRACT;
  runId: string;
  /** 子进程退出码；被信号杀死时为 null。 */
  exitCode: number | null;
  /** 子进程收到的信号名，例如 "SIGKILL"；正常退出时为 null。 */
  signal: string | null;
  /** ao-exec 自己收到的终止信号（被要求停止时），否则为 null。 */
  termination: string | null;
  /** 写 exit.json 时子进程是否仍存活（只在终止期限内被迫先写记录时为 true）。 */
  childAlive: boolean;
  endedAt: string; // ISO 8601
  durationMs: number;
}
