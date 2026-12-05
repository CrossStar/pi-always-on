// 跨平台终止进程树。
// - Windows：taskkill /PID <pid> /T，宽限期后仍存活则 taskkill /T /F。
// - POSIX：向进程组（-pid）发 SIGTERM，宽限期后仍存活则发 SIGKILL。
//   调用方需保证 pid 是进程组组长（spawn 时 detached: true）。
// 合并自 pi-background-tasks 的 src/persistent/windows-tree.mjs 与 src/core/windows-taskkill.ts。

import { spawn } from 'node:child_process';
import { win32 } from 'node:path';

export interface TerminateTreeOptions {
  /** 直接强制终止（Windows /F，POSIX SIGKILL），不经过宽限期。 */
  force?: boolean;
  /** 温和终止后等待多久再强制终止（毫秒）；默认 2000。 */
  graceMs?: number;
}

export interface TerminateTreeResult {
  /** 是否升级到了强制终止。 */
  forced: boolean;
  /** 返回时进程（组）是否已不存在。 */
  exited: boolean;
}

const DEFAULT_GRACE_MS = 2_000;
const POLL_MS = 50;
const TASKKILL_TIMEOUT_MS = 5_000;

function validatePid(pid: number): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid pid ${String(pid)}; expected a positive safe integer`);
  }
}

function lookupEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

/** 解析 taskkill.exe 的绝对路径（不做 PATH 查找）。 */
export function resolveTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  for (const name of ['SystemRoot', 'WINDIR']) {
    const raw = lookupEnv(env, name);
    if (raw === undefined) continue;
    const value = raw.trim();
    if (value.length === 0 || value.includes('\0') || !win32.isAbsolute(value)) {
      throw new Error(`${name} must be an absolute Windows path; cannot resolve taskkill.exe`);
    }
    return win32.join(value, 'System32', 'taskkill.exe');
  }
  throw new Error('Cannot resolve taskkill.exe: SystemRoot and WINDIR are missing');
}

/** 运行一次 taskkill；返回其退出码（超时或启动失败为 null）。从不抛错。 */
export function runTaskkill(pid: number, force: boolean, env: NodeJS.ProcessEnv = process.env): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(code);
    };
    try {
      validatePid(pid);
      const args = ['/PID', String(pid), '/T'];
      if (force) args.push('/F');
      const helper = spawn(resolveTaskkillPath(env), args, {
        env,
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      helper.once('error', () => finish(null));
      helper.once('close', (code) => finish(code));
      timer = setTimeout(() => {
        try {
          helper.kill('SIGKILL');
        } catch {
          // 忽略。
        }
        finish(null);
      }, TASKKILL_TIMEOUT_MS);
    } catch {
      finish(null);
    }
  });
}

/** 向进程组发信号；组不存在时返回 false。 */
export function signalProcessGroup(pid: number, signal: NodeJS.Signals): boolean {
  validatePid(pid);
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** 进程（POSIX 上为进程组）是否仍存在。EPERM 视为存在。 */
export function isTreeAlive(pid: number): boolean {
  validatePid(pid);
  const target = process.platform === 'win32' ? pid : -pid;
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isTreeAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}

/** 终止整个进程树；先温和后强制。 */
export async function terminateTree(pid: number, options: TerminateTreeOptions = {}): Promise<TerminateTreeResult> {
  validatePid(pid);
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_GRACE_MS);
  const windows = process.platform === 'win32';
  if (options.force === true) {
    if (windows) await runTaskkill(pid, true);
    else signalProcessGroup(pid, 'SIGKILL');
    return { forced: true, exited: await waitGone(pid, 1_000) };
  }
  if (windows) await runTaskkill(pid, false);
  else signalProcessGroup(pid, 'SIGTERM');
  if (await waitGone(pid, graceMs)) return { forced: false, exited: true };
  if (windows) await runTaskkill(pid, true);
  else signalProcessGroup(pid, 'SIGKILL');
  return { forced: true, exited: await waitGone(pid, 1_000) };
}
