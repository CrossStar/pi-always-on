// 插件清单（ao-desk design/plugins.md §3 C1，D44）：plugin.json 的类型与严格校验。hub（安装、列出、启用）与 exec（运行工具前再读一次）共用。
// 校验规则：
//   - id 为 kebab-case（≤ 30 字符），version 为 semver，name 非空；
//   - 所有文件路径都是插件目录内的相对路径（不许绝对路径、..、反斜杠；真实路径也要在目录内，防符号链接），且文件存在；
//   - 工具名 snake_case（≤ 30 字符）且唯一；run 二选一：python（.py，可带 deps 与 python_version）或 node（.mjs/.js/.cjs）；
//   - input / output 是 JSON Schema 对象（input 的 type 必须是 object）；risk 为 read / compute / write；
//   - schemas、templates 的 id 唯一，schema 文件与模板映射是合法 JSON；settings 的 key 唯一、类型与默认值一致；
//   - gates（交付前检查关卡，P3 C6）：id、title、on（'deliver' 或 'deliver:<键>'，键为产出类型、文件扩展名或交付时给的标签）、
//     check 为 { tool: 同一插件的工具名 } 或 { llm: 'skills/<清单>.md' }、block；
//   - triggers（监测与触发，P3 C8）：id、title、watch 为 { glob }（别名 file）/ { tool, every? } / { url, every? }、say；
//   - datasets（跨项目数据集，P4 C9）：id、title、schema（列与主键）、可选 seed（插件里的 .csv）、description、agentWritable；
//   - 工具的 model（可选，只给 read / compute 工具）：{ inputs: [{ path, label, unit?, default? }], outputs: [{ path, label, unit?, better?, scale? }] }，
//     平台的敏感性 / 情景分析（ws_sensitivity / ws_scenarios）按它改输入、读输出；
//   - "x-platform": true（只对随引擎发布的内置插件生效）：平台能力，每个工作区都启用、不能停用、不列在插件列表里。
// 出错时抛 PluginError，message 列出全部问题（每条带字段路径），便于插件作者一次改完。

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkDatasetSchema, DATASET_ID, type DatasetSchema } from '../datasets/schema.ts';

export const MANIFEST_FILE = 'plugin.json';
export const PLUGIN_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const TOOL_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PY_VERSION = /^3\.\d{1,2}(?:\.\d{1,2})?$/;
/** 依赖写法：包名加可选的版本约束 / extras（不许以 - 开头，避免被当成 uv 的选项）。 */
const DEP = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?(?:\s*(?:===|==|~=|!=|>=|<=|>|<)\s*[A-Za-z0-9.*+!_-]+(?:\s*,\s*(?:===|==|~=|!=|>=|<=|>|<)\s*[A-Za-z0-9.*+!_-]+)*)?$/;
const SETTING_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,59}$/;
const GATE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,59}$/;
const GATE_ON = /^deliver(?::[^\s:]{1,60})?$/i;
const EVERY = /^\d+(?:\.\d+)?\s*(s|m|h|d)$/;

/** 数值阈值监测的附加字段（watch.value）。 */
const VALUE_KEYS = ['sheet', 'cell', 'column', 'key', 'latest', 'threshold'] as const;

/**
 * 触发器的 watch（插件清单与工作区触发器共用）：{ glob }（别名 file，相对工作区文件夹的通配）、{ tool, every? }、{ url, every? }、
 * { value, threshold, cell? | column + key?, sheet?, latest?, every? }（数据文件里的数值变化超过阈值，平台能力）。
 * every 写成 30m、1h、1d；toolProblem 核对工具名。返回解析结果，不合格时返回问题描述。
 */
export function parseWatch(w: unknown, toolProblem: (tool: string) => string | undefined): TriggerWatch | string {
  if (!isObj(w)) return '必须是 { "glob": "评审意见/*.docx" }、{ "tool": "<工具>", "every": "1h" }、{ "url": "https://…", "every": "1d" } 或 { "value": "价格库/*.xlsx", "column": "单价", "key": "设备", "threshold": 0.05 }';
  for (const k of Object.keys(w)) if (!['glob', 'file', 'tool', 'url', 'value', 'every', ...VALUE_KEYS].includes(k)) return `不认识的字段 ${k}`;
  // "" / null 视为没填（模型的严格函数调用会把不用的可选参数填成空串）
  const given = (k: string): boolean => w[k] !== undefined && w[k] !== null && w[k] !== '' && !(Array.isArray(w[k]) && (w[k] as unknown[]).length === 0);
  const kinds = (['glob', 'file', 'tool', 'url', 'value'] as const).filter((k) => given(k));
  if (kinds.length !== 1) return '必须恰好有 glob（或 file）、tool、url、value 之一';
  if (kinds[0] !== 'value') {
    const stray = VALUE_KEYS.filter((k) => given(k));
    if (stray.length > 0) return `${stray.join('、')} 只用于 value（数值阈值监测）`;
  }
  const every = w['every'] === '' || w['every'] === null ? undefined : w['every'];
  if (every !== undefined && (typeof every !== 'string' || !EVERY.test(every.trim()))) return 'every 必须形如 30m、1h、1d';
  const ev = typeof every === 'string' ? { every: every.trim() } : {};
  const kind = kinds[0]!;
  const v = w[kind];
  if (typeof v !== 'string' || v.trim() === '' || v.length > 500) return `${kind} 必须是非空字符串（≤ 500 字符）`;
  if (kind === 'glob' || kind === 'file' || kind === 'value') {
    const g = v.trim();
    if (g.includes('\0') || g.includes('\\') || g.startsWith('/') || /^[A-Za-z]:/.test(g) || g.split('/').includes('..')) return `${kind} 必须是相对工作区文件夹的通配（用 / 分隔，不能含 ..），例如 ${kind === 'value' ? '价格库/*.xlsx' : '评审意见/*.docx'}`;
    if (kind !== 'value') return { glob: g, ...ev };
    if (!/\.(xlsx|xlsm|csv)$/i.test(g)) return 'value 必须是 .xlsx / .xlsm / .csv 文件（可带通配），例如 价格库/*.xlsx';
    const out: ValueWatch = { value: g, threshold: 0.05, ...ev };
    const th = w['threshold'];
    if (given('threshold')) {
      if (typeof th !== 'number' || !Number.isFinite(th) || th <= 0) return 'threshold 必须是正数（相对变化，0.05 即 5%；写 5 也按 5% 理解）';
      out.threshold = th >= 1 ? th / 100 : th;
    }
    const cell = w['cell'];
    const column = w['column'];
    if (given('cell') === given('column')) return 'value 需要 cell（单元格，例如 "Sheet1!C3"，可用 , 分隔多个）或 column（列名，配合 key 按行取值）之一';
    if (given('cell')) {
      if (typeof cell !== 'string' || cell.length > 500) return 'cell 必须是字符串，例如 "Sheet1!C3" 或 "C3,C4"';
      if (/\.csv$/i.test(g)) return 'csv 文件用 column 与 key，不用 cell';
      out.cell = cell.trim();
    } else {
      if (typeof column !== 'string' || column.length > 100) return 'column 必须是列名，例如 单价';
      out.column = column.trim();
      const key = w['key'];
      if (given('key')) {
        const keys = typeof key === 'string' ? [key] : key;
        if (!Array.isArray(keys) || keys.length > 5 || !keys.every((x) => typeof x === 'string' && x.trim() !== '')) return 'key 必须是列名或列名数组（≤ 5 个），用来区分各行，例如 ["设备", "规格"]';
        out.key = keys.map((x) => String(x).trim());
      }
      if (given('latest')) {
        if (typeof w['latest'] !== 'string') return 'latest 必须是列名（同一 key 有多行时取这一列最大的，例如 日期）';
        out.latest = w['latest'].trim();
      }
    }
    if (given('sheet')) {
      if (typeof w['sheet'] !== 'string') return 'sheet 必须是工作表名';
      out.sheet = w['sheet'].trim();
    }
    return out;
  }
  if (kind === 'tool') {
    const prob = toolProblem(v.trim());
    return prob === undefined ? { tool: v.trim(), ...ev } : `tool ${v} ${prob}`;
  }
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    return `url ${v} 不是合法的网址`;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'url 只能是 http(s)';
  return { url: u.href, ...ev };
}
export const MAX_TIMEOUT_SEC = 3_600;
export const DEFAULT_TIMEOUT_SEC = 120;
/** 同步到执行节点的插件总大小上限。 */
export const MAX_PLUGIN_BYTES = 64 * 1024 * 1024;
const MAX_PLUGIN_FILES = 2_000;
/** 不同步、不计入哈希的文件与目录。 */
const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.venv', '.mypy_cache', '.pytest_cache']);

export type ToolRisk = 'read' | 'compute' | 'write';
export const TOOL_RISKS: readonly ToolRisk[] = ['read', 'compute', 'write'];

export type ToolRun = { python: string; deps?: string[]; python_version?: string } | { node: string };

export interface PluginSkill {
  file: string;
  always?: boolean;
  when?: string;
}

export interface PluginTool {
  name: string;
  title: string;
  description: string;
  run: ToolRun;
  input: Record<string, unknown>;
  output?: Record<string, unknown>;
  risk: ToolRisk;
  timeoutSec?: number;
  /** 计算模型的输入与输出（平台的敏感性 / 情景分析按它调用这个工具）。 */
  model?: ToolModel;
}

/** 模型输入：输入 JSON 里的路径（a.b.c），按相对变化改它；default 为输入里没有这个值时的基准值。 */
export interface ModelInput {
  path: string;
  label: string;
  unit?: string;
  default?: number;
}

/** 模型输出：输出 JSON 里的路径；better 为 higher / lower（越大越好 / 越小越好）；scale 为显示时乘的系数（小数存的比例写 100、unit 写 %）。 */
export interface ModelOutput {
  path: string;
  label: string;
  unit?: string;
  better?: 'higher' | 'lower';
  scale?: number;
}

export interface ToolModel {
  inputs: ModelInput[];
  outputs: ModelOutput[];
}

/** 模型路径：点分隔的键（键里不能有空白与点；数组下标写数字），≤ 200 字符。 */
export const MODEL_PATH = /^[^\s.]{1,80}(?:\.[^\s.]{1,80})*$/;

export interface PluginSchemaRef {
  id: string;
  title: string;
  file: string;
}

export interface PluginTemplate {
  id: string;
  title: string;
  file: string;
  map?: string;
}

export type SettingType = 'string' | 'number' | 'boolean' | 'enum';

export interface PluginSetting {
  key: string;
  title: string;
  type: SettingType;
  options?: string[];
  default?: unknown;
}

export interface PluginGate {
  id: string;
  title: string;
  /** 挂在哪些交付上：'deliver'（所有产出）或 'deliver:<键>'（键为产出类型 table/doc/…、文件扩展名 xlsx/docx/…，或交付时给的标签，例如模板 ID）。 */
  on: string[];
  check: { tool: string } | { llm: string };
  /** 不通过时拦下交付（用户可以“仍然交付”，记录在案）。 */
  block: boolean;
  description?: string;
}

/** 数值阈值监测（平台能力）：数据文件里的单元格或列（按 key 区分行）相对上次的基线变化超过 threshold 时触发。 */
export interface ValueWatch {
  value: string;
  threshold: number;
  cell?: string;
  column?: string;
  key?: string[];
  latest?: string;
  sheet?: string;
  every?: string;
}

export type TriggerWatch = { glob: string; every?: string } | { tool: string; every?: string } | { url: string; every?: string } | ValueWatch;

export interface PluginTrigger {
  id: string;
  title: string;
  watch: TriggerWatch;
  /** 触发时交给 agent 的说明。 */
  say: string;
}

/** 插件声明的数据集（P4 C9）：装上 / 启用时建立，seed 为插件里的 CSV（第一次建立时导入）。 */
export interface PluginDataset {
  id: string;
  title: string;
  description?: string;
  schema: DatasetSchema;
  seed?: string;
  /** agent 写这个数据集不用审批（例如插件自己维护的缓存表）。 */
  agentWritable?: boolean;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** 平台能力（清单里写 "x-platform": true；只对随引擎发布的内置插件生效）：每个工作区都启用、不能停用、不在插件列表里出现。 */
  platform?: boolean;
  skills?: PluginSkill[];
  tools?: PluginTool[];
  schemas?: PluginSchemaRef[];
  templates?: PluginTemplate[];
  gates?: PluginGate[];
  triggers?: PluginTrigger[];
  datasets?: PluginDataset[];
  settings?: PluginSetting[];
}

export class PluginError extends Error {
  readonly problems: string[];
  constructor(problems: string[], prefix = '插件清单不合格') {
    super(`${prefix}：\n- ${problems.join('\n- ')}`);
    this.problems = problems;
  }
}

const TOP_KEYS = new Set(['id', 'name', 'version', 'description', 'skills', 'tools', 'schemas', 'templates', 'gates', 'triggers', 'datasets', 'settings']);
const TOOL_KEYS = new Set(['name', 'title', 'description', 'run', 'input', 'output', 'risk', 'timeoutSec', 'model']);

/** 校验工具的 model 声明；问题写进 p。 */
function parseModel(v: unknown, at: string, p: string[]): ToolModel | undefined {
  if (!isObj(v)) {
    p.push(`${at} 必须是 { "inputs": [{ "path", "label", "unit"? , "default"? }…], "outputs": [{ "path", "label", "unit"?, "better"? }…] }`);
    return undefined;
  }
  for (const k of Object.keys(v)) if (!['inputs', 'outputs'].includes(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
  const out: ToolModel = { inputs: [], outputs: [] };
  for (const side of ['inputs', 'outputs'] as const) {
    const list = v[side];
    if (!Array.isArray(list) || list.length === 0 || list.length > 50) {
      p.push(`${at}.${side} 必须是非空数组（≤ 50 项）`);
      continue;
    }
    const seen = new Set<string>();
    list.forEach((x, i) => {
      const w = `${at}.${side}[${i}]`;
      if (!isObj(x)) return void p.push(`${w} 必须是对象`);
      const allowed = side === 'inputs' ? ['path', 'label', 'unit', 'default'] : ['path', 'label', 'unit', 'better', 'scale'];
      for (const k of Object.keys(x)) if (!allowed.includes(k) && !extKey(k)) p.push(`${w}：不认识的字段 ${k}`);
      const path = x['path'];
      if (typeof path !== 'string' || path.length > 200 || !MODEL_PATH.test(path)) p.push(`${w}.path 必须是点分隔的路径，例如 params.capacity_mw`);
      else if (seen.has(path)) p.push(`${w}.path ${path} 重复`);
      seen.add(String(path));
      if (!str(x['label'], 80)) p.push(`${w}.label 必须是非空字符串（≤ 80 字符）`);
      if (x['unit'] !== undefined && (typeof x['unit'] !== 'string' || x['unit'].length > 40)) p.push(`${w}.unit 必须是字符串（≤ 40 字符）`);
      if (side === 'inputs') {
        if (x['default'] !== undefined && !(typeof x['default'] === 'number' && Number.isFinite(x['default']))) p.push(`${w}.default 必须是数字`);
        const m: ModelInput = { path: String(path), label: String(x['label'] ?? '') };
        if (typeof x['unit'] === 'string') m.unit = x['unit'];
        if (typeof x['default'] === 'number') m.default = x['default'];
        out.inputs.push(m);
      } else {
        if (x['better'] !== undefined && x['better'] !== 'higher' && x['better'] !== 'lower') p.push(`${w}.better 必须是 higher 或 lower`);
        if (x['scale'] !== undefined && !(typeof x['scale'] === 'number' && Number.isFinite(x['scale']) && x['scale'] !== 0)) p.push(`${w}.scale 必须是非 0 的数字`);
        const m: ModelOutput = { path: String(path), label: String(x['label'] ?? '') };
        if (typeof x['unit'] === 'string') m.unit = x['unit'];
        if (x['better'] === 'higher' || x['better'] === 'lower') m.better = x['better'];
        if (typeof x['scale'] === 'number') m.scale = x['scale'];
        out.outputs.push(m);
      }
    });
  }
  return out;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 扩展字段：以 $ 或 x- 开头的键（例如 $schema）允许出现，不解释。 */
function extKey(k: string): boolean {
  return k.startsWith('$') || k.startsWith('x-');
}

function inside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * 插件目录内的相对路径：只许正斜杠分隔的相对路径，不许 ..、绝对路径、盘符；真实路径（解析符号链接后）也要在目录内。
 * 返回问题描述；合格时返回 undefined。
 */
export function pluginPathProblem(dir: string, rel: unknown, opts: { exts?: RegExp; mustExist?: boolean } = {}): string | undefined {
  if (typeof rel !== 'string' || rel.trim() === '') return '必须是插件目录内的相对路径';
  if (rel.includes('\0') || rel.includes('\\')) return `${rel}：路径不能含反斜杠或空字符（用 / 分隔）`;
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('~')) return `${rel}：必须是相对路径`;
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '')) return `${rel}：不能含 .. 或空的路径段`;
  if (opts.exts !== undefined && !opts.exts.test(rel)) return `${rel}：扩展名不对（需要 ${opts.exts.source}）`;
  if (opts.mustExist === false) return undefined;
  const root = resolve(dir);
  const abs = resolve(root, ...parts);
  if (!inside(abs, root)) return `${rel}：在插件目录之外`;
  if (!existsSync(abs)) return `${rel}：文件不存在`;
  try {
    const real = realpathSync(abs);
    if (!inside(real, realpathSync(root))) return `${rel}：经符号链接指向插件目录之外`;
    if (!statSync(real).isFile()) return `${rel}：不是文件`;
  } catch (error) {
    return `${rel}：${error instanceof Error ? error.message : String(error)}`;
  }
  return undefined;
}

function str(v: unknown, max = 200): boolean {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max;
}

function readJson(dir: string, rel: string): { value?: unknown; problem?: string } {
  try {
    return { value: JSON.parse(readFileSync(join(dir, ...rel.split('/')), 'utf8')) as unknown };
  } catch (error) {
    return { problem: `${rel}：不是合法的 JSON（${error instanceof Error ? error.message : String(error)}）` };
  }
}

/** JSON Schema 的粗检：是对象、type（如果有）是合法的类型名、properties 是对象、required 是字符串数组。 */
function schemaProblem(v: unknown, where: string, needObject: boolean): string | undefined {
  if (!isObj(v)) return `${where} 必须是 JSON Schema 对象`;
  const types = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
  const t = v['type'];
  if (needObject && t !== 'object') return `${where}.type 必须是 "object"（工具的输入是一个 JSON 对象）`;
  if (t !== undefined && !(typeof t === 'string' ? types.includes(t) : Array.isArray(t) && t.every((x) => typeof x === 'string' && types.includes(x)))) return `${where}.type 不是合法的 JSON Schema 类型`;
  if (v['properties'] !== undefined && !isObj(v['properties'])) return `${where}.properties 必须是对象`;
  if (v['required'] !== undefined && !(Array.isArray(v['required']) && v['required'].every((x) => typeof x === 'string'))) return `${where}.required 必须是字符串数组`;
  try {
    JSON.stringify(v);
  } catch {
    return `${where} 不能序列化为 JSON`;
  }
  return undefined;
}

/** 校验已解析的清单（dir 为插件目录，用来检查文件）。不合格时抛 PluginError。 */
export function validateManifest(raw: unknown, dir: string): PluginManifest {
  const p: string[] = [];
  if (!isObj(raw)) throw new PluginError(['plugin.json 必须是一个 JSON 对象']);
  for (const k of Object.keys(raw)) if (!TOP_KEYS.has(k) && !extKey(k)) p.push(`不认识的字段 ${k}（扩展字段请以 x- 开头）`);
  const id = raw['id'];
  if (typeof id !== 'string' || !PLUGIN_ID.test(id) || id.length > 30) p.push('id 必须是 kebab-case（小写字母开头，字母数字与单个 - ，≤ 30 字符），例如 power-econ');
  if (!str(raw['name'], 80)) p.push('name 必须是非空字符串（≤ 80 字符）');
  if (typeof raw['version'] !== 'string' || !SEMVER.test(raw['version'])) p.push('version 必须是 semver，例如 0.1.0');
  if (raw['description'] !== undefined && (typeof raw['description'] !== 'string' || raw['description'].length > 2_000)) p.push('description 必须是字符串（≤ 2000 字符）');
  const out: PluginManifest = { id: String(id), name: String(raw['name'] ?? ''), version: String(raw['version'] ?? '') };
  if (typeof raw['description'] === 'string') out.description = raw['description'];
  if (raw['x-platform'] !== undefined && typeof raw['x-platform'] !== 'boolean') p.push('x-platform 必须是布尔值');
  if (raw['x-platform'] === true) out.platform = true;

  const list = (key: string): unknown[] | undefined => {
    const v = raw[key];
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) {
      p.push(`${key} 必须是数组`);
      return undefined;
    }
    return v;
  };

  const skills = list('skills');
  if (skills !== undefined) {
    out.skills = [];
    const seen = new Set<string>();
    skills.forEach((s, i) => {
      const at = `skills[${i}]`;
      if (!isObj(s)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(s)) if (!['file', 'always', 'when'].includes(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
      const prob = pluginPathProblem(dir, s['file'], { exts: /\.(md|txt)$/i });
      if (prob !== undefined) p.push(`${at}.file ${prob}`);
      else if (seen.has(String(s['file']))) p.push(`${at}.file ${String(s['file'])} 重复`);
      seen.add(String(s['file']));
      if (s['always'] !== undefined && typeof s['always'] !== 'boolean') p.push(`${at}.always 必须是布尔值`);
      if (s['when'] !== undefined && !str(s['when'], 500)) p.push(`${at}.when 必须是非空字符串（≤ 500 字符）`);
      const skill: PluginSkill = { file: String(s['file']) };
      if (s['always'] === true) skill.always = true;
      if (typeof s['when'] === 'string') skill.when = s['when'];
      out.skills!.push(skill);
    });
  }

  const tools = list('tools');
  if (tools !== undefined) {
    out.tools = [];
    const names = new Set<string>();
    tools.forEach((t, i) => {
      const at = `tools[${i}]`;
      if (!isObj(t)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(t)) if (!TOOL_KEYS.has(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
      const name = t['name'];
      if (typeof name !== 'string' || !TOOL_NAME.test(name) || name.length > 30) p.push(`${at}.name 必须是 snake_case（小写字母开头，≤ 30 字符），例如 fin_model`);
      else if (names.has(name)) p.push(`${at}.name ${name} 重复`);
      names.add(String(name));
      const label = typeof name === 'string' ? `${at}（${name}）` : at;
      if (!str(t['title'], 80)) p.push(`${label}.title 必须是非空字符串（≤ 80 字符）`);
      if (!str(t['description'], 4_000)) p.push(`${label}.description 必须是非空字符串（≤ 4000 字符）`);
      let run: ToolRun | undefined;
      const r = t['run'];
      if (!isObj(r)) p.push(`${label}.run 必须是 { "python": "tools/x.py" } 或 { "node": "tools/x.mjs" }`);
      else if (typeof r['python'] === 'string' && r['node'] === undefined) {
        for (const k of Object.keys(r)) if (!['python', 'deps', 'python_version'].includes(k)) p.push(`${label}.run：不认识的字段 ${k}`);
        const prob = pluginPathProblem(dir, r['python'], { exts: /\.py$/ });
        if (prob !== undefined) p.push(`${label}.run.python ${prob}`);
        const py: ToolRun = { python: r['python'] };
        if (r['deps'] !== undefined) {
          if (!Array.isArray(r['deps']) || r['deps'].length > 50) p.push(`${label}.run.deps 必须是字符串数组（≤ 50 项）`);
          else {
            r['deps'].forEach((d, j) => {
              if (typeof d !== 'string' || !DEP.test(d.trim())) p.push(`${label}.run.deps[${j}] 不是合法的依赖写法（例如 "numpy-financial==1.0.0"）`);
            });
            py.deps = r['deps'].map((d) => String(d).trim());
          }
        }
        if (r['python_version'] !== undefined) {
          if (typeof r['python_version'] !== 'string' || !PY_VERSION.test(r['python_version'])) p.push(`${label}.run.python_version 必须形如 "3.12"`);
          else py.python_version = r['python_version'];
        }
        run = py;
      } else if (typeof r['node'] === 'string' && r['python'] === undefined) {
        for (const k of Object.keys(r)) if (k !== 'node') p.push(`${label}.run：不认识的字段 ${k}`);
        const prob = pluginPathProblem(dir, r['node'], { exts: /\.(mjs|js|cjs)$/ });
        if (prob !== undefined) p.push(`${label}.run.node ${prob}`);
        run = { node: r['node'] };
      } else p.push(`${label}.run 必须恰好有 python 或 node 之一`);
      const inProb = schemaProblem(t['input'], `${label}.input`, true);
      if (inProb !== undefined) p.push(inProb);
      if (t['output'] !== undefined) {
        const outProb = schemaProblem(t['output'], `${label}.output`, false);
        if (outProb !== undefined) p.push(outProb);
      }
      if (!TOOL_RISKS.includes(t['risk'] as ToolRisk)) p.push(`${label}.risk 必须是 read、compute 或 write`);
      if (t['timeoutSec'] !== undefined && !(Number.isInteger(t['timeoutSec']) && (t['timeoutSec'] as number) >= 1 && (t['timeoutSec'] as number) <= MAX_TIMEOUT_SEC)) {
        p.push(`${label}.timeoutSec 必须是 1–${MAX_TIMEOUT_SEC} 的整数`);
      }
      const tool: PluginTool = {
        name: String(name),
        title: String(t['title'] ?? ''),
        description: String(t['description'] ?? ''),
        run: run ?? { node: '' },
        input: isObj(t['input']) ? t['input'] : {},
        risk: t['risk'] as ToolRisk,
      };
      if (isObj(t['output'])) tool.output = t['output'];
      if (typeof t['timeoutSec'] === 'number') tool.timeoutSec = t['timeoutSec'];
      if (t['model'] !== undefined) {
        if (t['risk'] === 'write') p.push(`${label}.model：会改写文件的工具（risk write）不能声明为模型（敏感性分析要反复运行它）`);
        const model = parseModel(t['model'], `${label}.model`, p);
        if (model !== undefined) tool.model = model;
      }
      out.tools!.push(tool);
    });
  }

  const schemas = list('schemas');
  if (schemas !== undefined) {
    out.schemas = [];
    const ids = new Set<string>();
    schemas.forEach((s, i) => {
      const at = `schemas[${i}]`;
      if (!isObj(s)) return void p.push(`${at} 必须是对象`);
      if (!str(s['id'], 60)) p.push(`${at}.id 必须是非空字符串`);
      else if (ids.has(String(s['id']))) p.push(`${at}.id ${String(s['id'])} 重复`);
      ids.add(String(s['id']));
      if (!str(s['title'], 120)) p.push(`${at}.title 必须是非空字符串`);
      const prob = pluginPathProblem(dir, s['file'], { exts: /\.json$/ });
      if (prob !== undefined) p.push(`${at}.file ${prob}`);
      else {
        const j = readJson(dir, String(s['file']));
        if (j.problem !== undefined) p.push(`${at}.file ${j.problem}`);
        else {
          const sp = schemaProblem(j.value, `${at}.file（${String(s['file'])}）`, false);
          if (sp !== undefined) p.push(sp);
        }
      }
      out.schemas!.push({ id: String(s['id']), title: String(s['title'] ?? ''), file: String(s['file']) });
    });
  }

  const templates = list('templates');
  if (templates !== undefined) {
    out.templates = [];
    const ids = new Set<string>();
    templates.forEach((s, i) => {
      const at = `templates[${i}]`;
      if (!isObj(s)) return void p.push(`${at} 必须是对象`);
      if (!str(s['id'], 60)) p.push(`${at}.id 必须是非空字符串`);
      else if (ids.has(String(s['id']))) p.push(`${at}.id ${String(s['id'])} 重复`);
      ids.add(String(s['id']));
      if (!str(s['title'], 120)) p.push(`${at}.title 必须是非空字符串`);
      const prob = pluginPathProblem(dir, s['file']);
      if (prob !== undefined) p.push(`${at}.file ${prob}`);
      const tpl: PluginTemplate = { id: String(s['id']), title: String(s['title'] ?? ''), file: String(s['file']) };
      if (s['map'] !== undefined) {
        const mp = pluginPathProblem(dir, s['map'], { exts: /\.json$/ });
        if (mp !== undefined) p.push(`${at}.map ${mp}`);
        else {
          const j = readJson(dir, String(s['map']));
          if (j.problem !== undefined) p.push(`${at}.map ${j.problem}`);
        }
        tpl.map = String(s['map']);
      }
      out.templates!.push(tpl);
    });
  }

  const gates = list('gates');
  if (gates !== undefined) {
    out.gates = [];
    const ids = new Set<string>();
    const toolNames = new Set((out.tools ?? []).map((t) => t.name));
    gates.forEach((g, i) => {
      const at = `gates[${i}]`;
      if (!isObj(g)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(g)) if (!['id', 'title', 'on', 'check', 'block', 'description'].includes(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
      if (typeof g['id'] !== 'string' || !GATE_ID.test(g['id'])) p.push(`${at}.id 必须是字母开头的标识符（字母数字、_ 与 -，≤ 60 字符）`);
      else if (ids.has(g['id'])) p.push(`${at}.id ${g['id']} 重复`);
      ids.add(String(g['id']));
      if (!str(g['title'], 120)) p.push(`${at}.title 必须是非空字符串（≤ 120 字符）`);
      const onRaw = typeof g['on'] === 'string' ? [g['on']] : g['on'];
      const on: string[] = [];
      if (!Array.isArray(onRaw) || onRaw.length === 0) p.push(`${at}.on 必须是 "deliver" 或 "deliver:<产出类型 / 扩展名 / 标签>"（或它们的数组）`);
      else
        onRaw.forEach((o, j) => {
          if (typeof o !== 'string' || !GATE_ON.test(o)) p.push(`${at}.on[${j}] 必须是 "deliver" 或 "deliver:<键>"（例如 deliver:xlsx、deliver:estimate）`);
          else on.push(o.toLowerCase());
        });
      const c = g['check'];
      let check: PluginGate['check'] = { tool: '' };
      if (isObj(c) && typeof c['tool'] === 'string' && c['llm'] === undefined && Object.keys(c).length === 1) {
        if (!toolNames.has(c['tool'])) p.push(`${at}.check.tool ${c['tool']} 不是本插件的工具（有：${[...toolNames].join('、') || '无'}）`);
        check = { tool: c['tool'] };
      } else if (isObj(c) && typeof c['llm'] === 'string' && c['tool'] === undefined && Object.keys(c).length === 1) {
        const prob = pluginPathProblem(dir, c['llm'], { exts: /\.(md|txt)$/i });
        if (prob !== undefined) p.push(`${at}.check.llm ${prob}`);
        check = { llm: c['llm'] };
      } else p.push(`${at}.check 必须是 { "tool": "<本插件的工具名>" } 或 { "llm": "skills/<检查清单>.md" }`);
      if (g['block'] !== undefined && typeof g['block'] !== 'boolean') p.push(`${at}.block 必须是布尔值`);
      if (g['description'] !== undefined && !str(g['description'], 2_000)) p.push(`${at}.description 必须是非空字符串（≤ 2000 字符）`);
      const gate: PluginGate = { id: String(g['id']), title: String(g['title'] ?? ''), on, check, block: g['block'] === true };
      if (typeof g['description'] === 'string') gate.description = g['description'];
      out.gates!.push(gate);
    });
  }

  const triggers = list('triggers');
  if (triggers !== undefined) {
    out.triggers = [];
    const ids = new Set<string>();
    const toolNames = new Set((out.tools ?? []).map((t) => t.name));
    triggers.forEach((g, i) => {
      const at = `triggers[${i}]`;
      if (!isObj(g)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(g)) if (!['id', 'title', 'watch', 'say'].includes(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
      if (typeof g['id'] !== 'string' || !GATE_ID.test(g['id'])) p.push(`${at}.id 必须是字母开头的标识符（字母数字、_ 与 -，≤ 60 字符）`);
      else if (ids.has(g['id'])) p.push(`${at}.id ${g['id']} 重复`);
      ids.add(String(g['id']));
      if (g['title'] !== undefined && !str(g['title'], 120)) p.push(`${at}.title 必须是非空字符串（≤ 120 字符）`);
      if (!str(g['say'], 2_000)) p.push(`${at}.say 必须是非空字符串（触发时交给 agent 的说明，≤ 2000 字符）`);
      const parsed = parseWatch(g['watch'], (w) => (toolNames.has(w) ? undefined : `不是本插件的工具（有：${[...toolNames].join('、') || '无'}）`));
      if (typeof parsed === 'string') p.push(`${at}.watch ${parsed}`);
      out.triggers!.push({ id: String(g['id']), title: typeof g['title'] === 'string' ? g['title'] : String(g['id']), watch: typeof parsed === 'string' ? { glob: '' } : parsed, say: String(g['say'] ?? '') });
    });
  }

  const datasets = list('datasets');
  if (datasets !== undefined) {
    out.datasets = [];
    const ids = new Set<string>();
    datasets.forEach((g, i) => {
      const at = `datasets[${i}]`;
      if (!isObj(g)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(g)) if (!['id', 'title', 'description', 'schema', 'seed', 'agentWritable'].includes(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
      if (typeof g['id'] !== 'string' || !DATASET_ID.test(g['id'])) p.push(`${at}.id 必须是小写字母开头的标识符（小写字母、数字、_ 与 -，≤ 60 字符）`);
      else if (ids.has(g['id'])) p.push(`${at}.id ${g['id']} 重复`);
      ids.add(String(g['id']));
      if (!str(g['title'], 120)) p.push(`${at}.title 必须是非空字符串（≤ 120 字符）`);
      if (g['description'] !== undefined && !str(g['description'], 2_000)) p.push(`${at}.description 必须是非空字符串（≤ 2000 字符）`);
      const sc = checkDatasetSchema(g['schema'], `${at}.schema`);
      p.push(...sc.problems);
      if (g['seed'] !== undefined) {
        const prob = pluginPathProblem(dir, g['seed'], { exts: /\.csv$/i });
        if (prob !== undefined) p.push(`${at}.seed ${prob}`);
      }
      if (g['agentWritable'] !== undefined && typeof g['agentWritable'] !== 'boolean') p.push(`${at}.agentWritable 必须是布尔值`);
      const ds: PluginDataset = { id: String(g['id']), title: String(g['title'] ?? ''), schema: sc.schema };
      if (typeof g['description'] === 'string') ds.description = g['description'];
      if (typeof g['seed'] === 'string') ds.seed = g['seed'];
      if (g['agentWritable'] === true) ds.agentWritable = true;
      out.datasets!.push(ds);
    });
  }

  const settings = list('settings');
  if (settings !== undefined) {
    out.settings = [];
    const keys = new Set<string>();
    settings.forEach((s, i) => {
      const at = `settings[${i}]`;
      if (!isObj(s)) return void p.push(`${at} 必须是对象`);
      for (const k of Object.keys(s)) if (!['key', 'title', 'type', 'options', 'default'].includes(k) && !extKey(k)) p.push(`${at}：不认识的字段 ${k}`);
      const key = s['key'];
      if (typeof key !== 'string' || !SETTING_KEY.test(key)) p.push(`${at}.key 必须是字母开头的标识符（≤ 60 字符）`);
      else if (keys.has(key)) p.push(`${at}.key ${key} 重复`);
      keys.add(String(key));
      if (!str(s['title'], 120)) p.push(`${at}.title 必须是非空字符串`);
      const type = s['type'];
      if (!['string', 'number', 'boolean', 'enum'].includes(String(type))) p.push(`${at}.type 必须是 string、number、boolean 或 enum`);
      const setting: PluginSetting = { key: String(key), title: String(s['title'] ?? ''), type: type as SettingType };
      if (type === 'enum') {
        const opts = s['options'];
        if (!Array.isArray(opts) || opts.length === 0 || !opts.every((o) => typeof o === 'string' && o.length > 0)) p.push(`${at}.options：enum 类型需要非空的字符串数组`);
        else setting.options = opts as string[];
      } else if (s['options'] !== undefined) p.push(`${at}.options 只用于 enum 类型`);
      if (s['default'] !== undefined) {
        const prob = settingValueProblem(setting, s['default']);
        if (prob !== undefined) p.push(`${at}.default ${prob}`);
        setting.default = s['default'];
      }
      out.settings!.push(setting);
    });
  }
  if (p.length > 0) throw new PluginError(p, `插件清单${typeof id === 'string' && id !== '' ? ` ${id}` : ''}不合格${dir === '' ? '' : `（${dir}）`}`);
  return out;
}

/** 一个设置值是否符合它的声明；合格时返回 undefined。 */
export function settingValueProblem(s: PluginSetting, v: unknown): string | undefined {
  switch (s.type) {
    case 'string':
      return typeof v === 'string' && v.length <= 2_000 ? undefined : '必须是字符串（≤ 2000 字符）';
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? undefined : '必须是数字';
    case 'boolean':
      return typeof v === 'boolean' ? undefined : '必须是布尔值';
    case 'enum':
      return typeof v === 'string' && (s.options ?? []).includes(v) ? undefined : `必须是 ${(s.options ?? []).join(' / ')} 之一`;
  }
}

/** 读并校验插件目录里的 plugin.json。 */
export function loadManifest(dir: string): PluginManifest {
  const file = join(dir, MANIFEST_FILE);
  if (!existsSync(file)) throw new PluginError([`${dir} 里没有 ${MANIFEST_FILE}`], '不是插件目录');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    throw new PluginError([`${MANIFEST_FILE} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`]);
  }
  return validateManifest(raw, dir);
}

/** 插件在 agent 里的工具名：<插件 id 的 - 换成 _>__<工具名>（字母数字下划线，≤ 62 字符）。 */
export function agentToolName(plugin: string, tool: string): string {
  return `${plugin.replace(/-/g, '_')}__${tool}`;
}

export interface PluginFile {
  /** 相对路径（/ 分隔）。 */
  path: string;
  size: number;
  sha256: string;
}

/** 插件目录的文件清单与内容哈希（同步到执行节点时按哈希区分版本；跳过 .git、node_modules、__pycache__ 等）。 */
export function pluginFiles(dir: string): { hash: string; files: PluginFile[]; bytes: number } {
  const root = resolve(dir);
  const files: PluginFile[] = [];
  let bytes = 0;
  const walk = (abs: string): void => {
    for (const d of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (SKIP.has(d.name) || d.name.endsWith('.pyc')) continue;
      const p = join(abs, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.isFile()) {
        const data = readFileSync(p);
        bytes += data.length;
        if (bytes > MAX_PLUGIN_BYTES) throw new PluginError([`插件目录超过 ${MAX_PLUGIN_BYTES / 1024 / 1024} MB`], '插件太大');
        files.push({ path: relative(root, p).split(sep).join('/'), size: data.length, sha256: createHash('sha256').update(data).digest('hex') });
        if (files.length > MAX_PLUGIN_FILES) throw new PluginError([`插件目录超过 ${MAX_PLUGIN_FILES} 个文件`], '插件太大');
      }
      // 符号链接与其他类型：不同步
    }
  };
  walk(root);
  return { hash: filesHash(files), files, bytes };
}

/** 文件清单的哈希（hub 与 exec 用同一算法核对）。 */
export function filesHash(files: readonly { path: string; sha256: string }[]): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\0${f.sha256}\n`);
  return h.digest('hex').slice(0, 24);
}

/** 技能文档的显示名：文件名去掉扩展名。 */
export function skillTitle(file: string): string {
  const base = file.split('/').pop() ?? file;
  return base.replace(/\.(md|txt)$/i, '');
}
