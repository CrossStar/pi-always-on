// 数据集的表结构、取值规整与 CSV（ao-desk design/plugins.md §3 C9，D48）。纯函数，不碰存储。
// 表结构：{ columns: [{ key, label, type: text | number | date | bool, unit? }], key?: [列 key…] }。
// - key 为列标识：字母（含中文）或 _ 开头，字母数字与 _，≤ 60 字符；不能以 _ 开头（_id、_updated 是内部列）；不区分大小写地唯一；
// - key（主键列）：upsert 按它们匹配已有行；主键列的值不能为空。

export type DatasetColumnType = 'text' | 'number' | 'date' | 'bool';
export const DATASET_COLUMN_TYPES: readonly DatasetColumnType[] = ['text', 'number', 'date', 'bool'];

export interface DatasetColumn {
  key: string;
  label: string;
  type: DatasetColumnType;
  unit?: string;
}

export interface DatasetSchema {
  columns: DatasetColumn[];
  key?: string[];
}

export type DatasetValue = string | number | boolean | null;
export type DatasetRow = Record<string, DatasetValue>;

export class DatasetError extends Error {}

export const DATASET_ID = /^[a-z][a-z0-9_-]{0,59}$/;
const COLUMN_KEY = /^[\p{L}][\p{L}\p{N}_]{0,59}$/u;
export const MAX_COLUMNS = 200;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 校验表结构；返回问题列表（空 = 合格）与规整后的结构。 */
export function checkDatasetSchema(raw: unknown, where = 'schema'): { schema: DatasetSchema; problems: string[] } {
  const p: string[] = [];
  const schema: DatasetSchema = { columns: [] };
  if (!isObj(raw)) return { schema, problems: [`${where} 必须是 { columns: [{ key, label, type }], key? }`] };
  for (const k of Object.keys(raw)) if (k !== 'columns' && k !== 'key' && !k.startsWith('x-')) p.push(`${where}：不认识的字段 ${k}`);
  const cols = raw['columns'];
  if (!Array.isArray(cols) || cols.length === 0) p.push(`${where}.columns 必须是非空数组`);
  else if (cols.length > MAX_COLUMNS) p.push(`${where}.columns 最多 ${MAX_COLUMNS} 列`);
  else {
    const seen = new Set<string>();
    cols.forEach((c, i) => {
      const at = `${where}.columns[${i}]`;
      if (!isObj(c)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(c)) if (!['key', 'label', 'type', 'unit'].includes(k)) p.push(`${at}：不认识的字段 ${k}`);
      const key = c['key'];
      if (typeof key !== 'string' || !COLUMN_KEY.test(key)) p.push(`${at}.key 必须是字母（可为中文）开头的标识符（字母数字与 _，≤ 60 字符），例如 capacity_mw 或 装机容量`);
      else if (seen.has(key.toLowerCase())) p.push(`${at}.key ${key} 重复（不区分大小写）`);
      seen.add(String(key).toLowerCase());
      const type = c['type'] ?? 'text';
      if (!DATASET_COLUMN_TYPES.includes(type as DatasetColumnType)) p.push(`${at}.type 必须是 text、number、date 或 bool`);
      if (c['label'] !== undefined && (typeof c['label'] !== 'string' || c['label'].trim() === '' || c['label'].length > 120)) p.push(`${at}.label 必须是非空字符串（≤ 120 字符）`);
      if (c['unit'] !== undefined && (typeof c['unit'] !== 'string' || c['unit'].length > 40)) p.push(`${at}.unit 必须是字符串（≤ 40 字符）`);
      const col: DatasetColumn = { key: String(key), label: typeof c['label'] === 'string' && c['label'].trim() !== '' ? c['label'].trim() : String(key), type: type as DatasetColumnType };
      if (typeof c['unit'] === 'string' && c['unit'].trim() !== '') col.unit = c['unit'].trim();
      schema.columns.push(col);
    });
  }
  if (raw['key'] !== undefined) {
    const key = typeof raw['key'] === 'string' ? [raw['key']] : raw['key'];
    if (!Array.isArray(key) || key.length === 0 || key.length > 8 || !key.every((k) => typeof k === 'string')) p.push(`${where}.key 必须是列 key 的数组（1–8 个）`);
    else {
      for (const k of key as string[]) if (!schema.columns.some((c) => c.key === k)) p.push(`${where}.key：没有列 ${k}`);
      if (new Set(key).size !== key.length) p.push(`${where}.key 有重复的列`);
      schema.key = [...(key as string[])];
    }
  }
  return { schema, problems: p };
}

export function datasetSchema(raw: unknown): DatasetSchema {
  const r = checkDatasetSchema(raw);
  if (r.problems.length > 0) throw new DatasetError(r.problems.join('；'));
  return r.schema;
}

const DATE = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?(?:[T ](\d{2}:\d{2}(?::\d{2})?))?$/;

/** 把一个值规整成列的类型（null / "" 为空）；不合格时抛 DatasetError。 */
export function coerce(col: DatasetColumn, v: unknown): DatasetValue {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  switch (col.type) {
    case 'text':
      if (typeof v === 'string') return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
      break;
    case 'number': {
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      if (typeof v === 'string') {
        const s = v.trim().replace(/[,，\s]/g, '');
        if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return Number(s);
        if (/^[-+]?(\d+\.?\d*|\.\d+)%$/.test(s)) return Number(s.slice(0, -1)) / 100;
      }
      break;
    }
    case 'date': {
      if (typeof v === 'string') {
        const m = DATE.exec(v.trim());
        if (m !== null) {
          const mo = m[2] === undefined ? undefined : Number(m[2]);
          const d = m[3] === undefined ? undefined : Number(m[3]);
          if ((mo === undefined || (mo >= 1 && mo <= 12)) && (d === undefined || (d >= 1 && d <= 31))) {
            return `${m[1]}${mo === undefined ? '' : `-${String(mo).padStart(2, '0')}`}${d === undefined ? '' : `-${String(d).padStart(2, '0')}`}${m[4] === undefined ? '' : `T${m[4]}`}`;
          }
        }
      }
      if (typeof v === 'number' && Number.isInteger(v) && v >= 1900 && v <= 2200) return String(v);
      break;
    }
    case 'bool':
      if (typeof v === 'boolean') return v;
      if (v === 1 || v === 0) return v === 1;
      if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (['true', 'yes', 'y', '是', '有', '1', '√'].includes(s)) return true;
        if (['false', 'no', 'n', '否', '无', '0', '×'].includes(s)) return false;
      }
      break;
  }
  throw new DatasetError(`${col.key}（${col.type}）：${JSON.stringify(v).slice(0, 60)} 不是合法的${{ text: '文字', number: '数字', date: '日期（2024-06-30、2024-06 或 2024）', bool: '是 / 否' }[col.type]}`);
}

// ---------------------------------------------------------------------------------------------
// CSV（RFC 4180：逗号分隔、双引号转义；也接受 Tab 分隔与开头的 BOM）

export function parseCsv(text: string): string[][] {
  let s = text.startsWith('\ufeff') ? text.slice(1) : text;
  const firstLine = s.slice(0, s.indexOf('\n') < 0 ? s.length : s.indexOf('\n'));
  const sep = !firstLine.includes(',') && firstLine.includes('\t') ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  s = s.replace(/\r\n?/g, '\n');
  while (i < s.length) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += c;
      i += 1;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
    } else if (c === sep) {
      row.push(field);
      field = '';
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
    i += 1;
  }
  if (quoted) throw new DatasetError('CSV 里有没闭合的双引号');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x.trim() !== ''));
}

function csvField(v: DatasetValue): string {
  if (v === null) return '';
  const s = typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
  return /[",\n\r]/.test(s) || s.startsWith(' ') || s.endsWith(' ') ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 表头用列名（列名有重复时用 key）。 */
export function toCsv(schema: DatasetSchema, rows: readonly DatasetRow[]): string {
  const labels = schema.columns.map((c) => c.label);
  const head = new Set(labels).size === labels.length ? labels : schema.columns.map((c) => c.key);
  const lines = [head.map((h) => csvField(h)).join(',')];
  for (const r of rows) lines.push(schema.columns.map((c) => csvField(r[c.key] ?? null)).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** CSV 表头 → 列（按 key、列名或“列名（单位）”，不区分大小写与首尾空白）；不认识的表头报错。 */
export function csvColumns(schema: DatasetSchema, head: readonly string[]): (DatasetColumn | undefined)[] {
  const norm = (s: string): string => s.trim().toLowerCase();
  const unknown: string[] = [];
  const out = head.map((h) => {
    const n = norm(h);
    if (n === '') return undefined;
    const bare = n.replace(/\s*[（(][^）)]*[）)]\s*$/, '');
    const c = schema.columns.find((x) => norm(x.key) === n || norm(x.label) === n) ?? schema.columns.find((x) => norm(x.key) === bare || norm(x.label) === bare);
    if (c === undefined) unknown.push(h);
    return c;
  });
  if (unknown.length > 0) throw new DatasetError(`CSV 表头里有不认识的列：${unknown.join('、')}（列：${schema.columns.map((c) => `${c.key}/${c.label}`).join('、')}）`);
  return out;
}

/** 线性插值分位数（同 Excel PERCENTILE.INC）；values 已升序。 */
export function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}
