// 产出（Artifacts，V3；ao-desk design/plan-v2.md §3）：工作区 agent 交付的成品——表格、文档、图表、网页、代码、文件。
// 有类型（决定客户端怎么显示）、有版本（agent 修改时生成新版本，旧版本保留可切换）。
// 每个版本一行存在 hub 数据库（表 artifacts，迁移见 store.ts）；内容另有一份普通文件写在工作区 输出/ 下（由 hub 负责）。
// file 类产出（D43）：文件字节存在同一行的 data 列（每版不超过 8 MB）。来源有两种——
//   工作区文件夹里已有的文件（path：每个版本重新读一次，不另写副本）；
//   agent 给结构化内容、引擎生成的 Office 文件（docx / xlsx / pptx，副本写到 输出/<标题>.<扩展名>）。
// 字段名与客户端共享包 packages/artifacts/src/types.ts 完全一致。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';
import { buildDocx } from './office/docx.ts';
import { buildPptx, MAX_SLIDE_BULLETS, MAX_SLIDE_TABLE_COLUMNS, MAX_SLIDE_TABLE_ROWS, type SlideInput } from './office/pptx.ts';
import { buildXlsx, type SheetInput } from './office/xlsx.ts';

export type ArtifactType = 'table' | 'doc' | 'chart' | 'html' | 'code' | 'file';
export const ARTIFACT_TYPES: readonly ArtifactType[] = ['table', 'doc', 'chart', 'html', 'code', 'file'];
export const ARTIFACT_TYPE_LABEL: Record<ArtifactType, string> = { table: '表格', doc: '文档', chart: '图表', html: '网页', code: '代码', file: '文件' };
/** 引擎生成的 Office 文件（存为 file 类产出）。 */
export type OfficeKind = 'docx' | 'xlsx' | 'pptx';
export const OFFICE_KINDS: readonly OfficeKind[] = ['docx', 'xlsx', 'pptx'];
/** ws_artifact create 接受的类型：存储类型加上三种 Office 生成器。 */
export type ArtifactInputType = ArtifactType | OfficeKind;
export const ARTIFACT_INPUT_TYPES: readonly ArtifactInputType[] = [...ARTIFACT_TYPES, ...OFFICE_KINDS];

/** file 类产出的文件信息；data（base64）只在 artifacts.get 里有。 */
export interface FileData {
  name: string;
  mime: string;
  size: number;
  data?: string;
}

/** file 类产出的来源（存在 payload 里，决定 update 怎么生成新版本；不对客户端公开）。 */
export type FileSource =
  | { kind: 'path'; path: string }
  | { kind: 'docx'; content: string }
  | { kind: 'xlsx'; sheets: SheetInput[] }
  | { kind: 'pptx'; slides: SlideInput[] };
/** 引擎生成的 Office 文件的来源。 */
export type OfficeSource = Exclude<FileSource, { kind: 'path' }>;

/** file 类产出每个版本的字节上限。 */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_SHEETS = 20;
export const MAX_SLIDES = 60;

const MIME: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  csv: 'text/csv',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  json: 'application/json',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  xml: 'text/xml',
  log: 'text/plain',
  py: 'text/x-python',
  sh: 'text/x-shellscript',
  ts: 'text/plain',
  js: 'text/javascript',
};

/** 按扩展名猜 MIME 类型；不认识的为 application/octet-stream。 */
export function mimeOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return (dot < 0 ? undefined : MIME[name.slice(dot + 1).toLowerCase()]) ?? 'application/octet-stream';
}

/** 给人看的文件类别（对话卡片）。 */
export function fileKindLabel(name: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  return ({ docx: 'Word 文档', xlsx: 'Excel 表格', pptx: 'PPT 演示文稿', pdf: 'PDF', html: '网页', htm: '网页' } as Record<string, string>)[ext] ?? '文件';
}

export interface ChartSpec {
  kind: 'line' | 'bar' | 'scatter' | 'heatmap';
  title?: string;
  x: { label?: string; values: (string | number)[] };
  series: { name: string; values: number[] }[];
  y?: { label?: string; min?: number; max?: number };
}

export interface TableData {
  columns: { key: string; label: string; kind?: 'number' | 'text' }[];
  rows: Record<string, string | number | null>[];
  /**
   * 单元格来源（D45，可选）：与 rows 平行（等长），第 i 项是第 i 行各列的来源 { 列 key: CellSource }，没有来源的行为 null。
   * 单元格值的类型不变，旧客户端忽略这个字段即可。
   */
  sources?: (Record<string, CellSource> | null)[];
}

/**
 * 一个单元格的来源：file 文件名，path 执行端上的绝对路径（打开文件用），page 页码（Word / 文本没有页码为 null；Excel 为工作表序号），
 * quote 原文摘录；verified：true 摘录在该页文字层里找到，false 没找到（值可能不可靠），null 摘录来自页面图片（扫描件），无法机器核对（客户端显示“来自图片”）。
 */
export interface CellSource {
  file: string;
  path?: string;
  page?: number | null;
  quote?: string;
  verified?: boolean | null;
}

export interface ArtifactVersion {
  version: number;
  at: number;
  note?: string;
}

/** 交付状态（P3 C6）：新版本为 draft，交付（过关卡）后为 delivered；关卡之前就有的产出视为已交付。 */
export type ArtifactStatus = 'draft' | 'delivered';

/** 关卡的一项检查：passed 为 null 表示无法判断（需要人看）。 */
export interface GateItem {
  id: string;
  title: string;
  passed: boolean | null;
  detail?: string;
  evidence?: string;
}

/** 一道关卡对某个版本的检查结果。 */
export interface GateResult {
  gateId: string;
  plugin: string;
  title: string;
  block: boolean;
  passed: boolean;
  items: GateItem[];
  /** 检查没能运行（工具失败、模型不可用、输出不合格）：passed 为 false。 */
  error?: string;
  at: number;
}

/** 交付记录：谁、何时、是否“仍然交付”（关卡不通过时由用户放行）。 */
export interface DeliveryInfo {
  at: number;
  by: string;
  overridden?: boolean;
  tags?: string[];
}

export interface Artifact {
  id: string;
  type: ArtifactType;
  title: string;
  version: number;
  versions: ArtifactVersion[];
  /** doc：Markdown；html：完整的 HTML 页面；code：源代码。 */
  content?: string;
  /** code：语言。 */
  language?: string;
  chart?: ChartSpec;
  table?: TableData;
  /** 工作区文件夹下的相对路径（输出/…）。 */
  path?: string;
  /** 由批量处理结果生成的表格：批次 ID。 */
  batch?: string;
  /** file：文件名、类型、大小；artifacts.get 里另有 data（base64）。 */
  file?: FileData;
  createdAt: number;
  /** 这个版本的交付状态（P3 C6）。 */
  status: ArtifactStatus;
  /** 这个版本最近一次关卡检查的结果（artifacts.get 里有全文；列表里只有 gate 摘要）。 */
  gates?: GateResult[];
  /** 关卡摘要（徽标）：是否全部通过、不通过的关卡数、其中拦截的数。 */
  gate?: { passed: boolean; failed: number; blocked: number; at: number };
  delivery?: DeliveryInfo;
}

/** 一个版本的内容（按类型只有其中一项，code 另有 language；file 为文件信息与来源，字节另存）。 */
export interface ArtifactPayload {
  content?: string;
  language?: string;
  chart?: ChartSpec;
  table?: TableData;
  file?: { name: string; mime: string; size: number };
  source?: FileSource;
}

/** 每个版本序列化后的上限。 */
export const MAX_ARTIFACT_BYTES = 1024 * 1024;
export const MAX_TABLE_ROWS = 5_000;
export const MAX_TABLE_COLUMNS = 100;
export const MAX_CHART_POINTS = 5_000;
export const MAX_CHART_SERIES = 50;
const MAX_TITLE = 120;
const MAX_NOTE = 500;

export class ArtifactError extends Error {}

function fail(message: string): never {
  throw new ArtifactError(message);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function optStr(v: unknown, what: string, max = 200): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') fail(`${what} must be a string`);
  return v.slice(0, max);
}

export function artifactTitle(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) fail('title is required (a short name shown in the 产出 panel, e.g. “成绩分布”)');
  return raw.trim().slice(0, MAX_TITLE);
}

export function artifactNote(raw: unknown): string | undefined {
  const s = optStr(raw, 'note', MAX_NOTE)?.trim();
  return s === undefined || s.length === 0 ? undefined : s;
}

/** 图表规格：kind、x.values、series[].values 与 x 等长；heatmap 的 series 为行（name 为行名），x 为列。 */
export function validateChart(raw: unknown): ChartSpec {
  if (!isObj(raw)) fail('chart must be an object { kind, title?, x: { label?, values }, series: [{ name, values }], y?: { label?, min?, max? } }');
  const kinds = ['line', 'bar', 'scatter', 'heatmap'] as const;
  if (!kinds.includes(raw['kind'] as (typeof kinds)[number])) fail(`chart.kind must be one of ${kinds.join(', ')}`);
  const kind = raw['kind'] as ChartSpec['kind'];
  const x = raw['x'];
  if (!isObj(x) || !Array.isArray(x['values'])) fail('chart.x must be { label?, values: [...] } (the categories or x positions)');
  const xs = x['values'] as unknown[];
  if (xs.length === 0) fail('chart.x.values is empty');
  if (xs.length > MAX_CHART_POINTS) fail(`chart.x.values has ${xs.length} points; at most ${MAX_CHART_POINTS} (aggregate or sample the data)`);
  xs.forEach((v, i) => {
    if (typeof v !== 'string' && !finite(v)) fail(`chart.x.values[${i}] must be a string or a finite number`);
  });
  if (kind === 'scatter' && xs.some((v) => typeof v !== 'number')) fail('a scatter chart needs numeric chart.x.values');
  const series = raw['series'];
  if (!Array.isArray(series) || series.length === 0) fail('chart.series must be a non-empty array of { name, values }');
  if (series.length > MAX_CHART_SERIES) fail(`chart.series has ${series.length} entries; at most ${MAX_CHART_SERIES}`);
  const outSeries: ChartSpec['series'] = series.map((s: unknown, i) => {
    if (!isObj(s)) fail(`chart.series[${i}] must be { name, values }`);
    const name = s['name'];
    if (typeof name !== 'string' || name.length === 0) fail(`chart.series[${i}].name is required`);
    const values = s['values'];
    if (!Array.isArray(values)) fail(`chart.series[${i}].values must be an array of numbers`);
    if (values.length !== xs.length) fail(`chart.series[${i}] (“${name}”) has ${values.length} values but chart.x.values has ${xs.length}; every series needs exactly one number per x value`);
    values.forEach((v: unknown, j) => {
      if (!finite(v)) fail(`chart.series[${i}].values[${j}] must be a finite number (got ${JSON.stringify(v)}); drop or interpolate missing points`);
    });
    return { name: name.slice(0, 120), values: values as number[] };
  });
  const out: ChartSpec = { kind, x: { values: xs as (string | number)[] }, series: outSeries };
  const title = optStr(raw['title'], 'chart.title');
  if (title !== undefined) out.title = title;
  const xl = optStr(x['label'], 'chart.x.label');
  if (xl !== undefined) out.x.label = xl;
  const y = raw['y'];
  if (y !== undefined && y !== null) {
    if (!isObj(y)) fail('chart.y must be { label?, min?, max? }');
    const oy: NonNullable<ChartSpec['y']> = {};
    const yl = optStr(y['label'], 'chart.y.label');
    if (yl !== undefined) oy.label = yl;
    for (const k of ['min', 'max'] as const) {
      if (y[k] === undefined || y[k] === null) continue;
      if (!finite(y[k])) fail(`chart.y.${k} must be a finite number`);
      oy[k] = y[k];
    }
    if (oy.min !== undefined && oy.max !== undefined && oy.min >= oy.max) fail('chart.y.min must be less than chart.y.max');
    out.y = oy;
  }
  return out;
}

/** 表格：columns 的 key 唯一；rows 的值为字符串、数字或 null（其他值转成文字）；行数有上限。 */
export function validateTable(raw: unknown): TableData {
  if (!isObj(raw)) fail('table must be an object { columns: [{ key, label, kind? }], rows: [{ <key>: value }] }');
  const cols = raw['columns'];
  if (!Array.isArray(cols) || cols.length === 0) fail('table.columns must be a non-empty array of { key, label, kind? }');
  if (cols.length > MAX_TABLE_COLUMNS) fail(`table has ${cols.length} columns; at most ${MAX_TABLE_COLUMNS}`);
  const seen = new Set<string>();
  const columns: TableData['columns'] = cols.map((c: unknown, i) => {
    if (!isObj(c)) fail(`table.columns[${i}] must be { key, label, kind? }`);
    const key = c['key'];
    if (typeof key !== 'string' || key.length === 0) fail(`table.columns[${i}].key is required`);
    if (seen.has(key)) fail(`table.columns has the key “${key}” twice; keys must be unique`);
    seen.add(key);
    const label = typeof c['label'] === 'string' && c['label'].length > 0 ? c['label'].slice(0, 120) : key;
    const col: TableData['columns'][number] = { key, label };
    if (c['kind'] !== undefined && c['kind'] !== null) {
      if (c['kind'] !== 'number' && c['kind'] !== 'text') fail(`table.columns[${i}].kind must be "number" or "text"`);
      col.kind = c['kind'];
    }
    return col;
  });
  const rowsIn = raw['rows'];
  if (!Array.isArray(rowsIn)) fail('table.rows must be an array of objects keyed by column key');
  if (rowsIn.length > MAX_TABLE_ROWS) fail(`table has ${rowsIn.length} rows; at most ${MAX_TABLE_ROWS} (write the full data as a CSV file with write / ws_write and put a summary here)`);
  const rows = rowsIn.map((r: unknown, i) => {
    if (!isObj(r)) fail(`table.rows[${i}] must be an object keyed by column key`);
    const keys = Object.keys(r);
    if (keys.length > 0 && !keys.some((k) => seen.has(k))) {
      fail(`table.rows[${i}] uses keys (${keys.slice(0, 5).join(', ')}) that are not column keys (${columns.map((c) => c.key).join(', ')}); rows must be objects keyed by column key`);
    }
    const row: Record<string, string | number | null> = {};
    for (const [k, v] of Object.entries(r)) {
      if (!seen.has(k)) continue;
      if (v === null || v === undefined) row[k] = null;
      else if (typeof v === 'string') row[k] = v;
      else if (typeof v === 'number') row[k] = Number.isFinite(v) ? v : null;
      else if (typeof v === 'boolean') row[k] = v ? '是' : '否';
      else row[k] = JSON.stringify(v);
    }
    return row;
  });
  const out: TableData = { columns, rows };
  const srcIn = raw['sources'];
  if (srcIn !== undefined && srcIn !== null) {
    if (!Array.isArray(srcIn) || srcIn.length !== rows.length) fail('table.sources must be an array parallel to rows (one entry per row: { <key>: { file, page?, quote?, verified? } } or null)');
    out.sources = srcIn.map((s: unknown, i) => {
      if (s === null) return null;
      if (!isObj(s)) fail(`table.sources[${i}] must be an object keyed by column key, or null`);
      const cells: Record<string, CellSource> = {};
      for (const [k, v] of Object.entries(s)) {
        if (!seen.has(k)) continue;
        if (!isObj(v) || typeof v['file'] !== 'string' || v['file'].length === 0) fail(`table.sources[${i}].${k} must be { file, page?, quote?, verified? }`);
        const c: CellSource = { file: v['file'].slice(0, 500) };
        if (typeof v['path'] === 'string') c.path = v['path'].slice(0, 2_000);
        if (v['page'] === null || (typeof v['page'] === 'number' && Number.isInteger(v['page']))) c.page = v['page'];
        if (typeof v['quote'] === 'string') c.quote = v['quote'].slice(0, 1_000);
        if (v['verified'] === null || typeof v['verified'] === 'boolean') c.verified = v['verified'];
        cells[k] = c;
      }
      return Object.keys(cells).length > 0 ? cells : null;
    });
    if (out.sources.every((x) => x === null)) delete out.sources;
  }
  return out;
}

/** 按类型取出并核对内容；update 时没给内容的类型沿用 prev。 */
export function artifactPayload(type: ArtifactType, input: { content?: unknown; language?: unknown; chart?: unknown; table?: unknown }, prev?: ArtifactPayload): ArtifactPayload {
  if (type === 'file') fail('a file artifact is made from path (an existing file) or from type docx / xlsx / pptx');
  const out: ArtifactPayload = {};
  const given = (['content', 'chart', 'table'] as const).filter((k) => input[k] !== undefined && input[k] !== null);
  const want = type === 'chart' ? 'chart' : type === 'table' ? 'table' : 'content';
  const wrong = given.filter((k) => k !== want);
  if (wrong.length > 0) fail(`a ${type} artifact takes ${want}, not ${wrong.join('/')}`);
  if (want === 'content') {
    const c = input.content ?? prev?.content;
    if (typeof c !== 'string' || c.trim().length === 0) fail(type === 'doc' ? 'content (Markdown text) is required' : type === 'html' ? 'content (a complete, self-contained HTML page) is required' : 'content (the source code) is required');
    if (type === 'html' && !/<[a-z!]/i.test(c)) fail('content of an html artifact must be an HTML document');
    out.content = c;
    if (type === 'code') {
      const lang = optStr(input.language, 'language', 40)?.trim() ?? prev?.language;
      if (lang !== undefined && lang.length > 0) out.language = lang;
    }
  } else if (want === 'chart') {
    if (input.chart === undefined || input.chart === null) {
      if (prev?.chart === undefined) fail('chart is required');
      out.chart = prev.chart;
    } else out.chart = validateChart(input.chart);
  } else if (input.table === undefined || input.table === null) {
    if (prev?.table === undefined) fail('table is required');
    out.table = prev.table;
  } else out.table = validateTable(input.table);
  const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
  if (bytes > MAX_ARTIFACT_BYTES) fail(`this version is ${(bytes / 1024 / 1024).toFixed(1)} MB; an artifact version is limited to 1 MB (summarise, or write the full data to a file with write / ws_write)`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// file 类产出：Office 生成与已有文件

function mb(n: number): string {
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 字节数核对（file 类产出每版不超过 8 MB）。 */
export function checkFileSize(size: number, what: string): void {
  if (size > MAX_FILE_BYTES) fail(`${what} is ${mb(size)}; a file artifact is limited to ${mb(MAX_FILE_BYTES)} per version`);
}

/** xlsx 的工作表：给 table（一张表）或 sheets（[{ name, table }]，多张表）其中之一。 */
export function validateSheets(input: { table?: unknown; sheets?: unknown }, title: string): SheetInput[] {
  const hasTable = input.table !== undefined && input.table !== null;
  const hasSheets = input.sheets !== undefined && input.sheets !== null;
  if (hasTable && hasSheets) fail('an xlsx artifact takes either table (one sheet) or sheets ([{ name, table }]), not both');
  if (!hasTable && !hasSheets) fail('an xlsx artifact needs table ({ columns, rows }) or sheets ([{ name, table }])');
  if (hasTable) return [{ name: title, table: validateTable(input.table) }];
  const sheets = input.sheets;
  if (!Array.isArray(sheets) || sheets.length === 0) fail('sheets must be a non-empty array of { name, table }');
  if (sheets.length > MAX_SHEETS) fail(`sheets has ${sheets.length} entries; at most ${MAX_SHEETS}`);
  return sheets.map((s: unknown, i) => {
    if (!isObj(s)) fail(`sheets[${i}] must be { name, table }`);
    const name = typeof s['name'] === 'string' && s['name'].trim().length > 0 ? s['name'].trim().slice(0, 31) : `Sheet${i + 1}`;
    try {
      return { name, table: validateTable(s['table']) };
    } catch (error) {
      fail(`sheets[${i}] (“${name}”): ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

/** pptx 的幻灯片：[{ title, bullets?, table?, notes? }]，标题页自动加。 */
export function validateSlides(raw: unknown): SlideInput[] {
  if (!Array.isArray(raw) || raw.length === 0) fail('slides must be a non-empty array of { title, bullets?, table?, notes? } (the title slide is added automatically)');
  if (raw.length > MAX_SLIDES) fail(`slides has ${raw.length} entries; at most ${MAX_SLIDES}`);
  return raw.map((s: unknown, i) => {
    if (!isObj(s)) fail(`slides[${i}] must be { title, bullets?, table?, notes? }`);
    const title = s['title'];
    if (typeof title !== 'string' || title.trim().length === 0) fail(`slides[${i}].title is required`);
    const out: SlideInput = { title: title.trim().slice(0, 200) };
    const bullets = s['bullets'];
    if (bullets !== undefined && bullets !== null) {
      if (!Array.isArray(bullets) || bullets.some((b) => typeof b !== 'string')) fail(`slides[${i}].bullets must be an array of strings`);
      if (bullets.length > MAX_SLIDE_BULLETS) fail(`slides[${i}] has ${bullets.length} bullets; at most ${MAX_SLIDE_BULLETS} per slide (split it into two slides)`);
      const long = (bullets as string[]).findIndex((b) => b.length > 1_000);
      if (long >= 0) fail(`slides[${i}].bullets[${long}] is longer than 1000 characters; keep bullets short`);
      if (bullets.length > 0) out.bullets = (bullets as string[]).filter((b) => b.trim().length > 0);
    }
    if (s['table'] !== undefined && s['table'] !== null) {
      let t: TableData;
      try {
        t = validateTable(s['table']);
      } catch (error) {
        fail(`slides[${i}].${error instanceof Error ? error.message : String(error)}`);
      }
      if (t.rows.length > MAX_SLIDE_TABLE_ROWS) fail(`slides[${i}].table has ${t.rows.length} rows; at most ${MAX_SLIDE_TABLE_ROWS} on a slide (split it across slides, or deliver the full table as xlsx)`);
      if (t.columns.length > MAX_SLIDE_TABLE_COLUMNS) fail(`slides[${i}].table has ${t.columns.length} columns; at most ${MAX_SLIDE_TABLE_COLUMNS} on a slide`);
      out.table = t;
    }
    const notes = optStr(s['notes'], `slides[${i}].notes`, 5_000);
    if (notes !== undefined && notes.trim().length > 0) out.notes = notes;
    return out;
  });
}

/** Office 文件的来源：按类型取出并核对；update 时没给内容沿用 prev。 */
export function officeSource(kind: OfficeKind, title: string, input: { content?: unknown; table?: unknown; sheets?: unknown; slides?: unknown; chart?: unknown }, prev?: FileSource): OfficeSource {
  const given = (['content', 'table', 'sheets', 'slides', 'chart'] as const).filter((k) => input[k] !== undefined && input[k] !== null);
  const allowed = kind === 'docx' ? ['content'] : kind === 'xlsx' ? ['table', 'sheets'] : ['slides'];
  const wrong = given.filter((k) => !allowed.includes(k));
  if (wrong.length > 0) fail(`a ${kind} artifact takes ${allowed.join(' or ')}, not ${wrong.join('/')}`);
  if (given.length === 0 && prev !== undefined && prev.kind !== 'path' && prev.kind === kind) return prev;
  switch (kind) {
    case 'docx': {
      const c = input.content;
      if (typeof c !== 'string' || c.trim().length === 0) fail('content (the document as Markdown: # headings, paragraphs, **bold**, lists, | tables |, > quotes) is required for docx');
      return { kind, content: c };
    }
    case 'xlsx':
      return { kind, sheets: validateSheets(input, title) };
    case 'pptx':
      return { kind, slides: validateSlides(input.slides) };
  }
}

/** 生成 Office 文件：文件信息（payload）与字节；超过 8 MB 时报错。 */
export function renderOffice(title: string, source: OfficeSource, when?: Date): { payload: ArtifactPayload; data: Buffer } {
  const bytes = Buffer.byteLength(JSON.stringify(source), 'utf8');
  if (bytes > MAX_ARTIFACT_BYTES) fail(`the ${source.kind} content is ${mb(bytes)}; at most 1 MB of structured content per version`);
  const data = source.kind === 'docx' ? buildDocx(title, source.content, when) : source.kind === 'xlsx' ? buildXlsx(title, source.sheets, when) : buildPptx(title, source.slides, when === undefined ? {} : { when });
  const name = `${fileStem(title)}.${source.kind}`;
  checkFileSize(data.length, `the generated ${name}`);
  return { payload: { file: { name, mime: mimeOf(name), size: data.length }, source }, data };
}

/** 工作区里已有文件的一个版本（字节由 exec 读出）。 */
export function pathPayload(path: string, size: number): ArtifactPayload {
  checkFileSize(size, path);
  const name = path.split('/').pop() ?? path;
  return { file: { name, mime: mimeOf(name), size }, source: { kind: 'path', path } };
}

// ---------------------------------------------------------------------------------------------
// 文件副本（输出/ 下）

const CODE_EXT: Record<string, string> = {
  python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', tsx: 'tsx', jsx: 'jsx', bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh',
  fish: 'fish', json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml', sql: 'sql', r: 'r', css: 'css', html: 'html', xml: 'xml', latex: 'tex', tex: 'tex',
  matlab: 'm', c: 'c', cpp: 'cpp', 'c++': 'cpp', java: 'java', go: 'go', rust: 'rs', rs: 'rs', markdown: 'md', md: 'md', ini: 'ini', csv: 'csv', text: 'txt', txt: 'txt',
};
/** 产出文件允许的扩展名（exec 侧 writeOutput 同一份白名单）。 */
export const ARTIFACT_FILE_EXTS = ['txt', 'md', 'csv', 'tsv', 'json', 'html', 'py', 'js', 'ts', 'tsx', 'jsx', 'sh', 'fish', 'yaml', 'toml', 'sql', 'r', 'css', 'xml', 'tex', 'm', 'c', 'cpp', 'java', 'go', 'rs', 'ini'];
/** 只能以字节（base64）写的产出文件：引擎生成的 Office 文件（exec 侧 writeOutput 同一份白名单）。 */
export const ARTIFACT_BINARY_EXTS = ['docx', 'xlsx', 'pptx'];

/** 标题 → 文件名主干：去掉路径分隔符与控制字符。 */
export function fileStem(title: string): string {
  // eslint-disable-next-line no-control-regex
  const s = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 60);
  return s.length === 0 ? 'artifact' : s;
}

/** code 产出的文件名：给了 filename（只取文件名本身）就用它，否则按 language 推扩展名。 */
export function codeFileName(title: string, language: string | undefined, filename: string | undefined): string {
  if (filename !== undefined && filename.trim().length > 0) {
    const base = filename.trim().split(/[\\/]+/).pop() ?? '';
    const dot = base.lastIndexOf('.');
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
    if (!ARTIFACT_FILE_EXTS.includes(ext)) fail(`filename must end with one of .${ARTIFACT_FILE_EXTS.join(', .')}`);
    return `${fileStem(base.slice(0, dot))}.${ext}`;
  }
  const ext = CODE_EXT[(language ?? '').toLowerCase()] ?? 'txt';
  return `${fileStem(title)}.${ext}`;
}

function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 表格 → CSV（带 UTF-8 BOM，Excel 直接打开不乱码）。 */
export function tableCsv(t: TableData): string {
  const lines = [t.columns.map((c) => csvCell(c.label)).join(',')];
  for (const r of t.rows) lines.push(t.columns.map((c) => csvCell(r[c.key])).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** 文件副本：文件名与内容。 */
export function artifactFile(type: ArtifactType, title: string, p: ArtifactPayload, filename?: string): { name: string; content: string } {
  switch (type) {
    case 'doc':
      return { name: `${fileStem(title)}.md`, content: p.content ?? '' };
    case 'html':
      return { name: `${fileStem(title)}.html`, content: p.content ?? '' };
    case 'code':
      return { name: codeFileName(title, p.language, filename), content: p.content ?? '' };
    case 'table':
      return { name: `${fileStem(title)}.csv`, content: tableCsv(p.table ?? { columns: [], rows: [] }) };
    case 'chart':
      return { name: `${fileStem(title)}.chart.json`, content: `${JSON.stringify(p.chart ?? {}, null, 2)}\n` };
    case 'file':
      fail('file artifacts carry bytes; the hub writes their copy itself');
  }
}

// ---------------------------------------------------------------------------------------------
// 存储

type Row = Record<string, string | number | null | Uint8Array>;
/** 不带文件字节的列（列表与版本核对不读 data）。 */
const COLS = 'id, version, task, type, title, payload, note, at, path, batch, status, gates, delivery';

export interface ArtifactRow {
  id: string;
  task: string;
  version: number;
  type: ArtifactType;
  title: string;
  payload: ArtifactPayload;
  note?: string;
  at: number;
  path?: string;
  batch?: string;
  status: ArtifactStatus;
  gates?: GateResult[];
  delivery?: DeliveryInfo;
}

function toRow(r: Row): ArtifactRow {
  const out: ArtifactRow = {
    id: String(r['id']),
    task: String(r['task']),
    version: Number(r['version']),
    type: String(r['type']) as ArtifactType,
    title: String(r['title']),
    payload: JSON.parse(String(r['payload'])) as ArtifactPayload,
    at: Number(r['at']),
    // 关卡（P3）之前就有的版本没有状态：视为已交付
    status: r['status'] === 'draft' ? 'draft' : 'delivered',
  };
  if (typeof r['note'] === 'string') out.note = r['note'];
  if (typeof r['path'] === 'string') out.path = r['path'];
  if (typeof r['batch'] === 'string') out.batch = r['batch'];
  if (typeof r['gates'] === 'string') out.gates = JSON.parse(r['gates']) as GateResult[];
  if (typeof r['delivery'] === 'string') out.delivery = JSON.parse(r['delivery']) as DeliveryInfo;
  return out;
}

/** 关卡报告的摘要（产出列表的徽标）。 */
export function gateSummary(gates: readonly GateResult[]): { passed: boolean; failed: number; blocked: number; at: number } {
  const failed = gates.filter((g) => !g.passed);
  return { passed: failed.length === 0, failed: failed.length, blocked: failed.filter((g) => g.block).length, at: Math.max(0, ...gates.map((g) => g.at)) };
}

export class ArtifactStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  #insert(r: ArtifactRow, data: Uint8Array | undefined): void {
    this.#db
      .prepare('INSERT INTO artifacts(id, version, task, type, title, payload, note, at, path, batch, data, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.version, r.task, r.type, r.title, JSON.stringify(r.payload), r.note ?? null, r.at, r.path ?? null, r.batch ?? null, data ?? null, r.status);
  }

  /** 新产出（版本 1）。file 类产出带 data（文件字节）。 */
  create(a: { task: string; type: ArtifactType; title: string; payload: ArtifactPayload; note?: string | undefined; path?: string | undefined; batch?: string | undefined; data?: Uint8Array | undefined }): ArtifactRow {
    if (!ARTIFACT_TYPES.includes(a.type)) fail(`type must be one of ${ARTIFACT_TYPES.join(', ')}`);
    if (a.type === 'file' && (a.data === undefined || a.payload.file === undefined)) fail('a file artifact needs its bytes');
    if (a.data !== undefined) checkFileSize(a.data.length, 'this file');
    const at = this.#now();
    const row: ArtifactRow = { id: newId('art', at), task: a.task, version: 1, type: a.type, title: a.title, payload: a.payload, at, status: 'draft' };
    if (a.note !== undefined) row.note = a.note;
    if (a.path !== undefined) row.path = a.path;
    if (a.batch !== undefined) row.batch = a.batch;
    this.#insert(row, a.data);
    return row;
  }

  /** 新版本：没给的字段沿用上一版。 */
  update(id: string, a: { title?: string | undefined; payload: ArtifactPayload; note?: string | undefined; path?: string | undefined; data?: Uint8Array | undefined }): ArtifactRow {
    const prev = this.latest(id);
    if (prev === undefined) fail(`unknown artifact ${id}`);
    if (prev.type === 'file' && (a.data === undefined || a.payload.file === undefined)) fail('a file artifact needs its bytes');
    if (a.data !== undefined) checkFileSize(a.data.length, 'this file');
    const row: ArtifactRow = { id, task: prev.task, version: prev.version + 1, type: prev.type, title: a.title ?? prev.title, payload: a.payload, at: Math.max(this.#now(), prev.at), status: 'draft' };
    if (a.note !== undefined) row.note = a.note;
    const path = a.path ?? prev.path;
    if (path !== undefined) row.path = path;
    if (prev.batch !== undefined) row.batch = prev.batch;
    this.#insert(row, a.data);
    return row;
  }

  /** 某个版本的文件字节（file 类产出）。 */
  data(id: string, version: number): Buffer | undefined {
    const r = this.#db.prepare('SELECT data FROM artifacts WHERE id = ? AND version = ?').get(id, version) as Row | undefined;
    const d = r?.['data'];
    return d instanceof Uint8Array ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : undefined;
  }

  /** 写好文件副本后记下路径。 */
  setPath(id: string, version: number, path: string): void {
    this.#db.prepare('UPDATE artifacts SET path = ? WHERE id = ? AND version = ?').run(path, id, version);
  }

  /** 记下关卡报告（P3 C6）。 */
  setGates(id: string, version: number, gates: GateResult[]): void {
    this.#db.prepare('UPDATE artifacts SET gates = ? WHERE id = ? AND version = ?').run(JSON.stringify(gates), id, version);
  }

  /** 标记已交付。 */
  setDelivered(id: string, version: number, d: DeliveryInfo): void {
    this.#db.prepare("UPDATE artifacts SET status = 'delivered', delivery = ? WHERE id = ? AND version = ?").run(JSON.stringify(d), id, version);
  }

  latest(id: string): ArtifactRow | undefined {
    const r = this.#db.prepare(`SELECT ${COLS} FROM artifacts WHERE id = ? ORDER BY version DESC LIMIT 1`).get(id) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  row(id: string, version: number): ArtifactRow | undefined {
    const r = this.#db.prepare(`SELECT ${COLS} FROM artifacts WHERE id = ? AND version = ?`).get(id, version) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  /** 解析完整 ID 或前缀 / 短 ID（限定任务时只在该任务里找）。 */
  resolve(raw: string, task?: string): string | undefined {
    const exact = this.#db.prepare('SELECT id, task FROM artifacts WHERE id = ? LIMIT 1').get(raw) as Row | undefined;
    if (exact !== undefined) return task === undefined || exact['task'] === task ? raw : undefined;
    const rows = (task === undefined ? this.#db.prepare('SELECT DISTINCT id FROM artifacts').all() : this.#db.prepare('SELECT DISTINCT id FROM artifacts WHERE task = ?').all(task)) as Row[];
    const hits = rows.map((r) => String(r['id'])).filter((id) => id.startsWith(raw) || id.endsWith(raw));
    return hits.length === 1 ? hits[0] : undefined;
  }

  versions(id: string): ArtifactVersion[] {
    const rows = this.#db.prepare('SELECT version, at, note FROM artifacts WHERE id = ? ORDER BY version').all(id) as Row[];
    return rows.map((r) => {
      const v: ArtifactVersion = { version: Number(r['version']), at: Number(r['at']) };
      if (typeof r['note'] === 'string') v.note = r['note'];
      return v;
    });
  }

  /** 完整的产出（默认最新版本）；file 类带 file.data（base64），withData 为 false 时不带（给 agent 看的）。 */
  get(id: string, version?: number, withData = true): Artifact | undefined {
    const r = version === undefined ? this.latest(id) : this.row(id, version);
    if (r === undefined) return undefined;
    const a = this.#view(r, true);
    if (withData && a.file !== undefined) a.file.data = (this.data(r.id, r.version) ?? Buffer.alloc(0)).toString('base64');
    return a;
  }

  /** 产出某个版本的存储行（含 file 的来源）。 */
  source(id: string, version?: number): FileSource | undefined {
    return (version === undefined ? this.latest(id) : this.row(id, version))?.payload.source;
  }

  /** 任务的产出：每个取最新版本，按最近更新倒序；不带内容（content/chart/table、file.data）。 */
  list(task: string): Artifact[] {
    const rows = this.#db
      .prepare(`SELECT ${COLS.split(', ').map((c) => `a.${c}`).join(', ')} FROM artifacts a JOIN (SELECT id, MAX(version) v FROM artifacts WHERE task = ? GROUP BY id) m ON a.id = m.id AND a.version = m.v ORDER BY a.at DESC, a.rowid DESC`)
      .all(task) as Row[];
    return rows.map((r) => this.#view(toRow(r), false));
  }

  /** 与批次相连的产出（自动结果表）。 */
  byBatch(task: string, batch: string): ArtifactRow | undefined {
    const r = this.#db.prepare('SELECT id FROM artifacts WHERE task = ? AND batch = ? ORDER BY at DESC LIMIT 1').get(task, batch) as Row | undefined;
    return r === undefined ? undefined : this.latest(String(r['id']));
  }

  #view(r: ArtifactRow, full: boolean): Artifact {
    const versions = this.versions(r.id);
    const a: Artifact = { id: r.id, type: r.type, title: r.title, version: r.version, versions, createdAt: versions[0]?.at ?? r.at, status: r.status };
    if (r.payload.language !== undefined) a.language = r.payload.language;
    if (full) {
      if (r.payload.content !== undefined) a.content = r.payload.content;
      if (r.payload.chart !== undefined) a.chart = r.payload.chart;
      if (r.payload.table !== undefined) a.table = r.payload.table;
      if (r.gates !== undefined) a.gates = r.gates;
    }
    if (r.gates !== undefined && r.gates.length > 0) a.gate = gateSummary(r.gates);
    if (r.delivery !== undefined) a.delivery = r.delivery;
    if (r.path !== undefined) a.path = r.path;
    if (r.batch !== undefined) a.batch = r.batch;
    if (r.payload.file !== undefined) a.file = { name: r.payload.file.name, mime: r.payload.file.mime, size: r.payload.file.size };
    return a;
  }
}
