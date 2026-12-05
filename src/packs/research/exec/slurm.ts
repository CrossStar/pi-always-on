// Slurm 查询与解析（design.md §7.3、§7.5、§7.6、§7.7、§10.4）。
// 解析部分来自旧仓库 src/persistent/slurm-watch.mjs。所有命令都经注入的 CommandRunner 执行（便于测试）；
// cancel 只在审批通过后由 SbatchLauncher.stop 调用。

import { execFile } from 'node:child_process';

export const TERMINAL_STATES = /^(COMPLETED|FAILED|CANCELLED|TIMEOUT|OUT_OF_ME(?:MORY)?|NODE_FAIL|PREEMPTED|BOOT_FAIL|DEADLINE)$/;

export interface AccountingRecord {
  id: string;
  state: string;
  exitCode: string; // "code:signal"
}

export interface QueueRecord {
  id: string;
  state: string;
  /** 剩余时限（秒）；UNLIMITED 或无法解析时为 undefined。 */
  timeLeftSec: number | undefined;
  nodes: string;
  partition: string;
}

export type CommandRunner = (file: string, args: string[], timeoutMs?: number) => Promise<string>;

export const runCommand: CommandRunner = (file, args, timeoutMs = 15_000) =>
  new Promise((resolve, reject) =>
    execFile(file, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stderr })) : resolve(stdout),
    ),
  );

export function validJobId(id: string): boolean {
  return /^\d+(?:_\d+)?$/.test(id);
}

export function parseAccounting(text: string): AccountingRecord[] {
  const records: AccountingRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    const [id = '', rawState = '', exitCode = ''] = line.trim().split('|');
    if (!/^\d+(?:_\d+|_\[[^\]]+\]|\+\d+)?$/.test(id) || rawState.length === 0 || !/^\d+:\d+$/.test(exitCode)) {
      const owner = /^(\d+)/.exec(id)?.[1];
      if (owner !== undefined) records.push({ id: owner, state: 'UNKNOWN', exitCode: '0:0' });
      continue;
    }
    const state = id.includes('[') ? 'PENDING' : (rawState.trim().split(/\s/)[0] ?? '').replace(/\+$/, '');
    records.push({ id, state, exitCode });
  }
  return records;
}

/** `squeue -h -o '%i|%T|%L|%N|%P'` 的输出。 */
export function parseQueue(text: string): QueueRecord[] {
  const out: QueueRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [id = '', state = '', left = '', nodes = '', partition = ''] = line.trim().split('|');
    if (id.length === 0) continue;
    out.push({ id, state, timeLeftSec: parseSlurmDuration(left), nodes, partition });
  }
  return out;
}

/** 解析 Slurm 时长：`[D-]HH:MM:SS`、`MM:SS`、`D-HH:MM`、`INVALID`、`UNLIMITED`。 */
export function parseSlurmDuration(text: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim());
  if (m === null) return undefined;
  const [, d, h, mi = '0', s = '0'] = m;
  // 带天数但只有两段时是 D-HH:MM（Slurm 的时长格式），不是 D-MM:SS
  if (d !== undefined && h === undefined) return Number(d) * 86_400 + Number(mi) * 3_600 + Number(s) * 60;
  return Number(d ?? '0') * 86_400 + Number(h ?? '0') * 3_600 + Number(mi) * 60 + Number(s);
}

export interface SlurmOutcome {
  terminal: boolean;
  state: string | undefined;
  exitCode: number | undefined;
  signal: number | undefined;
}

/** 单个作业（非数组）的最终状态：取主记录（不含 .batch 等 step）。 */
export function jobOutcome(records: readonly AccountingRecord[], jobId: string): SlurmOutcome {
  // 畸形行会以 UNKNOWN 占位同一个作业号；有正常记录时优先用正常记录
  const main = records.find((r) => r.id === jobId && r.state !== 'UNKNOWN') ?? records.find((r) => r.id === jobId);
  if (main === undefined) return { terminal: false, state: undefined, exitCode: undefined, signal: undefined };
  const [code = '0', sig = '0'] = main.exitCode.split(':');
  return { terminal: TERMINAL_STATES.test(main.state), state: main.state, exitCode: Number(code), signal: Number(sig) };
}

export class Slurm {
  readonly #run: CommandRunner;
  constructor(run: CommandRunner = runCommand) {
    this.#run = run;
  }

  async accounting(jobIds: readonly string[]): Promise<AccountingRecord[]> {
    const ids = [...new Set(jobIds)].filter(validJobId);
    if (ids.length === 0) return [];
    return parseAccounting(await this.#run('sacct', ['-n', '-X', '-P', '-j', ids.join(','), '-o', 'JobID,State,ExitCode']));
  }

  async queue(jobIds?: readonly string[]): Promise<QueueRecord[]> {
    const args = ['-h', '-o', '%i|%T|%L|%N|%P'];
    if (jobIds !== undefined) {
      const ids = [...new Set(jobIds)].filter(validJobId);
      if (ids.length === 0) return [];
      args.push('-j', ids.join(','));
    } else {
      const user = process.env['USER'] ?? process.env['LOGNAME'];
      if (user !== undefined) args.push('-u', user);
    }
    try {
      return parseQueue(await this.#run('squeue', args));
    } catch (error) {
      // squeue -j 对已结束的作业会报 Invalid job id；视为空。其他错误（如 slurmctld 超时）不能当成"作业已不在"
      const stderr = String((error as { stderr?: unknown }).stderr ?? '') + String((error as Error).message ?? '');
      if (jobIds !== undefined && /invalid job id/i.test(stderr)) return [];
      throw error;
    }
  }

  /** 取消一个作业。只在审批通过后调用（design.md §7.6）。 */
  async cancel(jobId: string): Promise<void> {
    if (!validJobId(jobId)) throw new Error(`invalid slurm job id ${jobId}`);
    await this.#run('scancel', [jobId]);
  }

  /** 当前用户的活动作业数（包含插件外的作业；作业数组计为一个）。 */
  async activeJobCount(): Promise<number> {
    const rows = await this.queue();
    return new Set(rows.map((r) => r.id.replace(/_.*$/, ''))).size;
  }

  async submit(scriptPath: string, extraArgs: readonly string[], cwd: string): Promise<string> {
    const out = await this.#run('sbatch', ['--parsable', `--chdir=${cwd}`, ...extraArgs, scriptPath], 60_000);
    const id = out.trim().split(';')[0] ?? '';
    if (!/^\d+$/.test(id)) throw new Error(`unexpected sbatch output: ${out.trim().slice(0, 200)}`);
    return id;
  }
}
