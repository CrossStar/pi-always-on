// 后台 agent 用到的项目文件访问（design.md §12.3）：只读读取、实验记录只追加。
// 都限制在项目根目录内；写入只允许白名单文件（默认 EXPERIMENTS.md）。

import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const DEFAULT_LEDGER = 'EXPERIMENTS.md';
const LEDGER_WHITELIST = /^(EXPERIMENTS\.md|REPRO\.md|reports\/[\w.-]+\.md)$/;

/** 解析项目内路径；越出项目根（含符号链接）时抛错。 */
export function resolveInProject(project: string, path: string): string {
  if (!isAbsolute(project)) throw new Error('project root must be absolute');
  const root = realpathSync(project);
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`path ${path} is outside the project`);
  if (existsSync(target)) {
    const real = realpathSync(target);
    const realRel = relative(root, real);
    if (realRel.startsWith('..') || isAbsolute(realRel)) throw new Error(`path ${path} resolves outside the project`);
  }
  return target;
}

export function readProjectFile(project: string, path: string, maxBytes = 65_536): { text: string; size: number; truncated: boolean } {
  const file = resolveInProject(project, path);
  const fd = openSync(file, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    const n = Math.min(st.size, Math.max(1, Math.min(maxBytes, 1_048_576)));
    const buf = Buffer.alloc(n);
    const read = readSync(fd, buf, 0, n, 0);
    return { text: buf.subarray(0, read).toString('utf8'), size: st.size, truncated: st.size > read };
  } finally {
    closeSync(fd);
  }
}

/** 读整个文件的字节（base64）：给 file 类产出用（D43）。同样限制在项目根内；超过 maxBytes 时不读，直接报错。 */
export const MAX_BASE64_READ = 16 * 1024 * 1024;
export function readProjectFileBase64(project: string, path: string, maxBytes = 8 * 1024 * 1024): { data: string; size: number } {
  const file = resolveInProject(project, path);
  const limit = Math.max(1, Math.min(maxBytes, MAX_BASE64_READ));
  const fd = openSync(file, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    if (st.size > limit) throw new Error(`${path} is ${(st.size / 1024 / 1024).toFixed(1)} MB; at most ${(limit / 1024 / 1024).toFixed(1)} MB`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return { data: buf.subarray(0, off).toString('base64'), size: off };
  } finally {
    closeSync(fd);
  }
}

/** 向实验记录追加一段，带时间、模型名与 agent 标记；只能追加，不能改写。 */
export function appendLedger(project: string, text: string, model: string, file = DEFAULT_LEDGER, now = new Date()): { path: string } {
  const rel = file.split(sep).join('/');
  if (!LEDGER_WHITELIST.test(rel)) throw new Error(`ledger file ${file} is not allowed (EXPERIMENTS.md, REPRO.md, reports/*.md)`);
  const path = resolveInProject(project, rel);
  if (text.length > 20_000) throw new Error('ledger entry too long (max 20000 chars)');
  const stamp = now.toISOString().replace('T', ' ').slice(0, 16);
  const block = `\n\n<!-- ao-agent ${now.toISOString()} model=${model} -->\n### ${stamp} · agent（${model}）\n\n${text.trim()}\n`;
  appendFileSync(path, block, { mode: 0o644 });
  return { path };
}

export function ledgerPath(project: string, file = DEFAULT_LEDGER): string {
  return join(project, file);
}
