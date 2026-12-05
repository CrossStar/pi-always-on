// 原子文件写入：同目录临时文件 → fsync → rename → 目录 fsync（尽力而为）。
// 读端要么看不到文件，要么看到完整文件（design.md §7.2）。

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

export interface WriteFileAtomicOptions {
  /** 目标文件权限；默认 0o600。 */
  mode?: number;
}

const DEFAULT_MODE = 0o600;
/** 目录 fsync 在这些错误码下视为“不支持”，静默忽略。 */
const IGNORED_DIR_FSYNC_CODES = new Set(['EPERM', 'EISDIR', 'EINVAL', 'ENOTSUP', 'EBADF', 'EACCES']);

function tempPathFor(target: string): string {
  const dir = path.dirname(target);
  const base = path.basename(target);
  const suffix = `${process.pid}.${Date.now().toString(36)}.${randomBytes(6).toString('hex')}`;
  return path.join(dir, `.${base}.${suffix}.tmp`);
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function fsyncDirSync(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined || !IGNORED_DIR_FSYNC_CODES.has(code)) throw error;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 关闭失败不影响已完成的 rename。
      }
    }
  }
}

/**
 * Windows 上目标文件正被别的进程打开（读端、杀毒软件、索引服务）时，rename 覆盖会短暂失败（EPERM/EBUSY/EACCES）。
 * 这些错误在 Windows 上重试一小段时间；POSIX 的 rename 是原子替换，不重试。
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 640, 1_000, 1_000];

/** 带 ±50% 抖动：多个写者同时替换同一目标时错开重试时刻。 */
function retryDelay(attempt: number): number {
  const base = RENAME_RETRY_DELAYS_MS[attempt] ?? 0;
  return Math.round(base * (0.5 + Math.random()));
}

function shouldRetryRename(error: unknown, attempt: number): boolean {
  if (process.platform !== 'win32' || attempt >= RENAME_RETRY_DELAYS_MS.length) return false;
  const code = errorCode(error);
  return code !== undefined && RENAME_RETRY_CODES.has(code);
}

/** 同步睡眠（不占 CPU）。只用于极短的重试等待。 */
export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function renameWithRetrySync(from: string, to: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!shouldRetryRename(error, attempt)) throw error;
      sleepSync(retryDelay(attempt));
    }
  }
}

export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      if (!shouldRetryRename(error, attempt)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay(attempt)));
    }
  }
}

async function fsyncDirAsync(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(dir, 'r');
    await handle.sync();
  } catch (error) {
    const code = errorCode(error);
    if (code === undefined || !IGNORED_DIR_FSYNC_CODES.has(code)) throw error;
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // 同上。
      }
    }
  }
}

/** 同步原子写入。失败时删除临时文件并重新抛出。 */
export function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {},
): void {
  const mode = options.mode ?? DEFAULT_MODE;
  const tmp = tempPathFor(target);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    if (typeof data === 'string') fs.writeFileSync(fd, data, 'utf8');
    else fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetrySync(tmp, target);
  } catch (error) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略。
      }
    }
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // 忽略。
    }
    throw error;
  }
  fsyncDirSync(path.dirname(target));
}

/** 异步原子写入。语义同 writeFileAtomic。 */
export async function writeFileAtomicAsync(
  target: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {},
): Promise<void> {
  const mode = options.mode ?? DEFAULT_MODE;
  const tmp = tempPathFor(target);
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(tmp, 'wx', mode);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await renameWithRetry(tmp, target);
  } catch (error) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // 忽略。
      }
    }
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
  await fsyncDirAsync(path.dirname(target));
}

/** 读取 JSON；文件不存在、内容截断或不是合法 JSON 时返回 undefined。其他 IO 错误照常抛出。 */
export function readJsonIfComplete<T>(target: string): T | undefined {
  let text: string;
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
  if (text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}
