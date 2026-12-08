// vendored from always-on 47ec8b6715a4 (packages/protocol/src/canonical-json.ts); edit in the SDK, then re-sync.
// 不要在这里修改：先改 always-on SDK，再运行它的 scripts/vendor-into-engine.mjs，引擎提交 vendor/ 的更新（见 vendor/always-on/README.md）。
// 规范 JSON（对象键排序、无空白）与 schema 哈希：网关的 api.describe 与构建导出的
// gateway.v1.schema.json 用同一算法，客户端据此判断协议是否变化（gateway.md §5.1）。

import { createHash } from 'node:crypto';

/** 键按字典序排列的 JSON；undefined 的属性省略（与 JSON.stringify 一致）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v === undefined || typeof v === 'function') continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/** 规范 JSON 的 sha256 前 16 位。 */
export function schemaHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);
}
