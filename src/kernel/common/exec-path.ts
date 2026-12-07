// 执行端（exec）上的路径：hub 与执行端可能是不同的系统（默认拓扑是 Linux 容器里的 hub + Windows 电脑做执行端），
// 所以 hub 不能拿自己的 node:path 去解析工作区文件夹里的路径。
// 原则：能交给执行端的就交给执行端（exec.agent.fs.resolve 用它本机的 node:path 解析，见 kernel/exec/agent-tools.ts）；
// hub 只把工作区文件夹与原始路径当不透明字符串转过去。只有 hub 必须在本地推理时（执行端离线、执行端引擎较旧、
// 拼提示或卡片里的相对路径）才按路径的写法选 win32 / posix —— 判断逻辑与执行端共用 resolveUnder，两边结论一致。
// hub 自己的路径（数据库、数据集目录、快照）仍用 node:path。

import { posix, win32 } from 'node:path';

export type PathMod = typeof posix;

const WIN_ABS = /^[A-Za-z]:[\\/]/;

/** Windows 写法（C:\… / C:/… / \\server\share）。 */
export function isWinPath(p: string): boolean {
  return WIN_ABS.test(p) || /^[A-Za-z]:$/.test(p) || p.startsWith('\\\\');
}

/** 按路径的写法选路径规则：Windows 写法用 win32，否则 posix（与 hub 所在系统无关）。 */
export function pathFor(sample: string): PathMod {
  return isWinPath(sample) ? (win32 as unknown as PathMod) : posix;
}

/** 任一系统写法的绝对路径（/x、C:\x、C:/x、\\server\share）。 */
export function isAbsAny(p: string): boolean {
  return p.startsWith('/') || WIN_ABS.test(p) || p.startsWith('\\\\');
}

/** path 在 root 里（含 root 本身）；pm 为路径规则（win32 的 relative 不分大小写）。 */
export function insideWith(pm: PathMod, path: string, root: string): boolean {
  if (path === root) return true;
  const rel = pm.relative(root, path);
  return rel === '' || (!rel.startsWith('..') && !pm.isAbsolute(rel));
}

/** root 下的相对路径，一律用 / 分隔（卡片、产出记录、发给执行端的相对路径都用 /）。 */
export function relSlash(pm: PathMod, root: string, path: string): string {
  const rel = pm.relative(root, path);
  return rel === '' ? '' : rel.replace(/\\/g, '/');
}

/** 在执行端的文件夹下接上 / 分隔的相对路径，分隔符跟随文件夹的写法。 */
export function joinLike(folder: string, rel: string | readonly string[]): string {
  const parts = (typeof rel === 'string' ? rel.split(/[\\/]+/) : rel).filter((x) => x.length > 0 && x !== '.');
  const sep = isWinPath(folder) ? '\\' : '/';
  return [folder.replace(/[\\/]+$/, ''), ...parts].join(sep);
}

/** 一条路径的解析结果（exec.agent.fs.resolve 的返回项）。 */
export interface ResolvedPath {
  /** 原样的输入。 */
  raw: string;
  /** 解析不了时的原因（含 ..、~、空字节、没有文件夹时给了相对路径）；此时其余字段不可用。 */
  error?: string;
  /** 执行端本机写法的绝对路径。 */
  path: string;
  /** 是否在工作区文件夹里（含文件夹本身）。 */
  inside: boolean;
  /** 在文件夹里时：/ 分隔的相对路径（文件夹本身为 ''）。 */
  rel?: string;
  dir: string;
  name: string;
  /** 文件夹外的绝对路径：它自己与各级上级目录（至少两级，盘符不算一级），供 hub 核对“用户在对话里给过这个路径”。 */
  ancestors: string[];
  /** 执行端 stat 的结果（请求了 stat 时）。 */
  kind?: 'file' | 'directory' | 'other' | 'missing';
}

export interface ResolveResult {
  /** 文件夹（执行端写法、规范化后）；没有文件夹时省略。 */
  folder?: string;
  items: ResolvedPath[];
}

function depth(p: string): number {
  return p.replace(/^[A-Za-z]:/, '').split(/[\\/]/).filter((x) => x.length > 0).length;
}

/**
 * 按路径规则 pm 把 raws 解析到 folder 下：相对路径从文件夹算起（不许 ..），绝对路径规范化后判断是否在文件夹里。
 * 只做词法解析，不碰文件系统（符号链接越界由真正读写时的 confine 再查）。
 */
export function resolveUnder(pm: PathMod, folder: string | undefined, raws: readonly string[]): ResolveResult {
  // pm 可能是 node:path 本身（执行端），不能按对象身份比较，看分隔符
  const win = pm.sep === '\\';
  const root = folder === undefined || folder.trim() === '' ? undefined : pm.resolve(folder.trim());
  const items = raws.map((raw0): ResolvedPath => {
    const raw = typeof raw0 === 'string' ? raw0 : String(raw0);
    const fail = (error: string): ResolvedPath => ({ raw, error, path: '', inside: false, dir: '', name: '', ancestors: [] });
    const p = raw.trim();
    if (p.includes('\0')) return fail('invalid path');
    if (p.startsWith('~')) return fail(`${p}: home-relative paths are not allowed; use a path inside the workspace folder`);
    let abs: string;
    if (p === '') {
      if (root === undefined) return fail('this workspace has no folder; give an absolute path the user mentioned');
      abs = root;
    } else if (pm.isAbsolute(p) && (!win || isWinPath(p))) {
      abs = pm.resolve(p);
    } else if (isAbsAny(p)) {
      // 另一种系统写法的绝对路径（例如 Windows 电脑上给了 /home/x）：这台机器上不存在
      return fail(`${p} is not a path on this machine (${win ? 'paths look like C:\\…' : 'paths look like /home/…'})`);
    } else {
      if (root === undefined) return fail('this workspace has no folder; relative paths need one');
      const parts = p.split(/[\\/]+/).filter((x) => x !== '' && x !== '.');
      if (parts.includes('..')) return fail(`path ${p} must not contain ".."`);
      abs = parts.length === 0 ? root : pm.join(root, ...parts);
    }
    const inside = root !== undefined && insideWith(pm, abs, root);
    const ancestors: string[] = [];
    if (!inside) for (let cur = abs; depth(cur) >= 2; cur = pm.dirname(cur)) ancestors.push(cur);
    const r: ResolvedPath = { raw, path: abs, inside, dir: pm.dirname(abs), name: pm.basename(abs), ancestors };
    if (inside && root !== undefined) r.rel = relSlash(pm, root, abs);
    return r;
  });
  return root === undefined ? { items } : { folder: root, items };
}
