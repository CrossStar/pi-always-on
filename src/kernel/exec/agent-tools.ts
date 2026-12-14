// 工作区 agent 的文件与命令原语（exec 侧；design.md §12.11、D46）：stat / 读 / 写 / 列目录 / find / grep / shell。
// hub 先按策略核对（路径限工作区文件夹与 extraRoots、命令分级与审批），再经现有的 exec RPC（本机、ssh bridge、
// 中继拨出的电脑，大结果由链路分段）转到这里；这里按 roots 再核对一次真实路径（符号链接、..），是第二道防线。
// 预期内的失败（不存在、越界、是目录…）以 { ok: false, code, message } 返回，便于 agent 宿主映射成 FileError。

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { RpcError, RpcErrorCode, type Handler } from '../rpc/peer.ts';
import { globMatcher, IgnoreRules } from '../common/glob.ts';
import { resolveUnder, type PathMod, type ResolveResult } from '../common/exec-path.ts';
import { findShell, fitsEncoded, shellArgs, type ShellProgram } from './shell.ts';
import { bwrapArgs, checkSandboxRoot, defaultSandboxProbe, prepareMemberWorktree, sandboxEnv, sandboxShell, SandboxError, SANDBOX_HOME_DIR, type SandboxProbe, type SandboxProbeResult } from './sandbox.ts';
import { memberGitHandlers } from './member-git.ts';
import { commitMemberChanges, syncMemberWorktree } from './member-sync.ts';
import { DEFAULT_ALLOW_HOSTS, EGRESS_DIR, EGRESS_PORT, EgressProxy, egressEnv, FORWARDER_SCRIPT, type EgressRecord } from './egress-proxy.ts';

/** 单次读的上限（更大的文件分段读）。 */
export const AGENT_READ_CHUNK_MAX = 4 * 1024 * 1024;
/** 单次写的上限。 */
export const AGENT_WRITE_MAX = 16 * 1024 * 1024;
/** 命令输出：交给 hub 之前在 exec 上最多积压这么多字符，更早的丢掉并记数。 */
const SHELL_PENDING_MAX = 1024 * 1024;
/** 同时运行的命令上限。 */
const SHELL_MAX_RUNNING = 8;
/** 结束后多久没人取结果就清掉。 */
const SHELL_KEEP_MS = 10 * 60_000;
const SHELL_TIMEOUT_MAX_MS = 6 * 3_600_000;
/** find / grep 的遍历上限。 */
const WALK_MAX_ENTRIES = 100_000;
const WALK_MAX_MS = 15_000;
const GREP_FILE_MAX = 4 * 1024 * 1024;
const GREP_LINE_MAX = 500;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn', '__pycache__', '.venv']);

export type FsErrorCode = 'not_found' | 'permission_denied' | 'not_directory' | 'is_directory' | 'invalid' | 'too_large' | 'sandbox_unavailable' | 'unknown';
export type FsFail = { ok: false; code: FsErrorCode; message: string };
export type FsKind = 'file' | 'directory' | 'symlink' | 'other';

export function fsFail(code: FsErrorCode, message: string): FsFail {
  return { ok: false, code, message };
}

function errnoFail(e: unknown, path: string): FsFail {
  const code = (e as NodeJS.ErrnoException).code;
  const msg = e instanceof Error ? e.message : String(e);
  switch (code) {
    case 'ENOENT':
      return fsFail('not_found', `${path} does not exist`);
    case 'EACCES':
    case 'EPERM':
      return fsFail('permission_denied', `permission denied: ${path}`);
    case 'ENOTDIR':
      return fsFail('not_directory', `${path} is not a directory`);
    case 'EISDIR':
      return fsFail('is_directory', `${path} is a directory`);
    default:
      return fsFail('unknown', msg);
  }
}

class Outside extends Error {}

const WIN_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

function within(path: string, root: string): boolean {
  if (path === root) return true;
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** 最近的已存在祖先的真实路径 + 剩余部分（文件还不存在时用于核对）。 */
function realOrAncestor(path: string): string {
  let cur = path;
  const rest: string[] = [];
  for (;;) {
    try {
      return rest.length === 0 ? realpathSync(cur) : join(realpathSync(cur), ...rest.reverse());
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e;
      const parent = dirname(cur);
      if (parent === cur) return path;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * 路径必须是绝对路径，且（含符号链接解析后）在某个 root 里。返回解析后的路径（未解析符号链接，供显示）。
 * roots 为空时拒绝一切。
 */
export function confine(raw: unknown, roots: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) throw new Outside('path is required');
  if (!isAbsolute(raw)) throw new Outside(`path must be absolute (got ${raw})`);
  // Windows：只接受带盘符的路径；\\server\share（UNC）、\\?\ 与 \\.\（设备路径）一律拒绝，\x 这种“当前盘的根”也不接受
  if (process.platform === 'win32' && !WIN_DRIVE_PATH.test(raw)) throw new Outside(`${raw}: only paths with a drive letter (C:\\…) are allowed; network (UNC) and device paths are refused`);
  const list = Array.isArray(roots) ? roots.filter((r): r is string => typeof r === 'string' && isAbsolute(r) && (process.platform !== 'win32' || WIN_DRIVE_PATH.test(r))) : [];
  if (list.length === 0) throw new Outside('no allowed folders');
  const abs = resolve(raw);
  const lexical = list.some((r) => within(abs, resolve(r)));
  if (!lexical) throw new Outside(`${raw} is outside the allowed folders`);
  const real = realOrAncestor(abs);
  const realRoots = list.map((r) => {
    try {
      return realpathSync(r);
    } catch {
      return resolve(r);
    }
  });
  if (!realRoots.some((r) => within(real, r))) throw new Outside(`${raw} resolves (through a symbolic link) outside the allowed folders`);
  return abs;
}

function guard<T>(path: unknown, roots: unknown, fn: (abs: string) => T): T | FsFail {
  let abs: string;
  try {
    abs = confine(path, roots);
  } catch (e) {
    if (e instanceof Outside) return fsFail('permission_denied', e.message);
    return errnoFail(e, String(path));
  }
  try {
    return fn(abs);
  } catch (e) {
    if (e instanceof Outside) return fsFail('permission_denied', e.message);
    if (e instanceof RpcError) throw e;
    return errnoFail(e, String(path));
  }
}

/** 一次最多解析这么多条路径。 */
const RESOLVE_MAX = 2_000;

/**
 * 按这台机器的路径规则解析工作区里的路径（hub 不替执行端解析路径；见 common/exec-path.ts）：
 * 相对路径从 folder 算起（不许 ..），绝对路径规范化并判断是否在 folder 里；stat 为真时顺带报告存在与否。
 * 只是解析与查看是否存在，读写仍各自按 roots 核对真实路径。
 */
export function fsResolve(p: { folder?: unknown; paths?: unknown; stat?: unknown }): ResolveResult & { ok: true; sep: string } {
  const folder = typeof p.folder === 'string' && p.folder.trim() !== '' ? p.folder : undefined;
  if (!Array.isArray(p.paths)) throw new RpcError(RpcErrorCode.invalidParams, 'paths must be an array of strings');
  if (p.paths.length > RESOLVE_MAX) throw new RpcError(RpcErrorCode.invalidParams, `at most ${RESOLVE_MAX} paths per call`);
  const r = resolveUnder(nodePath as unknown as PathMod, folder, p.paths.map((x) => (typeof x === 'string' ? x : '\0')));
  if (p.stat === true) {
    for (const it of r.items) {
      if (it.error !== undefined) continue;
      try {
        const st = statSync(it.path);
        it.kind = st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other';
      } catch {
        it.kind = 'missing';
      }
    }
  }
  return { ok: true, sep, ...r };
}

function kindOf(st: Stats): FsKind {
  return st.isFile() ? 'file' : st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : 'other';
}

function num(v: unknown, dflt: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : dflt;
  return Math.max(min, Math.min(max, n));
}

// ---------------------------------------------------------------------------------------------
// 文件

export function fsStat(p: { path?: unknown; roots?: unknown }): Record<string, unknown> | FsFail {
  return guard(p.path, p.roots, (abs) => {
    let st: Stats;
    try {
      st = statSync(abs);
    } catch (e) {
      // 悬空的符号链接
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && existsLink(abs)) return { ok: true, path: abs, kind: 'symlink', size: 0, mtimeMs: 0 };
      throw e;
    }
    return { ok: true, path: abs, kind: kindOf(st), size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
  });
}

function existsLink(abs: string): boolean {
  try {
    return lstatSync(abs).isSymbolicLink();
  } catch {
    return false;
  }
}

export function fsRead(p: { path?: unknown; roots?: unknown; offset?: unknown; length?: unknown }): Record<string, unknown> | FsFail {
  return guard(p.path, p.roots, (abs) => {
    const fd = openSync(abs, 'r');
    try {
      const st = fstatSync(fd);
      if (st.isDirectory()) return fsFail('is_directory', `${abs} is a directory`);
      if (!st.isFile()) return fsFail('invalid', `${abs} is not a regular file`);
      const offset = num(p.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const length = num(p.length, AGENT_READ_CHUNK_MAX, 0, AGENT_READ_CHUNK_MAX);
      const n = Math.max(0, Math.min(length, st.size - offset));
      const buf = Buffer.alloc(n);
      let got = 0;
      while (got < n) {
        const r = readSync(fd, buf, got, n - got, offset + got);
        if (r === 0) break;
        got += r;
      }
      return { ok: true, data: buf.subarray(0, got).toString('base64'), size: st.size, mtimeMs: Math.trunc(st.mtimeMs), eof: offset + got >= st.size };
    } finally {
      closeSync(fd);
    }
  });
}

/** 原子写（同目录临时文件 + rename），自动建上级目录；保留原文件的权限位。append 时直接追加。 */
export function fsWrite(p: { path?: unknown; roots?: unknown; data?: unknown; encoding?: unknown; append?: unknown }): Record<string, unknown> | FsFail {
  if (typeof p.data !== 'string') return fsFail('invalid', 'data must be a string');
  const bytes = p.encoding === 'base64' ? Buffer.from(p.data, 'base64') : Buffer.from(p.data, 'utf8');
  if (bytes.length > AGENT_WRITE_MAX) return fsFail('too_large', `content is ${bytes.length} bytes; at most ${AGENT_WRITE_MAX}`);
  return guard(p.path, p.roots, (abs) => {
    mkdirSync(dirname(abs), { recursive: true });
    // 建目录后再核对一次（防止上级目录是指向外面的符号链接）
    confine(abs, p.roots);
    let mode: number | undefined;
    try {
      const st = statSync(abs);
      if (st.isDirectory()) return fsFail('is_directory', `${abs} is a directory`);
      mode = st.mode & 0o7777;
    } catch {
      // 新文件
    }
    if (p.append === true) {
      writeFileSync(abs, bytes, { flag: 'a' });
    } else {
      const tmp = join(dirname(abs), `.${basename(abs)}.ao-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
      try {
        writeFileSync(tmp, bytes, mode === undefined ? {} : { mode });
        renameSync(tmp, abs);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
    }
    return { ok: true, path: abs, size: bytes.length };
  });
}

export function fsMkdir(p: { path?: unknown; roots?: unknown }): Record<string, unknown> | FsFail {
  return guard(p.path, p.roots, (abs) => {
    mkdirSync(abs, { recursive: true });
    confine(abs, p.roots);
    return { ok: true, path: abs };
  });
}

export function fsList(p: { path?: unknown; roots?: unknown; limit?: unknown }): Record<string, unknown> | FsFail {
  return guard(p.path, p.roots, (abs) => {
    const st = statSync(abs);
    if (!st.isDirectory()) return fsFail('not_directory', `${abs} is not a directory`);
    const limit = num(p.limit, 5_000, 1, 50_000);
    const names = readdirSync(abs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: { name: string; kind: FsKind; size: number; mtimeMs: number }[] = [];
    for (const name of names.slice(0, limit)) {
      try {
        const s = statSync(join(abs, name));
        entries.push({ name, kind: kindOf(s), size: s.size, mtimeMs: Math.trunc(s.mtimeMs) });
      } catch {
        entries.push({ name, kind: 'symlink', size: 0, mtimeMs: 0 });
      }
    }
    return { ok: true, path: abs, entries, truncated: names.length > limit };
  });
}

// ---------------------------------------------------------------------------------------------
// 遍历（find / grep）：跳过 .git、node_modules 等；按各级 .gitignore 跳过（简化规则，见 common/glob.ts）

interface WalkEntry {
  rel: string;
  abs: string;
  isDir: boolean;
}

function* walk(root: string, opts: { gitignore: boolean; deadline: number; max: number }): Generator<WalkEntry, { truncated: boolean }> {
  const rules = new IgnoreRules();
  const stack: string[] = [''];
  let seen = 0;
  while (stack.length > 0) {
    const relDir = stack.pop()!;
    const absDir = relDir === '' ? root : join(root, ...relDir.split('/'));
    if (opts.gitignore) {
      try {
        rules.add(relDir, readFileSync(join(absDir, '.gitignore'), 'utf8'));
      } catch {
        // 没有 .gitignore
      }
    }
    let names: string[];
    try {
      names = readdirSync(absDir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      continue;
    }
    const dirs: string[] = [];
    for (const name of names) {
      if (++seen > opts.max || Date.now() > opts.deadline) return { truncated: true };
      const rel = relDir === '' ? name : `${relDir}/${name}`;
      const abs = join(absDir, name);
      let isDir: boolean;
      try {
        // 不跟随指向目录的符号链接（避免环与越界）
        const l = lstatSync(abs);
        isDir = l.isDirectory();
      } catch {
        continue;
      }
      if (isDir && SKIP_DIRS.has(name)) continue;
      if (opts.gitignore && rules.ignored(rel, isDir)) continue;
      yield { rel, abs, isDir };
      if (isDir) dirs.push(rel);
    }
    for (const d of dirs.reverse()) stack.push(d);
  }
  return { truncated: false };
}

export function fsFind(p: { path?: unknown; roots?: unknown; pattern?: unknown; limit?: unknown }): Record<string, unknown> | FsFail {
  if (typeof p.pattern !== 'string' || p.pattern.length === 0) return fsFail('invalid', 'pattern is required');
  const match = globMatcher(p.pattern);
  const limit = num(p.limit, 1_000, 1, 20_000);
  return guard(p.path, p.roots, (abs) => {
    if (!statSync(abs).isDirectory()) return fsFail('not_directory', `${abs} is not a directory`);
    const out: string[] = [];
    const it = walk(abs, { gitignore: true, deadline: Date.now() + WALK_MAX_MS, max: WALK_MAX_ENTRIES });
    let truncated = false;
    for (;;) {
      const n = it.next();
      if (n.done === true) {
        truncated = n.value.truncated;
        break;
      }
      if (match(n.value.rel)) {
        out.push(n.value.isDir ? `${n.value.rel}/` : n.value.rel);
        if (out.length >= limit) {
          truncated = true;
          break;
        }
      }
    }
    return { ok: true, path: abs, paths: out, truncated, limitReached: out.length >= limit };
  });
}

/** 超过这个大小的文件不算内容哈希，只看大小与修改时间。 */
const SNAPSHOT_HASH_MAX = 64 * 1024 * 1024;

/**
 * 文件快照（触发器监测文件夹，P3 C8）：path 下与 pattern 匹配的文件的大小、修改时间与内容哈希（sha256 前 32 位）。
 * known 是上次的快照：大小与修改时间都没变的文件沿用上次的哈希，不再读内容。
 */
export function fsSnapshot(p: { path?: unknown; roots?: unknown; pattern?: unknown; limit?: unknown; known?: unknown }): Record<string, unknown> | FsFail {
  if (typeof p.pattern !== 'string' || p.pattern.length === 0) return fsFail('invalid', 'pattern is required');
  const match = globMatcher(p.pattern);
  const limit = num(p.limit, 500, 1, 5_000);
  const known = (typeof p.known === 'object' && p.known !== null ? p.known : {}) as Record<string, { size?: number; mtimeMs?: number; hash?: string }>;
  return guard(p.path, p.roots, (abs) => {
    if (!statSync(abs).isDirectory()) return fsFail('not_directory', `${abs} is not a directory`);
    const files: { path: string; size: number; mtimeMs: number; hash?: string }[] = [];
    const it = walk(abs, { gitignore: false, deadline: Date.now() + WALK_MAX_MS, max: WALK_MAX_ENTRIES });
    let truncated = false;
    for (;;) {
      const n = it.next();
      if (n.done === true) {
        truncated = n.value.truncated;
        break;
      }
      if (n.value.isDir || !match(n.value.rel)) continue;
      let st: Stats;
      try {
        st = lstatSync(join(abs, n.value.rel)); // 不跟随符号链接（可能指向文件夹外）
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const f: { path: string; size: number; mtimeMs: number; hash?: string } = { path: n.value.rel, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
      const prev = known[n.value.rel];
      if (prev !== undefined && prev.size === f.size && prev.mtimeMs === f.mtimeMs && typeof prev.hash === 'string') f.hash = prev.hash;
      else if (st.size <= SNAPSHOT_HASH_MAX) {
        try {
          f.hash = createHash('sha256').update(readFileSync(join(abs, n.value.rel))).digest('hex').slice(0, 32);
        } catch {
          // 读不了（正在写、没有权限）：只看大小与时间
        }
      }
      files.push(f);
      if (files.length >= limit) {
        truncated = true;
        break;
      }
    }
    return { ok: true, path: abs, files, truncated };
  });
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clipLine(s: string): { text: string; cut: boolean } {
  return s.length <= GREP_LINE_MAX ? { text: s, cut: false } : { text: `${s.slice(0, GREP_LINE_MAX)}…`, cut: true };
}

/** rg 风格的输出：匹配行 path:行号: 内容，上下文行 path-行号- 内容，不同段之间 --。 */
export function fsGrep(p: { path?: unknown; roots?: unknown; pattern?: unknown; glob?: unknown; ignoreCase?: unknown; literal?: unknown; context?: unknown; limit?: unknown }): Record<string, unknown> | FsFail {
  if (typeof p.pattern !== 'string' || p.pattern.length === 0) return fsFail('invalid', 'pattern is required');
  let re: RegExp;
  try {
    re = new RegExp(p.literal === true ? escapeRe(p.pattern) : p.pattern, p.ignoreCase === true ? 'i' : '');
  } catch (e) {
    return fsFail('invalid', `invalid regular expression: ${e instanceof Error ? e.message : String(e)}`);
  }
  const match = typeof p.glob === 'string' && p.glob.length > 0 ? globMatcher(p.glob) : undefined;
  const limit = num(p.limit, 100, 1, 2_000);
  const ctxLines = num(p.context, 0, 0, 20);
  return guard(p.path, p.roots, (abs) => {
    const st = statSync(abs);
    const files: { rel: string; abs: string }[] = [];
    let truncated = false;
    if (st.isFile()) files.push({ rel: basename(abs), abs });
    else {
      const it = walk(abs, { gitignore: true, deadline: Date.now() + WALK_MAX_MS, max: WALK_MAX_ENTRIES });
      for (;;) {
        const n = it.next();
        if (n.done === true) {
          truncated = n.value.truncated;
          break;
        }
        if (!n.value.isDir && (match === undefined || match(n.value.rel))) files.push({ rel: n.value.rel, abs: n.value.abs });
      }
    }
    const out: string[] = [];
    let matches = 0;
    let linesCut = false;
    outer: for (const f of files) {
      let buf: Buffer;
      try {
        const s = statSync(f.abs);
        if (!s.isFile() || s.size > GREP_FILE_MAX) continue;
        buf = readFileSync(f.abs);
      } catch {
        continue;
      }
      if (buf.subarray(0, 8_192).includes(0)) continue; // 二进制
      const lines = buf.toString('utf8').split('\n');
      let lastPrinted = -1;
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i]!)) continue;
        const from = Math.max(0, i - ctxLines, lastPrinted + 1);
        if (ctxLines > 0 && lastPrinted >= 0 && from > lastPrinted + 1) out.push('--');
        for (let j = from; j < i; j++) {
          const c = clipLine(lines[j]!);
          linesCut ||= c.cut;
          out.push(`${f.rel}-${j + 1}- ${c.text}`);
        }
        const m = clipLine(lines[i]!);
        linesCut ||= m.cut;
        out.push(`${f.rel}:${i + 1}: ${m.text}`);
        let last = i;
        for (let j = i + 1; j <= Math.min(lines.length - 1, i + ctxLines); j++) {
          if (re.test(lines[j]!)) break;
          const c = clipLine(lines[j]!);
          linesCut ||= c.cut;
          out.push(`${f.rel}-${j + 1}- ${c.text}`);
          last = j;
        }
        lastPrinted = last;
        if (++matches >= limit) {
          truncated = true;
          break outer;
        }
      }
    }
    return { ok: true, path: abs, text: out.join('\n'), matches, truncated, limitReached: matches >= limit, linesTruncated: linesCut };
  });
}

// ---------------------------------------------------------------------------------------------
// 命令：bash（POSIX，或 Windows 上的 Git Bash；没有 Git Bash 时 Windows PowerShell，见 shell.ts），进程组 / 进程树整体结束

interface ShellSession {
  id: string;
  child: ChildProcess;
  pending: string;
  skippedChars: number;
  skippedNewlines: number;
  done: boolean;
  exitCode: number | undefined;
  error: { code: 'timeout' | 'aborted' | 'spawn_error'; message: string } | undefined;
  startedAt: number;
  endedAt: number | undefined;
  waiters: (() => void)[];
  timer: ReturnType<typeof setTimeout> | undefined;
  /** 包镜像出口的请求记录（poll 时交给 hub 记审计）。 */
  egress: EgressRecord[];
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    else process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已结束
    }
  }
}

/** Windows 上子进程的输出编码：Python 用 UTF-8（否则按 GBK 等代码页写，hub 按 UTF-8 解出乱码）。已设置的不覆盖。 */
const WINDOWS_UTF8_ENV: Record<string, string> = Object.fromEntries(
  Object.entries({ PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }).filter(([k]) => process.env[k] === undefined),
);

export class AgentShells {
  readonly #sessions = new Map<string, ShellSession>();
  #shell: ShellProgram | undefined;
  readonly #probe: SandboxProbe;
  #probed: { at: number; result: SandboxProbeResult } | undefined;
  readonly #node: string;
  readonly #egressPorts: readonly number[] | undefined;

  /**
   * sandboxProbe：沙箱能否使用的探测（默认真的跑一次 bwrap；测试注入假的）。
   * node：沙箱里跑出口转发脚本的 node（默认当前进程的 node）；egressPorts：出口允许的端口（默认 443、80；测试注入）。
   */
  constructor(opts: { sandboxProbe?: SandboxProbe; node?: string; egressPorts?: readonly number[] } = {}) {
    this.#probe = opts.sandboxProbe ?? defaultSandboxProbe;
    this.#node = opts.node ?? process.execPath;
    this.#egressPorts = opts.egressPorts;
  }

  /** 沙箱探测结果（成功的缓存 10 分钟；失败的每次重探，装上 bwrap 后不用重启）。 */
  async sandbox(): Promise<SandboxProbeResult> {
    const c = this.#probed;
    if (c !== undefined && c.result.ok && Date.now() - c.at < 10 * 60_000) return c.result;
    const result = await this.#probe();
    this.#probed = { at: Date.now(), result };
    return result;
  }

  /** 这台机器上用的 shell（第一次用到时探测，之后不变；改 AO_SHELL 要重启 daemon）。 */
  shell(): ShellProgram {
    this.#shell ??= findShell();
    return this.#shell;
  }

  async start(p: { cwd?: unknown; roots?: unknown; command?: unknown; timeoutMs?: unknown; env?: unknown; sandbox?: unknown }): Promise<Record<string, unknown> | FsFail> {
    if (typeof p.command !== 'string' || p.command.trim().length === 0) return fsFail('invalid', 'command is required');
    // 沙箱（群成员的开发权限）：只有 bwrap 可用时才运行，绝不退回到不加沙箱的 shell
    let box: { root: string; readOnlyPaths: string[]; bwrap: string; egress?: { allowHosts?: string[]; env: Record<string, string> } } | undefined;
    let roots = p.roots;
    if (p.sandbox !== undefined) {
      const s = p.sandbox as { root?: unknown; readOnlyPaths?: unknown; egress?: unknown } | null;
      if (typeof s !== 'object' || s === null || typeof s.root !== 'string') return fsFail('invalid', 'sandbox.root is required');
      const bad = checkSandboxRoot(s.root);
      if (bad !== undefined) return fsFail('permission_denied', bad);
      const probe = await this.sandbox();
      if (!probe.ok) return fsFail('sandbox_unavailable', probe.reason);
      const ro = Array.isArray(s.readOnlyPaths) ? s.readOnlyPaths.filter((x): x is string => typeof x === 'string' && isAbsolute(x)) : [];
      box = { root: s.root, readOnlyPaths: ro, bwrap: probe.bwrap };
      // 包镜像出口：{ allowHosts?, env? }（见 egress-proxy.ts）
      if (typeof s.egress === 'object' && s.egress !== null) {
        const e = s.egress as { allowHosts?: unknown; extraHosts?: unknown; env?: unknown };
        const env: Record<string, string> = {};
        if (typeof e.env === 'object' && e.env !== null) for (const [k, v] of Object.entries(e.env)) if (typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = v;
        const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
        // 成员单独授权的主机（extraHosts）加在白名单（给了 allowHosts 用它，否则用默认的包镜像列表）之外
        const extra = strs(e.extraHosts);
        const base = Array.isArray(e.allowHosts) ? strs(e.allowHosts) : extra.length > 0 ? [...DEFAULT_ALLOW_HOSTS] : undefined;
        const allow = base === undefined ? undefined : [...base, ...extra];
        box.egress = { env, ...(allow === undefined ? {} : { allowHosts: allow }) };
      }
      // 命令的工作目录必须在沙箱里
      roots = [s.root];
    }
    this.#gc();
    const running = [...this.#sessions.values()].filter((s) => !s.done).length;
    if (running >= SHELL_MAX_RUNNING) return fsFail('invalid', `too many commands running (${running}); wait for one to finish`);
    const command = p.command;
    return guard(p.cwd, roots, (cwd) => {
      if (!statSync(cwd).isDirectory()) return fsFail('not_directory', `${cwd} is not a directory`);
      const extra: Record<string, string> = {};
      if (typeof p.env === 'object' && p.env !== null) for (const [k, v] of Object.entries(p.env)) if (typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) extra[k] = v;
      const prog = this.shell();
      const id = `sh_${randomBytes(6).toString('hex')}`;
      // 很长的 PowerShell 命令放不进命令行：写成 .ps1（UTF-8 带 BOM，5.1 才按 UTF-8 读），结束后删掉
      let script: string | undefined;
      if (box === undefined && prog.kind === 'powershell' && !fitsEncoded(command)) {
        script = join(tmpdir(), `ao-agent-${id}.ps1`);
        writeFileSync(script, `\uFEFF${command}`, 'utf8');
      }
      let child: ChildProcess;
      const egressLog: EgressRecord[] = [];
      let egressStop: (() => void) | undefined;
      if (box !== undefined) {
        const home = join(box.root, SANDBOX_HOME_DIR);
        mkdirSync(home, { recursive: true });
        let argv = [sandboxShell(), '-c', command];
        let env = sandboxEnv(home, extra);
        const binds: [string, string][] = [];
        if (box.egress !== undefined) {
          // 每条命令一个代理：socket 与转发脚本放在只有本用户能进的临时目录里，只读挂进沙箱
          const dir = mkdtempSync(join(tmpdir(), 'ao-eg-'));
          chmodSync(dir, 0o700);
          const sock = join(dir, 'p.sock');
          const script = join(dir, 'fwd.mjs');
          writeFileSync(script, FORWARDER_SCRIPT, { mode: 0o444 });
          const proxy = new EgressProxy({ ...(box.egress.allowHosts === undefined ? {} : { allowHosts: box.egress.allowHosts }), ...(this.#egressPorts === undefined ? {} : { allowPorts: this.#egressPorts }), onRequest: (r) => egressLog.push(r) });
          // unix socket 的绑定在调用时同步完成；失败时命令照常运行（只是没有出口）
          proxy.listen(sock).catch(() => undefined);
          egressStop = () => {
            void proxy.close().finally(() => rmSync(dir, { recursive: true, force: true }));
          };
          binds.push([this.#node, `${EGRESS_DIR}/node`], [script, `${EGRESS_DIR}/fwd.mjs`], [sock, `${EGRESS_DIR}/proxy.sock`]);
          argv = [`${EGRESS_DIR}/node`, `${EGRESS_DIR}/fwd.mjs`, `${EGRESS_DIR}/proxy.sock`, String(EGRESS_PORT), '--', ...argv];
          env = { ...egressEnv(box.egress.env), ...env };
        }
        child = spawn(box.bwrap, [...bwrapArgs({ root: box.root, cwd, home, readOnlyPaths: box.readOnlyPaths, binds }), '--', ...argv], {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
      } else {
        child = spawn(prog.file, shellArgs(prog, command, script), {
          cwd,
          env: { ...process.env, PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', ...(process.platform === 'win32' ? WINDOWS_UTF8_ENV : {}), ...extra },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      }
      const s: ShellSession = { id, child, pending: '', skippedChars: 0, skippedNewlines: 0, done: false, exitCode: undefined, error: undefined, startedAt: Date.now(), endedAt: undefined, waiters: [], timer: undefined, egress: egressLog };
      this.#sessions.set(id, s);
      const wake = (): void => {
        const w = s.waiters.splice(0);
        for (const f of w) f();
      };
      const push = (text: string): void => {
        if (text.length === 0) return;
        s.pending += text;
        if (s.pending.length > SHELL_PENDING_MAX) {
          const drop = s.pending.length - SHELL_PENDING_MAX;
          const dropped = s.pending.slice(0, drop);
          s.skippedChars += drop;
          for (let i = dropped.indexOf('\n'); i !== -1; i = dropped.indexOf('\n', i + 1)) s.skippedNewlines++;
          s.pending = s.pending.slice(drop);
        }
        wake();
      };
      const decOut = new StringDecoder('utf8');
      const decErr = new StringDecoder('utf8');
      child.stdout?.on('data', (b: Buffer) => push(decOut.write(b)));
      child.stderr?.on('data', (b: Buffer) => push(decErr.write(b)));
      const finish = (code: number | undefined): void => {
        if (s.done) return;
        if (script !== undefined) rmSync(script, { force: true });
        egressStop?.();
        push(decOut.end());
        push(decErr.end());
        s.done = true;
        s.endedAt = Date.now();
        if (s.exitCode === undefined) s.exitCode = code;
        if (s.timer !== undefined) clearTimeout(s.timer);
        wake();
      };
      child.on('error', (e) => {
        s.error ??= { code: 'spawn_error', message: e.message };
        finish(undefined);
      });
      child.on('close', (code, signal) => finish(code ?? (signal === null ? undefined : 128 + (signal === 'SIGKILL' ? 9 : signal === 'SIGTERM' ? 15 : 1))));
      const timeoutMs = num(p.timeoutMs, 0, 0, SHELL_TIMEOUT_MAX_MS);
      if (timeoutMs > 0) {
        s.timer = setTimeout(() => {
          if (s.done) return;
          s.error = { code: 'timeout', message: `command timed out after ${Math.round(timeoutMs / 1000)} seconds` };
          killTree(child);
        }, timeoutMs);
        s.timer.unref?.();
      }
      return { ok: true, id, cwd, shell: box === undefined ? basename(prog.file) : `bwrap ${basename(sandboxShell())}`, shellKind: box === undefined ? prog.kind : 'bash', ...(box === undefined ? {} : { sandbox: true }) };
    });
  }

  /** 取新输出：没有新输出且未结束时最多等 waitMs。skipped 为因积压被丢掉的字符数（与换行数）。 */
  async poll(p: { id?: unknown; waitMs?: unknown; maxChars?: unknown }): Promise<Record<string, unknown>> {
    const s = this.#sessions.get(String(p.id));
    if (s === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown command ${String(p.id)} (finished long ago, or the machine restarted)`);
    const waitMs = num(p.waitMs, 1_000, 0, 20_000);
    if (s.pending.length === 0 && !s.done && waitMs > 0) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, waitMs);
        t.unref?.();
        s.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
    const maxChars = num(p.maxChars, 256 * 1024, 1_024, 1024 * 1024);
    const text = s.pending.slice(0, maxChars);
    s.pending = s.pending.slice(text.length);
    const out: Record<string, unknown> = { id: s.id, text, done: s.done && s.pending.length === 0 };
    if (s.egress.length > 0) out['egress'] = s.egress.splice(0, 200);
    if (s.skippedChars > 0) {
      out['skipped'] = { chars: s.skippedChars, newlines: s.skippedNewlines };
      s.skippedChars = 0;
      s.skippedNewlines = 0;
    }
    if (out['done'] === true) {
      if (s.exitCode !== undefined) out['exitCode'] = s.exitCode;
      if (s.error !== undefined) out['error'] = s.error;
      out['durationMs'] = (s.endedAt ?? Date.now()) - s.startedAt;
      this.#sessions.delete(s.id);
    }
    return out;
  }

  kill(p: { id?: unknown }): Record<string, unknown> {
    const s = this.#sessions.get(String(p.id));
    if (s === undefined) return { ok: false };
    if (!s.done) {
      s.error ??= { code: 'aborted', message: 'command aborted' };
      killTree(s.child);
    }
    return { ok: true };
  }

  #gc(): void {
    const now = Date.now();
    for (const s of this.#sessions.values()) if (s.done && s.endedAt !== undefined && now - s.endedAt > SHELL_KEEP_MS) this.#sessions.delete(s.id);
  }

  close(): void {
    for (const s of this.#sessions.values()) if (!s.done) killTree(s.child);
    this.#sessions.clear();
  }
}

/** exec 的 RPC 方法表（daemon 把它与科研包、docs 包的方法合在一起）。 */
export function agentToolHandlers(shells: AgentShells = new AgentShells()): Map<string, Handler> {
  const h = new Map<string, Handler>();
  // 这台机器的用户目录（hub 在这里建工作区的默认文件夹 <home>/<hub.workspaceDirName>/<标题>）
  h.set('exec.agent.home', () => {
    const sh = shells.shell();
    return { ok: true, home: homedir(), sep, platform: process.platform, shell: { kind: sh.kind, label: sh.label, file: sh.file } };
  });
  h.set('exec.agent.fs.resolve', (p) => fsResolve((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.stat', (p) => fsStat((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.read', (p) => fsRead((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.write', (p) => fsWrite((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.mkdir', (p) => fsMkdir((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.list', (p) => fsList((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.find', (p) => fsFind((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.snapshot', (p) => fsSnapshot((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.fs.grep', (p) => fsGrep((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.shell.start', (p) => shells.start((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.shell.poll', (p) => shells.poll((p ?? {}) as Record<string, unknown>));
  h.set('exec.agent.shell.kill', (p) => shells.kill((p ?? {}) as Record<string, unknown>));
  // 群成员的开发权限：成员的 git 工作树（建 / 复用、提交改动）与沙箱是否可用
  const sandboxCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof SandboxError) throw new RpcError(RpcErrorCode.invalidParams, e.message);
      throw e;
    }
  };
  h.set('exec.sandbox.probe', () => shells.sandbox());
  h.set('exec.sandbox.prepare', (p) => sandboxCall(() => prepareMemberWorktree((p ?? {}) as Record<string, unknown>)));
  h.set('exec.sandbox.commit', (p) => sandboxCall(() => commitMemberChanges((p ?? {}) as Record<string, unknown>)));
  // 每次开发请求前把主人的主线合并进成员分支（冲突时中止、工作树保持原样）
  h.set('exec.sandbox.sync', (p) => sandboxCall(() => syncMemberWorktree((p ?? {}) as Record<string, unknown>)));
  // 成员分支的状态、差异与合并（member-git.ts）
  for (const [k, v] of memberGitHandlers()) h.set(k, v);
  return h;
}
