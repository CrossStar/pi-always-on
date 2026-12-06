// 产出（Artifacts，V3；ao-desk design/plan-v2.md §3）：工作区 agent 交付的成品——表格、文档、图表、网页、代码。
// 有类型（决定客户端怎么显示）、有版本（agent 修改时生成新版本，旧版本保留可切换）。
// 每个版本一行存在 hub 数据库（表 artifacts，迁移见 store.ts）；内容另有一份普通文件写在工作区 输出/ 下（由 hub 负责）。
// 字段名与客户端共享包 packages/artifacts/src/types.ts 完全一致。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';

export type ArtifactType = 'table' | 'doc' | 'chart' | 'html' | 'code';
export const ARTIFACT_TYPES: readonly ArtifactType[] = ['table', 'doc', 'chart', 'html', 'code'];
export const ARTIFACT_TYPE_LABEL: Record<ArtifactType, string> = { table: '表格', doc: '文档', chart: '图表', html: '网页', code: '代码' };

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
}

export interface ArtifactVersion {
  version: number;
  at: number;
  note?: string;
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
  createdAt: number;
}

/** 一个版本的内容（按类型只有其中一项，code 另有 language）。 */
export interface ArtifactPayload {
  content?: string;
  language?: string;
  chart?: ChartSpec;
  table?: TableData;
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
  if (rowsIn.length > MAX_TABLE_ROWS) fail(`table has ${rowsIn.length} rows; at most ${MAX_TABLE_ROWS} (write the full data with ws_write as CSV and put a summary here)`);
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
  return { columns, rows };
}

/** 按类型取出并核对内容；update 时没给内容的类型沿用 prev。 */
export function artifactPayload(type: ArtifactType, input: { content?: unknown; language?: unknown; chart?: unknown; table?: unknown }, prev?: ArtifactPayload): ArtifactPayload {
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
  if (bytes > MAX_ARTIFACT_BYTES) fail(`this version is ${(bytes / 1024 / 1024).toFixed(1)} MB; an artifact version is limited to 1 MB (summarise, or write the full data with ws_write)`);
  return out;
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
  }
}

// ---------------------------------------------------------------------------------------------
// 存储

type Row = Record<string, string | number | null>;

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
  };
  if (typeof r['note'] === 'string') out.note = r['note'];
  if (typeof r['path'] === 'string') out.path = r['path'];
  if (typeof r['batch'] === 'string') out.batch = r['batch'];
  return out;
}

export class ArtifactStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  #insert(r: ArtifactRow): void {
    this.#db
      .prepare('INSERT INTO artifacts(id, version, task, type, title, payload, note, at, path, batch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.version, r.task, r.type, r.title, JSON.stringify(r.payload), r.note ?? null, r.at, r.path ?? null, r.batch ?? null);
  }

  /** 新产出（版本 1）。 */
  create(a: { task: string; type: ArtifactType; title: string; payload: ArtifactPayload; note?: string | undefined; path?: string | undefined; batch?: string | undefined }): ArtifactRow {
    if (!ARTIFACT_TYPES.includes(a.type)) fail(`type must be one of ${ARTIFACT_TYPES.join(', ')}`);
    const at = this.#now();
    const row: ArtifactRow = { id: newId('art', at), task: a.task, version: 1, type: a.type, title: a.title, payload: a.payload, at };
    if (a.note !== undefined) row.note = a.note;
    if (a.path !== undefined) row.path = a.path;
    if (a.batch !== undefined) row.batch = a.batch;
    this.#insert(row);
    return row;
  }

  /** 新版本：没给的字段沿用上一版。 */
  update(id: string, a: { title?: string | undefined; payload: ArtifactPayload; note?: string | undefined; path?: string | undefined }): ArtifactRow {
    const prev = this.latest(id);
    if (prev === undefined) fail(`unknown artifact ${id}`);
    const row: ArtifactRow = { id, task: prev.task, version: prev.version + 1, type: prev.type, title: a.title ?? prev.title, payload: a.payload, at: Math.max(this.#now(), prev.at) };
    if (a.note !== undefined) row.note = a.note;
    const path = a.path ?? prev.path;
    if (path !== undefined) row.path = path;
    if (prev.batch !== undefined) row.batch = prev.batch;
    this.#insert(row);
    return row;
  }

  /** 写好文件副本后记下路径。 */
  setPath(id: string, version: number, path: string): void {
    this.#db.prepare('UPDATE artifacts SET path = ? WHERE id = ? AND version = ?').run(path, id, version);
  }

  latest(id: string): ArtifactRow | undefined {
    const r = this.#db.prepare('SELECT * FROM artifacts WHERE id = ? ORDER BY version DESC LIMIT 1').get(id) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  row(id: string, version: number): ArtifactRow | undefined {
    const r = this.#db.prepare('SELECT * FROM artifacts WHERE id = ? AND version = ?').get(id, version) as Row | undefined;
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

  /** 完整的产出（默认最新版本）。 */
  get(id: string, version?: number): Artifact | undefined {
    const r = version === undefined ? this.latest(id) : this.row(id, version);
    if (r === undefined) return undefined;
    return this.#view(r, true);
  }

  /** 任务的产出：每个取最新版本，按最近更新倒序；不带内容（content/chart/table）。 */
  list(task: string): Artifact[] {
    const rows = this.#db
      .prepare('SELECT a.* FROM artifacts a JOIN (SELECT id, MAX(version) v FROM artifacts WHERE task = ? GROUP BY id) m ON a.id = m.id AND a.version = m.v ORDER BY a.at DESC, a.rowid DESC')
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
    const a: Artifact = { id: r.id, type: r.type, title: r.title, version: r.version, versions, createdAt: versions[0]?.at ?? r.at };
    if (r.payload.language !== undefined) a.language = r.payload.language;
    if (full) {
      if (r.payload.content !== undefined) a.content = r.payload.content;
      if (r.payload.chart !== undefined) a.chart = r.payload.chart;
      if (r.payload.table !== undefined) a.table = r.payload.table;
    }
    if (r.path !== undefined) a.path = r.path;
    if (r.batch !== undefined) a.batch = r.batch;
    return a;
  }
}
