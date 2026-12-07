// launcher：把 ao-exec 包装后的命令送进执行环境（design.md §7.3、§7.4、§7.6）。
// launcher 退出只代表命令已送出，不代表完成。

import { spawn } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RunSpec, SchedulerEvidence } from '../domain/job.ts';
import { RUN_ENV } from '../run-contract.ts';
import type { Slurm } from './slurm.ts';
import { jobOutcome } from './slurm.ts';
import { terminateTree } from '../../../runtime/windows-tree.ts';

export interface AoExecCommand {
  /** 执行节点上可用的 node 可执行文件。 */
  node: string;
  /** ao-exec.mjs 的路径（执行节点上可见）。 */
  script: string;
}

export interface LaunchRequest {
  jobId: string;
  name: string;
  runId: string;
  runDir: string;
  spec: RunSpec;
  aoExec: AoExecCommand;
  /** 注入 PI_AO_LOG_LIB 的目录。 */
  logLibDir: string;
  /**
   * 只在本次启动时注入子进程环境的机密变量（例如 hub 下发的模型 key）。
   * 只存在于内存：不写 spec.json、作业记录、日志或脚本文件；需要落盘的 launcher（sbatch）拒绝它。
   */
  secretEnv?: Record<string, string>;
}

export type Handle = Record<string, string | number>;

export interface Launcher {
  readonly name: string;
  /** 送出命令；返回调度句柄。 */
  launch(request: LaunchRequest): Promise<Handle>;
  /** 执行环境是否还在。 */
  probe(handle: Handle): Promise<SchedulerEvidence>;
  /** 停止。只有在 hub 审批通过（或 local）后才会被调用。 */
  stop(handle: Handle): Promise<void>;
  /** 有调度器记账（sacct）可兜底判定。 */
  readonly hasAccounting: boolean;
  /** 是否占用新的调度器作业名额（模板 launcher 放进已有分配，不占）。 */
  readonly consumesSchedulerJob: boolean;
}

function aoExecArgs(req: LaunchRequest): string[] {
  const args = [req.aoExec.script, '--run', req.runDir, '--run-id', req.runId];
  if (typeof req.spec.command === 'string') return [...args, '--shell', '--', req.spec.command];
  return [...args, '--', ...req.spec.command];
}

function childEnv(req: LaunchRequest): NodeJS.ProcessEnv {
  return { ...process.env, ...(req.spec.env ?? {}), ...(req.secretEnv ?? {}), [RUN_ENV.logLib]: join(req.logLibDir) };
}

/** sbatch 与模板 launcher 只在 POSIX 执行节点上可用（design.md §17）；Windows 上明确拒绝。 */
function assertPosixLauncher(name: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') throw new Error(`launcher ${name} is POSIX-only (Slurm); use launcher "local" on Windows`);
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------

export class LocalLauncher implements Launcher {
  readonly name = 'local';
  readonly hasAccounting = false;
  readonly consumesSchedulerJob = false;

  async launch(req: LaunchRequest): Promise<Handle> {
    const child = spawn(req.aoExec.node, aoExecArgs(req), {
      cwd: req.spec.cwd,
      env: { ...childEnv(req), PI_AO_EXEC_ECHO: '0' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    const pid = await new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => resolve(child.pid ?? -1));
    });
    child.unref();
    return { pid, startedAt: Date.now() };
  }

  async probe(handle: Handle): Promise<SchedulerEvidence> {
    return { alive: typeof handle['pid'] === 'number' && pidAlive(handle['pid']) };
  }

  async stop(handle: Handle): Promise<void> {
    const pid = handle['pid'];
    if (typeof pid !== 'number') return;
    if (process.platform === 'win32') {
      // Windows 上 process.kill(pid, 'SIGTERM') 等同 TerminateProcess：只杀 ao-exec，子进程成为孤儿。
      // 改用 taskkill /T 终止整棵进程树；ao-exec 来不及写 exit.json，判定走“stopRequested + 无退出记录 → killed/stopped”。
      if (pidAlive(pid)) await terminateTree(pid, { graceMs: 2_000 });
      return;
    }
    try {
      process.kill(pid, 'SIGTERM'); // ao-exec 自己转发给子进程组，并在期限内写 exit.json
    } catch {
      // 已退出
    }
  }
}

// ---------------------------------------------------------------------------

export class SbatchLauncher implements Launcher {
  readonly name = 'sbatch';
  readonly hasAccounting = true;
  readonly consumesSchedulerJob = true;
  readonly #slurm: Slurm;

  constructor(slurm: Slurm) {
    this.#slurm = slurm;
  }

  async launch(req: LaunchRequest): Promise<Handle> {
    assertPosixLauncher(this.name);
    // sbatch 脚本是落盘的文件：机密变量不能写进去，也不经这个 launcher 下发
    if (req.secretEnv !== undefined && Object.keys(req.secretEnv).length > 0) throw new Error('launcher sbatch cannot carry secret environment variables (they would be written into job.sbatch); use launcher "local"');
    const script = join(req.runDir, 'job.sbatch');
    const vars = { ...(req.spec.env ?? {}), [RUN_ENV.logLib]: req.logLibDir, PI_AO_EXEC_ECHO: '0' };
    for (const k of Object.keys(vars)) {
      // 变量名原样写进脚本，必须是合法的 shell 标识符，否则会注入命令
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`invalid environment variable name ${JSON.stringify(k)}`);
    }
    const exports = Object.entries(vars)
      .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
      .join('\n');
    const body = [
      '#!/bin/bash',
      `#SBATCH --job-name=${sanitizeJobName(req.name)}`,
      `#SBATCH --output=${join(req.runDir, 'slurm.out')}`,
      `#SBATCH --error=${join(req.runDir, 'slurm.out')}`,
      exports,
      `exec ${[req.aoExec.node, ...aoExecArgs(req)].map(shellQuote).join(' ')}`,
      '',
    ].join('\n');
    writeFileSync(script, body, { mode: 0o700 });
    chmodSync(script, 0o700);
    const s = req.spec.sbatch ?? {};
    const args: string[] = ['--export=ALL'];
    if (s.partition !== undefined) args.push(`--partition=${s.partition}`);
    if (s.gres !== undefined) args.push(`--gres=${s.gres}`);
    if (s.time !== undefined) args.push(`--time=${s.time}`);
    if (s.cpus !== undefined) args.push(`--cpus-per-task=${s.cpus}`);
    if (s.mem !== undefined) args.push(`--mem=${s.mem}`);
    args.push(...(s.extra ?? []));
    const id = await this.#slurm.submit(script, args, req.spec.cwd);
    return { slurmJobId: id };
  }

  async probe(handle: Handle): Promise<SchedulerEvidence> {
    const id = String(handle['slurmJobId'] ?? '');
    const queue = await this.#slurm.queue([id]);
    const live = queue.find((q) => q.id === id);
    if (live !== undefined && !/^(COMPLETED|FAILED|CANCELLED|TIMEOUT|NODE_FAIL|PREEMPTED|OUT_OF_MEMORY|BOOT_FAIL|DEADLINE)$/.test(live.state)) {
      return { alive: true };
    }
    const outcome = jobOutcome(await this.#slurm.accounting([id]), id);
    if (!outcome.terminal) return { alive: true }; // 刚结束、sacct 尚未落账：视为仍在
    const ev: SchedulerEvidence = { alive: false };
    if (outcome.state !== undefined) ev.finalState = outcome.state;
    if (outcome.exitCode !== undefined) ev.finalExitCode = outcome.exitCode;
    return ev;
  }

  async stop(handle: Handle): Promise<void> {
    // 只取消本插件提交的这个作业；调用前 hub 已完成审批（design.md §7.6）
    const id = String(handle['slurmJobId'] ?? '');
    if (!/^\d+$/.test(id)) return;
    await this.#slurm.cancel(id);
  }
}

// ---------------------------------------------------------------------------

export interface TemplateConfig {
  argv: string[];
  handle?: Record<string, string>;
  /** 停止命令模板；未声明则不支持停止。 */
  stop?: string[] | null;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => {
    const v = vars[key];
    if (v === undefined) throw new Error(`template placeholder {${key}} is not provided`);
    return v;
  });
}

export class TemplateLauncher implements Launcher {
  readonly name: string;
  readonly hasAccounting = false;
  readonly consumesSchedulerJob = false;
  readonly #config: TemplateConfig;
  readonly #slurm: Slurm;

  constructor(name: string, config: TemplateConfig, slurm: Slurm) {
    this.name = name;
    this.#config = config;
    this.#slurm = slurm;
  }

  #vars(req: LaunchRequest): Record<string, string> {
    return { ...(req.spec.launcherArgs ?? {}), cwd: req.spec.cwd, runDir: req.runDir, runId: req.runId, name: req.name };
  }

  async launch(req: LaunchRequest): Promise<Handle> {
    assertPosixLauncher(this.name);
    const vars = this.#vars(req);
    const prefix = this.#config.argv.map((a) => fill(a, vars));
    const [file, ...rest] = prefix;
    if (file === undefined) throw new Error(`launcher ${this.name} has an empty argv`);
    const args = [...rest, req.aoExec.node, ...aoExecArgs(req)];
    const env = { ...childEnv(req), PI_AO_EXEC_ECHO: '0' };
    const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const p = spawn(file, args, { cwd: req.spec.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let output = '';
      p.stdout.on('data', (d: Buffer) => (output += d.toString('utf8')));
      p.stderr.on('data', (d: Buffer) => (output += d.toString('utf8')));
      p.once('error', reject);
      p.once('exit', (c) => resolve({ code: c, output }));
    });
    if (code !== 0) throw new Error(`launcher ${this.name} exited ${code}: ${output.trim().slice(-500)}`);
    const handle: Handle = { launcher: this.name };
    for (const [k, v] of Object.entries(this.#config.handle ?? {})) handle[k] = fill(v, vars);
    return handle;
  }

  async probe(handle: Handle): Promise<SchedulerEvidence> {
    const alloc = handle['slurmJobId'];
    if (alloc === undefined) return { alive: true }; // 无句柄时只能依赖 alive 心跳
    const queue = await this.#slurm.queue([String(alloc)]);
    return { alive: queue.some((q) => q.id === String(alloc) && q.state === 'RUNNING') };
  }

  async stop(handle: Handle): Promise<void> {
    const stop = this.#config.stop;
    if (stop === undefined || stop === null || stop.length === 0) throw new Error(`launcher ${this.name} does not support stopping tasks`);
    const vars = Object.fromEntries(Object.entries(handle).map(([k, v]) => [k, String(v)]));
    const [file, ...args] = stop.map((a) => fill(a, vars));
    if (file === undefined) return;
    await new Promise<void>((resolve) => {
      const p = spawn(file, args, { stdio: 'ignore', windowsHide: true });
      p.once('exit', () => resolve());
      p.once('error', () => resolve());
    });
  }
}

export function shellQuote(value: string): string {
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sanitizeJobName(name: string): string {
  return name.replace(/[^\w.-]+/g, '-').slice(0, 64) || 'ao-job';
}
