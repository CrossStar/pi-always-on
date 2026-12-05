// 内核通用的 ID 生成与显示（design.md §4）。
// 格式：<前缀>_<时间 10 位 Crockford base32><随机 10 位>，按时间可排序。

import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function encodeTime(ms: number, length: number): string {
  let out = '';
  let value = ms;
  for (let i = 0; i < length; i += 1) {
    out = ALPHABET[value % 32] + out;
    value = Math.floor(value / 32);
  }
  return out;
}

function encodeRandom(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += ALPHABET[(bytes[i] ?? 0) % 32];
  return out;
}

/** 生成一个新的 ID，例如 `j_01k2…`。 */
export function newId(prefix: string, now: number = Date.now()): string {
  return `${prefix}_${encodeTime(now, 10)}${encodeRandom(10)}`;
}

/** 面板中显示的短 ID：前缀加随机部分的前 4 位，例如 `j_7f3a`。 */
export function shortId(id: string): string {
  const sep = id.indexOf('_');
  if (sep < 0) return id;
  const body = id.slice(sep + 1);
  return `${id.slice(0, sep)}_${body.slice(-10, -6) || body.slice(0, 4)}`;
}

/** 按前缀或短 ID 解析为完整 ID；有歧义或找不到时返回 undefined。 */
export function resolveId(input: string, candidates: Iterable<string>): string | undefined {
  let found: string | undefined;
  for (const id of candidates) {
    if (id === input) return id;
    if (id.startsWith(input) || shortId(id) === input) {
      if (found !== undefined) return undefined;
      found = id;
    }
  }
  return found;
}
