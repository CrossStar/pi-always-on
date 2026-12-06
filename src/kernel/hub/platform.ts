// 平台通用工具（ao-desk design/plugins.md；平台与领域插件的分工）：hub 侧实现、对所有工作区开放，不依赖任何领域插件。
//   params_table  参数表：字段清单来自插件的数据结构（schemas 条目，<插件>/<id>）或 agent 直接给出；统一单位、核对必填与枚举、
//                 每个值带来源；输出表格（TableData.sources 带来源）、可存成工作区 JSON（插件工具读它）、可存为表格产出。
//   compare       两表对比 / 偏差分析：按项目匹配（键、规整后的名称、包含），金额与偏差率，超过阈值或一边缺项的标出。
//   benchmark     对标：本项目的指标对数据集（ws_dataset）里的同类行，给 P25 / 中位数 / P75、所处位置，落在 P25～P75 外的标出。
//   sensitivity   敏感性：反复调用插件声明了 model 的工具（exec.tool.run），单因素变化 → 各输出、敏感系数、龙卷风图（ChartSpec），
//                 target 给出时用二分法求每个变量使输出达到阈值的临界变化幅度。
//   scenarios     情景矩阵：若干轴（输入路径 × 取值）的组合逐个运行模型，输出矩阵。
// 运行模型：同一次分析里相同输入只算一次（缓存），最多 maxRuns 次，并发 concurrency 个。
// 内核模块：不依赖领域包。

import { DatasetError, type DatasetStore } from '../datasets/store.ts';
import { parseCsv } from '../datasets/schema.ts';
import { canonicalJson } from '../common/canonical-json.ts';
import { PluginError, type ModelInput, type ModelOutput, type ToolModel } from '../plugins/manifest.ts';
import type { PluginStore } from '../plugins/store.ts';
import type { ToolRunResult } from '../plugins/runtime.ts';
import { artifactPayload, type ArtifactStore, type CellSource, type ChartSpec, type TableData } from './artifacts.ts';
import { convertUnit, parseQuantity } from './units.ts';

export type PlatformOp = 'params_table' | 'compare' | 'benchmark' | 'sensitivity' | 'scenarios';
export const PLATFORM_OPS: readonly PlatformOp[] = ['params_table', 'compare', 'benchmark', 'sensitivity', 'scenarios'];
export const PLATFORM_OP_TITLE: Record<PlatformOp, string> = {
  params_table: '整理参数表',
  compare: '两表对比',
  benchmark: '对标',
  sensitivity: '敏感性分析',
  scenarios: '情景分析',
};

/** 平台工具要用的 hub 能力。 */
export interface PlatformHub {
  readonly plugins: PluginStore;
  readonly datasets: DatasetStore;
  readonly artifacts: ArtifactStore;
  callExec<T = unknown>(exec: string, method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  executeAction(action: Record<string, unknown>): Promise<unknown>;
}

export interface PlatformConfig {
  /** 一次敏感性 / 情景分析最多运行模型几次（默认 300）。 */
  maxRuns?: number;
  /** 同时运行几个（默认 4）。 */
  concurrency?: number;
}

/** 参数或输入不对：信息原样交给 agent 改正。 */
export class PlatformError extends Error {}

type Rec = Record<string, unknown>;
type Cell = string | number | null;

function isObj(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function blank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

function fail(msg: string): never {
  throw new PlatformError(msg);
}

/** 点分隔的路径取值（数组下标写数字）。 */
export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (Array.isArray(cur) && /^\d+$/.test(part)) cur = cur[Number(part)];
    else if (isObj(cur)) cur = cur[part];
    else return undefined;
    if (cur === undefined) return undefined;
  }
  return cur;
}

/** 复制一份并在路径上写值（中间缺的对象补上）。 */
export function setPath(obj: Rec, path: string, value: unknown): Rec {
  const out = structuredClone(obj);
  const parts = path.split('.');
  let cur: Rec = out;
  for (const p of parts.slice(0, -1)) {
    const next = cur[p];
    if (!isObj(next)) cur[p] = {};
    cur = cur[p] as Rec;
  }
  cur[parts[parts.length - 1]!] = value;
  return out;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const q = parseQuantity(v);
    if (q !== undefined && q.unit === '') return q.value;
  }
  return undefined;
}

function round(v: number | null | undefined, n = 6): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const k = 10 ** n;
  return Math.round(v * k) / k;
}

function pct(x: number): string {
  const v = Math.round(x * 1000) / 10;
  return `${v > 0 ? '+' : ''}${v}%`;
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function threshold(v: unknown, dflt: number): number {
  if (blank(v)) return dflt;
  const t = num(v);
  if (t === undefined || t < 0) fail('threshold 必须是非负数（小数，例如 0.05；写 5 也按 5% 理解）');
  return t > 1 ? t / 100 : t;
}

// ---------------------------------------------------------------------------------------------
// 参数表

export interface ParamField {
  key: string;
  label: string;
  /** number / integer / text / bool / enum / rate（比例：存小数，表里显示为 %）。 */
  type: 'number' | 'integer' | 'text' | 'bool' | 'enum' | 'rate';
  unit?: string;
  enum?: string[];
  required?: boolean;
  group?: string;
}

const FIELD_TYPES = ['number', 'integer', 'text', 'bool', 'enum', 'rate'] as const;

/**
 * JSON Schema（插件的 schemas 条目）→ 字段清单。约定：properties 的 title 为名称，x-unit 为单位，x-group 为分组，
 * x-kind: "rate" 为比例（存小数）；required 数组或字段上的 x-required: true 为必填。没有 x-unit / x-group 时
 * 从 description 里的“单位：…”与“分组｜…”取。
 */
export function fieldsFromSchema(schema: Rec): ParamField[] {
  const props = schema['properties'];
  if (!isObj(props)) fail('数据结构里没有 properties');
  const required = new Set(Array.isArray(schema['required']) ? schema['required'].filter((x): x is string => typeof x === 'string') : []);
  const out: ParamField[] = [];
  for (const [key, raw] of Object.entries(props)) {
    if (!isObj(raw)) continue;
    const desc = typeof raw['description'] === 'string' ? raw['description'] : '';
    const types = (Array.isArray(raw['type']) ? raw['type'] : [raw['type']]).filter((t) => t !== 'null');
    const en = Array.isArray(raw['enum']) ? raw['enum'].filter((x): x is string => typeof x === 'string') : undefined;
    const unitIn = typeof raw['x-unit'] === 'string' ? raw['x-unit'] : /单位[：:]\s*([^，,）)；;]+)/.exec(desc)?.[1]?.trim();
    const rate = raw['x-kind'] === 'rate' || (raw['x-kind'] === undefined && /写成小数|比例，/.test(desc));
    let type: ParamField['type'] = 'text';
    if (rate) type = 'rate';
    else if (en !== undefined && en.length > 0) type = 'enum';
    else if (types.includes('integer')) type = 'integer';
    else if (types.includes('number')) type = 'number';
    else if (types.includes('boolean')) type = 'bool';
    const f: ParamField = { key, label: typeof raw['title'] === 'string' && raw['title'] !== '' ? raw['title'] : key, type };
    if (unitIn !== undefined && unitIn !== '' && type !== 'rate') f.unit = unitIn;
    if (en !== undefined && en.length > 0) f.enum = en;
    if (required.has(key) || raw['x-required'] === true) f.required = true;
    const group = typeof raw['x-group'] === 'string' ? raw['x-group'] : /^([^｜|]{1,30})[｜|]/.exec(desc)?.[1];
    if (group !== undefined) f.group = group.trim();
    out.push(f);
  }
  return out;
}

/** agent 给的字段清单。 */
export function fieldsFromList(raw: unknown): ParamField[] {
  if (!Array.isArray(raw) || raw.length === 0) fail('fields 必须是非空数组：[{ key, label?, type?: number|integer|text|bool|enum|rate, unit?, enum?, required?, group? }]');
  const seen = new Set<string>();
  return raw.map((x, i) => {
    if (!isObj(x) || typeof x['key'] !== 'string' || x['key'].trim() === '') fail(`fields[${i}] 需要 key`);
    const key = x['key'].trim();
    if (seen.has(key)) fail(`fields[${i}].key ${key} 重复`);
    seen.add(key);
    const type = (x['type'] ?? (Array.isArray(x['enum']) ? 'enum' : x['unit'] === '%' ? 'rate' : 'number')) as ParamField['type'];
    if (!FIELD_TYPES.includes(type)) fail(`fields[${i}].type 必须是 ${FIELD_TYPES.join(' / ')}`);
    const f: ParamField = { key, label: typeof x['label'] === 'string' && x['label'] !== '' ? x['label'] : key, type };
    if (typeof x['unit'] === 'string' && x['unit'] !== '' && type !== 'rate') f.unit = x['unit'];
    if (Array.isArray(x['enum'])) f.enum = x['enum'].map(String);
    if (x['required'] === true) f.required = true;
    if (typeof x['group'] === 'string') f.group = x['group'];
    return f;
  });
}

function cellSource(s: unknown): CellSource | undefined {
  if (typeof s === 'string' && s.trim() !== '') return { file: s.trim().slice(0, 300) };
  if (!isObj(s)) return undefined;
  const file = typeof s['file'] === 'string' && s['file'] !== '' ? s['file'] : typeof s['path'] === 'string' ? (s['path'].split('/').pop() ?? s['path']) : '';
  if (file === '') return undefined;
  const out: CellSource = { file: file.slice(0, 300) };
  if (typeof s['path'] === 'string' && s['path'] !== '') out.path = s['path'];
  if (typeof s['page'] === 'number' || s['page'] === null) out.page = s['page'] as number | null;
  if (typeof s['quote'] === 'string' && s['quote'] !== '') out.quote = s['quote'].slice(0, 1_000);
  if (typeof s['verified'] === 'boolean' || s['verified'] === null) out.verified = s['verified'] as boolean | null;
  return out;
}

/** 一个值规整到字段的口径：数字按单位换算（比例存小数），枚举与布尔核对；返回值与问题。 */
export function normalizeValue(f: ParamField, raw: unknown, unitIn: string | undefined): { value: unknown; note?: string; problem?: string } {
  if (raw === null || raw === undefined || raw === '') return { value: null };
  const label = `${f.label}（${f.key}）`;
  if (f.type === 'text') return { value: typeof raw === 'string' ? raw.trim() : JSON.stringify(raw) };
  if (f.type === 'bool') {
    if (typeof raw === 'boolean') return { value: raw };
    const s = String(raw).trim();
    if (['是', '有', 'true', 'yes', 'y', '1'].includes(s.toLowerCase())) return { value: true };
    if (['否', '无', '没有', 'false', 'no', 'n', '0'].includes(s.toLowerCase())) return { value: false };
    return { value: null, problem: `${label}：“${s}” 不是 是 / 否` };
  }
  if (f.type === 'enum') {
    const s = String(raw).trim();
    const hit = (f.enum ?? []).find((e) => e === s) ?? (f.enum ?? []).find((e) => e.toLowerCase() === s.toLowerCase());
    return hit === undefined ? { value: s, problem: `${label}：“${s}” 不在可选值 ${(f.enum ?? []).join(' / ')} 里` } : { value: hit };
  }
  // 数字（number / integer / rate）
  let value: number;
  let unit = unitIn?.trim() ?? '';
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { value: null, problem: `${label}：不是有限的数字` };
    value = raw;
  } else if (typeof raw === 'string') {
    const q = parseQuantity(raw);
    if (q === undefined) return { value: null, problem: `${label}：“${raw}” 不是数字` };
    value = q.value;
    if (q.unit !== '') unit = q.unit;
  } else return { value: null, problem: `${label}：${JSON.stringify(raw)} 不是数字` };
  let note: string | undefined;
  if (f.type === 'rate') {
    if (unit === '%' || unit === '％') value /= 100;
    else if (unit === '‰') value /= 1000;
    else if (unit !== '' && unit !== '小数') return { value: null, problem: `${label}：比例不能用单位 ${unit}` };
    else if (Math.abs(value) > 1) {
      note = `${label}：${value} 大于 1，按百分数理解为 ${value}%`;
      value /= 100;
    }
    return { value: round(value, 10), ...(note === undefined ? {} : { note }) };
  }
  if (unit !== '' && f.unit !== undefined && unit !== f.unit) {
    const c = convertUnit(value, unit, f.unit);
    if (c === undefined) return { value: null, problem: `${label}：单位 ${unit} 换算不到 ${f.unit}` };
    note = `${label}：${value} ${unit} → ${round(c, 6)} ${f.unit}`;
    value = c;
  } else if (unit !== '' && f.unit === undefined) note = `${label}：带单位 ${unit}，字段没有声明单位，按原数保存`;
  if (f.type === 'integer') {
    const r = Math.round(value);
    if (Math.abs(r - value) > 1e-9) note = `${note === undefined ? '' : `${note}；`}${label}：${value} 取整为 ${r}`;
    value = r;
  }
  return { value: round(value, 10), ...(note === undefined ? {} : { note }) };
}

export interface ParamsTableResult {
  title: string;
  count: number;
  params: Rec;
  values: Record<string, { value: unknown; source?: CellSource }>;
  table: TableData;
  missing: { key: string; label: string }[];
  withoutSource: string[];
  unknown: string[];
  problems: string[];
  conversions: string[];
}

/** 参数表（纯计算）：values 为 { 键: 值 | { value, unit?, source? } }。 */
export function buildParamsTable(fields: ParamField[], values: Rec, title: string): ParamsTableResult {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const params: Rec = {};
  const kept: ParamsTableResult['values'] = {};
  const problems: string[] = [];
  const conversions: string[] = [];
  const unknown = Object.keys(values).filter((k) => !byKey.has(k));
  const rows: Record<string, Cell>[] = [];
  const sources: (Record<string, CellSource> | null)[] = [];
  const withoutSource: string[] = [];
  const missing: { key: string; label: string }[] = [];
  const grouped = fields.some((f) => f.group !== undefined);
  for (const f of fields) {
    const given = values[f.key];
    const wrapped = isObj(given) && ('value' in given || 'source' in given);
    const raw = wrapped ? given['value'] : given;
    const unit = wrapped && typeof given['unit'] === 'string' ? given['unit'] : undefined;
    const src = wrapped ? cellSource(given['source']) : undefined;
    const n = normalizeValue(f, raw, unit);
    if (n.problem !== undefined) problems.push(n.problem);
    if (n.note !== undefined) conversions.push(n.note);
    if (n.value === null || n.value === undefined) {
      if (f.required === true) missing.push({ key: f.key, label: f.label });
      continue;
    }
    params[f.key] = n.value;
    kept[f.key] = { value: n.value, ...(src === undefined ? {} : { source: src }) };
    const shown: Cell = f.type === 'rate' ? round((n.value as number) * 100, 6) : typeof n.value === 'boolean' ? (n.value ? '是' : '否') : (n.value as Cell);
    const row: Record<string, Cell> = { key: f.key, label: f.label, value: shown, unit: f.type === 'rate' ? '%' : (f.unit ?? ''), source: '' };
    if (grouped) row['group'] = f.group ?? '';
    if (src !== undefined) {
      row['source'] = `${src.file}${src.page === undefined || src.page === null ? '' : ` 第 ${src.page} 页`}`;
      sources.push({ value: src });
    } else {
      sources.push(null);
      withoutSource.push(f.label);
    }
    rows.push(row);
  }
  const columns: TableData['columns'] = [
    ...(grouped ? [{ key: 'group', label: '分组', kind: 'text' as const }] : []),
    { key: 'label', label: '参数', kind: 'text' },
    { key: 'key', label: '字段', kind: 'text' },
    { key: 'value', label: '取值', kind: 'text' },
    { key: 'unit', label: '单位', kind: 'text' },
    { key: 'source', label: '来源', kind: 'text' },
  ];
  const table: TableData = { columns, rows };
  if (sources.some((s) => s !== null)) table.sources = sources;
  return { title, count: rows.length, params, values: kept, table, missing, withoutSource, unknown, problems, conversions };
}

// ---------------------------------------------------------------------------------------------
// 两表对比

interface Item {
  name: string;
  values: Record<string, number | null>;
}

function normName(s: string): string {
  return s.replace(/[\s（）()、，,.:：\-_]/g, '').toLowerCase();
}

/** 行对象 → 键列与数值列。 */
export function toItems(rows: Rec[], key: string | undefined, what: string): { items: Item[]; key: string; numeric: string[] } {
  if (rows.length === 0) fail(`${what} 没有行`);
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const k =
    key ??
    ['name', '名称', '项目', '费用项', '费用名称', 'item', '指标', '设备'].find((c) => cols.includes(c)) ??
    cols.find((c) => rows.every((r) => r[c] === undefined || r[c] === null || typeof r[c] === 'string'));
  if (k === undefined || !cols.includes(k)) fail(`${what}：找不到项目列${key === undefined ? '（用 key 指定，例如 key: "name"）' : ` ${key}（有：${cols.join('、')}）`}`);
  const numeric = cols.filter((c) => c !== k && rows.some((r) => num(r[c]) !== undefined) && rows.every((r) => blank(r[c]) || num(r[c]) !== undefined || typeof r[c] === 'number'));
  const items: Item[] = [];
  for (const r of rows) {
    const name = r[k];
    if (blank(name)) continue;
    const values: Record<string, number | null> = {};
    for (const c of numeric) values[c] = num(r[c]) ?? null;
    items.push({ name: String(name).trim(), values });
  }
  return { items, key: k, numeric };
}

/** 表格输入（行数组、{ items | rows | table }）→ 行对象。 */
export function rowsOf(v: unknown, what: string): Rec[] {
  let x = v;
  if (isObj(x)) x = x['items'] ?? x['rows'] ?? (isObj(x['table']) ? x['table']['rows'] : undefined);
  if (!Array.isArray(x)) fail(`${what} 应为行数组 [{ name, amount }…]、{ items: [...] }、{ rows: [...] }，或工作区里的 .json / .csv / .xlsx 文件路径`);
  return x.map((r, i) => {
    if (!isObj(r)) fail(`${what}[${i}] 必须是对象`);
    return r;
  });
}

/** 二维数组（第一行为表头）→ 行对象。 */
export function gridToRows(grid: unknown[][]): Rec[] {
  const start = grid.findIndex((r) => r.some((c) => !blank(c)));
  if (start < 0) return [];
  const head = grid[start]!.map((c, i) => (blank(c) ? `列${i + 1}` : String(c).trim()));
  return grid
    .slice(start + 1)
    .filter((r) => r.some((c) => !blank(c)))
    .map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? null])));
}

export interface CompareResult {
  rows: Record<string, Cell>[];
  total: Record<string, Cell>;
  flagged: Record<string, Cell>[];
  table: TableData;
  threshold: number;
  columns: string[];
  summary: string;
}

/** 两表对比（纯计算）。 */
export function compareTables(aRows: Rec[], bRows: Rec[], opts: { key?: string; columns?: string[]; aLabel?: string; bLabel?: string; threshold?: number }): CompareResult {
  const la = opts.aLabel ?? 'A';
  const lb = opts.bLabel ?? 'B';
  const th = opts.threshold ?? 0.05;
  const A = toItems(aRows, opts.key, 'a');
  const B = toItems(bRows, opts.key ?? (bRows.some((r) => A.key in r) ? A.key : undefined), 'b');
  let cols = opts.columns ?? A.numeric.filter((c) => B.numeric.includes(c));
  if (opts.columns === undefined && cols.length === 0 && A.numeric.length === 1 && B.numeric.length === 1) cols = [A.numeric[0]!];
  if (cols.length === 0) fail(`两表没有共同的数值列（a：${A.numeric.join('、') || '无'}；b：${B.numeric.join('、') || '无'}）；用 columns 指定`);
  cols = cols.slice(0, 8);
  // b 的列名可能不同（只有一列数值时按位置对应）
  const bCol = (c: string): string => (B.numeric.includes(c) ? c : B.numeric.length === 1 ? B.numeric[0]! : c);
  const used = new Set<number>();
  const find = (it: Item): number | undefined => {
    const tries: ((y: Item) => boolean)[] = [(y) => y.name === it.name, (y) => normName(y.name) === normName(it.name), (y) => normName(y.name).includes(normName(it.name)) || normName(it.name).includes(normName(y.name))];
    for (const t of tries) {
      const j = B.items.findIndex((y, idx) => !used.has(idx) && t(y));
      if (j >= 0) return j;
    }
    return undefined;
  };
  const pairs: [Item | undefined, Item | undefined][] = [];
  for (const it of A.items) {
    const j = find(it);
    if (j !== undefined) used.add(j);
    pairs.push([it, j === undefined ? undefined : B.items[j]]);
  }
  B.items.forEach((y, j) => {
    if (!used.has(j)) pairs.push([undefined, y]);
  });
  const one = cols.length === 1;
  const k = (c: string, s: string): string => (one ? s : `${c}_${s}`);
  const rows: Record<string, Cell>[] = [];
  const flagged: Record<string, Cell>[] = [];
  const sums: Record<string, { a: number; b: number }> = Object.fromEntries(cols.map((c) => [c, { a: 0, b: 0 }]));
  for (const [x, y] of pairs) {
    const row: Record<string, Cell> = { name: (x ?? y)!.name };
    const flags: string[] = [];
    if (x === undefined) flags.push(`${la}无此项`);
    if (y === undefined) flags.push(`${lb}无此项`);
    for (const c of cols) {
      const va = x?.values[c] ?? null;
      const vb = y?.values[bCol(c)] ?? null;
      sums[c]!.a += va ?? 0;
      sums[c]!.b += vb ?? 0;
      const diff = va === null || vb === null ? null : vb - va;
      const rate = diff === null || va === null || va === 0 ? null : diff / Math.abs(va);
      row[k(c, 'a')] = round(va, 4);
      row[k(c, 'b')] = round(vb, 4);
      row[k(c, 'diff')] = round(diff, 4);
      row[k(c, 'rate')] = rate === null ? null : round(rate * 100, 2);
      if (x !== undefined && y !== undefined) {
        if (va === null || vb === null) flags.push(`${one ? '' : `${c}：`}一边为空`);
        else if (rate !== null && Math.abs(rate) > th) flags.push(`${one ? '' : `${c} `}偏差超过 ${round(th * 100, 4)}%`);
        else if (va === 0 && vb !== 0) flags.push(`${one ? '' : `${c}：`}${la}为 0`);
      }
    }
    row['flag'] = flags.join('；');
    rows.push(row);
    if (flags.length > 0) flagged.push(row);
  }
  const total: Record<string, Cell> = { name: '合计' };
  const tflags: string[] = [];
  for (const c of cols) {
    const { a, b } = sums[c]!;
    const d = b - a;
    const r = a === 0 ? null : d / Math.abs(a);
    total[k(c, 'a')] = round(a, 4);
    total[k(c, 'b')] = round(b, 4);
    total[k(c, 'diff')] = round(d, 4);
    total[k(c, 'rate')] = r === null ? null : round(r * 100, 2);
    if (r !== null && Math.abs(r) > th) tflags.push(`${one ? '' : `${c} `}偏差超过 ${round(th * 100, 4)}%`);
  }
  total['flag'] = tflags.join('；');
  const columns: TableData['columns'] = [{ key: 'name', label: '项目', kind: 'text' }];
  for (const c of cols) {
    const p = one ? '' : `${c} `;
    columns.push(
      { key: k(c, 'a'), label: `${p}${la}`, kind: 'number' },
      { key: k(c, 'b'), label: `${p}${lb}`, kind: 'number' },
      { key: k(c, 'diff'), label: `${p}偏差额`, kind: 'number' },
      { key: k(c, 'rate'), label: `${p}偏差率(%)`, kind: 'number' },
    );
  }
  columns.push({ key: 'flag', label: '标记', kind: 'text' });
  const c0 = cols[0]!;
  const td = total[k(c0, 'diff')] as number;
  const biggest = rows
    .filter((r) => typeof r[k(c0, 'diff')] === 'number')
    .sort((p, q) => Math.abs(q[k(c0, 'diff')] as number) - Math.abs(p[k(c0, 'diff')] as number))
    .slice(0, 3);
  const summary =
    `${lb}较${la}${td >= 0 ? '增加' : '减少'} ${Math.abs(td).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}${one ? '' : `（${c0}）`}` +
    `${total[k(c0, 'rate')] === null ? '' : `（${String(total[k(c0, 'rate')])}%）`}；${flagged.length} 项需说明` +
    (biggest.length > 0 ? `；偏差最大：${biggest.map((r) => `${String(r['name'])} ${(r[k(c0, 'diff')] as number) >= 0 ? '+' : ''}${String(r[k(c0, 'diff')])}`).join('、')}` : '');
  return { rows, total, flagged, table: { columns, rows: [...rows, total] }, threshold: th, columns: cols, summary };
}

// ---------------------------------------------------------------------------------------------
// 对标

export interface BenchmarkMetric {
  column: string;
  value: number;
  label?: string;
}

export interface BenchmarkRow {
  indicator: string;
  column: string;
  project: number | null;
  n: number;
  min: number | null;
  p25: number | null;
  median: number | null;
  p75: number | null;
  max: number | null;
  /** 本项目在样本里的分位（%）：不大于它的样本占比。 */
  position: number | null;
  /** 相对中位数（%）。 */
  vs_median: number | null;
  flag: string;
}

export function benchmarkValues(metric: BenchmarkMetric, sample: number[], unit: string | undefined): BenchmarkRow {
  const xs = [...sample].sort((a, b) => a - b);
  const p25 = quantile(xs, 0.25);
  const med = quantile(xs, 0.5);
  const p75 = quantile(xs, 0.75);
  const v = metric.value;
  let flag = '';
  if (xs.length === 0) flag = '没有样本';
  else if (p25 !== null && v < p25) flag = '低于 P25';
  else if (p75 !== null && v > p75) flag = '高于 P75';
  return {
    indicator: `${metric.label ?? metric.column}${unit === undefined ? '' : `（${unit}）`}`,
    column: metric.column,
    project: round(v, 6),
    n: xs.length,
    min: round(xs[0] ?? null, 6),
    p25: round(p25, 6),
    median: round(med, 6),
    p75: round(p75, 6),
    max: round(xs[xs.length - 1] ?? null, 6),
    position: xs.length === 0 ? null : round((xs.filter((x) => x <= v).length / xs.length) * 100, 1),
    vs_median: med === null || med === 0 ? null : round(((v - med) / Math.abs(med)) * 100, 2),
    flag,
  };
}

// ---------------------------------------------------------------------------------------------
// 敏感性与情景（调用插件声明了 model 的工具）

/** 模型输出显示用的系数（输出声明的 scale，例如小数存的比例写 100，单位写 %）。 */
function scaleOf(o: ModelOutput): number {
  return typeof o.scale === 'number' && Number.isFinite(o.scale) && o.scale !== 0 ? o.scale : 1;
}

/** 有上限、并发、缓存的模型运行器（一次分析一个）。 */
export class ModelRunner {
  readonly #run: (input: Rec) => Promise<ToolRunResult>;
  readonly #cache = new Map<string, Promise<{ ok: boolean; output?: unknown; error?: string }>>();
  readonly #max: number;
  readonly #limit: number;
  #active = 0;
  readonly #queue: (() => void)[] = [];
  runs = 0;
  hits = 0;
  failures = 0;

  constructor(run: (input: Rec) => Promise<ToolRunResult>, opts: { maxRuns?: number; concurrency?: number } = {}) {
    this.#run = run;
    this.#max = opts.maxRuns ?? 300;
    this.#limit = Math.max(1, opts.concurrency ?? 4);
  }

  async #slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#active >= this.#limit) await new Promise<void>((r) => this.#queue.push(r));
    this.#active += 1;
    try {
      return await fn();
    } finally {
      this.#active -= 1;
      this.#queue.shift()?.();
    }
  }

  /** 运行一次（相同输入只算一次）。 */
  run(input: Rec): Promise<{ ok: boolean; output?: unknown; error?: string }> {
    const key = canonicalJson(input);
    const hit = this.#cache.get(key);
    if (hit !== undefined) {
      this.hits += 1;
      return hit;
    }
    if (this.runs >= this.#max) fail(`模型运行次数超过上限 ${this.#max}（减少变量、幅度或情景）`);
    this.runs += 1;
    const p = this.#slot(async () => {
      const r = await this.#run(input);
      if (!r.ok) this.failures += 1;
      return r.ok ? { ok: true, output: r.output } : { ok: false, error: `${r.error ?? '失败'}${(r.stderrTail ?? '').trim() === '' ? '' : `：${r.stderrTail.trim().split('\n').slice(-3).join(' / ')}`}` };
    });
    this.#cache.set(key, p);
    return p;
  }
}

function outputsOf(output: unknown, wanted: ModelOutput[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const o of wanted) {
    const v = getPath(output, o.path);
    out[o.path] = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }
  return out;
}

export interface SensitivityArgs {
  base: Rec;
  variables?: string[];
  range?: number[];
  outputs?: string[];
  target?: { output: string; threshold: number | string };
  search?: [number, number];
}

function pickOutputs(model: ToolModel, paths: string[] | undefined): ModelOutput[] {
  if (paths === undefined || paths.length === 0) return model.outputs;
  return paths.map((p) => model.outputs.find((o) => o.path === p) ?? { path: p, label: p });
}

function inputDecl(model: ToolModel, path: string): ModelInput {
  return model.inputs.find((i) => i.path === path) ?? { path, label: path };
}

function label(x: { label: string; unit?: string }): string {
  return x.unit === undefined || x.unit === '' ? x.label : `${x.label}（${x.unit}）`;
}

/** 敏感性分析。 */
export async function sensitivity(runner: ModelRunner, model: ToolModel, args: SensitivityArgs): Promise<Rec> {
  const base = args.base;
  const vars = (args.variables === undefined || args.variables.length === 0 ? model.inputs.map((i) => i.path) : args.variables).map((p) => inputDecl(model, p));
  if (vars.length > 20) fail('variables 最多 20 个');
  const rangeIn = args.range === undefined || args.range.length === 0 ? [-0.1, -0.05, 0.05, 0.1] : args.range;
  const range = [...new Set(rangeIn.map((x) => (Math.abs(x) >= 1 ? x / 100 : x)).filter((x) => x !== 0))].sort((a, b) => a - b);
  if (range.length === 0) fail('range 不能只有 0');
  if (range.some((x) => !(x > -0.95 && x < 5))) fail('range 的变化幅度应在 −95% 到 +500% 之间（小数，例如 -0.1）');
  const outs = pickOutputs(model, args.outputs);
  const baseVals: Record<string, number> = {};
  for (const v of vars) {
    const x = num(getPath(base, v.path)) ?? v.default;
    if (x === undefined) fail(`base 里没有 ${v.path}（${v.label}）的数值，模型也没有声明 default`);
    baseVals[v.path] = x;
  }
  const input = (v: ModelInput | undefined, x: number): Rec => (v === undefined || x === 0 ? base : setPath(base, v.path, round(baseVals[v.path]! * (1 + x), 12)));
  const b = await runner.run(base);
  if (!b.ok) fail(`基准情景运行失败：${b.error ?? ''}`);
  const baseOut = outputsOf(b.output, outs);
  const missingOut = outs.filter((o) => baseOut[o.path] === null).map((o) => o.path);
  // 目标与阈值
  let target: { out: ModelOutput; threshold: number } | undefined;
  if (args.target !== undefined) {
    const o = outs.find((x) => x.path === args.target!.output) ?? model.outputs.find((x) => x.path === args.target!.output) ?? { path: args.target.output, label: args.target.output };
    if (!outs.includes(o)) outs.push(o);
    baseOut[o.path] ??= outputsOf(b.output, [o])[o.path] ?? null;
    const t = args.target.threshold;
    const th = typeof t === 'number' ? t : num(getPath(b.output, t));
    if (th === undefined) fail(`target.threshold ${String(t)} 既不是数字，也不是基准输出里的数值路径`);
    target = { out: o, threshold: th };
  }
  const cells = await Promise.all(vars.flatMap((v) => range.map(async (x) => ({ v, x, r: await runner.run(input(v, x)) }))));
  const rows: Rec[] = [];
  const warnings: string[] = [];
  if (missingOut.length > 0) warnings.push(`基准输出里没有这些数值：${missingOut.join('、')}`);
  for (const { v, x, r } of cells) {
    const o = r.ok ? outputsOf(r.output, outs) : Object.fromEntries(outs.map((q) => [q.path, null]));
    if (!r.ok) warnings.push(`${v.label} ${pct(x)}：${r.error ?? '失败'}`);
    const delta: Record<string, number | null> = {};
    const coef: Record<string, number | null> = {};
    for (const q of outs) {
      const y = o[q.path] ?? null;
      const y0 = baseOut[q.path] ?? null;
      delta[q.path] = y === null || y0 === null ? null : round(y - y0, 10);
      coef[q.path] = y === null || y0 === null || y0 === 0 ? null : round((y - y0) / Math.abs(y0) / x, 6);
    }
    rows.push({ variable: v.path, label: v.label, change: x, input: round(baseVals[v.path]! * (1 + x), 10), outputs: o, delta, coefficient: coef });
  }
  // 临界值：从 0 向两边按 5% 一步找变号的区间，再二分到 1e-5
  let critical: Rec[] | undefined;
  if (target !== undefined) {
    const tg = target;
    const [lo, hi] = args.search ?? [-0.6, 1.0];
    const f = async (v: ModelInput, x: number): Promise<number | null> => {
      const r = await runner.run(input(v, x));
      if (!r.ok) return null;
      const y = outputsOf(r.output, [tg.out])[tg.out.path];
      return y === null || y === undefined ? null : y - tg.threshold;
    };
    const y0 = baseOut[tg.out.path];
    critical = await Promise.all(
      vars.map(async (v) => {
        const head = { variable: v.path, label: v.label, output: tg.out.path, threshold: tg.threshold };
        if (y0 === null || y0 === undefined) return { ...head, change: null, value: null, note: '基准情景没有这个输出' };
        const f0 = y0 - tg.threshold;
        if (f0 === 0) return { ...head, change: 0, value: baseVals[v.path], note: '基准情景正好在阈值上' };
        let found: number | undefined;
        const step = 0.05;
        const dirs = [
          { sign: 1, last: 0, flast: f0, done: hi <= 0 },
          { sign: -1, last: 0, flast: f0, done: lo >= 0 },
        ];
        for (let k = 1; dirs.some((d) => !d.done); k += 1) {
          await Promise.all(
            dirs.map(async (d) => {
              if (d.done) return;
              const x = round(d.sign * Math.min(k * step, d.sign > 0 ? hi : -lo), 10)!;
              if (found !== undefined && Math.abs(x) > Math.abs(found)) return void (d.done = true);
              const fx = await f(v, x);
              if (fx === null) return void (d.done = true);
              if (fx === 0 || fx < 0 !== d.flast < 0) {
                let [a, fa, bb] = [d.last, d.flast, x];
                if (fx !== 0) {
                  for (let i = 0; i < 40 && Math.abs(bb - a) > 1e-5; i += 1) {
                    const mid = (a + bb) / 2;
                    const fm = await f(v, mid);
                    if (fm === null) break;
                    if (fm < 0 === fa < 0) [a, fa] = [mid, fm];
                    else bb = mid;
                  }
                }
                const cand = fx === 0 ? x : (a + bb) / 2;
                if (found === undefined || Math.abs(cand) < Math.abs(found)) found = cand;
                d.done = true;
                return;
              }
              d.last = x;
              d.flast = fx;
              if (Math.abs(x) >= (d.sign > 0 ? hi : -lo)) d.done = true;
            }),
          );
        }
        if (found === undefined) return { ...head, change: null, value: null, note: `在 ${pct(lo)}～${pct(hi)} 范围内${tg.out.label}不会达到 ${tg.threshold}` };
        return { ...head, change: round(found, 6), value: round(baseVals[v.path]! * (1 + found), 6) };
      }),
    );
  }
  // 表格：变量、变化、各输出（显示值）与变化量；敏感系数按目标输出（没有目标时按第一个输出）
  const main = target?.out ?? outs[0]!;
  const show = (o: ModelOutput, y: number | null | undefined): number | null => (y === null || y === undefined ? null : round(y * scaleOf(o), 6));
  const columns: TableData['columns'] = [
    { key: 'variable', label: '变量', kind: 'text' },
    { key: 'change', label: '变化', kind: 'text' },
    { key: 'input', label: '取值', kind: 'number' },
  ];
  outs.forEach((o, i) => columns.push({ key: `o${i}`, label: label(o), kind: 'number' }, { key: `d${i}`, label: `${o.label}变化`, kind: 'number' }));
  columns.push({ key: 'coef', label: `敏感系数（${main.label}）`, kind: 'number' });
  const tableRows: Record<string, Cell>[] = [{ variable: '基准', change: '0', input: null, ...Object.fromEntries(outs.flatMap((o, i) => [[`o${i}`, show(o, baseOut[o.path])], [`d${i}`, 0]])), coef: null }];
  for (const r of rows) {
    const o = r['outputs'] as Record<string, number | null>;
    const d = r['delta'] as Record<string, number | null>;
    tableRows.push({
      variable: String(r['label']),
      change: pct(r['change'] as number),
      input: r['input'] as number,
      ...Object.fromEntries(outs.flatMap((q, i) => [[`o${i}`, show(q, o[q.path])], [`d${i}`, show(q, d[q.path])]])),
      coef: round((r['coefficient'] as Record<string, number | null>)[main.path] ?? null, 4),
    });
  }
  // 龙卷风图：最小与最大幅度下主输出的变化，按影响大小排序
  const lo = range[0]!;
  const hi = range[range.length - 1]!;
  const at = (v: ModelInput, x: number): number => {
    const r = rows.find((q) => q['variable'] === v.path && q['change'] === x);
    const d = (r?.['delta'] as Record<string, number | null> | undefined)?.[main.path];
    return d === null || d === undefined ? 0 : (round(d * scaleOf(main), 6) ?? 0);
  };
  const order = [...vars].sort((p, q) => Math.max(Math.abs(at(q, lo)), Math.abs(at(q, hi))) - Math.max(Math.abs(at(p, lo)), Math.abs(at(p, hi))));
  const chart: ChartSpec = {
    kind: 'bar',
    title: `${main.label}敏感性（相对基准的变化；基准 ${show(main, baseOut[main.path]) ?? '—'}${main.unit ?? ''}）`,
    x: { label: '变量', values: order.map((v) => v.label) },
    series: [
      { name: pct(lo), values: order.map((v) => at(v, lo)) },
      { name: pct(hi), values: order.map((v) => at(v, hi)) },
    ],
    y: { label: `${main.label}变化${main.unit === undefined ? '' : `（${main.unit}）`}` },
  };
  const table: TableData = { columns, rows: tableRows };
  const out: Rec = {
    base: { inputs: baseVals, outputs: baseOut },
    variables: vars.map((v) => ({ path: v.path, label: v.label, ...(v.unit === undefined ? {} : { unit: v.unit }), base: baseVals[v.path] })),
    outputs: outs.map((o) => ({ path: o.path, label: o.label, ...(o.unit === undefined ? {} : { unit: o.unit }), ...(o.better === undefined ? {} : { better: o.better }) })),
    range,
    rows,
    table,
    chart,
    warnings,
  };
  if (critical !== undefined) {
    out['critical'] = critical;
    out['criticalTable'] = {
      columns: [
        { key: 'variable', label: '变量', kind: 'text' },
        { key: 'change', label: `${target!.out.label}达到 ${show(target!.out, target!.threshold) ?? target!.threshold}${target!.out.unit ?? ''} 时的变化`, kind: 'text' },
        { key: 'value', label: '临界取值', kind: 'number' },
        { key: 'note', label: '说明', kind: 'text' },
      ],
      rows: critical.map((c) => ({ variable: String(c['label']), change: typeof c['change'] === 'number' ? pct(c['change']) : '—', value: (c['value'] as number | null) ?? null, note: (c['note'] as string | undefined) ?? '' })),
    } satisfies TableData;
  }
  return out;
}

export interface ScenarioAxis {
  path: string;
  values: unknown[];
  labels?: string[];
}

/** 情景矩阵。 */
export async function scenarios(runner: ModelRunner, model: ToolModel, args: { base: Rec; axes: ScenarioAxis[]; outputs?: string[]; target?: { output: string; threshold: number | string } }): Promise<Rec> {
  const axes = args.axes;
  if (!Array.isArray(axes) || axes.length === 0 || axes.length > 4) fail('axes 必须是 1～4 个 { path, values: [...], labels?: [...] }');
  let total = 1;
  axes.forEach((a, i) => {
    if (!isObj(a) || typeof a.path !== 'string' || a.path === '') fail(`axes[${i}].path 必须是输入 JSON 里的路径，例如 scenario.hours_basis`);
    if (!Array.isArray(a.values) || a.values.length === 0 || a.values.length > 20) fail(`axes[${i}].values 必须是 1～20 个取值`);
    if (a.labels !== undefined && (!Array.isArray(a.labels) || a.labels.length !== a.values.length)) fail(`axes[${i}].labels 要与 values 一一对应`);
    total *= a.values.length;
  });
  if (total > 120) fail(`情景组合有 ${total} 个，最多 120 个`);
  const outs = pickOutputs(model, args.outputs);
  const combos: { idx: number[] }[] = [];
  const walk = (i: number, acc: number[]): void => {
    if (i === axes.length) return void combos.push({ idx: acc });
    for (let j = 0; j < axes[i]!.values.length; j += 1) walk(i + 1, [...acc, j]);
  };
  walk(0, []);
  const b = await runner.run(args.base);
  let th: number | undefined;
  let tOut: ModelOutput | undefined;
  if (args.target !== undefined) {
    tOut = outs.find((o) => o.path === args.target!.output) ?? model.outputs.find((o) => o.path === args.target!.output) ?? { path: args.target.output, label: args.target.output };
    if (!outs.includes(tOut)) outs.push(tOut);
    const t = args.target.threshold;
    th = typeof t === 'number' ? t : b.ok ? num(getPath(b.output, t)) : undefined;
    if (th === undefined) fail(`target.threshold ${String(t)} 既不是数字，也不是基准输出里的数值路径`);
  }
  const warnings: string[] = [];
  const cases = await Promise.all(
    combos.map(async ({ idx }) => {
      let input = args.base;
      const labels: Record<string, string> = {};
      const inputs: Record<string, unknown> = {};
      idx.forEach((j, i) => {
        const a = axes[i]!;
        input = setPath(input, a.path, a.values[j]);
        inputs[a.path] = a.values[j];
        labels[a.path] = a.labels?.[j] ?? String(a.values[j]);
      });
      const r = await runner.run(input);
      if (!r.ok) warnings.push(`${Object.values(labels).join(' × ')}：${r.error ?? '失败'}`);
      const o = r.ok ? outputsOf(r.output, outs) : Object.fromEntries(outs.map((q) => [q.path, null]));
      const c: Rec = { labels, inputs, outputs: o, ok: r.ok };
      if (!r.ok) c['error'] = r.error;
      if (tOut !== undefined && th !== undefined) {
        const y = o[tOut.path];
        c['meetsTarget'] = y === null || y === undefined ? null : tOut.better === 'lower' ? y <= th : y >= th;
      }
      return c;
    }),
  );
  const columns: TableData['columns'] = axes.map((a, i) => ({ key: `a${i}`, label: inputDecl(model, a.path).label, kind: 'text' as const }));
  outs.forEach((o, i) => columns.push({ key: `o${i}`, label: label(o), kind: 'number' }));
  if (tOut !== undefined) columns.push({ key: 'meets', label: `达到目标（${tOut.label}）`, kind: 'text' });
  const rows = cases.map((c) => {
    const row: Record<string, Cell> = {};
    axes.forEach((a, i) => (row[`a${i}`] = (c['labels'] as Record<string, string>)[a.path] ?? ''));
    outs.forEach((o, i) => {
      const y = (c['outputs'] as Record<string, number | null>)[o.path];
      row[`o${i}`] = y === null || y === undefined ? null : round(y * scaleOf(o), 6);
    });
    if (tOut !== undefined) row['meets'] = c['meetsTarget'] === null ? '—' : c['meetsTarget'] === true ? '是' : '否';
    return row;
  });
  return {
    axes: axes.map((a) => ({ path: a.path, label: inputDecl(model, a.path).label, values: a.values, ...(a.labels === undefined ? {} : { labels: a.labels }) })),
    outputs: outs.map((o) => ({ path: o.path, label: o.label, ...(o.unit === undefined ? {} : { unit: o.unit }), ...(o.better === undefined ? {} : { better: o.better }) })),
    base: b.ok ? outputsOf(b.output, outs) : null,
    cases,
    table: { columns, rows } satisfies TableData,
    ...(th === undefined ? {} : { threshold: th }),
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------
// hub 侧入口：读工作区文件、跑插件工具、存产出与 JSON

const OUT_DIRS = ['输出', 'outputs'];

export class PlatformTools {
  readonly #hub: PlatformHub;
  readonly #cfg: PlatformConfig;

  constructor(hub: PlatformHub, cfg: PlatformConfig = {}) {
    this.#hub = hub;
    this.#cfg = cfg;
  }

  /** 执行平台工具动作（executeAction 的 type: 'platform'）。参数错误抛 PlatformError。 */
  async run(action: Rec): Promise<Rec> {
    const op = action['op'] as PlatformOp;
    const args = (isObj(action['args']) ? action['args'] : {}) as Rec;
    const ctx = { ws: String(action['ws']), exec: String(action['exec']), project: typeof action['project'] === 'string' ? action['project'] : undefined };
    try {
      switch (op) {
        case 'params_table':
          return await this.#params(ctx, args);
        case 'compare':
          return await this.#compare(ctx, args);
        case 'benchmark':
          return await this.#benchmark(ctx, args);
        case 'sensitivity':
        case 'scenarios':
          return await this.#model(ctx, op, args);
        default:
          return fail(`unknown platform op ${String(op)}`);
      }
    } catch (error) {
      if (error instanceof PluginError || error instanceof DatasetError) throw new PlatformError(error.message);
      throw error;
    }
  }

  #rel(raw: unknown, what: string): string {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) fail(`${what} 必须是工作区里的相对路径`);
    const parts = raw.trim().split(/[\\/]+/).filter((x) => x !== '' && x !== '.');
    if (parts.length === 0 || parts.includes('..') || /^[A-Za-z]:/.test(raw) || raw.trim().startsWith('/')) fail(`${what} ${raw} 必须是工作区里的相对路径（不含 ..）`);
    return parts.join('/');
  }

  async #readText(ctx: { exec: string; project?: string | undefined }, rel: string): Promise<string> {
    if (ctx.project === undefined) fail('这个工作区没有文件夹，读不了文件；把数据直接放在参数里');
    const r = await this.#hub.callExec<{ text: string; truncated: boolean }>(ctx.exec, 'exec.fileRead', { project: ctx.project, path: rel, maxBytes: 8 * 1024 * 1024 });
    if (r.truncated) fail(`${rel} 超过 8 MB`);
    return r.text;
  }

  async #readJson(ctx: { exec: string; project?: string | undefined }, raw: unknown, what: string): Promise<unknown> {
    const rel = this.#rel(raw, what);
    const text = await this.#readText(ctx, rel);
    try {
      return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
    } catch (error) {
      return fail(`${rel} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 表格输入：行数组 / 对象，或工作区里的 .json / .csv / .xlsx 文件。 */
  async #table(ctx: { ws: string; exec: string; project?: string | undefined }, v: unknown, what: string, sheet: unknown): Promise<Rec[]> {
    if (typeof v !== 'string') return rowsOf(v, what);
    const rel = this.#rel(v, what);
    if (/\.json$/i.test(rel)) return rowsOf(await this.#readJson(ctx, rel, what), what);
    if (/\.(csv|tsv|txt)$/i.test(rel)) {
      const text = await this.#readText(ctx, rel);
      const grid = /\.tsv$/i.test(rel) ? text.split(/\r?\n/).map((l) => l.split('\t')) : parseCsv(text);
      return gridToRows(grid.map((r) => r.map((c) => (typeof c === 'string' && num(c) !== undefined && c.trim() !== '' ? num(c)! : c))));
    }
    if (/\.(xlsx|xlsm)$/i.test(rel)) {
      if (ctx.project === undefined) fail('这个工作区没有文件夹');
      const r = await this.#hub.plugins.runTool({ exec: ctx.exec, task: ctx.ws, plugin: 'core-docs', tool: 'xlsx_read', input: { path: rel, ...(typeof sheet === 'string' && sheet !== '' ? { sheet } : {}) }, cwd: ctx.project });
      if (!r.ok) fail(`读 ${rel} 失败：${r.error ?? ''}`);
      return gridToRows(((r.output as { rows?: unknown[][] } | undefined)?.rows ?? []) as unknown[][]);
    }
    return fail(`${what} ${rel}：只支持 .json、.csv、.tsv、.xlsx`);
  }

  /** 结果存成工作区 输出/ 下的 JSON（覆盖同名文件）。 */
  async #saveJson(ctx: { exec: string; project?: string | undefined }, raw: unknown, data: unknown): Promise<string> {
    if (ctx.project === undefined) fail('这个工作区没有文件夹，存不了文件');
    const rel = this.#rel(raw, 'save');
    if (!OUT_DIRS.includes(rel.split('/')[0]!) || rel.split('/').length < 2) fail(`save 只能写到 ${OUT_DIRS.map((d) => `${d}/`).join(' 或 ')} 下，例如 输出/参数表.json`);
    if (!/\.json$/i.test(rel)) fail('save 必须是 .json 文件');
    const sep = /^[A-Za-z]:\\/.test(ctx.project) || (ctx.project.includes('\\') && !ctx.project.includes('/')) ? '\\' : '/';
    const abs = [ctx.project.replace(/[\\/]+$/, ''), ...rel.split('/')].join(sep);
    const r = await this.#hub.callExec<Rec>(ctx.exec, 'exec.agent.fs.write', { path: abs, roots: [ctx.project], data: `${JSON.stringify(data, null, 1)}\n` });
    if (r['ok'] !== true) fail(`写 ${rel} 失败：${String(r['message'] ?? r['error'] ?? '')}`);
    return rel;
  }

  /** 存为表格（或图表）产出：同一工作区同标题同类型的产出出新版本。 */
  async #artifact(ctx: { ws: string; exec: string; project?: string | undefined }, type: 'table' | 'chart', title: string, body: { table?: TableData; chart?: ChartSpec }, note: string): Promise<{ id: string; version: number }> {
    const payload = artifactPayload(type, body);
    const same = this.#hub.artifacts.list(ctx.ws).find((a) => a.title === title && a.type === type);
    const action: Rec =
      same === undefined
        ? { type: 'artifact.create', ws: ctx.ws, exec: ctx.exec, artType: type, title, payload, note }
        : { type: 'artifact.update', ws: ctx.ws, exec: ctx.exec, id: same.id, payload, note };
    if (ctx.project !== undefined) action['project'] = ctx.project;
    const r = (await this.#hub.executeAction(action)) as { id: string; version: number };
    return { id: r.id, version: r.version };
  }

  #title(args: Rec, dflt: string | undefined): string | undefined {
    if (args['artifact'] === false) return undefined;
    if (typeof args['title'] === 'string' && args['title'].trim() !== '') return args['title'].trim().slice(0, 120);
    return args['artifact'] === true ? dflt : undefined;
  }

  // -------------------------------------------------------------------------

  async #params(ctx: { ws: string; exec: string; project?: string | undefined }, args: Rec): Promise<Rec> {
    let fields: ParamField[];
    let title = '参数表';
    let schemaRef: string | undefined;
    if (!blank(args['schema'])) {
      schemaRef = String(args['schema']);
      const s = this.#hub.plugins.schemaFor(ctx.ws, schemaRef);
      fields = fieldsFromSchema(s.schema);
      title = s.title;
      if (!blank(args['fields'])) {
        // 补充字段：追加在数据结构的字段之后
        const extra = fieldsFromList(args['fields']).filter((f) => !fields.some((x) => x.key === f.key));
        fields = [...fields, ...extra];
      }
    } else if (!blank(args['fields'])) fields = fieldsFromList(args['fields']);
    else fail('需要 schema（插件的数据结构，写成 <插件>/<id>，例如 power-econ/params）或 fields（字段清单）');
    if (Array.isArray(args['required'])) for (const f of fields) if ((args['required'] as unknown[]).includes(f.key)) f.required = true;
    let values: Rec = {};
    if (!blank(args['base'])) {
      const b = await this.#readJson(ctx, args['base'], 'base');
      const p = isObj(b) && isObj(b['params']) ? b['params'] : b;
      if (!isObj(p)) fail('base 文件应为 { params: { 键: 值或 {value, source} } } 或 { 键: 值 }');
      values = { ...p };
    }
    if (!blank(args['values'])) {
      if (!isObj(args['values'])) fail('values 必须是对象：{ 键: 值 | { value, unit?, source?: { file, page?, quote? } } }');
      values = { ...values, ...args['values'] };
    }
    if (Object.keys(values).length === 0) fail('没有取值：给 values（{ 键: 值 | { value, unit?, source } }）或 base（工作区里已有的参数 JSON）');
    const t = buildParamsTable(fields, values, typeof args['title'] === 'string' && args['title'].trim() !== '' ? args['title'].trim() : title);
    const out: Rec = {
      title: t.title,
      ...(schemaRef === undefined ? {} : { schema: schemaRef }),
      count: t.count,
      params: t.params,
      missing: t.missing,
      without_source: t.withoutSource,
      unknown: t.unknown,
      problems: t.problems,
      conversions: t.conversions,
      table: t.table,
    };
    const warnings: string[] = [];
    if (t.missing.length > 0) warnings.push(`缺 ${t.missing.length} 个必填参数：${t.missing.map((m) => m.label).join('、')}`);
    if (t.withoutSource.length > 0) warnings.push(`${t.withoutSource.length} 个参数没有来源：${t.withoutSource.slice(0, 12).join('、')}${t.withoutSource.length > 12 ? '…' : ''}`);
    if (t.unknown.length > 0) warnings.push(`字段清单里没有这些键（未写入）：${t.unknown.join('、')}`);
    if (t.problems.length > 0) warnings.push(...t.problems);
    out['warnings'] = warnings;
    if (!blank(args['save']) && args['save'] !== false) {
      const target = args['save'] === true ? '输出/参数表.json' : args['save'];
      out['saved'] = await this.#saveJson(ctx, target, { params: t.values, 'x-note': `${t.title}（平台参数表${schemaRef === undefined ? '' : `，字段来自 ${schemaRef}`}）；数字为字段单位，比例为小数，source 为来源` });
    }
    const at = args['artifact'] === false ? undefined : (this.#title(args, t.title) ?? t.title);
    if (at !== undefined) out['artifact'] = await this.#artifact(ctx, 'table', at, { table: t.table }, `${t.count} 个参数${t.missing.length > 0 ? `，缺 ${t.missing.length} 个必填` : ''}`);
    return out;
  }

  async #compare(ctx: { ws: string; exec: string; project?: string | undefined }, args: Rec): Promise<Rec> {
    if (blank(args['a']) || blank(args['b'])) fail('需要 a 与 b：行数组 [{ name, amount }…]、{ items | rows }，或工作区里的 .json / .csv / .xlsx 文件');
    const a = await this.#table(ctx, args['a'], 'a', args['sheet']);
    const b = await this.#table(ctx, args['b'], 'b', args['sheet']);
    const r = compareTables(a, b, {
      ...(typeof args['key'] === 'string' && args['key'] !== '' ? { key: args['key'] } : {}),
      ...(Array.isArray(args['columns']) && args['columns'].length > 0 ? { columns: args['columns'].map(String) } : {}),
      aLabel: typeof args['a_label'] === 'string' && args['a_label'] !== '' ? args['a_label'] : typeof args['a'] === 'string' ? (args['a'].split('/').pop() ?? 'A') : 'A',
      bLabel: typeof args['b_label'] === 'string' && args['b_label'] !== '' ? args['b_label'] : typeof args['b'] === 'string' ? (args['b'].split('/').pop() ?? 'B') : 'B',
      threshold: threshold(args['threshold'], 0.05),
    });
    const out: Rec = { ...r };
    if (!blank(args['save'])) out['saved'] = await this.#saveJson(ctx, args['save'], r);
    const at = this.#title(args, '偏差对比表');
    if (at !== undefined) out['artifact'] = await this.#artifact(ctx, 'table', at, { table: r.table }, r.summary.slice(0, 300));
    return out;
  }

  async #benchmark(ctx: { ws: string; exec: string; project?: string | undefined }, args: Rec): Promise<Rec> {
    const id = args['dataset'];
    if (typeof id !== 'string' || id === '') fail('需要 dataset（数据集 id；ws_dataset list 查看）');
    const d = this.#hub.datasets.require(id);
    let metrics: BenchmarkMetric[] = [];
    if (Array.isArray(args['metrics'])) {
      metrics = args['metrics'].map((m, i) => {
        if (!isObj(m) || typeof m['column'] !== 'string' || num(m['value']) === undefined) fail(`metrics[${i}] 应为 { column: 数据集的数字列, value: 本项目的值, label? }`);
        return { column: m['column'], value: num(m['value'])!, ...(typeof m['label'] === 'string' ? { label: m['label'] } : {}) };
      });
    } else if (isObj(args['values'])) {
      metrics = Object.entries(args['values']).map(([column, v]) => {
        const x = num(v);
        if (x === undefined) fail(`values.${column} 不是数字`);
        return { column, value: x };
      });
    }
    if (metrics.length === 0 || metrics.length > 20) fail('需要 1～20 个指标：metrics: [{ column, value, label? }] 或 values: { 列: 本项目的值 }');
    const rows = this.#hub.datasets.query(id, { ...(isObj(args['where']) ? { where: args['where'] } : {}), select: metrics.map((m) => m.column), limit: 2_000 });
    const stats = metrics.map((m) => {
      const c = d.schema.columns.find((x) => x.key === m.column);
      if (c === undefined) fail(`数据集 ${id} 没有列 ${m.column}（有：${d.schema.columns.map((x) => x.key).join('、')}）`);
      if (c.type !== 'number') fail(`${m.column} 不是数字列`);
      const sample = rows.rows.map((r) => r[m.column]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
      return benchmarkValues({ ...m, label: m.label ?? c.label ?? c.key }, sample, c.unit);
    });
    const flags = stats.filter((s) => s.flag !== '' && s.flag !== '没有样本').map((s) => `${s.indicator} ${String(s.project)} ${s.flag}（中位数 ${String(s.median)}）`);
    const warnings: string[] = [];
    if (rows.total < 5) warnings.push(`符合条件的样本只有 ${rows.total} 个，对标结论仅供参考`);
    if (rows.truncated) warnings.push(`样本超过 ${rows.rows.length} 行，只用了前 ${rows.rows.length} 行`);
    const table: TableData = {
      columns: [
        { key: 'indicator', label: '指标', kind: 'text' },
        { key: 'project', label: '本项目', kind: 'number' },
        { key: 'n', label: '样本数', kind: 'number' },
        { key: 'p25', label: 'P25', kind: 'number' },
        { key: 'median', label: '中位数', kind: 'number' },
        { key: 'p75', label: 'P75', kind: 'number' },
        { key: 'position', label: '分位(%)', kind: 'number' },
        { key: 'flag', label: '标记', kind: 'text' },
      ],
      rows: stats.map((s) => ({ indicator: s.indicator, project: s.project, n: s.n, p25: s.p25, median: s.median, p75: s.p75, position: s.position, flag: s.flag })),
    };
    const out: Rec = {
      dataset: id,
      title: d.title,
      ...(isObj(args['where']) ? { where: args['where'] } : {}),
      sample: rows.total,
      stats,
      flags,
      table,
      summary: `与${d.title}对标（${rows.total} 个样本）：${flags.length === 0 ? '均在 P25～P75 之间' : flags.join('；')}`,
      warnings,
    };
    if (!blank(args['save'])) out['saved'] = await this.#saveJson(ctx, args['save'], out);
    const at = this.#title(args, `对标：${d.title}`);
    if (at !== undefined) out['artifact'] = await this.#artifact(ctx, 'table', at, { table }, String(out['summary']).slice(0, 300));
    return out;
  }

  async #model(ctx: { ws: string; exec: string; project?: string | undefined }, op: 'sensitivity' | 'scenarios', args: Rec): Promise<Rec> {
    if (typeof args['tool'] !== 'string' || args['tool'] === '') fail('需要 tool：声明了 model 的插件工具，写成 <插件>__<工具>');
    const mt = this.#hub.plugins.modelTool(ctx.ws, args['tool']);
    if (ctx.project === undefined) fail('这个工作区没有文件夹；插件工具在工作区文件夹里运行');
    const base = args['base'] === undefined || args['base'] === null ? {} : args['base'];
    if (!isObj(base)) fail('base 必须是这个工具的输入（JSON 对象）');
    const project = ctx.project;
    const started = Date.now();
    const runner = new ModelRunner(
      (input) => this.#hub.plugins.runTool({ exec: ctx.exec, task: ctx.ws, plugin: mt.plugin, tool: mt.tool.name, input, cwd: project }),
      { maxRuns: Math.min(typeof args['maxRuns'] === 'number' ? args['maxRuns'] : (this.#cfg.maxRuns ?? 300), this.#cfg.maxRuns ?? 300), concurrency: this.#cfg.concurrency ?? 4 },
    );
    const strList = (v: unknown, what: string): string[] | undefined => {
      if (blank(v)) return undefined;
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) fail(`${what} 必须是字符串数组（路径）`);
      return v;
    };
    const tgt = args['target'];
    let target: { output: string; threshold: number | string } | undefined;
    if (!blank(tgt)) {
      if (!isObj(tgt) || typeof tgt['output'] !== 'string' || (typeof tgt['threshold'] !== 'number' && typeof tgt['threshold'] !== 'string')) fail('target 应为 { output: 输出路径, threshold: 数字或基准输出里的路径 }');
      target = { output: tgt['output'], threshold: tgt['threshold'] };
    }
    let r: Rec;
    if (op === 'sensitivity') {
      const range = blank(args['range']) ? undefined : args['range'];
      if (range !== undefined && (!Array.isArray(range) || !range.every((x) => typeof x === 'number' && Number.isFinite(x)))) fail('range 必须是数字数组（相对变化，例如 [-0.1, -0.05, 0.05, 0.1]）');
      const search = blank(args['search']) ? undefined : args['search'];
      if (search !== undefined && !(Array.isArray(search) && search.length === 2 && search.every((x) => typeof x === 'number') && (search[0] as number) < 0 && (search[1] as number) > 0)) {
        fail('search 应为 [下限, 上限]（相对变化，例如 [-0.6, 1]）');
      }
      const vars = strList(args['variables'], 'variables');
      const outs = strList(args['outputs'], 'outputs');
      r = await sensitivity(runner, mt.model, {
        base,
        ...(vars === undefined ? {} : { variables: vars }),
        ...(range === undefined ? {} : { range: range as number[] }),
        ...(outs === undefined ? {} : { outputs: outs }),
        ...(target === undefined ? {} : { target }),
        ...(search === undefined ? {} : { search: search as [number, number] }),
      });
    } else {
      const outs = strList(args['outputs'], 'outputs');
      r = await scenarios(runner, mt.model, { base, axes: args['axes'] as ScenarioAxis[], ...(outs === undefined ? {} : { outputs: outs }), ...(target === undefined ? {} : { target }) });
    }
    const out: Rec = { tool: mt.agentName, ...r, runs: { total: runner.runs, cached: runner.hits, failed: runner.failures, ms: Date.now() - started } };
    if (!blank(args['save'])) out['saved'] = await this.#saveJson(ctx, args['save'], out);
    const at = this.#title(args, op === 'sensitivity' ? '敏感性分析' : '情景分析');
    if (at !== undefined) {
      const arts: Rec = { table: await this.#artifact(ctx, 'table', at, { table: r['table'] as TableData }, `${mt.agentName}，运行 ${runner.runs} 次`) };
      if (op === 'sensitivity') {
        arts['chart'] = await this.#artifact(ctx, 'chart', `${at}（龙卷风图）`, { chart: r['chart'] as ChartSpec }, '');
        if (r['criticalTable'] !== undefined) arts['critical'] = await this.#artifact(ctx, 'table', `${at}（临界值）`, { table: r['criticalTable'] as TableData }, '');
      }
      out['artifacts'] = arts;
    }
    return out;
  }
}
