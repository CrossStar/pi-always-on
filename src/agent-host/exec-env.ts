// 工作区 agent 的执行环境（D45）：pi-durable 的 ExecutionEnv，文件与命令都经 hub（agent.wsFs / agent.wsShell）
// 转到工作区所在的机器（本机 exec、ssh bridge 或经中继拨出的电脑）。pi-durable 自带的 read / edit / write 工具
// 就在这个环境上运行；路径与命令的策略在 hub（kernel/hub/agent-tools.ts）判定，这里只做翻译。
// 不支持的能力（watch、rename、remove、临时文件）返回 not_supported；pi 的工具用不到它们。

import { posix, win32 } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import {
  err,
  ExecutionError,
  FileError,
  LineScanner,
  ok,
  type BinaryReader,
  type DirReader,
  type ExecutionEnv,
  type FileErrorCode,
  type FileInfo,
  type FileKind,
  type LineScan,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type TextLineReader,
} from '@earendil-works/pi-durable/env';
import type { AgentHubApi } from './api.ts';

/** 整个文件一次取回并缓存的上限；更大的文件按段读。 */
const WHOLE_FILE_MAX = 8 * 1024 * 1024;
/** 每段读多少（exec 侧上限 4 MB）。 */
const CHUNK = 4 * 1024 * 1024;
/** 按行扫描的文件上限（更大的文件请用 bash 的 sed / head / tail）。 */
const SCAN_MAX = 128 * 1024 * 1024;
/** 整个读进来的上限（readTextFile / readBinaryFile，edit 用）。 */
const READ_ALL_MAX = 16 * 1024 * 1024;

type Fail = { ok: false; code?: string; message?: string };
const FILE_CODES: readonly FileErrorCode[] = ['aborted', 'not_found', 'permission_denied', 'not_directory', 'is_directory', 'invalid', 'not_supported', 'unknown'];

function fileErr<T>(r: Fail | Record<string, unknown>, path: string): Result<T, FileError> {
  const code = (FILE_CODES as readonly string[]).includes(String(r['code' as keyof typeof r])) ? (r['code' as keyof typeof r] as FileErrorCode) : 'unknown';
  return err(new FileError(code, String(r['message' as keyof typeof r] ?? 'failed'), path));
}

function thrown<T>(e: unknown, path: string): Result<T, FileError> {
  return err(new FileError('unknown', e instanceof Error ? e.message : String(e), path));
}

function notSupported<T>(what: string, path?: string): Result<T, FileError> {
  return err(new FileError('not_supported', `${what} is not available in the workspace environment`, path));
}

function aborted(context: Context): boolean {
  return context.abortSignal?.aborted === true;
}

function kindOf(k: unknown): FileKind {
  return k === 'directory' ? 'directory' : k === 'symlink' ? 'symlink' : 'file';
}

export interface WsEnvOptions {
  hub: AgentHubApi;
  task: string;
  /** 工作区文件夹（hub 上记录的写法）。 */
  folder: string;
  /** 工作区所在的 exec（用于环境 ID）。 */
  exec: string;
}

/** 文件夹的写法决定路径规则（Windows 电脑上的工作区用 win32）。 */
export function pathModFor(folder: string): typeof posix {
  return /^[A-Za-z]:[\\/]/.test(folder) || folder.startsWith('\\\\') ? (win32 as unknown as typeof posix) : posix;
}

export interface ShellRun {
  exitCode: number | undefined;
  error?: { code: string; message: string };
  durationMs?: number;
}

/** 轮询一个已启动的命令直到结束；输出交给 onOutput，中止时结束命令的进程树。 */
export async function followShell(hub: AgentHubApi, task: string, id: string, onOutput: (text: string) => void, signal: AbortSignal | undefined): Promise<ShellRun> {
  let killed = false;
  const kill = (): void => {
    if (killed) return;
    killed = true;
    void hub.wsShell({ task, op: 'kill', id }).catch(() => undefined);
  };
  signal?.addEventListener('abort', kill, { once: true });
  try {
    for (;;) {
      if (signal?.aborted === true) kill();
      const p = await hub.wsShell({ task, op: 'poll', id, waitMs: 1_000 });
      const skipped = p['skipped'] as { chars?: number } | undefined;
      if (skipped !== undefined && typeof skipped.chars === 'number') onOutput(`\n[… ${skipped.chars} characters of output were dropped on the machine …]\n`);
      if (typeof p['text'] === 'string' && p['text'].length > 0) onOutput(p['text']);
      if (p['done'] === true) {
        const out: ShellRun = { exitCode: typeof p['exitCode'] === 'number' ? p['exitCode'] : undefined };
        const e = p['error'] as { code?: string; message?: string } | undefined;
        if (e !== undefined) out.error = { code: String(e.code ?? 'unknown'), message: String(e.message ?? '') };
        if (typeof p['durationMs'] === 'number') out.durationMs = p['durationMs'];
        return out;
      }
    }
  } finally {
    signal?.removeEventListener('abort', kill);
  }
}

class WsBinaryReader implements BinaryReader {
  readonly #env: WsExecEnv;
  readonly #path: string;
  readonly #info: FileInfo;
  #cache: Uint8Array | undefined;

  constructor(env: WsExecEnv, path: string, info: FileInfo, cache: Uint8Array | undefined) {
    this.#env = env;
    this.#path = path;
    this.#info = info;
    this.#cache = cache;
  }

  async info(): Promise<Result<FileInfo, FileError>> {
    return ok(this.#info);
  }

  async read(offset: number, length: number, context: Context): Promise<Result<Uint8Array, FileError>> {
    if (this.#cache !== undefined) return ok(this.#cache.subarray(Math.min(offset, this.#cache.length), Math.min(offset + length, this.#cache.length)));
    const parts: Uint8Array[] = [];
    let pos = offset;
    let left = Math.max(0, Math.min(length, this.#info.size - offset));
    while (left > 0) {
      if (aborted(context)) return err(new FileError('aborted', 'aborted', this.#path));
      const r = await this.#env.readRange(this.#path, pos, Math.min(left, CHUNK));
      if (!r.ok) return r;
      if (r.value.length === 0) break;
      parts.push(r.value);
      pos += r.value.length;
      left -= r.value.length;
    }
    return ok(parts.length === 1 ? parts[0]! : Buffer.concat(parts));
  }

  async scanLines(options: { startLine: number; endLine?: number }, context: Context): Promise<Result<LineScan, FileError>> {
    let scanner: LineScanner;
    try {
      scanner = new LineScanner(options.startLine, options.endLine);
    } catch {
      return err(new FileError('invalid', 'Invalid line range', this.#path));
    }
    if (this.#cache !== undefined) {
      scanner.push(this.#cache);
      return ok(scanner.finish());
    }
    if (this.#info.size > SCAN_MAX) {
      return err(new FileError('invalid', `${this.#path} is ${(this.#info.size / 1024 / 1024).toFixed(0)} MB, too large to read by lines here; use bash (head, tail, sed -n 'a,bp', grep -n) instead`, this.#path));
    }
    for (let pos = 0; pos < this.#info.size; ) {
      if (aborted(context)) return err(new FileError('aborted', 'aborted', this.#path));
      const r = await this.#env.readRange(this.#path, pos, CHUNK);
      if (!r.ok) return r;
      if (r.value.length === 0) break;
      scanner.push(r.value);
      pos += r.value.length;
    }
    return ok(scanner.finish());
  }

  async close(): Promise<void> {
    this.#cache = undefined;
  }
}

export class WsExecEnv implements ExecutionEnv {
  readonly id: string;
  cwd: string;
  readonly #hub: AgentHubApi;
  readonly #task: string;
  readonly #p: typeof posix;

  constructor(o: WsEnvOptions) {
    this.#hub = o.hub;
    this.#task = o.task;
    this.#p = pathModFor(o.folder);
    this.cwd = this.#p.resolve(o.folder);
    this.id = `ao-exec:${o.exec}`;
  }

  get task(): string {
    return this.#task;
  }

  #abs(path: string): string {
    return this.#p.isAbsolute(path) ? this.#p.resolve(path) : this.#p.resolve(this.cwd, path);
  }

  async #fs(op: 'stat' | 'read' | 'write' | 'mkdir' | 'list', path: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.#hub.wsFs({ task: this.#task, op, path, ...extra });
  }

  async readRange(path: string, offset: number, length: number): Promise<Result<Uint8Array, FileError>> {
    try {
      const r = await this.#fs('read', path, { offset, length });
      if (r['ok'] !== true) return fileErr(r, path);
      return ok(Buffer.from(String(r['data'] ?? ''), 'base64'));
    } catch (e) {
      return thrown(e, path);
    }
  }

  async absolutePath(path: string): Promise<Result<string, FileError>> {
    return ok(this.#abs(path));
  }

  async joinPath(parts: string[]): Promise<Result<string, FileError>> {
    return ok(this.#p.join(...parts));
  }

  async fileInfo(path: string): Promise<Result<FileInfo, FileError>> {
    const abs = this.#abs(path);
    try {
      const r = await this.#fs('stat', abs);
      if (r['ok'] !== true) return fileErr(r, abs);
      return ok({ name: this.#p.basename(abs), path: abs, kind: kindOf(r['kind']), size: Number(r['size'] ?? 0), mtimeMs: Number(r['mtimeMs'] ?? 0) });
    } catch (e) {
      return thrown(e, abs);
    }
  }

  async exists(path: string): Promise<Result<boolean, FileError>> {
    const r = await this.fileInfo(path);
    if (r.ok) return ok(true);
    if (r.error.code === 'not_found' || r.error.code === 'not_directory') return ok(false);
    return err(r.error);
  }

  async readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    const info = await this.fileInfo(path);
    if (!info.ok) return info;
    if (info.value.kind === 'directory') return err(new FileError('is_directory', `${path} is a directory`, path));
    if (info.value.size > READ_ALL_MAX) return err(new FileError('invalid', `${path} is ${(info.value.size / 1024 / 1024).toFixed(1)} MB; at most ${READ_ALL_MAX / 1024 / 1024} MB can be loaded at once (edit it with bash, e.g. sed)`, path));
    const reader = new WsBinaryReader(this, info.value.path, info.value, undefined);
    return reader.read(0, info.value.size, context);
  }

  async readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
    const r = await this.readBinaryFile(path, context);
    return r.ok ? ok(new TextDecoder().decode(r.value)) : r;
  }

  async readTextLines(path: string, options: { maxLines?: number } | undefined, context: Context): Promise<Result<string[], FileError>> {
    const r = await this.readTextFile(path, context);
    if (!r.ok) return r;
    const lines = r.value.split('\n');
    return ok(options?.maxLines === undefined ? lines : lines.slice(0, options.maxLines));
  }

  async openTextLineReader(path: string): Promise<Result<TextLineReader, FileError>> {
    return notSupported('streaming line reads', path);
  }

  async openBinaryReader(path: string, _options: { noFollow?: boolean } | undefined, context: Context): Promise<Result<BinaryReader, FileError>> {
    const info = await this.fileInfo(path);
    if (!info.ok) return info;
    if (info.value.kind === 'directory') return err(new FileError('is_directory', `${path} is a directory`, path));
    let cache: Uint8Array | undefined;
    if (info.value.size <= WHOLE_FILE_MAX) {
      const tmp = new WsBinaryReader(this, info.value.path, info.value, undefined);
      const all = await tmp.read(0, info.value.size, context);
      if (!all.ok) return all;
      cache = all.value;
    }
    return ok(new WsBinaryReader(this, info.value.path, info.value, cache));
  }

  async writeFile(path: string, content: string | Uint8Array): Promise<Result<void, FileError>> {
    return this.#write(path, content, false);
  }

  async appendFile(path: string, content: string | Uint8Array): Promise<Result<void, FileError>> {
    return this.#write(path, content, true);
  }

  /** 由哪个工具写（对话卡片显示“写入了 / 修改了”）。 */
  writeTool: 'write' | 'edit' = 'write';

  async #write(path: string, content: string | Uint8Array, append: boolean): Promise<Result<void, FileError>> {
    const abs = this.#abs(path);
    try {
      const data = typeof content === 'string' ? { data: content, encoding: 'utf8' } : { data: Buffer.from(content).toString('base64'), encoding: 'base64' };
      const r = await this.#fs('write', abs, { ...data, ...(append ? { append: true } : {}), tool: this.writeTool });
      return r['ok'] === true ? ok(undefined) : fileErr(r, abs);
    } catch (e) {
      return thrown(e, abs);
    }
  }

  async createDir(path: string): Promise<Result<void, FileError>> {
    const abs = this.#abs(path);
    try {
      const r = await this.#fs('mkdir', abs);
      return r['ok'] === true ? ok(undefined) : fileErr(r, abs);
    } catch (e) {
      return thrown(e, abs);
    }
  }

  async listDir(path: string): Promise<Result<FileInfo[], FileError>> {
    const abs = this.#abs(path);
    try {
      const r = await this.#fs('list', abs);
      if (r['ok'] !== true) return fileErr(r, abs);
      const entries = (r['entries'] ?? []) as { name: string; kind: string; size: number; mtimeMs: number }[];
      return ok(entries.map((e) => ({ name: e.name, path: this.#p.join(abs, e.name), kind: kindOf(e.kind), size: e.size, mtimeMs: e.mtimeMs })));
    } catch (e) {
      return thrown(e, abs);
    }
  }

  async openDirReader(path: string): Promise<Result<DirReader, FileError>> {
    const all = await this.listDir(path);
    if (!all.ok) return all;
    let rest = all.value;
    return ok({
      next: async (maxEntries: number) => {
        const page = rest.slice(0, maxEntries);
        rest = rest.slice(page.length);
        return ok({ entries: page, done: rest.length === 0 });
      },
      close: async () => undefined,
    });
  }

  async truncateFile(path: string): Promise<Result<void, FileError>> {
    return notSupported('truncate', path);
  }

  async flushFile(): Promise<Result<void, FileError>> {
    return ok(undefined);
  }

  async flushDir(): Promise<Result<void, FileError>> {
    return ok(undefined);
  }

  async renameFile(sourcePath: string): Promise<Result<void, FileError>> {
    return notSupported('rename', sourcePath);
  }

  async watch(): Promise<Result<never, FileError>> {
    return notSupported('watching files');
  }

  async canonicalPath(path: string): Promise<Result<string, FileError>> {
    return notSupported('canonical paths', path);
  }

  async remove(path: string): Promise<Result<void, FileError>> {
    return notSupported('remove (use bash rm)', path);
  }

  async createTempDir(): Promise<Result<string, FileError>> {
    return notSupported('temporary directories');
  }

  async createTempFile(): Promise<Result<string, FileError>> {
    return notSupported('temporary files');
  }

  /** 命令（不经审批：需要审批的命令返回 spawn_error，bash 工具自己处理审批）。 */
  async exec(command: string | readonly string[], options: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
    const text = typeof command === 'string' ? command : command.map((a) => (/^[\w./:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
    try {
      const r = await this.#hub.wsShell({ task: this.#task, op: 'start', command: text, ...(options?.timeout === undefined ? {} : { timeout: options.timeout }) });
      if (r['status'] !== 'started') return err(new ExecutionError('spawn_error', String(r['text'] ?? 'command was not started')));
      const run = await followShell(this.#hub, this.#task, String(r['id']), (t) => options?.onOutput?.(t, context, { stream: 'stdout' }), context.abortSignal);
      if (run.error !== undefined) {
        const code = run.error.code === 'timeout' ? 'timeout' : run.error.code === 'aborted' ? 'aborted' : run.error.code === 'spawn_error' ? 'spawn_error' : 'unknown';
        return err(new ExecutionError(code, run.error.message));
      }
      return ok({ exitCode: run.exitCode ?? 1 });
    } catch (e) {
      return err(new ExecutionError('unknown', e instanceof Error ? e.message : String(e)));
    }
  }

  async cleanup(): Promise<void> {
    // 命令都在 exec 上，由 hub 跟踪
  }
}
