// docs 包在 exec 上的方法（framework.md §3）：浏览文件、预览文字、准备批次目录、读条目结果、重置失败条目。
// 批次目录在 <home>/batches/<批次 ID>/，ao-batch 作业以它为工作目录运行。

import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { writeFileAtomic } from '../../kernel/common/atomic-file.ts';
import { ARTIFACT_BINARY_EXTS, ARTIFACT_FILE_EXTS } from '../../kernel/hub/artifacts.ts';
import { RpcError, RpcErrorCode, type Handler } from '../../kernel/rpc/peer.ts';
import { DEFAULT_MAX_INPUT_CHARS, labelOf, manifestErrors, readItem, readManifest, resetFailed, type BatchFile, type BatchManifest, type BatchModel } from './batch.ts';
import { extractText, formatOf, truncate } from './extract.ts';
import { isBatchSupported, needsTool, readDocument } from './reader.ts';
import type { JsonSchema } from './schema.ts';

export interface DocsExecConfig {
  /** daemon 的 home（批次目录在 <home>/batches 下）。 */
  home: string;
  /** 运行 ao-batch 的 node（与 ao-exec 相同）。 */
  node: string;
  /** ao-batch.mjs 的路径。 */
  script: string;
  /** 用来检查 key 是否已配置（不读出值）。 */
  env: NodeJS.ProcessEnv;
  /** 内置插件根目录（含 core-docs/，D45）；没有时 PDF / 图片 / Excel / PPT 读不了。 */
  pluginsDir?: string;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number;
  supported: boolean;
}

export interface PrepareRequest {
  batchId: string;
  name: string;
  dir?: string;
  files?: BatchFile[];
  instruction: string;
  schema: JsonSchema;
  model: BatchModel;
  concurrency?: number;
  maxInputChars?: number;
  retryBaseMs?: number;
  template?: string;
}

const BATCH_ID = /^[A-Za-z0-9_-]{1,80}$/;

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

/** 列目录：隐藏文件与 Office 的锁文件（~$ 开头）不列；目录在前，按名字排序。 */
export function listDir(dir: string): FileEntry[] {
  if (typeof dir !== 'string' || !isAbsolute(dir)) throw bad('dir must be an absolute path');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw bad(`${dir} is not a directory`);
  const out: FileEntry[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.name.startsWith('.') || d.name.startsWith('~$')) continue;
    const path = join(dir, d.name);
    try {
      const st = statSync(path);
      const isDir = st.isDirectory();
      out.push({ name: d.name, path, isDir, size: isDir ? 0 : st.size, mtime: Math.round(st.mtimeMs), supported: !isDir && isBatchSupported(d.name) });
    } catch {
      // 坏链接等：跳过
    }
  }
  return out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) : a.isDir ? -1 : 1));
}

export class DocsExec {
  readonly #cfg: DocsExecConfig;

  constructor(cfg: DocsExecConfig) {
    this.#cfg = cfg;
  }

  batchDir(batchId: string): string {
    if (typeof batchId !== 'string' || !BATCH_ID.test(batchId)) throw bad('batchId must be 1–80 letters, digits, _ or -');
    return join(this.#cfg.home, 'batches', batchId);
  }

  command(batchId: string): string[] {
    return [this.#cfg.node, this.#cfg.script, this.batchDir(batchId)];
  }

  async read(path: string, maxChars = 20_000): Promise<{ path: string; text: string; chars: number; truncated: boolean; format: string; images?: number }> {
    if (typeof path !== 'string' || !isAbsolute(path)) throw bad('path must be an absolute path');
    const tool = needsTool(path);
    const format = tool ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : formatOf(path);
    if (format === undefined) throw bad(`unsupported format: ${path}`);
    let text: string;
    let images = 0;
    try {
      if (tool) {
        const doc = await readDocument(path, { maxChars: Math.max(1, maxChars) + 1, images: 'never', env: this.#cfg.env, aoHome: this.#cfg.home, ...(this.#cfg.pluginsDir === undefined ? {} : { pluginsDir: this.#cfg.pluginsDir }) });
        const paged = doc.pages.some((p) => p.page !== null);
        text = doc.pages.map((p) => `${paged ? (p.label !== undefined ? `[工作表 ${p.label}]\n` : `[第 ${p.page} 页]\n`) : ''}${p.text}`).join('\n\n');
        images = doc.pages.filter((p) => p.text.trim().length === 0).length;
      } else text = extractText(path).text;
    } catch (error) {
      throw bad(error instanceof Error ? error.message : String(error));
    }
    const cut = truncate(text, Math.max(1, maxChars));
    return { path, text: cut.text, chars: text.length, truncated: cut.truncated, format, ...(images > 0 ? { images } : {}) };
  }

  prepare(req: PrepareRequest): { batchId: string; dir: string; total: number; command: string[]; keyPresent: boolean; acceptsSecretEnv: true } {
    const dir = this.batchDir(req.batchId);
    if (existsSync(join(dir, 'batch.json'))) throw new RpcError(RpcErrorCode.conflict, `batch ${req.batchId} already exists`);
    let files: BatchFile[];
    if (req.files !== undefined && req.files.length > 0) files = req.files.map((f) => (f.label === undefined ? { path: f.path } : { path: f.path, label: f.label }));
    else if (req.dir !== undefined) files = listDir(req.dir).filter((e) => e.supported).map((e) => ({ path: e.path }));
    else throw bad('give dir or files');
    if (files.length === 0) throw bad(`no supported files (.txt, .md, .docx, .pdf, images, .xlsx, .pptx) in ${req.dir ?? 'files'}`);
    const manifest: BatchManifest = {
      id: req.batchId,
      name: req.name,
      files: files.map((f) => ({ ...f, label: labelOf(f) })),
      instruction: req.instruction,
      schema: req.schema,
      model: {
        provider: req.model.provider,
        model: req.model.model,
        baseUrl: req.model.baseUrl,
        keyEnv: req.model.keyEnv,
        ...(req.model.api === undefined ? {} : { api: req.model.api }),
        ...(req.model.vision === undefined ? {} : { vision: req.model.vision }),
        ...(req.model.headers === undefined ? {} : { headers: req.model.headers }),
      },
      concurrency: req.concurrency ?? 4,
      maxInputChars: req.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS,
      createdAt: Date.now(),
    };
    if (req.retryBaseMs !== undefined) manifest.retryBaseMs = req.retryBaseMs;
    if (req.template !== undefined) manifest.template = req.template;
    const errors = manifestErrors(manifest);
    if (errors.length > 0) throw bad(errors.join('; '));
    mkdirSync(join(dir, 'items'), { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, 'batch.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const key = this.#cfg.env[manifest.model.keyEnv];
    // acceptsSecretEnv：这个 exec 会把 exec.submit 的 secretEnv 注入作业（旧版 exec 没有这个字段，hub 据此提示升级）
    return { batchId: req.batchId, dir, total: files.length, command: this.command(req.batchId), keyPresent: key !== undefined && key.length > 0, acceptsSecretEnv: true };
  }

  /** 续跑用：运行命令、批次用的 key 变量名与本机是否有这个 key（不读出值）。 */
  commandInfo(batchId: string): { command: string[]; keyEnv?: string; keyPresent?: boolean; acceptsSecretEnv: true } {
    const command = this.command(batchId);
    let keyEnv: string | undefined;
    try {
      keyEnv = readManifest(this.batchDir(batchId)).model.keyEnv;
    } catch {
      // 清单坏了：只给命令，由 ao-batch 自己报错
    }
    if (keyEnv === undefined) return { command, acceptsSecretEnv: true };
    const key = this.#cfg.env[keyEnv];
    return { command, keyEnv, keyPresent: key !== undefined && key.length > 0, acceptsSecretEnv: true };
  }

  items(batchId: string): Record<string, unknown> {
    const dir = this.batchDir(batchId);
    let m: BatchManifest;
    try {
      m = readManifest(dir);
    } catch (error) {
      throw bad(error instanceof Error ? error.message : String(error));
    }
    const items = m.files.map((f, index) => {
      const r = readItem(dir, index);
      const status = r === undefined ? 'pending' : r.ok ? 'ok' : 'failed';
      return { index, path: f.path, label: labelOf(f), status, ...(r === undefined ? {} : { result: r }) };
    });
    return {
      batchId,
      dir,
      name: m.name,
      instruction: m.instruction,
      schema: m.schema,
      model: { provider: m.model.provider, model: m.model.model, baseUrl: m.model.baseUrl, api: m.model.api ?? 'chat-completions', vision: m.model.vision === true },
      concurrency: m.concurrency,
      maxInputChars: m.maxInputChars,
      total: m.files.length,
      items,
    };
  }

  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    h.set('exec.docs.files.list', (p) => {
      const { dir } = (p ?? {}) as { dir: string };
      return { dir, entries: listDir(dir) };
    });
    h.set('exec.docs.files.read', (p) => {
      const { path, maxChars } = (p ?? {}) as { path: string; maxChars?: number };
      return this.read(path, maxChars);
    });
    h.set('exec.docs.batch.prepare', (p) => this.prepare(p as PrepareRequest));
    h.set('exec.docs.batch.items', (p) => this.items((p as { batchId: string }).batchId));
    h.set('exec.docs.batch.command', (p) => this.commandInfo((p as { batchId: string }).batchId));
    h.set('exec.docs.batch.reset', (p) => {
      const { batchId, which } = p as { batchId: string; which: string };
      if (which !== 'failed') throw bad('which must be "failed"');
      const dir = this.batchDir(batchId);
      if (!existsSync(join(dir, 'batch.json'))) throw bad(`unknown batch ${batchId}`);
      return { removed: resetFailed(dir) };
    });
    h.set('exec.docs.files.write', (p) => writeOutput((p ?? {}) as { project?: unknown; sub?: unknown; path?: unknown; content?: unknown; encoding?: unknown; replace?: unknown }));
    return h;
  }
}

/** 工作区的出口目录（W3）：只写这两个。 */
const OUTPUT_DIRS = ['输出', 'outputs'];
/** 能写的扩展名：文字与表格（ws_write 在 hub 侧只用前五种），以及产出的网页与代码文件（V3）。 */
const WRITE_EXT = new Set(ARTIFACT_FILE_EXTS);
/** 只能以字节（encoding: 'base64'）写的：引擎生成的 Office 文件（D43）。 */
const BINARY_EXT = new Set(ARTIFACT_BINARY_EXTS);

/**
 * 把文字写进 <project>/<输出|outputs>/<path>（W3：后台 agent 导出表格、生成文档；V3：产出的文件副本）。
 * encoding 为 'base64' 时 content 是字节的 base64（Office 文件，D43）。
 * 不覆盖已有文件（重名时加序号）；replace 为 true 时原子地替换这个文件（只用于产出更新自己写过的副本，路径由 hub 记录）。
 * 按真实路径核对，符号链接指向出口目录之外时拒绝。
 */
export function writeOutput(p: { project?: unknown; sub?: unknown; path?: unknown; content?: unknown; encoding?: unknown; replace?: unknown }): { path: string; bytes: number } {
  const { project, sub, path, content } = p;
  if (typeof project !== 'string' || !isAbsolute(project)) throw bad('project must be an absolute path');
  if (typeof sub !== 'string' || !OUTPUT_DIRS.includes(sub)) throw bad(`sub must be one of ${OUTPUT_DIRS.join(', ')}`);
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0')) throw bad('path is required');
  if (typeof content !== 'string') throw bad('content must be text');
  const binary = p.encoding === 'base64';
  if (p.encoding !== undefined && p.encoding !== 'utf8' && !binary) throw bad('encoding must be "utf8" or "base64"');
  const parts = path.split(/[\\/]+/).filter((x) => x !== '' && x !== '.');
  if (parts.length === 0 || parts.includes('..')) throw bad(`invalid path ${path}`);
  const last = parts[parts.length - 1]!;
  const extOf = last.lastIndexOf('.') > 0 ? last.slice(last.lastIndexOf('.') + 1).toLowerCase() : '';
  if (binary ? !BINARY_EXT.has(extOf) && !WRITE_EXT.has(extOf) : !WRITE_EXT.has(extOf)) throw bad(`only .${[...WRITE_EXT, ...(binary ? BINARY_EXT : [])].join(', .')} files can be written`);
  if (binary && !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) throw bad('content is not valid base64');
  const body: string | Buffer = binary ? Buffer.from(content, 'base64') : content;
  const size = binary ? (body as Buffer).length : Buffer.byteLength(content, 'utf8');
  if (!existsSync(project) || !statSync(project).isDirectory()) throw bad(`${project} is not a directory`);
  const realProject = realpathSync(project);
  const outDir = join(project, sub);
  mkdirSync(outDir, { recursive: true });
  const realOut = realpathSync(outDir);
  if (realOut !== join(realProject, sub)) throw bad(`${outDir} resolves outside the workspace folder`);
  const parent = join(outDir, ...parts.slice(0, -1));
  mkdirSync(parent, { recursive: true });
  const realParent = realpathSync(parent);
  if (realParent !== realOut && !realParent.startsWith(`${realOut}${sep}`)) throw bad(`${parent} resolves outside ${outDir}`);
  const file = parts[parts.length - 1]!;
  if (p.replace === true) {
    const target = join(parent, file);
    if (existsSync(target) && statSync(target).isDirectory()) throw bad(`${target} is a directory`);
    writeFileAtomic(target, body, { mode: 0o644 });
    return { path: target, bytes: size };
  }
  const dot = file.lastIndexOf('.');
  const stem = file.slice(0, dot);
  const ext = file.slice(dot);
  for (let i = 0; i < 1_000; i += 1) {
    const target = join(parent, i === 0 ? file : `${stem} (${i})${ext}`);
    try {
      // wx：已存在就失败（不覆盖，也不跟随已有的符号链接）
      writeFileSync(target, body, { flag: 'wx', mode: 0o644 });
      return { path: target, bytes: size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw bad(error instanceof Error ? error.message : String(error));
    }
  }
  throw bad(`too many files named ${file}`);
}
