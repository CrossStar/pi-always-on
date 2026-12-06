// 数据集（hub 侧，用户级、跨工作区；ao-desk design/plugins.md §3 C9，D48）。
// - 登记表 datasets 在 hub.db：{ id, title, description?, plugin?, agentWritable, schema, rows, createdAt, updatedAt, createdBy }；
// - 数据在 <home>/datasets/<id>.sqlite（node:sqlite，一张 rows 表：_id、_updated 加上每列一个 SQL 列，主键列建唯一索引）；
// - 查询是结构化的（where / select / orderBy / limit），不接受 SQL 文本；值按列类型规整（数字、日期 YYYY-MM-DD、是否）；
// - 插件可以在清单里声明数据集（可带 seed CSV），装上 / 启用时建立；
// - 风险由调用方判定（agent 的工作区动作、网关的本人级检查），这里只管数据。
// 内核模块：不依赖领域包。

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  coerce,
  csvColumns,
  DATASET_ID,
  DatasetError,
  datasetSchema,
  parseCsv,
  quantile,
  toCsv,
  type DatasetColumn,
  type DatasetRow,
  type DatasetSchema,
  type DatasetValue,
} from './schema.ts';

export { DatasetError } from './schema.ts';

export interface Dataset {
  id: string;
  title: string;
  description?: string;
  /** 声明它的插件（插件数据集）。 */
  plugin?: string;
  /** 插件声明为 agent 可以直接写（不走审批）。 */
  agentWritable: boolean;
  schema: DatasetSchema;
  rows: number;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

export type WhereOp = '=' | '!=' | '>' | '<' | '>=' | '<=' | 'like' | 'in';
export const WHERE_OPS: readonly WhereOp[] = ['=', '!=', '>', '<', '>=', '<=', 'like', 'in'];

export interface DatasetQuery {
  where?: unknown;
  select?: unknown;
  orderBy?: unknown;
  limit?: unknown;
  offset?: unknown;
}

export interface QueryResult {
  id: string;
  columns: DatasetColumn[];
  rows: DatasetRow[];
  total: number;
  offset: number;
  limit: number;
  truncated: boolean;
}

export interface StatsResult {
  id: string;
  column: string;
  unit?: string;
  count: number;
  nulls: number;
  min: number | null;
  max: number | null;
  mean: number | null;
  median: number | null;
  p25: number | null;
  p75: number | null;
  stdev: number | null;
  groups?: (Omit<StatsResult, 'id' | 'column' | 'unit' | 'groups'> & { group: DatasetValue })[];
}

export const QUERY_LIMIT = 200;
export const QUERY_MAX = 2_000;
export const UPSERT_MAX = 5_000;
export const IMPORT_MAX_ROWS = 200_000;
export const IMPORT_MAX_BYTES = 32 * 1024 * 1024;
const STATS_GROUPS_MAX = 50;

type Row = Record<string, SQLInputValue>;

function ident(key: string): string {
  return `"${key.replace(/"/g, '""')}"`;
}

function sqlType(c: DatasetColumn): string {
  return c.type === 'number' ? 'REAL' : c.type === 'bool' ? 'INTEGER' : 'TEXT';
}

function toSql(c: DatasetColumn, v: DatasetValue): SQLInputValue {
  if (v === null) return null;
  if (c.type === 'bool') return v === true ? 1 : 0;
  return v as SQLInputValue;
}

function fromSql(c: DatasetColumn, v: unknown): DatasetValue {
  if (v === null || v === undefined) return null;
  if (c.type === 'bool') return Number(v) !== 0;
  if (c.type === 'number') return Number(v);
  return String(v);
}

export class DatasetStore {
  readonly #db: DatabaseSync;
  readonly #dir: string;
  readonly #now: () => number;
  readonly #open = new Map<string, DatabaseSync>();

  constructor(db: DatabaseSync, dir: string, now: () => number = Date.now) {
    this.#db = db;
    this.#dir = dir;
    this.#now = now;
    db.exec(`CREATE TABLE IF NOT EXISTS datasets(id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT, plugin TEXT, agent_writable INTEGER NOT NULL DEFAULT 0,
      schema TEXT NOT NULL, rows INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, created_by TEXT NOT NULL)`);
  }

  get dir(): string {
    return this.#dir;
  }

  close(): void {
    for (const d of this.#open.values()) d.close();
    this.#open.clear();
  }

  // -- 登记表 -------------------------------------------------------------------------

  #toDataset(r: Record<string, unknown>): Dataset {
    const d: Dataset = {
      id: String(r['id']),
      title: String(r['title']),
      agentWritable: Number(r['agent_writable']) === 1,
      schema: JSON.parse(String(r['schema'])) as DatasetSchema,
      rows: Number(r['rows']),
      createdAt: Number(r['created_at']),
      updatedAt: Number(r['updated_at']),
      createdBy: String(r['created_by']),
    };
    if (typeof r['description'] === 'string') d.description = r['description'];
    if (typeof r['plugin'] === 'string') d.plugin = r['plugin'];
    return d;
  }

  list(): Dataset[] {
    return (this.#db.prepare('SELECT * FROM datasets ORDER BY id').all() as Record<string, unknown>[]).map((r) => this.#toDataset(r));
  }

  get(id: string): Dataset | undefined {
    const r = this.#db.prepare('SELECT * FROM datasets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r === undefined ? undefined : this.#toDataset(r);
  }

  require(id: unknown): Dataset {
    if (typeof id !== 'string' || id.trim() === '') throw new DatasetError('id is required (ws_dataset list shows the datasets)');
    const d = this.get(id.trim());
    if (d === undefined) throw new DatasetError(`没有数据集 ${id}（已有：${this.list().map((x) => x.id).join('、') || '无'}）`);
    return d;
  }

  #file(id: string): string {
    return join(this.#dir, `${id}.sqlite`);
  }

  #data(d: Dataset): DatabaseSync {
    let db = this.#open.get(d.id);
    if (db !== undefined) return db;
    mkdirSync(this.#dir, { recursive: true });
    db = new DatabaseSync(this.#file(d.id));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    const cols = d.schema.columns.map((c) => `${ident(c.key)} ${sqlType(c)}`).join(', ');
    db.exec(`CREATE TABLE IF NOT EXISTS rows(_id INTEGER PRIMARY KEY, _updated INTEGER NOT NULL, ${cols})`);
    // 表结构加了列（插件升级）：补上缺的列
    const have = new Set((db.prepare('PRAGMA table_info(rows)').all() as { name: string }[]).map((r) => r.name.toLowerCase()));
    for (const c of d.schema.columns) if (!have.has(c.key.toLowerCase())) db.exec(`ALTER TABLE rows ADD COLUMN ${ident(c.key)} ${sqlType(c)}`);
    if (d.schema.key !== undefined) db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS rows_key ON rows(${d.schema.key.map(ident).join(', ')})`);
    this.#open.set(d.id, db);
    return db;
  }

  #touch(id: string): void {
    const d = this.get(id)!;
    const n = Number((this.#data(d).prepare('SELECT count(*) AS c FROM rows').get() as { c: number }).c);
    this.#db.prepare('UPDATE datasets SET rows = ?, updated_at = ? WHERE id = ?').run(n, this.#now(), id);
  }

  create(p: { id: unknown; title: unknown; description?: unknown; schema: unknown; plugin?: string; agentWritable?: boolean; createdBy: string }): Dataset {
    if (typeof p.id !== 'string' || !DATASET_ID.test(p.id)) throw new DatasetError('id 必须是小写字母开头的标识符（小写字母、数字、_ 与 -，≤ 60 字符），例如 final-accounts');
    if (this.get(p.id) !== undefined) throw new DatasetError(`数据集 ${p.id} 已经存在`);
    if (typeof p.title !== 'string' || p.title.trim() === '' || p.title.length > 120) throw new DatasetError('title is required (≤ 120 characters)');
    if (p.description !== undefined && p.description !== null && (typeof p.description !== 'string' || p.description.length > 2_000)) throw new DatasetError('description must be a string (≤ 2000 characters)');
    const schema = datasetSchema(p.schema);
    const at = this.#now();
    // 同名的旧数据文件（例如删掉后重建）先清掉
    for (const ext of ['', '-wal', '-shm']) rmSync(`${this.#file(p.id)}${ext}`, { force: true });
    this.#db
      .prepare('INSERT INTO datasets(id, title, description, plugin, agent_writable, schema, rows, created_at, updated_at, created_by) VALUES(?,?,?,?,?,?,0,?,?,?)')
      .run(p.id, p.title.trim(), typeof p.description === 'string' && p.description.trim() !== '' ? p.description.trim() : null, p.plugin ?? null, p.agentWritable === true ? 1 : 0, JSON.stringify(schema), at, at, p.createdBy);
    const d = this.get(p.id)!;
    this.#data(d);
    return d;
  }

  remove(id: string): boolean {
    const db = this.#open.get(id);
    if (db !== undefined) {
      db.close();
      this.#open.delete(id);
    }
    for (const ext of ['', '-wal', '-shm']) rmSync(`${this.#file(id)}${ext}`, { force: true });
    return Number(this.#db.prepare('DELETE FROM datasets WHERE id = ?').run(id).changes) > 0;
  }

  /**
   * 插件声明的数据集：没有就建立（有 seed 时导入）；已有且属于同一插件时更新标题、说明、agentWritable，并补上新加的列。
   * 同 id 的数据集属于用户或别的插件时不动，返回问题描述。
   */
  ensureDeclared(plugin: string, decl: { id: string; title: string; description?: string; schema: DatasetSchema; agentWritable?: boolean }, seed: () => string | undefined): string | undefined {
    const cur = this.get(decl.id);
    if (cur !== undefined && cur.plugin !== plugin) return `数据集 ${decl.id} 已被${cur.plugin === undefined ? '用户' : `插件 ${cur.plugin} `}使用，插件 ${plugin} 声明的同名数据集没有建立`;
    if (cur === undefined) {
      this.create({ id: decl.id, title: decl.title, description: decl.description, schema: decl.schema, plugin, agentWritable: decl.agentWritable === true, createdBy: `plugin:${plugin}` });
      const csv = seed();
      if (csv !== undefined) this.importCsv(decl.id, csv, 'append');
      return undefined;
    }
    // 合并表结构：插件的新列加进来，用户导入时已有的列不变
    const cols = [...cur.schema.columns];
    for (const c of decl.schema.columns) if (!cols.some((x) => x.key.toLowerCase() === c.key.toLowerCase())) cols.push(c);
    const schema: DatasetSchema = { columns: cols, ...(cur.schema.key === undefined ? {} : { key: cur.schema.key }) };
    if (
      cur.title === decl.title &&
      (cur.description ?? null) === (decl.description ?? null) &&
      cur.agentWritable === (decl.agentWritable === true) &&
      JSON.stringify(schema) === JSON.stringify(cur.schema)
    ) {
      return undefined;
    }
    this.#db
      .prepare('UPDATE datasets SET title = ?, description = ?, agent_writable = ?, schema = ? WHERE id = ?')
      .run(decl.title, decl.description ?? null, decl.agentWritable === true ? 1 : 0, JSON.stringify(schema), decl.id);
    const db = this.#open.get(decl.id);
    if (db !== undefined && cols.length !== cur.schema.columns.length) {
      db.close();
      this.#open.delete(decl.id);
    }
    this.#data(this.get(decl.id)!);
    return undefined;
  }

  // -- 查询 ---------------------------------------------------------------------------

  #col(d: Dataset, key: unknown, what: string): DatasetColumn {
    if (typeof key !== 'string') throw new DatasetError(`${what} must be a column key`);
    const c = d.schema.columns.find((x) => x.key === key) ?? d.schema.columns.find((x) => x.key.toLowerCase() === key.toLowerCase() || x.label === key);
    if (c === undefined) throw new DatasetError(`${what}：数据集 ${d.id} 没有列 ${key}（列：${d.schema.columns.map((x) => x.key).join('、')}）`);
    return c;
  }

  /** where → SQL 条件与参数。值为单个值（相等，null 为空）、{ op, value } 或它们的数组（同一列的多个条件，例如范围）。 */
  #where(d: Dataset, raw: unknown): { sql: string; params: SQLInputValue[] } {
    if (raw === undefined || raw === null) return { sql: '', params: [] };
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new DatasetError('where must be an object: { 列: 值 | { op, value } | [条件…] }');
    const parts: string[] = [];
    const params: SQLInputValue[] = [];
    for (const [k, cond] of Object.entries(raw as Record<string, unknown>)) {
      const c = this.#col(d, k, 'where');
      const conds = Array.isArray(cond) && cond.every((x) => typeof x === 'object' && x !== null && !Array.isArray(x)) ? cond : [cond];
      for (const one of conds) {
        let op: WhereOp = '=';
        let value: unknown = one;
        if (typeof one === 'object' && one !== null && !Array.isArray(one)) {
          const o = one as Record<string, unknown>;
          if (typeof o['op'] !== 'string' || !WHERE_OPS.includes(o['op'] as WhereOp)) throw new DatasetError(`where.${k}.op 必须是 ${WHERE_OPS.join(' ')} 之一`);
          op = o['op'] as WhereOp;
          value = o['value'];
        } else if (Array.isArray(one)) {
          op = 'in';
        }
        const col = ident(c.key);
        if (op === 'in') {
          if (!Array.isArray(value) || value.length === 0 || value.length > 500) throw new DatasetError(`where.${k}：in 需要 1–500 个值的数组`);
          parts.push(`${col} IN (${value.map(() => '?').join(', ')})`);
          for (const v of value) params.push(toSql(c, coerce(c, v)));
        } else if (op === 'like') {
          if (typeof value !== 'string' || value === '') throw new DatasetError(`where.${k}：like 需要文字（% 为任意字符；不含 % 时按“包含”）`);
          parts.push(`${col} LIKE ? ESCAPE '\\'`);
          params.push(value.includes('%') ? value : `%${value.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        } else {
          const v = coerce(c, value);
          if (v === null) {
            if (op !== '=' && op !== '!=') throw new DatasetError(`where.${k}：${op} 不能和空值比较`);
            parts.push(`${col} IS ${op === '=' ? '' : 'NOT '}NULL`);
          } else {
            parts.push(`${col} ${op === '!=' ? '<>' : op} ?`);
            params.push(toSql(c, v));
          }
        }
      }
    }
    return { sql: parts.length === 0 ? '' : ` WHERE ${parts.join(' AND ')}`, params };
  }

  #orderBy(d: Dataset, raw: unknown): string {
    if (raw === undefined || raw === null || raw === '') return ' ORDER BY _id';
    const items = Array.isArray(raw) ? raw : [raw];
    if (items.length > 5) throw new DatasetError('orderBy: at most 5 columns');
    const parts = items.map((it) => {
      if (typeof it !== 'string' || it.trim() === '') throw new DatasetError('orderBy must be "列"、"-列"（倒序）或 "列 desc"，或它们的数组');
      let s = it.trim();
      let desc = false;
      if (s.startsWith('-')) {
        desc = true;
        s = s.slice(1);
      }
      const m = /^(.*?)\s+(asc|desc)$/i.exec(s);
      if (m !== null) {
        s = m[1]!;
        desc = m[2]!.toLowerCase() === 'desc';
      }
      return `${ident(this.#col(d, s, 'orderBy').key)} ${desc ? 'DESC' : 'ASC'}`;
    });
    return ` ORDER BY ${parts.join(', ')}, _id`;
  }

  query(id: unknown, q: DatasetQuery = {}): QueryResult {
    const d = this.require(id);
    const cols = q.select === undefined || q.select === null || (Array.isArray(q.select) && q.select.length === 0) ? d.schema.columns : (Array.isArray(q.select) ? q.select : [q.select]).map((k) => this.#col(d, k, 'select'));
    const limit = q.limit === undefined || q.limit === null ? QUERY_LIMIT : Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new DatasetError(`limit must be an integer 1–${QUERY_MAX}`);
    const offset = q.offset === undefined || q.offset === null ? 0 : Number(q.offset);
    if (!Number.isInteger(offset) || offset < 0) throw new DatasetError('offset must be a non-negative integer');
    const lim = Math.min(limit, QUERY_MAX);
    const w = this.#where(d, q.where);
    const db = this.#data(d);
    const total = Number((db.prepare(`SELECT count(*) AS c FROM rows${w.sql}`).get(...w.params) as { c: number }).c);
    const rows = (db.prepare(`SELECT ${cols.map((c) => ident(c.key)).join(', ')} FROM rows${w.sql}${this.#orderBy(d, q.orderBy)} LIMIT ? OFFSET ?`).all(...w.params, lim, offset) as Row[]).map((r) => {
      const o: DatasetRow = {};
      for (const c of cols) o[c.key] = fromSql(c, r[c.key]);
      return o;
    });
    return { id: d.id, columns: cols, rows, total, offset, limit: lim, truncated: offset + rows.length < total };
  }

  /** 数字列的分布（对标）：个数、最小、最大、平均、中位数、四分位、标准差；groupBy 时按另一列分组（最多 50 组）。 */
  stats(id: unknown, p: { column: unknown; where?: unknown; groupBy?: unknown }): StatsResult {
    const d = this.require(id);
    const c = this.#col(d, p.column, 'column');
    if (c.type !== 'number') throw new DatasetError(`stats 需要数字列；${c.key} 是 ${c.type}`);
    const g = p.groupBy === undefined || p.groupBy === null || p.groupBy === '' ? undefined : this.#col(d, p.groupBy, 'groupBy');
    const w = this.#where(d, p.where);
    const rows = this.#data(d)
      .prepare(`SELECT ${ident(c.key)} AS v${g === undefined ? '' : `, ${ident(g.key)} AS g`} FROM rows${w.sql}`)
      .all(...w.params) as { v: unknown; g?: unknown }[];
    const summarize = (vals: unknown[]): Omit<StatsResult, 'id' | 'column' | 'unit' | 'groups'> => {
      const nums = vals.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
      const n = nums.length;
      const mean = n === 0 ? null : nums.reduce((a, b) => a + b, 0) / n;
      const stdev = n < 2 || mean === null ? null : Math.sqrt(nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
      return { count: n, nulls: vals.length - n, min: nums[0] ?? null, max: nums[n - 1] ?? null, mean, median: quantile(nums, 0.5), p25: quantile(nums, 0.25), p75: quantile(nums, 0.75), stdev };
    };
    const out: StatsResult = { id: d.id, column: c.key, ...(c.unit === undefined ? {} : { unit: c.unit }), ...summarize(rows.map((r) => r.v)) };
    if (g !== undefined) {
      const groups = new Map<string, { key: DatasetValue; vals: unknown[] }>();
      for (const r of rows) {
        const key = fromSql(g, r.g);
        const k = JSON.stringify(key);
        if (!groups.has(k)) groups.set(k, { key, vals: [] });
        groups.get(k)!.vals.push(r.v);
      }
      out.groups = [...groups.values()]
        .sort((a, b) => b.vals.length - a.vals.length)
        .slice(0, STATS_GROUPS_MAX)
        .map((x) => ({ group: x.key, ...summarize(x.vals) }));
    }
    return out;
  }

  // -- 写入 ---------------------------------------------------------------------------

  /** 一行输入 → 规整后的值（只含给出的列）；不认识的列报错。 */
  #row(d: Dataset, raw: unknown, at: string): DatasetRow {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new DatasetError(`${at} must be an object { 列: 值 }`);
    const out: DatasetRow = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const c = this.#col(d, k, at);
      try {
        out[c.key] = coerce(c, v);
      } catch (error) {
        throw new DatasetError(`${at}.${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const k of d.schema.key ?? []) if (out[k] === undefined || out[k] === null) throw new DatasetError(`${at}：主键列 ${k} 不能为空`);
    if (Object.keys(out).length === 0) throw new DatasetError(`${at} has no values`);
    return out;
  }

  /** 写入多行：有主键时按主键更新（只改给出的列）或插入，没有主键时追加。整批在一个事务里，任何一行不合格都不写。 */
  upsert(id: unknown, rawRows: unknown, max = UPSERT_MAX): { id: string; inserted: number; updated: number; rows: number } {
    const d = this.require(id);
    if (!Array.isArray(rawRows) || rawRows.length === 0) throw new DatasetError('rows is required: [{ 列: 值 }]');
    if (rawRows.length > max) throw new DatasetError(`at most ${max} rows per call`);
    const rows = rawRows.map((r, i) => this.#row(d, r, `rows[${i}]`));
    const r = this.#write(d, rows, false);
    return { id: d.id, ...r, rows: this.get(d.id)!.rows };
  }

  #write(d: Dataset, rows: DatasetRow[], replace: boolean): { inserted: number; updated: number } {
    const db = this.#data(d);
    const key = d.schema.key;
    const at = this.#now();
    let inserted = 0;
    let updated = 0;
    db.exec('BEGIN');
    try {
      if (replace) db.exec('DELETE FROM rows');
      for (const row of rows) {
        const cols = d.schema.columns.filter((c) => row[c.key] !== undefined);
        let existing: number | undefined;
        if (key !== undefined) {
          const kc = key.map((k) => d.schema.columns.find((c) => c.key === k)!);
          const hit = db.prepare(`SELECT _id FROM rows WHERE ${kc.map((c) => `${ident(c.key)} = ?`).join(' AND ')}`).get(...kc.map((c) => toSql(c, row[c.key]!))) as { _id: number } | undefined;
          existing = hit?._id;
        }
        if (existing !== undefined) {
          db.prepare(`UPDATE rows SET _updated = ?, ${cols.map((c) => `${ident(c.key)} = ?`).join(', ')} WHERE _id = ?`).run(at, ...cols.map((c) => toSql(c, row[c.key]!)), existing);
          updated += 1;
        } else {
          db.prepare(`INSERT INTO rows(_updated, ${cols.map((c) => ident(c.key)).join(', ')}) VALUES(?, ${cols.map(() => '?').join(', ')})`).run(at, ...cols.map((c) => toSql(c, row[c.key]!)));
          inserted += 1;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error instanceof DatasetError ? error : new DatasetError(error instanceof Error ? error.message : String(error));
    }
    this.#touch(d.id);
    return { inserted, updated };
  }

  /** 按条件删除（where 必填，不能一次清空；清空用导入的 replace）。 */
  delete(id: unknown, where: unknown): { id: string; deleted: number; rows: number } {
    const d = this.require(id);
    if (where === undefined || where === null || typeof where !== 'object' || Object.keys(where).length === 0) throw new DatasetError('delete needs where (deleting every row is not allowed here)');
    const w = this.#where(d, where);
    const n = Number(this.#data(d).prepare(`DELETE FROM rows${w.sql}`).run(...w.params).changes);
    this.#touch(d.id);
    return { id: d.id, deleted: n, rows: this.get(d.id)!.rows };
  }

  /** CSV 导入：append（有主键时按主键更新，空单元格不覆盖原值）或 replace（先清空）。整批在一个事务里。 */
  importCsv(id: unknown, csv: string, mode: 'append' | 'replace'): { id: string; inserted: number; updated: number; rows: number } {
    const d = this.require(id);
    if (Buffer.byteLength(csv) > IMPORT_MAX_BYTES) throw new DatasetError(`CSV is larger than ${IMPORT_MAX_BYTES / 1024 / 1024} MB`);
    const table = parseCsv(csv);
    if (table.length === 0) throw new DatasetError('CSV 是空的');
    const head = csvColumns(d.schema, table[0]!);
    if (table.length - 1 > IMPORT_MAX_ROWS) throw new DatasetError(`at most ${IMPORT_MAX_ROWS} rows per import`);
    const problems: string[] = [];
    const rows: DatasetRow[] = [];
    table.slice(1).forEach((cells, i) => {
      const raw: Record<string, unknown> = {};
      head.forEach((c, j) => {
        // 空单元格算没给：更新已有行时不清掉原来的值（要清空用 replace 重新导入）
        if (c !== undefined && cells[j] !== undefined && cells[j]!.trim() !== '') raw[c.key] = cells[j];
      });
      try {
        rows.push(this.#row(d, raw, `第 ${i + 2} 行`));
      } catch (error) {
        if (problems.length < 20) problems.push(error instanceof Error ? error.message : String(error));
      }
    });
    if (problems.length > 0) throw new DatasetError(`CSV 有不合格的行，没有导入：\n- ${problems.join('\n- ')}`);
    const r = this.#write(d, rows, mode === 'replace');
    return { id: d.id, ...r, rows: this.get(d.id)!.rows };
  }

  exportCsv(id: unknown, where?: unknown): { id: string; csv: string; rows: number } {
    const d = this.require(id);
    const w = this.#where(d, where);
    const rows = (this.#data(d).prepare(`SELECT * FROM rows${w.sql} ORDER BY _id`).all(...w.params) as Row[]).map((r) => {
      const o: DatasetRow = {};
      for (const c of d.schema.columns) o[c.key] = fromSql(c, r[c.key]);
      return o;
    });
    return { id: d.id, csv: toCsv(d.schema, rows), rows: rows.length };
  }

  /** 读 hub 机器上的 CSV 文件（datasets.import 的 path）。 */
  static readCsvFile(path: string): string {
    if (!existsSync(path)) throw new DatasetError(`${path} 不存在`);
    const buf = readFileSync(path);
    if (buf.length > IMPORT_MAX_BYTES) throw new DatasetError(`${path} is larger than ${IMPORT_MAX_BYTES / 1024 / 1024} MB`);
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    try {
      return utf8.decode(buf);
    } catch {
      // Excel 存的中文 CSV 常是 GB18030
      return new TextDecoder('gb18030').decode(buf);
    }
  }
}
