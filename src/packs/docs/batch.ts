// 批次（framework.md §2）：一个批次是一个作业，文件是作业里的条目。
// 运行目录下 batch.json 是输入，items/<序号>.json 是每个条目的结果；已有结果的条目跳过，
// 所以重跑同一个批次就是续跑，删掉失败条目的结果文件后重跑就是“只重做失败的”。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import { writeFileAtomic } from '../../kernel/common/atomic-file.ts';
import { truncate, UnsupportedFormatError } from './extract.ts';
import { chatJson, describeKind, isModelApi, LlmError, parseJsonObject, type ChatMessage, type ContentPart, type ErrorKind, type ModelApi, type Usage } from '../../kernel/models/llm.ts';
import { PluginToolError } from './pytool.ts';
import { imageData, readDocument, type DocContent } from './reader.ts';
import { checkSchema, validate, type JsonSchema } from './schema.ts';
import { sourcedFields, sourcedSchema, sourcePrompt, splitSourced, type SourceRef } from './sources.ts';

export interface BatchModel {
  provider: string;
  model: string;
  baseUrl: string;
  /** key 所在的环境变量名；key 本身从不写进运行目录。 */
  keyEnv: string;
  /** 接口格式（厂商决定，D45），默认 chat-completions。 */
  api?: ModelApi;
  /** 模型能否看图；扫描页 / 图片资料只交给能看图的模型。 */
  vision?: boolean;
  /** 用户自定义厂商的额外请求头。 */
  headers?: Record<string, string>;
}

export interface BatchFile {
  path: string;
  label?: string;
}

export interface BatchManifest {
  id: string;
  name: string;
  files: BatchFile[];
  instruction: string;
  schema: JsonSchema;
  model: BatchModel;
  concurrency: number;
  maxInputChars: number;
  /** 429 / 5xx 的退避基数（毫秒），默认 1000。 */
  retryBaseMs?: number;
  template?: string;
  createdAt?: number;
}

export interface ItemResult {
  index: number;
  path: string;
  label: string;
  ok: boolean;
  output?: Record<string, unknown>;
  /** x-source 字段的来源（D45）：{ 字段: { file, path, page, quote, verified } }。 */
  sources?: Record<string, SourceRef>;
  /** 交给模型的页面图片数。 */
  images?: number;
  error?: string;
  errorKind?: ErrorKind;
  chars: number;
  truncated: boolean;
  ms: number;
  usage?: Usage;
}

export const DEFAULT_MAX_INPUT_CHARS = 30_000;
export const MAX_CONCURRENCY = 16;

export function labelOf(f: BatchFile): string {
  return f.label ?? basename(f.path, extname(f.path));
}

/** 校验清单；返回错误列表。 */
export function manifestErrors(m: unknown): string[] {
  if (typeof m !== 'object' || m === null) return ['batch.json must be an object'];
  const x = m as Partial<BatchManifest>;
  const errors: string[] = [];
  if (typeof x.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(x.id)) errors.push('id must be 1–80 letters, digits, _ or -');
  if (typeof x.name !== 'string' || x.name.length === 0) errors.push('name is required');
  if (!Array.isArray(x.files) || x.files.length === 0) errors.push('files must be a non-empty list');
  else x.files.forEach((f, i) => {
    if (typeof f?.path !== 'string' || !isAbsolute(f.path)) errors.push(`files[${i}].path must be an absolute path`);
  });
  if (typeof x.instruction !== 'string' || x.instruction.trim().length === 0) errors.push('instruction is required');
  errors.push(...checkSchema(x.schema).map((e) => `schema ${e}`));
  const md = x.model;
  if (md === undefined || typeof md !== 'object') errors.push('model is required');
  else {
    if (typeof md.model !== 'string' || md.model.length === 0) errors.push('model.model is required');
    if (typeof md.baseUrl !== 'string' || !/^https?:\/\//.test(md.baseUrl)) errors.push('model.baseUrl must be an http(s) URL');
    if (typeof md.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(md.keyEnv)) errors.push('model.keyEnv must be an environment variable name');
    if (md.api !== undefined && !isModelApi(md.api)) errors.push('model.api must be chat-completions, responses or anthropic-messages');
  }
  if (!Number.isInteger(x.concurrency) || (x.concurrency ?? 0) < 1 || (x.concurrency ?? 0) > MAX_CONCURRENCY) errors.push(`concurrency must be an integer in [1, ${MAX_CONCURRENCY}]`);
  if (!Number.isInteger(x.maxInputChars) || (x.maxInputChars ?? 0) < 100) errors.push('maxInputChars must be an integer >= 100');
  return errors;
}

export function readManifest(dir: string): BatchManifest {
  const file = join(dir, 'batch.json');
  if (!existsSync(file)) throw new Error(`${file} not found`);
  const m = JSON.parse(readFileSync(file, 'utf8')) as BatchManifest;
  const errors = manifestErrors(m);
  if (errors.length > 0) throw new Error(`invalid batch.json: ${errors.join('; ')}`);
  return m;
}

export function itemFile(dir: string, index: number): string {
  return join(dir, 'items', `${index}.json`);
}

/** 读已有的条目结果（半写或损坏的文件视为没有）。 */
export function readItem(dir: string, index: number): ItemResult | undefined {
  const file = itemFile(dir, index);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ItemResult;
  } catch {
    return undefined;
  }
}

export function writeItem(dir: string, item: ItemResult): void {
  mkdirSync(join(dir, 'items'), { recursive: true });
  writeFileAtomic(itemFile(dir, item.index), `${JSON.stringify(item, null, 2)}\n`, { mode: 0o600 });
}

/** 删掉失败条目的结果文件（不重做格式不支持的条目：结果不会变）。返回删掉的序号。 */
export function resetFailed(dir: string): number[] {
  const itemsDir = join(dir, 'items');
  if (!existsSync(itemsDir)) return [];
  const removed: number[] = [];
  for (const name of readdirSync(itemsDir)) {
    const m = /^(\d+)\.json$/.exec(name);
    if (m === null) continue;
    const index = Number(m[1]);
    const item = readItem(dir, index);
    if (item === undefined || (!item.ok && item.errorKind !== 'unsupported')) {
      rmSync(join(itemsDir, name), { force: true });
      removed.push(index);
    }
  }
  return removed.sort((a, b) => a - b);
}

export function systemPrompt(m: Pick<BatchManifest, 'instruction' | 'schema'>): string {
  const fields = sourcedFields(m.schema);
  return `${m.instruction.trim()}\n\n请只输出一个 JSON 对象（output a single JSON object），符合下面的 JSON Schema，不要输出其他文字：\n${JSON.stringify(sourcedSchema(m.schema))}${sourcePrompt(fields)}`;
}

export function userPrompt(label: string, text: string, truncated: boolean): string {
  return `文件：${label}\n\n${text}${truncated ? '\n\n（内容过长，已截断）' : ''}`;
}

/** 一次调用最多带的页面图片数（超过的页不交给模型，按截断处理）。 */
export const MAX_IMAGES_PER_ITEM = 30;
export const VISION_REQUIRED = '这份资料是扫描件/图片，需要能看图的模型（在 设置 › 模型 里选择支持图片的模型）';

/** 分页内容 → 用户消息：有页码的每页前加“[第 N 页]”，扫描页给出图片。总文字按 maxChars 截断。 */
export function userContent(label: string, doc: DocContent, maxChars: number): { content: string | ContentPart[]; chars: number; truncated: boolean; images: number } {
  const paged = doc.pages.some((p) => p.page !== null);
  const parts: ContentPart[] = [];
  let text = `文件：${label}\n\n`;
  let used = 0;
  let chars = 0;
  let truncated = doc.truncated;
  let images = 0;
  const flush = (): void => {
    if (text.length > 0) parts.push({ type: 'text', text });
    text = '';
  };
  for (const p of doc.pages) {
    chars += p.text.length;
    const head = paged ? (p.label !== undefined ? `[工作表 ${p.label}]\n` : `[第 ${p.page} 页]\n`) : '';
    if (used >= maxChars) {
      truncated = true;
      continue;
    }
    const cut = truncate(p.text, maxChars - used);
    if (cut.truncated) truncated = true;
    used += cut.text.length;
    text += `${head}${cut.text}${cut.text.length > 0 ? '\n\n' : ''}`;
    const img = p.image === undefined ? undefined : images < MAX_IMAGES_PER_ITEM ? imageData(p) : undefined;
    if (p.image !== undefined && img === undefined) truncated = true;
    if (img !== undefined) {
      text += `（第 ${p.page ?? 1} 页是图片，见下图）\n`;
      flush();
      parts.push({ type: 'image', ...img });
      images += 1;
      text = '\n';
    }
  }
  if (truncated) text += '\n（内容过长，已截断）';
  flush();
  const content = images === 0 ? parts.map((x) => (x.type === 'text' ? x.text : '')).join('').trimEnd() : parts;
  return { content, chars, truncated, images };
}

// ---------------------------------------------------------------------------
// 运行

export interface RunHooks {
  env: NodeJS.ProcessEnv;
  /** 插件根目录（core-docs 读 PDF / 图片 / Excel / PPT 用）。 */
  pluginsDir?: string;
  /** daemon 的 home（uv 缓存 <home>/cache/uv）。 */
  aoHome?: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** 人读的日志行（阶段, 内容）。 */
  say(stage: string, msg: string): void;
  /** ao.log.v1 事件。 */
  emit(type: string, level: 'info' | 'warn' | 'error', msg: string | undefined, data?: Record<string, unknown>): void;
}

export interface RunOutcome {
  exitCode: 0 | 1 | 2;
  total: number;
  ok: number;
  failed: number;
  pending: number;
  ran: number;
  skipped: number;
  fatal?: string;
  summary: string;
  failedKinds: Partial<Record<ErrorKind, number>>;
}

/** 处理一个条目：提取 → 调模型 → 校验（不符合时带上错误重试一次）。auth 错误向上抛（整批停止）。 */
export async function processItem(m: BatchManifest, index: number, apiKey: string, hooks: Pick<RunHooks, 'fetchImpl' | 'sleep' | 'pluginsDir' | 'aoHome'> & { env?: NodeJS.ProcessEnv }): Promise<ItemResult> {
  const f = m.files[index]!;
  const label = labelOf(f);
  const t0 = Date.now();
  const base: ItemResult = { index, path: f.path, label, ok: false, chars: 0, truncated: false, ms: 0 };
  const fail = (kind: ErrorKind, error: string): ItemResult => ({ ...base, ok: false, error, errorKind: kind, ms: Date.now() - t0 });
  let doc: DocContent;
  try {
    doc = await readDocument(f.path, { maxChars: m.maxInputChars + 10_000, ...(hooks.pluginsDir === undefined ? {} : { pluginsDir: hooks.pluginsDir }), ...(hooks.aoHome === undefined ? {} : { aoHome: hooks.aoHome }), ...(hooks.env === undefined ? {} : { env: hooks.env }) });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail('missing', `file not found: ${f.path}`);
    if (error instanceof PluginToolError && /does not exist/.test(msg)) return fail('missing', `file not found: ${f.path}`);
    return fail('unsupported', error instanceof UnsupportedFormatError ? msg : `cannot read: ${msg}`);
  }
  const hasImages = doc.pages.some((p) => p.image !== undefined);
  const textChars = doc.pages.reduce((n, p) => n + p.text.trim().length, 0);
  if (textChars === 0 && !hasImages) return fail('unsupported', 'no text could be extracted');
  // 扫描页 / 图片：模型看不了图就不发（只发文字会让模型凭空编造）
  if (hasImages && m.model.vision !== true) return { ...fail('vision', VISION_REQUIRED), chars: textChars };
  const u = userContent(label, doc, m.maxInputChars);
  base.chars = u.chars;
  base.truncated = u.truncated;
  if (u.images > 0) base.images = u.images;
  const fields = sourcedFields(m.schema);
  const schema = sourcedSchema(m.schema);
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt(m) },
    { role: 'user', content: u.content },
  ];
  const usage: Usage = {};
  const addUsage = (u: Usage | undefined): void => {
    if (u === undefined) return;
    for (const k of ['promptTokens', 'completionTokens', 'totalTokens'] as const) if (u[k] !== undefined) usage[k] = (usage[k] ?? 0) + u[k];
  };
  let lastErrors: string[] = [];
  for (let round = 0; round < 2; round += 1) {
    let content: string;
    try {
      const req: Parameters<typeof chatJson>[0] = { baseUrl: m.model.baseUrl, model: m.model.model, apiKey, messages, retryBaseMs: m.retryBaseMs ?? 1_000, jsonSchema: schema };
      if (m.model.api !== undefined) req.api = m.model.api;
      if (m.model.headers !== undefined) req.headers = m.model.headers;
      if (hooks.fetchImpl !== undefined) req.fetchImpl = hooks.fetchImpl;
      if (hooks.sleep !== undefined) req.sleep = hooks.sleep;
      const r = await chatJson(req);
      content = r.content;
      addUsage(r.usage);
    } catch (error) {
      if (error instanceof LlmError) {
        if (error.kind === 'auth') throw error;
        return { ...fail(error.kind, error.message), ...(Object.keys(usage).length > 0 ? { usage } : {}) };
      }
      return fail('network', error instanceof Error ? error.message : String(error));
    }
    const parsed = parseJsonObject(content);
    lastErrors = parsed.value === undefined ? [parsed.error ?? 'invalid output'] : validate(schema, parsed.value);
    if (lastErrors.length === 0 && parsed.value !== undefined) {
      const split = fields.length === 0 ? { output: parsed.value, sources: {} } : splitSourced(parsed.value, fields, doc.pages, basename(f.path), f.path);
      const out: ItemResult = { ...base, ok: true, output: split.output, ms: Date.now() - t0 };
      if (Object.keys(split.sources).length > 0) out.sources = split.sources;
      if (Object.keys(usage).length > 0) out.usage = usage;
      return out;
    }
    messages.push({ role: 'assistant', content });
    messages.push({ role: 'user', content: `上次的输出不符合要求：\n${lastErrors.slice(0, 10).map((e) => `- ${e}`).join('\n')}\n请重新输出一个完整、符合 schema 的 JSON 对象。` });
  }
  const r = fail('format', `output does not match the schema: ${lastErrors.slice(0, 5).join('; ')}`);
  if (Object.keys(usage).length > 0) r.usage = usage;
  return r;
}

/** 跑一个批次：跳过已有结果的条目，按并发数处理其余条目。 */
export async function runBatch(dir: string, hooks: RunHooks): Promise<RunOutcome> {
  const m = readManifest(dir);
  const total = m.files.length;
  const apiKey = hooks.env[m.model.keyEnv];
  const counts = (): { ok: number; failed: number; failedKinds: Partial<Record<ErrorKind, number>> } => {
    let ok = 0;
    let failed = 0;
    const failedKinds: Partial<Record<ErrorKind, number>> = {};
    for (let i = 0; i < total; i += 1) {
      const it = readItem(dir, i);
      if (it === undefined) continue;
      if (it.ok) ok += 1;
      else {
        failed += 1;
        if (it.errorKind !== undefined) failedKinds[it.errorKind] = (failedKinds[it.errorKind] ?? 0) + 1;
      }
    }
    return { ok, failed, failedKinds };
  };
  const todo: number[] = [];
  for (let i = 0; i < total; i += 1) if (readItem(dir, i) === undefined) todo.push(i);
  const skipped = total - todo.length;
  hooks.say('batch', `${m.name}: ${total} files, ${skipped} already done, ${todo.length} to run | model=${m.model.provider}/${m.model.model} concurrency=${m.concurrency}`);
  if (apiKey === undefined || apiKey.length === 0) {
    const fatal = `API key missing: environment variable ${m.model.keyEnv} is not set. The hub hands the model key to this job when the batch is started or resumed (docs.batch.create / docs.batch.resume); a job restarted any other way has none — resume the batch, or set the key on the model page (docs.models.set)`;
    return finish(total, 0, skipped, { ...counts(), fatal, exitCode: 1 }, hooks);
  }
  let done = skipped;
  let ran = 0;
  let fatal: string | undefined;
  hooks.emit('progress', 'info', undefined, { done, total });
  const queue = [...todo];
  const worker = async (): Promise<void> => {
    for (;;) {
      if (fatal !== undefined) return;
      const index = queue.shift();
      if (index === undefined) return;
      let item: ItemResult;
      try {
        item = await processItem(m, index, apiKey, hooks);
      } catch (error) {
        if (error instanceof LlmError && error.kind === 'auth') {
          // key 无效：整批停止，不写这个条目（换好 key 后续跑会重做它）
          fatal ??= `${describeKind('auth')}（HTTP ${error.status ?? '?'}），批次已停止：${error.message}`;
          return;
        }
        item = { index, path: m.files[index]!.path, label: labelOf(m.files[index]!), ok: false, error: error instanceof Error ? error.message : String(error), errorKind: 'model', chars: 0, truncated: false, ms: 0 };
      }
      writeItem(dir, item);
      ran += 1;
      done += 1;
      if (item.ok) hooks.say('item', `${done}/${total} ${item.label} ok (${fmtMs(item.ms)})`);
      else {
        hooks.say('item', `${done}/${total} ${item.label} FAILED ${item.errorKind ?? ''}: ${item.error ?? ''}`);
        hooks.emit('log', item.errorKind === 'unsupported' ? 'warn' : 'error', `${item.label}: ${describeKind(item.errorKind ?? 'model')} — ${(item.error ?? '').slice(0, 300)}`, { index, errorKind: item.errorKind });
      }
      hooks.emit('progress', 'info', undefined, { done, total });
    }
  };
  await Promise.all(Array.from({ length: Math.min(m.concurrency, Math.max(1, todo.length)) }, () => worker()));
  const c = counts();
  return finish(total, ran, skipped, { ...c, exitCode: fatal !== undefined ? 1 : c.failed > 0 ? 2 : c.ok === total ? 0 : 2, ...(fatal === undefined ? {} : { fatal }) }, hooks);
}

function finish(
  total: number,
  ran: number,
  skipped: number,
  c: { ok: number; failed: number; failedKinds: Partial<Record<ErrorKind, number>>; exitCode: 0 | 1 | 2; fatal?: string },
  hooks: RunHooks,
): RunOutcome {
  const pending = total - c.ok - c.failed;
  const kinds = Object.entries(c.failedKinds).map(([k, n]) => `${describeKind(k as ErrorKind)} ${n}`).join('，');
  let summary = c.failed === 0 && pending === 0 ? `${c.ok}/${total} ok` : `${c.ok}/${total} ok, ${c.failed} failed${kinds.length > 0 ? ` (${kinds})` : ''}${pending > 0 ? `, ${pending} not run` : ''}`;
  if (c.fatal !== undefined) summary = `${summary}; ${c.fatal}`;
  if (c.fatal !== undefined) hooks.emit('log', 'error', c.fatal, { errorKind: 'auth' });
  hooks.emit('metric', 'info', undefined, { ok: c.ok, failed: c.failed, total });
  hooks.emit('result', c.exitCode === 0 ? 'info' : 'error', summary, { status: c.exitCode === 0 ? 'succeeded' : 'failed', summary, ok: c.ok, failed: c.failed, total, ...(c.fatal === undefined ? {} : { fatal: c.fatal }) });
  const out: RunOutcome = { exitCode: c.exitCode, total, ok: c.ok, failed: c.failed, pending, ran, skipped, summary, failedKinds: c.failedKinds };
  if (c.fatal !== undefined) out.fatal = c.fatal;
  return out;
}

export function fmtMs(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const s = Math.round(ms / 1_000);
  if (s < 60) return `${s}s`;
  const mnt = Math.floor(s / 60);
  if (mnt < 60) return `${mnt}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(mnt / 60)}h${String(mnt % 60).padStart(2, '0')}m`;
}
