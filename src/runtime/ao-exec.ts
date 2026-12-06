// ao-exec：按 ao.run.v1 运行目录契约（design.md §7.1–§7.2）包装一个命令。
//
//   ao-exec --run <runDir> [--run-id <id>] [--shell] -- <cmd> [args...]
//
// - 注入 PI_AO_RUN_DIR / PI_AO_RUN_ID，保留继承的环境变量。
// - 子进程在 POSIX 上自成进程组；stdout/stderr 实时 tee 到 runDir 与 ao-exec 自身输出。
// - start.json / exit.json 原子写入；exit.json 恰好写一次。
// - alive 立即 touch，之后每 ALIVE_INTERVAL_MS touch 一次（可用环境变量 PI_AO_ALIVE_INTERVAL_MS 覆盖）。
// - PI_AO_EXEC_ECHO=0 时不回显子进程输出到自身 stdout/stderr（仍写日志文件）；该变量不传给子进程。
// - 收到 SIGTERM/SIGINT/SIGHUP：转发给子进程组；子进程在期限内未退出时先写 exit.json（childAlive: true），
//   再强制终止并退出。
// - 退出码原样传回；子进程被信号杀死时重新发出同一信号，失败则以 128+signo 退出。

import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../kernel/common/atomic-file.ts';
import {
  ALIVE_INTERVAL_MS,
  RUN_CONTRACT,
  RUN_ENV,
  RUN_FILES,
  TERM_EXIT_RECORD_DEADLINE_MS,
  type RunExitFile,
  type RunStartFile,
} from '../packs/research/run-contract.ts';
import { signalProcessGroup, terminateTree } from './windows-tree.ts';

/** 覆盖 alive 心跳间隔（毫秒）的环境变量。 */
export const ALIVE_INTERVAL_ENV = 'PI_AO_ALIVE_INTERVAL_MS';
/**
 * 设为 `0` 时不把子进程输出回显到 ao-exec 自身 stdout/stderr（仍写 stdout.log/stderr.log）。
 * 供后台或 sbatch launcher 使用，避免重复日志；不传给子进程。
 */
export const EXEC_ECHO_ENV = 'PI_AO_EXEC_ECHO';
/** 写 exit.json 相对 TERM_EXIT_RECORD_DEADLINE_MS 预留的余量：fsync + rename 在共享盘上也需要时间。 */
export const EXIT_RECORD_MARGIN_MS = 500;
/** 写出 childAlive 记录后，再等多久发 SIGKILL。总计约 4.5 s，早于常见的 5 s SIGKILL 补发。 */
export const FORCE_KILL_GRACE_MS = 1_000;
/** 子进程退出后等待两个管道结束的上限。 */
export const PIPE_DRAIN_MS = 200;
/** 记录到 start.json 的 Slurm 环境变量。 */
export const SLURM_ENV_KEYS = [
  'SLURM_JOB_ID',
  'SLURM_STEP_ID',
  'SLURM_NODELIST',
  'SLURM_ARRAY_TASK_ID',
  'SLURMD_NODENAME',
] as const;

const FORWARDED_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
type ForwardedSignal = (typeof FORWARDED_SIGNALS)[number];

const NO_RERAISE = new Set<string>(['SIGUSR1', 'SIGPIPE']);

const USAGE = 'usage: ao-exec --run <runDir> [--run-id <id>] [--shell] -- <cmd> [args...]';

export interface AoExecArgs {
  runDir: string;
  runId: string;
  shell: boolean;
  command: string[];
}

export interface AoExecOutcome {
  /** ao-exec 应使用的退出码（信号退出时为 128+signo）。 */
  code: number;
  /** 需要重新发出的信号（子进程被该信号杀死，或 ao-exec 自己被要求终止且子进程未按时退出）。 */
  reraise: NodeJS.Signals | null;
}

export function parseArgs(argv: readonly string[]): AoExecArgs {
  let runDir: string | undefined;
  let runId: string | undefined;
  let shell = false;
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index] ?? '';
    if (arg === '--') break;
    if (arg === '--shell') shell = true;
    else if (arg === '--run' || arg === '--run-id') {
      const value = argv[index + 1];
      if (value === undefined || value === '--') throw new Error(`${arg} requires a value`);
      if (arg === '--run') runDir = value;
      else runId = value;
      index++;
    } else if (arg.startsWith('--run=')) runDir = arg.slice('--run='.length);
    else if (arg.startsWith('--run-id=')) runId = arg.slice('--run-id='.length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (index >= argv.length) throw new Error('missing -- before the command');
  const command = argv.slice(index + 1);
  if (runDir === undefined || runDir.length === 0) throw new Error('--run is required');
  if (command.length === 0) throw new Error('missing command after --');
  if (shell && command.length !== 1) throw new Error('--shell expects exactly one command string after --');
  const resolved = path.resolve(runDir);
  const id = runId ?? path.basename(resolved);
  if (id.length === 0) throw new Error('cannot derive run id; pass --run-id');
  return { runDir: resolved, runId: id, shell, command };
}

/**
 * 输出写进文件而不是终端，多数程序会因此关掉颜色。默认让常见的 Python/Node 工具照样输出颜色
 * （/ao 日志页用无头终端渲染）。作业自己的 env 优先；设置了 NO_COLOR 时完全不强制。
 */
export function colorEnvDefaults(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env['NO_COLOR'] !== undefined) return {};
  const out: NodeJS.ProcessEnv = { FORCE_COLOR: '1', PY_COLORS: '1', CLICOLOR_FORCE: '1', COLUMNS: '120' };
  if (env['TERM'] === undefined || env['TERM'] === 'dumb') out['TERM'] = 'xterm-256color';
  return out;
}

function aliveIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = env[ALIVE_INTERVAL_ENV];
  if (raw === undefined || raw.trim() === '') return ALIVE_INTERVAL_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 10 ? Math.floor(value) : ALIVE_INTERVAL_MS;
}

function slurmInfo(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const info: Record<string, string> = {};
  for (const key of SLURM_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined && value !== '') info[key] = value;
  }
  return Object.keys(info).length > 0 ? info : undefined;
}

function stamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function diag(message: string): void {
  try {
    process.stderr.write(`${stamp()} [ao-exec] ${message}\n`);
  } catch {
    // 自身 stderr 不可写时放弃诊断输出。
  }
}

function touch(file: string): void {
  try {
    const now = new Date();
    try {
      fs.utimesSync(file, now, now);
    } catch {
      fs.closeSync(fs.openSync(file, 'a', 0o600));
      fs.utimesSync(file, now, now);
    }
  } catch (error) {
    diag(`alive touch failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 自身 fd 与日志文件是同一个文件（如 sbatch --output 指向 stdout.log）时，不再重复写文件。 */
function sameFile(fd: number, file: string): boolean {
  try {
    const a = fs.fstatSync(fd);
    const b = fs.statSync(file);
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

class Tee {
  private fd: number | undefined;
  private readonly out: NodeJS.WriteStream | undefined;

  /** out 为 undefined 时不回显，只写日志文件。 */
  constructor(file: string, out: NodeJS.WriteStream | undefined, ownFd: number) {
    this.out = out;
    // 只有回显时才能依赖自身 fd 写入同一文件；不回显时始终写文件。
    if (out === undefined || !sameFile(ownFd, file)) this.fd = fs.openSync(file, 'a', 0o600);
  }

  write(chunk: Buffer): void {
    if (this.fd !== undefined) {
      try {
        fs.writeSync(this.fd, chunk);
      } catch (error) {
        diag(`log write failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.out === undefined) return;
    try {
      this.out.write(chunk);
    } catch {
      // EPIPE 等：日志文件仍然完整。
    }
  }

  close(): void {
    if (this.fd === undefined) return;
    try {
      fs.closeSync(this.fd);
    } catch {
      // 忽略。
    }
    this.fd = undefined;
  }
}

/** Windows 上作业输出的编码：Python 按 UTF-8 写 stdout（否则按 GBK 等代码页，日志按 UTF-8 读出乱码）。已设置的不覆盖。 */
function windowsUtf8Env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  if (out['PYTHONUTF8'] === undefined) out['PYTHONUTF8'] = '1';
  if (out['PYTHONIOENCODING'] === undefined) out['PYTHONIOENCODING'] = 'utf-8';
  return out;
}

/**
 * cmd /c 的命令行：先把（隐藏的）控制台代码页切到 UTF-8，再由一个新的 cmd 运行脚本。cmd 在解析一行时就定下了输出编码，
 * 同一行里 chcp 之后的 echo 仍按旧代码页（GBK 等）输出，所以要嵌一层；之后启动的程序也看到 UTF-8 代码页。
 * 脚本里的双引号是奇数个时外层的引号会配错，这时不嵌套（输出可能是本地代码页）。
 */
export function windowsUtf8Script(comspec: string, script: string): string {
  if ((script.match(/"/g)?.length ?? 0) % 2 !== 0) return `"${script}"`;
  const inner = /\s/.test(comspec) ? `"${comspec}"` : comspec;
  return `"chcp 65001 >nul & ${inner} /d /s /c "${script}""`;
}

function spawnChild(args: AoExecArgs, env: NodeJS.ProcessEnv): ChildProcess {
  const windows = process.platform === 'win32';
  const stdio: StdioOptions = [process.stdin.isTTY === true ? 'inherit' : 'ignore', 'pipe', 'pipe'];
  const common = { env: windows ? windowsUtf8Env(env) : env, stdio, detached: !windows, windowsHide: true } as const;
  if (args.shell) {
    const script = args.command[0] ?? '';
    if (windows) {
      const comspec = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe';
      return spawn(comspec, ['/d', '/s', '/c', windowsUtf8Script(comspec, script)], { ...common, windowsVerbatimArguments: true });
    }
    // 优先 bash：日志库 ao_log.sh 依赖 bash；没有 bash 时退回 /bin/sh
    const shell = ['/bin/bash', '/usr/bin/bash'].find((p) => fs.existsSync(p)) ?? '/bin/sh';
    return spawn(shell, ['-c', script], common);
  }
  const [file, ...rest] = args.command;
  return spawn(file ?? '', rest, common);
}

function waitStreamEnd(stream: NodeJS.ReadableStream | null): Promise<void> {
  if (stream === null) return Promise.resolve();
  return new Promise((resolve) => {
    const readable = stream as NodeJS.ReadableStream & { readableEnded?: boolean; destroyed?: boolean };
    if (readable.readableEnded === true || readable.destroyed === true) {
      resolve();
      return;
    }
    stream.once('end', () => resolve());
    stream.once('close', () => resolve());
    stream.once('error', () => resolve());
  });
}

function signalNumber(signal: string): number {
  const value = (os.constants.signals as Record<string, number | undefined>)[signal];
  return value ?? 1;
}

/** 运行 ao-exec；不调用 process.exit，也不重新发出信号。 */
export async function runAoExec(argv: readonly string[]): Promise<AoExecOutcome> {
  let args: AoExecArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`ao-exec: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`);
    return { code: 2, reraise: null };
  }

  const { runDir, runId } = args;
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const file = (name: string): string => path.join(runDir, name);
  const env: NodeJS.ProcessEnv = { ...colorEnvDefaults(process.env), ...process.env, [RUN_ENV.runDir]: runDir, [RUN_ENV.runId]: runId };
  delete env[EXEC_ECHO_ENV];
  const echo = process.env[EXEC_ECHO_ENV] !== '0';
  const startedAtMs = Date.now();

  const stdoutTee = new Tee(file(RUN_FILES.stdout), echo ? process.stdout : undefined, 1);
  const stderrTee = new Tee(file(RUN_FILES.stderr), echo ? process.stderr : undefined, 2);
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);

  let exitWritten = false;
  let termination: ForwardedSignal | null = null;
  const writeExit = (record: Omit<RunExitFile, 'contract' | 'runId' | 'endedAt' | 'durationMs'>): void => {
    if (exitWritten) return;
    exitWritten = true;
    const endedAtMs = Date.now();
    const exit: RunExitFile = {
      contract: RUN_CONTRACT,
      runId,
      ...record,
      endedAt: new Date(endedAtMs).toISOString(),
      durationMs: endedAtMs - startedAtMs,
    };
    try {
      writeFileAtomic(file(RUN_FILES.exit), `${JSON.stringify(exit, null, 2)}\n`);
    } catch (error) {
      diag(`exit.json write failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  let child: ChildProcess;
  try {
    child = spawnChild(args, env);
  } catch (error) {
    return spawnFailed(error);
  }

  // 启动失败（如 ENOENT）时 pid 为 undefined，随后触发 error 事件。
  if (child.pid === undefined) {
    const error = await new Promise<unknown>((resolve) => {
      child.once('error', resolve);
    });
    return spawnFailed(error);
  }
  const childPid = child.pid;

  function spawnFailed(error: unknown): AoExecOutcome {
    const message = `ao-exec: failed to start command: ${error instanceof Error ? error.message : String(error)}\n`;
    stderrTee.write(Buffer.from(message));
    writeExit({ exitCode: 127, signal: null, termination: null, childAlive: false });
    stdoutTee.close();
    stderrTee.close();
    return { code: 127, reraise: null };
  }

  child.stdout?.on('data', (chunk: Buffer) => stdoutTee.write(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderrTee.write(chunk));
  child.on('error', (error) => diag(`child error: ${error.message}`));

  const childExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  let childExited = false;
  void childExit.then(() => {
    childExited = true;
  });

  const forward = (signal: NodeJS.Signals): void => {
    if (process.platform === 'win32') {
      void terminateTree(childPid, { graceMs: TERM_EXIT_RECORD_DEADLINE_MS - EXIT_RECORD_MARGIN_MS });
      return;
    }
    if (!signalProcessGroup(childPid, signal)) {
      try {
        child.kill(signal);
      } catch {
        // 子进程已退出。
      }
    }
  };
  const forceKill = (): void => {
    if (process.platform === 'win32') void terminateTree(childPid, { force: true });
    else if (!signalProcessGroup(childPid, 'SIGKILL')) child.kill('SIGKILL');
  };

  let deadlineReached: (() => void) | undefined;
  const deadline = new Promise<void>((resolve) => {
    deadlineReached = resolve;
  });
  const timers: NodeJS.Timeout[] = [];
  const onSignal = (signal: ForwardedSignal): void => {
    if (termination === null) {
      termination = signal;
      diag(`received ${signal}; forwarding to child group ${childPid}`);
      timers.push(setTimeout(() => deadlineReached?.(), TERM_EXIT_RECORD_DEADLINE_MS - EXIT_RECORD_MARGIN_MS));
    }
    forward(signal);
  };
  const handlers = new Map<ForwardedSignal, () => void>();
  for (const signal of FORWARDED_SIGNALS) {
    const handler = (): void => onSignal(signal);
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  // 信号处理已就绪后再写 start.json：读端看到 start.json 即可安全发送终止信号。
  const start: RunStartFile = {
    contract: RUN_CONTRACT,
    runId,
    host: os.hostname(),
    pid: process.pid,
    childPid,
    startedAt: new Date(startedAtMs).toISOString(),
    platform: process.platform,
  };
  const slurm = slurmInfo(process.env);
  if (slurm !== undefined) start.slurm = slurm;
  try {
    writeFileAtomic(file(RUN_FILES.start), `${JSON.stringify(start, null, 2)}\n`);
  } catch (error) {
    diag(`start.json write failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const aliveFile = file(RUN_FILES.alive);
  touch(aliveFile);
  const aliveTimer = setInterval(() => touch(aliveFile), aliveIntervalMs(process.env));

  const cleanup = (): void => {
    clearInterval(aliveTimer);
    for (const timer of timers) clearTimeout(timer);
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
  };

  const first = await Promise.race([
    childExit.then((r) => ({ kind: 'exit' as const, ...r })),
    deadline.then(() => ({ kind: 'deadline' as const })),
  ]);

  if (first.kind === 'deadline' && !childExited) {
    // 期限已到而子进程仍在：先留下记录，再强制终止。
    writeExit({ exitCode: null, signal: null, termination, childAlive: true });
    diag(`child ${childPid} still alive at deadline; exit.json written, SIGKILL in ${FORCE_KILL_GRACE_MS}ms`);
    const graceOver = new Promise<void>((resolve) => timers.push(setTimeout(resolve, FORCE_KILL_GRACE_MS)));
    await Promise.race([childExit, graceOver]);
    forceKill();
    await Promise.race([childExit, new Promise<void>((resolve) => timers.push(setTimeout(resolve, 1_000)))]);
    destroyPipes(child);
    cleanup();
    stdoutTee.close();
    stderrTee.close();
    const signal: NodeJS.Signals = termination ?? 'SIGTERM';
    return { code: 128 + signalNumber(signal), reraise: signal };
  }

  const result = await childExit;
  await Promise.race([
    Promise.all([waitStreamEnd(child.stdout), waitStreamEnd(child.stderr)]),
    new Promise<void>((resolve) => timers.push(setTimeout(resolve, PIPE_DRAIN_MS))),
  ]);
  destroyPipes(child);
  writeExit({ exitCode: result.code, signal: result.signal, termination, childAlive: false });
  cleanup();
  stdoutTee.close();
  stderrTee.close();
  if (result.signal !== null) {
    // SIGUSR1 在 Node 中会启动调试器而不是终止进程，SIGPIPE 被 Node 忽略：这两种只用 128+signo 退出。
    const reraise = NO_RERAISE.has(result.signal) ? null : result.signal;
    return { code: 128 + signalNumber(result.signal), reraise };
  }
  return { code: result.code ?? 1, reraise: null };
}

function destroyPipes(child: ChildProcess): void {
  // 孙进程可能仍持有管道；不再等待它们。
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/** 运行 ao-exec 并返回退出码（被信号杀死时为 128+signo）。 */
export async function main(argv: string[]): Promise<number> {
  return (await runAoExec(argv)).code;
}

function flushOwnOutput(): Promise<void> {
  const flush = (stream: NodeJS.WriteStream): Promise<void> =>
    new Promise((resolve) => {
      try {
        if (!stream.write('', () => resolve())) stream.once('drain', () => resolve());
      } catch {
        resolve();
      }
    });
  return Promise.race([
    Promise.all([flush(process.stdout), flush(process.stderr)]).then(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref()),
  ]);
}

async function runAsScript(): Promise<void> {
  const outcome = await runAoExec(process.argv.slice(2));
  await flushOwnOutput();
  if (outcome.reraise !== null && process.platform !== 'win32') {
    const signal = outcome.reraise;
    process.removeAllListeners(signal);
    try {
      process.kill(process.pid, signal);
    } catch {
      // 落到下面的 exit。
    }
    // 信号可能被忽略（如继承的 SIG_IGN）；给它一点时间，然后退回 128+signo。
    setTimeout(() => process.exit(outcome.code), 100);
    return;
  }
  process.exitCode = outcome.code;
  // 正常让事件循环排空；若有残留句柄，1 秒后强制退出。
  setTimeout(() => process.exit(outcome.code), 1_000).unref();
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isDirectRun()) {
  runAsScript().catch((error: unknown) => {
    diag(`fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exit(1);
  });
}
