// 插件仓库（hub 侧；ao-desk design/plugins.md §3 C1，D44）。
// - 内置插件：随引擎发布的 plugins/<id>/（打包进 dist/plugins/），不能删除；
// - 安装的插件：<hub home>/plugins/<id>/<version>/（plugins.install：本机目录、.zip 或 git 地址；同一 id 只留最后装的版本，
//   与内置插件同 id 时安装的优先）；
// - 按工作区启用（plugin_tasks 表，与设置一起存在 hub.db）；
// - 平台能力：内置插件的清单写了 "x-platform": true（例如 core-docs）——每个工作区都启用、不能停用、不能被安装的同 id 插件覆盖，
//   plugins.list 默认不列出（includeHidden 时列出，带 platform: true）；工具名仍是 <插件>__<工具>；
// - 运行工具：先把插件文件按内容哈希同步到工作区所在的执行节点（exec.plugin.status / put，经现有 exec RPC，
//   本地、ssh bridge 与中继执行节点都一样；中继链路会自动分段），再调 exec.tool.run。
// 内核模块：不依赖领域包。

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { unzip } from '../hub/office/zip.ts';
import {
  agentToolName,
  loadManifest,
  MANIFEST_FILE,
  PLUGIN_ID,
  PluginError,
  pluginFiles,
  settingValueProblem,
  skillTitle,
  type PluginFile,
  type PluginGate,
  type PluginManifest,
  type PluginTool,
  type PluginTrigger,
  type ToolModel,
  type ToolRisk,
} from './manifest.ts';
import type { ToolRunResult } from './runtime.ts';

/** always 技能进系统提示的总长度上限（字符）。 */
export const SKILL_PROMPT_CHARS = 12_000;
/** ws_skill read 一次最多返回的字符数。 */
const SKILL_READ_CHARS = 60_000;
/** 每次 exec.plugin.put 最多带的原始字节（base64 后约 5.3 MB，中继链路再分段）。 */
const PUT_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 120_000;

export interface PluginStoreConfig {
  /** hub 的 home：安装的插件在 <home>/plugins 下。 */
  home: string;
  /** 内置插件所在的目录（每个子目录是一个插件）。 */
  builtinDirs?: readonly string[];
  /**
   * 每个工作区默认启用的插件 ID（D45，例如基础能力 core-docs）：工作区第一次用到插件时自动启用一次（记在 plugin_defaults），
   * 之后用户停用就保持停用。
   */
  defaultEnabled?: readonly string[];
  db: DatabaseSync;
  callExec: <T = unknown>(exec: string, method: string, params: unknown, timeoutMs?: number) => Promise<T>;
  log?: (line: string) => void;
}

interface Loaded {
  manifest: PluginManifest;
  dir: string;
  builtin: boolean;
  /** 平台能力：内置且清单写了 x-platform。 */
  platform: boolean;
}

export interface PluginToolView {
  name: string;
  title: string;
  risk: ToolRisk;
}

export interface PluginView {
  id: string;
  name: string;
  version: string;
  description?: string;
  builtin: boolean;
  /** 平台能力（只在 plugins.list { includeHidden: true } 里出现）：每个工作区都启用，不能停用。 */
  platform?: boolean;
  tools: PluginToolView[];
  skills: { file: string; title: string; always: boolean; when?: string }[];
  schemas: { id: string; title: string }[];
  templates: { id: string; title: string }[];
  /** 声明的数据集（P4 C9）。 */
  datasets?: { id: string; title: string }[];
  settings: NonNullable<PluginManifest['settings']>;
  /** 启用了它的工作区（任务 ID）。 */
  enabledIn: string[];
}

/** 给工作区 agent 的插件说明（wsInfo.plugins）。 */
export interface AgentPluginView {
  id: string;
  name: string;
  version: string;
  description?: string;
  tools: { name: string; tool: string; title: string; description: string; input: Record<string, unknown>; risk: ToolRisk; model?: ToolModel }[];
  skills: { file: string; title: string; always: boolean; when?: string }[];
  /** 平台能力（不是用户装的插件）。 */
  platform?: boolean;
}

function bad(message: string): PluginError {
  return new PluginError([message], '插件操作失败');
}

/** '<插件>/<id>'（也接受 '<插件>:<id>'）→ [插件, id]。 */
function splitRef(ref: string): [string, string] {
  const m = /^([a-z][a-z0-9-]*)[/:](.+)$/.exec(ref.trim());
  if (m === null) throw bad(`${ref} 应写成 <插件>/<id>，例如 power-econ/params`);
  return [m[1]!, m[2]!];
}

/** 简单的 semver 比较（只比主、次、修订号，预发布版本排在正式版之前）。 */
function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0]!.split('.').map(Number);
  const pb = b.split(/[-+]/)[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return (a.includes('-') ? 0 : 1) - (b.includes('-') ? 0 : 1);
}

export class PluginStore {
  readonly #cfg: PluginStoreConfig;
  #loaded: Map<string, Loaded> | undefined;
  readonly #files = new Map<string, { hash: string; files: PluginFile[]; bytes: number }>();
  /** 正在同步的（exec + 哈希）：同时运行的工具共用一次上传。 */
  readonly #syncing = new Map<string, Promise<void>>();
  /** 已确认在执行节点上的（exec + 哈希）。 */
  readonly #synced = new Set<string>();
  /** 加载失败的插件目录（只记日志与 problems()）。 */
  #problems: { dir: string; error: string }[] = [];

  constructor(cfg: PluginStoreConfig) {
    this.#cfg = cfg;
    cfg.db.exec(`CREATE TABLE IF NOT EXISTS plugin_tasks(task TEXT NOT NULL, plugin TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}',
      at INTEGER NOT NULL, PRIMARY KEY(task, plugin))`);
    cfg.db.exec('CREATE TABLE IF NOT EXISTS plugin_defaults(task TEXT NOT NULL, plugin TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(task, plugin))');
  }

  /** 默认启用（D45）：这个工作区还没自动启用过的默认插件，启用一次；之后的停用不会被覆盖。 */
  ensureDefaults(task: string): void {
    for (const id of this.#cfg.defaultEnabled ?? []) {
      if (!this.has(id)) continue;
      const now = Date.now();
      const r = this.#cfg.db.prepare('INSERT OR IGNORE INTO plugin_defaults(task, plugin, at) VALUES(?, ?, ?)').run(task, id, now);
      if (Number(r.changes) > 0) this.#cfg.db.prepare("INSERT OR IGNORE INTO plugin_tasks(task, plugin, settings, at) VALUES(?, ?, '{}', ?)").run(task, id, now);
    }
  }

  get installRoot(): string {
    return join(this.#cfg.home, 'plugins');
  }

  #log(line: string): void {
    this.#cfg.log?.(line);
  }

  /** 重新扫描内置与安装的插件。 */
  reload(): void {
    const map = new Map<string, Loaded>();
    const problems: { dir: string; error: string }[] = [];
    const tryLoad = (dir: string, builtin: boolean): Loaded | undefined => {
      try {
        const manifest = loadManifest(dir);
        return { manifest, dir, builtin, platform: builtin && manifest.platform === true };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        problems.push({ dir, error: msg });
        this.#log(`[plugins] skipped ${dir}: ${msg.replace(/\n/g, ' ')}`);
        return undefined;
      }
    };
    for (const root of this.#cfg.builtinDirs ?? []) {
      if (!existsSync(root)) continue;
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.') || !existsSync(join(root, d.name, MANIFEST_FILE))) continue;
        const l = tryLoad(join(root, d.name), true);
        if (l !== undefined && !map.has(l.manifest.id)) map.set(l.manifest.id, l);
      }
    }
    if (existsSync(this.installRoot)) {
      for (const d of readdirSync(this.installRoot, { withFileTypes: true })) {
        if (!d.isDirectory() || !PLUGIN_ID.test(d.name)) continue;
        const versions = readdirSync(join(this.installRoot, d.name), { withFileTypes: true })
          .filter((v) => v.isDirectory() && !v.name.startsWith('.') && existsSync(join(this.installRoot, d.name, v.name, MANIFEST_FILE)))
          .map((v) => v.name)
          .sort((a, b) => cmpVersion(b, a));
        for (const v of versions) {
          const l = tryLoad(join(this.installRoot, d.name, v), false);
          if (l === undefined) continue;
          if (l.manifest.id !== d.name) {
            problems.push({ dir: l.dir, error: `plugin.json 的 id ${l.manifest.id} 与目录名 ${d.name} 不一致` });
            continue;
          }
          if (map.get(l.manifest.id)?.platform === true) {
            problems.push({ dir: l.dir, error: `${l.manifest.id} 是平台能力，不能用安装的插件覆盖` });
            break;
          }
          map.set(l.manifest.id, l); // 安装的优先于同 id 的内置插件
          break;
        }
      }
    }
    this.#loaded = map;
    this.#problems = problems;
  }

  #all(): Map<string, Loaded> {
    if (this.#loaded === undefined) this.reload();
    return this.#loaded!;
  }

  problems(): { dir: string; error: string }[] {
    this.#all();
    return [...this.#problems];
  }

  #require(id: unknown): Loaded {
    if (typeof id !== 'string' || id.length === 0) throw bad('id is required');
    const l = this.#all().get(id);
    if (l === undefined) throw bad(`没有插件 ${id}（已有：${[...this.#all().keys()].join('、') || '无'}）`);
    return l;
  }

  has(id: string): boolean {
    return this.#all().has(id);
  }

  /** 是不是平台能力（内置 + x-platform）。 */
  isPlatform(id: string): boolean {
    return this.#all().get(id)?.platform === true;
  }

  /** 平台能力的 ID。 */
  platformIds(): string[] {
    return [...this.#all().values()].filter((l) => l.platform).map((l) => l.manifest.id);
  }

  /** 工作区是否启用了这个插件（平台能力总是启用）。 */
  #enabledIn(task: string, id: string): boolean {
    const l = this.#all().get(id);
    return l !== undefined && (l.platform || this.#settingsRow(task, id) !== undefined);
  }

  #enabledRows(): { task: string; plugin: string; settings: Record<string, unknown> }[] {
    return (this.#cfg.db.prepare('SELECT task, plugin, settings FROM plugin_tasks ORDER BY at').all() as { task: string; plugin: string; settings: string }[]).map((r) => ({
      task: r.task,
      plugin: r.plugin,
      settings: JSON.parse(r.settings) as Record<string, unknown>,
    }));
  }

  #view(l: Loaded, rows = this.#enabledRows()): PluginView {
    const m = l.manifest;
    const v: PluginView = {
      id: m.id,
      name: m.name,
      version: m.version,
      builtin: l.builtin,
      ...(l.platform ? { platform: true } : {}),
      tools: (m.tools ?? []).map((t) => ({ name: t.name, title: t.title, risk: t.risk })),
      skills: (m.skills ?? []).map((s) => ({ file: s.file, title: skillTitle(s.file), always: s.always === true, ...(s.when === undefined ? {} : { when: s.when }) })),
      schemas: (m.schemas ?? []).map((s) => ({ id: s.id, title: s.title })),
      templates: (m.templates ?? []).map((s) => ({ id: s.id, title: s.title })),
      settings: m.settings ?? [],
      enabledIn: rows.filter((r) => r.plugin === m.id).map((r) => r.task),
    };
    if (m.description !== undefined) v.description = m.description;
    if (m.datasets !== undefined && m.datasets.length > 0) v.datasets = m.datasets.map((d) => ({ id: d.id, title: d.title }));
    return v;
  }

  /**
   * 要建立的插件数据集（P4 C9）：安装的插件，以及至少在一个工作区启用了的内置插件。
   * readSeed 读插件里的 seed CSV。
   */
  declaredDatasets(): { plugin: string; datasets: NonNullable<PluginManifest['datasets']>; readSeed: (file: string) => string }[] {
    const rows = this.#enabledRows();
    const out: { plugin: string; datasets: NonNullable<PluginManifest['datasets']>; readSeed: (file: string) => string }[] = [];
    for (const l of this.#all().values()) {
      const ds = l.manifest.datasets ?? [];
      if (ds.length === 0) continue;
      if (l.builtin && !l.platform && !rows.some((r) => r.plugin === l.manifest.id)) continue;
      out.push({ plugin: l.manifest.id, datasets: ds, readSeed: (file) => readFileSync(join(l.dir, ...file.split('/')), 'utf8') });
    }
    return out;
  }

  /** 插件列表；平台能力（core-docs 等）不列出，除非 includeHidden。 */
  list(opts: { includeHidden?: boolean } = {}): PluginView[] {
    const rows = this.#enabledRows();
    return [...this.#all().values()]
      .filter((l) => opts.includeHidden === true || !l.platform)
      .sort((a, b) => a.manifest.id.localeCompare(b.manifest.id))
      .map((l) => this.#view(l, rows));
  }

  /** 清单与技能文档全文。 */
  get(id: string): PluginView & { manifest: PluginManifest; skillTexts: { file: string; title: string; text: string }[] } {
    const l = this.#require(id);
    return {
      ...this.#view(l),
      manifest: l.manifest,
      skillTexts: (l.manifest.skills ?? []).map((s) => ({ file: s.file, title: skillTitle(s.file), text: this.#readSkill(l, s.file) })),
    };
  }

  #readSkill(l: Loaded, file: string): string {
    try {
      return readFileSync(join(l.dir, ...file.split('/')), 'utf8');
    } catch (error) {
      return `（读不到 ${file}：${error instanceof Error ? error.message : String(error)}）`;
    }
  }

  // -------------------------------------------------------------------------
  // 安装与删除

  /** 安装：本机目录（绝对路径）、.zip 文件或 git 地址。同一 id 的旧版本会被替换。 */
  async install(source: unknown): Promise<PluginView> {
    if (typeof source !== 'string' || source.trim() === '') throw bad('source is required: an absolute directory path on the hub machine, a .zip file or a git URL');
    const src = source.trim();
    mkdirSync(this.installRoot, { recursive: true });
    const tmp = join(this.installRoot, `.tmp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);
    try {
      let dir: string;
      if (/^(https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|git@)/.test(src) || (src.endsWith('.git') && !existsSync(src))) {
        dir = await this.#clone(src, tmp);
      } else if (!isAbsolute(src)) {
        throw bad(`source ${src} must be an absolute path on the hub machine, a .zip file or a git URL`);
      } else if (!existsSync(src)) {
        throw bad(`${src} 不存在`);
      } else if (statSync(src).isFile()) {
        if (!/\.zip$/i.test(src)) throw bad(`${src} 是文件但不是 .zip`);
        dir = this.#extractZip(src, tmp);
      } else {
        dir = src;
      }
      const manifest = loadManifest(dir);
      if (this.#all().get(manifest.id)?.platform === true) throw bad(`${manifest.id} 是平台能力，不能用安装的插件覆盖（换一个 id）`);
      const target = join(this.installRoot, manifest.id);
      const staging = join(target, `.new-${randomBytes(3).toString('hex')}`);
      mkdirSync(target, { recursive: true });
      cpSync(dir, staging, { recursive: true, filter: (p) => !['.git', 'node_modules', '__pycache__', '.venv'].includes(basename(p)) });
      // 复制后的文件再校验一次（例如源目录里的符号链接没有被复制成同样的结构）
      loadManifest(staging);
      for (const old of readdirSync(target)) if (old !== basename(staging)) rmSync(join(target, old), { recursive: true, force: true });
      renameSync(staging, join(target, manifest.version));
      this.reload();
      this.#log(`[plugins] installed ${manifest.id}@${manifest.version} from ${src}`);
      return this.#view(this.#require(manifest.id));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  #clone(url: string, tmp: string): Promise<string> {
    const dest = join(tmp, 'src');
    mkdirSync(tmp, { recursive: true });
    return new Promise((done, fail) => {
      execFile('git', ['clone', '--depth', '1', '--', url, dest], { timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, _stdout, stderr) => {
        if (error === null) return done(dest);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(bad('这台机器上没有 git：先安装 git，或把插件下载成目录 / .zip 后用绝对路径安装'));
        fail(bad(`git clone ${url} 失败：${String(stderr).trim().slice(-500) || error.message}`));
      });
    });
  }

  #extractZip(file: string, tmp: string): string {
    if (statSync(file).size > MAX_ZIP_BYTES) throw bad(`${file} 超过 ${MAX_ZIP_BYTES / 1024 / 1024} MB`);
    let entries: Map<string, Buffer>;
    try {
      entries = unzip(readFileSync(file));
    } catch (error) {
      throw bad(`${file} 解压失败：${error instanceof Error ? error.message : String(error)}`);
    }
    const out = join(tmp, 'zip');
    mkdirSync(out, { recursive: true });
    let total = 0;
    for (const [name, data] of entries) {
      if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
      const parts = name.split(/[\\/]+/);
      if (isAbsolute(name) || /^[A-Za-z]:/.test(name) || parts.some((p) => p === '..' || p === '')) throw bad(`${file} 里有不安全的路径 ${name}`);
      total += data.length;
      if (total > MAX_ZIP_BYTES) throw bad(`${file} 解压后超过 ${MAX_ZIP_BYTES / 1024 / 1024} MB`);
      const abs = join(out, ...parts);
      mkdirSync(resolve(abs, '..'), { recursive: true });
      writeFileSync(abs, data);
    }
    if (existsSync(join(out, MANIFEST_FILE))) return out;
    const subs = readdirSync(out, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (subs.length === 1 && existsSync(join(out, subs[0]!.name, MANIFEST_FILE))) return join(out, subs[0]!.name);
    throw bad(`${file} 里没有 ${MANIFEST_FILE}（应在 zip 根目录或唯一的顶层文件夹里）`);
  }

  /** 删除安装的插件（内置插件不能删）；同 id 不再有插件时，各工作区的启用记录一并删除。 */
  remove(id: unknown): { ok: boolean; id: string; builtinRemains: boolean } {
    const l = this.#require(id);
    if (l.builtin) throw bad(`${l.manifest.id} 是内置插件，不能删除（可以在工作区里停用）`);
    rmSync(join(this.installRoot, l.manifest.id), { recursive: true, force: true });
    this.reload();
    const builtinRemains = this.has(l.manifest.id);
    if (!builtinRemains) this.#cfg.db.prepare('DELETE FROM plugin_tasks WHERE plugin = ?').run(l.manifest.id);
    this.#log(`[plugins] removed ${l.manifest.id}@${l.manifest.version}${builtinRemains ? ' (built-in version remains)' : ''}`);
    return { ok: true, id: l.manifest.id, builtinRemains };
  }

  // -------------------------------------------------------------------------
  // 按工作区启用

  /** 启用（再次启用可以改设置：给出的键覆盖已存的值）。 */
  enable(task: string, id: unknown, settings: unknown): PluginView {
    const l = this.#require(id);
    const decl = l.manifest.settings ?? [];
    const prev = this.#settingsRow(task, l.manifest.id) ?? {};
    const next: Record<string, unknown> = { ...prev };
    if (settings !== undefined && settings !== null) {
      if (typeof settings !== 'object' || Array.isArray(settings)) throw bad('settings must be an object');
      const problems: string[] = [];
      for (const [k, v] of Object.entries(settings as Record<string, unknown>)) {
        const s = decl.find((x) => x.key === k);
        if (s === undefined) {
          problems.push(`插件 ${l.manifest.id} 没有设置项 ${k}（有：${decl.map((x) => x.key).join('、') || '无'}）`);
          continue;
        }
        if (v === null) {
          delete next[k];
          continue;
        }
        const p = settingValueProblem(s, v);
        if (p !== undefined) problems.push(`设置 ${k}（${s.title}）${p}`);
        else next[k] = v;
      }
      if (problems.length > 0) throw new PluginError(problems, '插件设置不合格');
    }
    this.#cfg.db
      .prepare('INSERT INTO plugin_tasks(task, plugin, settings, at) VALUES(?, ?, ?, ?) ON CONFLICT(task, plugin) DO UPDATE SET settings = excluded.settings')
      .run(task, l.manifest.id, JSON.stringify(next), Date.now());
    return this.#view(l);
  }

  disable(task: string, id: unknown): { ok: boolean; wasEnabled: boolean } {
    if (typeof id !== 'string' || id.length === 0) throw bad('id is required');
    if (this.isPlatform(id)) throw bad(`${id} 是平台能力，每个工作区都启用，不能停用`);
    const r = this.#cfg.db.prepare('DELETE FROM plugin_tasks WHERE task = ? AND plugin = ?').run(task, id);
    return { ok: true, wasEnabled: Number(r.changes) > 0 };
  }

  #settingsRow(task: string, plugin: string): Record<string, unknown> | undefined {
    const r = this.#cfg.db.prepare('SELECT settings FROM plugin_tasks WHERE task = ? AND plugin = ?').get(task, plugin) as { settings: string } | undefined;
    return r === undefined ? undefined : (JSON.parse(r.settings) as Record<string, unknown>);
  }

  /** 工作区启用的插件（只含现在还在的插件；平台能力总在最前）。 */
  enabledFor(task: string): { id: string; settings: Record<string, unknown> }[] {
    const ids = this.platformIds();
    for (const r of this.#cfg.db.prepare('SELECT plugin FROM plugin_tasks WHERE task = ? ORDER BY at').all(task) as { plugin: string }[]) {
      if (this.has(r.plugin) && !ids.includes(r.plugin)) ids.push(r.plugin);
    }
    return ids.map((id) => ({ id, settings: this.effectiveSettings(task, id) }));
  }

  /** 生效的设置：清单里的默认值 + 工作区设的值。 */
  effectiveSettings(task: string, plugin: string): Record<string, unknown> {
    const l = this.#require(plugin);
    const out: Record<string, unknown> = {};
    for (const s of l.manifest.settings ?? []) if (s.default !== undefined) out[s.key] = s.default;
    return { ...out, ...(this.#settingsRow(task, plugin) ?? {}) };
  }

  /** 工作区里可用的某个插件工具；没启用或不存在时抛错（给 agent 看的说明）。 */
  enabledTool(task: string, plugin: string, tool: string): { manifest: PluginManifest; tool: PluginTool } {
    this.ensureDefaults(task);
    const l = this.#all().get(plugin);
    if (l === undefined || !this.#enabledIn(task, plugin)) {
      throw bad(`插件 ${plugin} 没有在这个工作区启用（已启用：${this.enabledFor(task).map((p) => p.id).join('、') || '无'}）`);
    }
    const t = l.manifest.tools?.find((x) => x.name === tool);
    if (t === undefined) throw bad(`插件 ${plugin} 没有工具 ${tool}（有：${(l.manifest.tools ?? []).map((x) => x.name).join('、') || '无'}）`);
    return { manifest: l.manifest, tool: t };
  }

  /**
   * 工作区里声明了 model 的插件工具（平台敏感性 / 情景分析用）：name 写成 <插件>__<工具>（agent 里的名字）或 <插件>.<工具>。
   * 没启用、没有这个工具、没声明 model 时抛错（列出可用的模型工具）。
   */
  modelTool(task: string, name: string): { plugin: string; manifest: PluginManifest; tool: PluginTool; model: ToolModel; agentName: string } {
    const models: string[] = [];
    for (const { id } of this.enabledFor(task)) {
      const m = this.#require(id).manifest;
      for (const t of m.tools ?? []) {
        const an = agentToolName(m.id, t.name);
        if (t.model !== undefined) models.push(an);
        if (an !== name && `${m.id}.${t.name}` !== name) continue;
        if (t.model === undefined) throw bad(`${an} 没有声明 model（输入 / 输出），不能做敏感性或情景分析（可用的模型工具：${models.join('、') || '无'}）`);
        return { plugin: m.id, manifest: m, tool: t, model: t.model, agentName: an };
      }
    }
    throw bad(`${name} 不是本工作区启用的插件工具（写成 <插件>__<工具>；声明了 model 的：${models.join('、') || '无'}）`);
  }

  /** 插件里的数据结构（schemas 条目）：工作区启用了它时返回解析后的 JSON。ref 写成 <插件>/<schema id>。 */
  schemaFor(task: string, ref: string): { plugin: string; id: string; title: string; schema: Record<string, unknown> } {
    const [plugin, id] = splitRef(ref);
    const l = this.#all().get(plugin);
    if (l === undefined || !this.#enabledIn(task, plugin)) throw bad(`插件 ${plugin} 没有在这个工作区启用`);
    const s = (l.manifest.schemas ?? []).find((x) => x.id === id);
    if (s === undefined) throw bad(`插件 ${plugin} 没有数据结构 ${id}（有：${(l.manifest.schemas ?? []).map((x) => x.id).join('、') || '无'}）`);
    const schema = JSON.parse(readFileSync(join(l.dir, ...s.file.split('/')), 'utf8')) as Record<string, unknown>;
    return { plugin, id, title: s.title, schema };
  }

  /** 插件里的模板（templates 条目）：文件字节与映射（没有 map 时为 undefined）。ref 写成 <插件>/<模板 id>。 */
  templateFor(task: string, ref: string): { plugin: string; id: string; title: string; name: string; data: Buffer; map?: Record<string, unknown> } {
    const [plugin, id] = splitRef(ref);
    const l = this.#all().get(plugin);
    if (l === undefined || !this.#enabledIn(task, plugin)) throw bad(`插件 ${plugin} 没有在这个工作区启用`);
    const t = (l.manifest.templates ?? []).find((x) => x.id === id);
    if (t === undefined) throw bad(`插件 ${plugin} 没有模板 ${id}（有：${(l.manifest.templates ?? []).map((x) => x.id).join('、') || '无'}）`);
    const out: { plugin: string; id: string; title: string; name: string; data: Buffer; map?: Record<string, unknown> } = {
      plugin,
      id,
      title: t.title,
      name: basename(t.file),
      data: readFileSync(join(l.dir, ...t.file.split('/'))),
    };
    if (t.map !== undefined) out.map = JSON.parse(readFileSync(join(l.dir, ...t.map.split('/')), 'utf8')) as Record<string, unknown>;
    return out;
  }

  // -------------------------------------------------------------------------
  // 给工作区 agent

  agentView(task: string): { plugins: AgentPluginView[]; prompt?: string } {
    this.ensureDefaults(task);
    const plugins: AgentPluginView[] = [];
    const always: { plugin: Loaded; file: string; title: string }[] = [];
    const onDemand: string[] = [];
    for (const { id } of this.enabledFor(task)) {
      const l = this.#require(id);
      const m = l.manifest;
      const v: AgentPluginView = {
        id: m.id,
        name: m.name,
        version: m.version,
        tools: (m.tools ?? []).map((t) => ({
          name: agentToolName(m.id, t.name),
          tool: t.name,
          title: t.title,
          description: t.description,
          input: t.input,
          risk: t.risk,
          ...(t.model === undefined ? {} : { model: t.model }),
        })),
        skills: (m.skills ?? []).map((s) => ({ file: s.file, title: skillTitle(s.file), always: s.always === true, ...(s.when === undefined ? {} : { when: s.when }) })),
        ...(l.platform ? { platform: true } : {}),
      };
      if (m.description !== undefined) v.description = m.description;
      plugins.push(v);
      for (const s of m.skills ?? []) {
        if (s.always === true) always.push({ plugin: l, file: s.file, title: skillTitle(s.file) });
        else onDemand.push(`- plugin=${m.id} file=${s.file}「${skillTitle(s.file)}」${s.when === undefined ? '' : `：${s.when}`}`);
      }
    }
    if (plugins.length === 0) return { plugins };
    const lines: string[] = ['本工作区可用的插件与平台能力（工具名为 <插件>__<工具>，在工作区文件夹里运行）：'];
    for (const p of plugins) {
      lines.push(
        `- ${p.platform === true ? '【平台能力】' : ''}${p.name}（${p.id} ${p.version}）${p.description === undefined ? '' : `：${p.description}`}${p.tools.length === 0 ? '' : `；工具：${p.tools.map((t) => `${t.name}（${t.title}）`).join('、')}`}`,
      );
    }
    const models = plugins.flatMap((p) => p.tools.filter((t) => t.model !== undefined));
    if (models.length > 0) {
      lines.push(
        `声明了模型输入 / 输出的工具（可以用 ws_sensitivity 做敏感性与临界值、ws_scenarios 做情景矩阵）：${models
          .map((t) => `${t.name}（输入 ${t.model!.inputs.map((i) => `${i.path}=${i.label}`).join('、')}；输出 ${t.model!.outputs.map((o) => `${o.path}=${o.label}`).join('、')}）`)
          .join('；')}`,
      );
    }
    let budget = SKILL_PROMPT_CHARS;
    for (const s of always) {
      const text = this.#readSkill(s.plugin, s.file).trim();
      const head = `\n## 技能：${s.title}（插件 ${s.plugin.manifest.id}，${s.file}）\n`;
      if (budget <= head.length + 200) {
        onDemand.push(`- plugin=${s.plugin.manifest.id} file=${s.file}「${s.title}」：常驻技能，因系统提示长度上限未放入，开始工作前先读`);
        continue;
      }
      const room = budget - head.length;
      const body = text.length <= room ? text : `${text.slice(0, room - 120)}\n…（技能文档过长，已截断；完整内容用 ws_skill read plugin=${s.plugin.manifest.id} file=${s.file} 读取）`;
      lines.push(head + body);
      budget -= head.length + body.length;
    }
    if (onDemand.length > 0) lines.push('', '按需读取的技能文档（需要时用 ws_skill read，给 plugin 与 file）：', ...onDemand);
    return { plugins, prompt: lines.join('\n') };
  }

  /** 工作区启用的插件声明的交付关卡（C6）。 */
  gatesFor(task: string): { plugin: string; pluginName: string; gate: PluginGate }[] {
    this.ensureDefaults(task);
    return this.enabledFor(task).flatMap(({ id }) => {
      const m = this.#require(id).manifest;
      return (m.gates ?? []).map((gate) => ({ plugin: m.id, pluginName: m.name, gate }));
    });
  }

  /** 工作区启用的插件声明的触发器（C8）。 */
  triggersFor(task: string): { plugin: string; trigger: PluginTrigger }[] {
    return this.enabledFor(task).flatMap(({ id }) => {
      const m = this.#require(id).manifest;
      return (m.triggers ?? []).map((trigger) => ({ plugin: m.id, trigger }));
    });
  }

  /** 插件里的文字文件（清单里声明过的路径，例如 llm 关卡的检查清单）。 */
  readText(plugin: string, file: string): string {
    return this.#readSkill(this.#require(plugin), file);
  }

  /** ws_skill read：只读本工作区启用的插件里清单声明过的技能文档。 */
  skill(task: string, plugin: string, file: string): { plugin: string; file: string; title: string; text: string; truncated: boolean } {
    const l = this.#all().get(plugin);
    if (l === undefined || !this.#enabledIn(task, plugin)) throw bad(`插件 ${plugin} 没有在这个工作区启用`);
    const s = (l.manifest.skills ?? []).find((x) => x.file === file);
    if (s === undefined) throw bad(`插件 ${plugin} 没有技能文档 ${file}（有：${(l.manifest.skills ?? []).map((x) => x.file).join('、') || '无'}）`);
    const text = this.#readSkill(l, s.file);
    return { plugin, file: s.file, title: skillTitle(s.file), text: text.slice(0, SKILL_READ_CHARS), truncated: text.length > SKILL_READ_CHARS };
  }

  // -------------------------------------------------------------------------
  // 同步与运行

  /** 插件文件的清单与哈希（每个目录算一次；安装后目录不变）。 */
  files(id: string): { hash: string; files: PluginFile[]; bytes: number; dir: string } {
    const l = this.#require(id);
    let f = this.#files.get(l.dir);
    if (f === undefined) {
      f = pluginFiles(l.dir);
      this.#files.set(l.dir, f);
    }
    return { ...f, dir: l.dir };
  }

  /** 确保插件文件在执行节点上（按哈希）；返回哈希。 */
  async ensureOn(exec: string, id: string): Promise<string> {
    const f = this.files(id);
    const key = `${exec}\0${f.hash}`;
    if (this.#synced.has(key)) return f.hash;
    let p = this.#syncing.get(key);
    if (p === undefined) {
      p = this.#upload(exec, id, f).finally(() => this.#syncing.delete(key));
      this.#syncing.set(key, p);
    }
    await p;
    this.#synced.add(key);
    return f.hash;
  }

  async #upload(exec: string, id: string, f: { hash: string; files: PluginFile[]; dir: string }): Promise<void> {
    const st = await this.#cfg.callExec<{ present: boolean }>(exec, 'exec.plugin.status', { plugin: id, hash: f.hash });
    if (st.present) return;
    const upload = `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
    let batch: { path: string; data: string }[] = [];
    let size = 0;
    const flush = async (done: boolean): Promise<void> => {
      await this.#cfg.callExec(exec, 'exec.plugin.put', { plugin: id, hash: f.hash, upload, files: batch, done }, 120_000);
      batch = [];
      size = 0;
    };
    for (const file of f.files) {
      const data = readFileSync(join(f.dir, ...file.path.split('/')));
      if (size > 0 && size + data.length > PUT_BATCH_BYTES) await flush(false);
      batch.push({ path: file.path, data: data.toString('base64') });
      size += data.length;
    }
    await flush(true);
    this.#log(`[plugins] synced ${id} (${f.hash}, ${f.files.length} files) to ${exec}`);
  }

  /** 在执行节点上运行插件工具（先同步）。 */
  async runTool(p: { exec: string; task: string; plugin: string; tool: string; input: unknown; cwd: string }): Promise<ToolRunResult> {
    const { tool } = this.enabledTool(p.task, p.plugin, p.tool);
    const timeoutSec = tool.timeoutSec ?? 120;
    const once = async (): Promise<ToolRunResult> => {
      const hash = await this.ensureOn(p.exec, p.plugin);
      const req = { plugin: p.plugin, hash, tool: p.tool, input: p.input, cwd: p.cwd, timeoutSec, settings: this.effectiveSettings(p.task, p.plugin) };
      // 首次运行时 uv 可能要下载 Python 与依赖：RPC 超时比工具超时多留两分钟
      return this.#cfg.callExec<ToolRunResult>(p.exec, 'exec.tool.run', req, (timeoutSec + 120) * 1_000);
    };
    try {
      return await once();
    } catch (error) {
      // 执行节点上的插件目录不见了（例如 home 被清理）：忘掉同步记录，重新上传后再试一次
      if (!/is not on this exec/.test(error instanceof Error ? error.message : String(error))) throw error;
      this.#synced.delete(`${p.exec}\0${this.files(p.plugin).hash}`);
      return once();
    }
  }
}
