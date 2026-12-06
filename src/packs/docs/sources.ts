// 带来源的抽取（design/plugins.md C3，D45）：schema 里 "x-source": true 的字段，模型要给出 { value, source: { page, quote } }；
// 引擎把 value 放回输出，来源单独存（ItemResult.sources），并核对原文摘录是否真的出现在那一页的文字里。
// verified：true 文字层里找到；false 找不到；null 摘录来自页面图片（扫描页 / 图片文件），无法机器核对。

import type { DocPage } from './reader.ts';
import type { JsonSchema } from './schema.ts';

export interface SourceRef {
  /** 文件名。 */
  file: string;
  /** exec 上的绝对路径。 */
  path?: string;
  page: number | null;
  quote: string;
  verified: boolean | null;
}

export function sourcedFields(schema: JsonSchema): string[] {
  return Object.entries(schema.properties ?? {})
    .filter(([, p]) => p !== null && typeof p === 'object' && p['x-source'] === true)
    .map(([k]) => k);
}

/** 给模型与校验用的 schema：x-source 字段换成 { value, source }。 */
export function sourcedSchema(schema: JsonSchema): JsonSchema {
  const fields = sourcedFields(schema);
  if (fields.length === 0) return schema;
  const properties: Record<string, JsonSchema> = { ...(schema.properties ?? {}) };
  for (const k of fields) {
    const { ['x-source']: _drop, ...value } = properties[k]!;
    properties[k] = {
      type: 'object',
      required: ['value', 'source'],
      properties: {
        value,
        source: {
          type: ['object', 'null'],
          required: ['quote'],
          properties: {
            page: { type: ['integer', 'null'], description: '页码（没有页码的文件为 null）' },
            quote: { type: 'string', minLength: 1, maxLength: 400, description: '原文摘录（逐字）；来自图片时照图上的字转写' },
          },
        },
      },
    };
  }
  return { ...schema, properties };
}

export function sourcePrompt(fields: string[]): string {
  if (fields.length === 0) return '';
  return (
    `\n\n字段 ${fields.join('、')} 要注明来源：输出为 {"value": <值>, "source": {"page": <页码或 null>, "quote": "<原文摘录>"}}。` +
    'quote 从资料原文逐字摘录支撑这个值的最短片段（一般 5–60 个字，含数字与单位），不要改写；资料是图片时，照图上的字转写那一处。' +
    '资料里找不到这个值时 value 为 null、source 为 null。'
  );
}

/** 归一化：NFKC（全角转半角）、去掉所有空白。 */
export function normalize(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, '');
}

/** 核对摘录：先查模型给的页，再查其他文字页（找到就改正页码）；都找不到时，若相关页是图片页则为 null。 */
export function verifySource(pages: DocPage[], page: number | null, quote: string): { page: number | null; verified: boolean | null } {
  const q = normalize(quote);
  if (q.length === 0) return { page, verified: false };
  const cited = pages.find((p) => p.page === page);
  if (cited !== undefined && normalize(cited.text).includes(q)) return { page, verified: true };
  for (const p of pages) if (normalize(p.text).includes(q)) return { page: p.page, verified: true };
  const imagePage = cited !== undefined ? cited.image !== undefined : pages.some((p) => p.image !== undefined);
  return { page, verified: imagePage ? null : false };
}

/** 模型输出 → { 输出（值）, 来源 }。 */
export function splitSourced(output: Record<string, unknown>, fields: string[], pages: DocPage[], file: string, path: string): { output: Record<string, unknown>; sources: Record<string, SourceRef> } {
  const out: Record<string, unknown> = { ...output };
  const sources: Record<string, SourceRef> = {};
  for (const k of fields) {
    const v = output[k] as { value?: unknown; source?: { page?: unknown; quote?: unknown } | null } | undefined;
    if (v === undefined || v === null || typeof v !== 'object') continue;
    out[k] = v.value ?? null;
    const s = v.source;
    if (s === null || s === undefined || typeof s.quote !== 'string' || s.quote.trim().length === 0) continue;
    const page = typeof s.page === 'number' && Number.isInteger(s.page) ? s.page : null;
    const r = verifySource(pages, page, s.quote);
    sources[k] = { file, path, page: r.page, quote: s.quote.trim(), verified: r.verified };
  }
  return { output: out, sources };
}
