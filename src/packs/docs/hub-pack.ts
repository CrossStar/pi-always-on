// docs 包在 hub 上的部分（framework.md §1–§5）：批次与审阅状态存在 hub，文件与结果留在 exec 的批次目录里。
// 一个批次是一个 ao-batch 作业；续跑 = 对同一批次目录再提交一个作业（已有结果的条目跳过）。
// 模型设置（docs.models.*）把 key 写进 <home>/secrets.env，非机密的选择写进 config.json 的 docs.model。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import { writeFileAtomic } from '../../kernel/common/atomic-file.ts';
import { newId } from '../../kernel/common/ids.ts';
import type { AgentNotice, CallerInfo, EventLine, GrantMapping, HubPack, PackContext, PackHandler, ResultTable, WatchItem } from '../../kernel/hub/interfaces.ts';
import { grantSummary } from '../../kernel/hub/workspace.ts';
import { RpcError, RpcErrorCode } from '../../kernel/rpc/peer.ts';
import { chatJson, describeKind, keyEnvFor, LlmError, PROVIDERS, type ErrorKind } from './llm.ts';
import { checkSchema, type JsonSchema } from './schema.ts';
import type { BatchModel, ItemResult } from './batch.ts';

export interface DocsHubConfig {
  /** daemon 的 home：config.json 与 secrets.env 所在目录。 */
  home: string;
  /** daemon 的环境变量（新 key 写进这里，之后提交的作业继承它）。 */
  env: NodeJS.ProcessEnv;
  /** 写一条凭据到 secrets.env（原子、600）。 */
  saveSecret(key: string, value: string): void;
  fetchImpl?: typeof fetch;
}

export type ReviewStatus = 'pending' | 'accepted' | 'edited' | 'rejected';
const REVIEW_STATUSES: readonly ReviewStatus[] = ['pending', 'accepted', 'edited', 'rejected'];

export interface DocsBatch {
  id: string;
  exec: string;
  name: string;
  template?: string;
  owner: string;
  user: string;
  createdAt: number;
  jobIds: string[];
  dir: string;
  total: number;
}

export interface ReviewState {
  status: ReviewStatus;
  edits?: Record<string, unknown>;
  updatedAt: number;
}

interface ModelChoice {
  provider: string;
  model: string;
  baseUrl: string;
}

interface ExecItem {
  index: number;
  path: string;
  label: string;
  status: 'pending' | 'ok' | 'failed';
  result?: ItemResult;
}

interface ExecItems {
  batchId: string;
  dir: string;
  name: string;
  instruction: string;
  schema: JsonSchema;
  model: ModelChoice;
  total: number;
  items: ExecItem[];
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS docs_batches(id TEXT PRIMARY KEY, exec TEXT NOT NULL, name TEXT NOT NULL, template TEXT,
  owner TEXT NOT NULL, user TEXT NOT NULL, created_at INTEGER NOT NULL, job_ids TEXT NOT NULL DEFAULT '[]',
  dir TEXT NOT NULL, total INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS docs_reviews(batch TEXT NOT NULL, item INTEGER NOT NULL, status TEXT NOT NULL, edits TEXT,
  updated_at INTEGER NOT NULL, PRIMARY KEY(batch, item));
`;

const ACTIVE_STATES = new Set(['admitting', 'running', 'exiting']);

/** docs 包的 hub 事件（时间线、离开摘要、对话卡片用）。 */
export const DocsEvents = {
  batchStarted: 'docs.batch.started',
  batchFinished: 'docs.batch.finished',
} as const;

/** 依据授权自动重做失败项的上限：一个批次最多提交这么多个作业（首个 + 重做）。 */
const MAX_AUTO_JOBS = 3;

type Row = Record<string, string | number | null>;

function toBatch(r: Row): DocsBatch {
  const b: DocsBatch = {
    id: String(r['id']),
    exec: String(r['exec']),
    name: String(r['name']),
    owner: String(r['owner']),
    user: String(r['user']),
    createdAt: Number(r['created_at']),
    jobIds: JSON.parse(String(r['job_ids'] ?? '[]')) as string[],
    dir: String(r['dir']),
    total: Number(r['total']),
  };
  if (typeof r['template'] === 'string') b.template = r['template'];
  return b;
}

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

/** 给 agent 看的输出：长文字字段截断。 */
function clipValues(o: Record<string, unknown>, max: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[k] = typeof v === 'string' && v.length > max ? `${v.slice(0, max)}…（共 ${v.length} 字）` : v;
  return out;
}

export class DocsHubPack implements HubPack {
  readonly name = 'docs';
  /** docs 包增加的授权类别（docs.redo 由内核定义）。 */
  readonly grantActions = [{ id: 'docs.batch', label: '无人值守时开始或续跑批量处理' }] as const;
  readonly #cfg: DocsHubConfig;
  #db: DatabaseSync | undefined;

  constructor(cfg: DocsHubConfig) {
    this.#cfg = cfg;
  }

  init(ctx: PackContext): void {
    this.#db = ctx.store.db;
    this.#db.exec(MIGRATION);
  }

  get db(): DatabaseSync {
    if (this.#db === undefined) throw new Error('docs pack not initialised');
    return this.#db;
  }

  // -------------------------------------------------------------------------
  // 存储

  batch(idIn: string): DocsBatch {
    const r = this.db.prepare('SELECT * FROM docs_batches WHERE id = ?').get(idIn) as Row | undefined;
    if (r !== undefined) return toBatch(r);
    // 允许用名字或 ID 后缀
    const all = this.batches().filter((b) => b.name === idIn || b.id.endsWith(idIn));
    if (all.length === 1) return all[0]!;
    throw bad(all.length > 1 ? `batch ${idIn} is ambiguous` : `unknown batch ${idIn}`);
  }

  batches(): DocsBatch[] {
    return (this.db.prepare('SELECT * FROM docs_batches ORDER BY created_at DESC').all() as Row[]).map(toBatch);
  }

  batchByJob(jobId: string): DocsBatch | undefined {
    const rows = this.db.prepare('SELECT * FROM docs_batches WHERE job_ids LIKE ?').all(`%${JSON.stringify(jobId)}%`) as Row[];
    return rows.map(toBatch).find((b) => b.jobIds.includes(jobId));
  }

  #addJob(id: string, jobId: string): void {
    const b = this.batch(id);
    this.db.prepare('UPDATE docs_batches SET job_ids = ? WHERE id = ?').run(JSON.stringify([...b.jobIds, jobId]), id);
  }

  reviews(batch: string): Map<number, ReviewState> {
    const out = new Map<number, ReviewState>();
    for (const r of this.db.prepare('SELECT * FROM docs_reviews WHERE batch = ?').all(batch) as Row[]) {
      const s: ReviewState = { status: String(r['status']) as ReviewStatus, updatedAt: Number(r['updated_at']) };
      if (typeof r['edits'] === 'string') s.edits = JSON.parse(r['edits']) as Record<string, unknown>;
      out.set(Number(r['item']), s);
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // 模型设置

  #readConfig(): Record<string, unknown> {
    const file = join(this.#cfg.home, 'config.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  }

  configuredModel(): ModelChoice | undefined {
    const docs = this.#readConfig()['docs'] as { model?: Partial<ModelChoice> } | undefined;
    const m = docs?.model;
    if (m === undefined || typeof m.provider !== 'string' || typeof m.model !== 'string' || typeof m.baseUrl !== 'string') return undefined;
    return { provider: m.provider, model: m.model, baseUrl: m.baseUrl };
  }

  /** 参数里的选择优先，其次 config.json 的 docs.model，再其次内置厂商的默认值。 */
  resolveModel(p: { provider?: string; model?: string; baseUrl?: string } | undefined): ModelChoice {
    const cfg = this.configuredModel();
    const provider = p?.provider ?? cfg?.provider;
    if (provider === undefined) throw bad('no model configured; choose one with docs.models.set');
    const preset = PROVIDERS.find((x) => x.id === provider);
    const same = cfg?.provider === provider ? cfg : undefined;
    const model = p?.model ?? same?.model ?? (preset?.model || undefined);
    const baseUrl = p?.baseUrl ?? same?.baseUrl ?? (preset?.baseUrl || undefined);
    if (model === undefined || model.length === 0) throw bad(`provider ${provider} needs a model name`);
    if (baseUrl === undefined || !/^https?:\/\//.test(baseUrl)) throw bad(`provider ${provider} needs an http(s) baseUrl`);
    return { provider, model, baseUrl };
  }

  modelInfo(): Record<string, unknown> {
    const m = this.configuredModel();
    if (m === undefined) return { configured: false, keyPresent: false };
    const keyEnv = keyEnvFor(m.provider);
    const key = this.#cfg.env[keyEnv];
    const present = key !== undefined && key.length > 0;
    return { configured: true, ...m, keyEnv, keyPresent: present, ...(present ? { keyHint: `…${key.slice(-4)}` } : {}) };
  }

  setModel(p: { provider?: unknown; model?: unknown; baseUrl?: unknown; apiKey?: unknown }): Record<string, unknown> {
    if (typeof p.provider !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(p.provider)) throw bad('provider must be one of deepseek, qwen, kimi, zhipu, custom (or a short name)');
    const choice = this.resolveModel({
      provider: p.provider,
      ...(typeof p.model === 'string' && p.model.length > 0 ? { model: p.model } : {}),
      ...(typeof p.baseUrl === 'string' && p.baseUrl.length > 0 ? { baseUrl: p.baseUrl } : {}),
    });
    if (p.apiKey !== undefined) {
      if (typeof p.apiKey !== 'string' || p.apiKey.trim().length < 8 || /\s/.test(p.apiKey.trim())) throw bad('apiKey looks invalid (expected a single token)');
      const keyEnv = keyEnvFor(choice.provider);
      this.#cfg.saveSecret(keyEnv, p.apiKey.trim());
      this.#cfg.env[keyEnv] = p.apiKey.trim();
    }
    const raw = this.#readConfig();
    const docs = (typeof raw['docs'] === 'object' && raw['docs'] !== null ? raw['docs'] : {}) as Record<string, unknown>;
    raw['docs'] = { ...docs, model: choice };
    writeFileAtomic(join(this.#cfg.home, 'config.json'), `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
    return this.modelInfo();
  }

  async testModel(p: { provider?: string; model?: string; baseUrl?: string; apiKey?: string }): Promise<Record<string, unknown>> {
    const choice = this.resolveModel(p);
    const apiKey = p.apiKey ?? this.#cfg.env[keyEnvFor(choice.provider)];
    if (apiKey === undefined || apiKey.length === 0) return { ok: false, ...choice, latencyMs: 0, errorKind: 'auth', error: `no API key for ${choice.provider}` };
    const t0 = Date.now();
    try {
      const req: Parameters<typeof chatJson>[0] = {
        baseUrl: choice.baseUrl,
        model: choice.model,
        apiKey,
        tries: 1,
        timeoutMs: 20_000,
        maxTokens: 16,
        messages: [{ role: 'user', content: 'Reply with the JSON object {"ok": true} and nothing else.' }],
      };
      if (this.#cfg.fetchImpl !== undefined) req.fetchImpl = this.#cfg.fetchImpl;
      await chatJson(req);
      return { ok: true, ...choice, latencyMs: Date.now() - t0 };
    } catch (error) {
      const kind: ErrorKind = error instanceof LlmError ? error.kind : 'network';
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, ...choice, latencyMs: Date.now() - t0, errorKind: kind, error: `${describeKind(kind)}: ${msg.split(apiKey).join('***')}` };
    }
  }

  // -------------------------------------------------------------------------
  // 批次

  async createBatch(p: Record<string, unknown>, caller: CallerInfo, ctx: PackContext): Promise<Record<string, unknown>> {
    const exec = typeof p['exec'] === 'string' ? p['exec'] : 'local';
    const name = p['name'];
    if (typeof name !== 'string' || name.trim().length === 0) throw bad('name is required');
    if (typeof p['instruction'] !== 'string' || p['instruction'].trim().length === 0) throw bad('instruction is required');
    const schemaErrors = checkSchema(p['schema']);
    if (schemaErrors.length > 0) throw bad(`schema: ${schemaErrors.join('; ')}`);
    if (p['dir'] === undefined && p['files'] === undefined) throw bad('give dir or files');
    const choice = this.resolveModel(p['model'] as { provider?: string; model?: string; baseUrl?: string } | undefined);
    const model: BatchModel = { ...choice, keyEnv: keyEnvFor(choice.provider) };
    const id = newId('b');
    const req: Record<string, unknown> = { batchId: id, name: name.trim(), instruction: p['instruction'], schema: p['schema'], model };
    for (const k of ['dir', 'files', 'concurrency', 'maxInputChars', 'retryBaseMs', 'template'] as const) if (p[k] !== undefined) req[k] = p[k];
    const prep = await ctx.call<{ dir: string; total: number; command: string[]; keyPresent: boolean }>(exec, 'exec.docs.batch.prepare', req);
    if (!prep.keyPresent) throw bad(`no API key for ${choice.provider} on exec ${exec} (${model.keyEnv}); set it with docs.models.set`);
    this.db
      .prepare('INSERT INTO docs_batches(id, exec, name, template, owner, user, created_at, job_ids, dir, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, exec, name.trim(), typeof p['template'] === 'string' ? p['template'] : null, caller.owner, caller.user, Date.now(), '[]', prep.dir, prep.total);
    const job = await this.#submit(this.batch(id), prep.command, ctx);
    ctx.emit({
      type: DocsEvents.batchStarted,
      severity: 'info',
      dedupeKey: `docs:batch:${id}:started`,
      subject: { job: job.id },
      payload: { batch: id, name: name.trim(), total: prep.total },
      owner: caller.owner,
      user: caller.user,
    });
    return { ...this.batch(id), jobId: job.id };
  }

  async #submit(b: DocsBatch, command: string[], ctx: PackContext): Promise<{ id: string }> {
    const job = await ctx.call<{ id: string }>(b.exec, 'exec.submit', {
      name: b.name,
      category: 'analysis',
      spec: { command, cwd: b.dir, launcher: 'local' },
      owner: b.owner,
      user: b.user,
    });
    ctx.store.indexJob(job.id, b.exec);
    this.#addJob(b.id, job.id);
    return job;
  }

  async #latestJob(b: DocsBatch, ctx: PackContext): Promise<Record<string, unknown> | undefined> {
    const last = b.jobIds[b.jobIds.length - 1];
    if (last === undefined) return undefined;
    try {
      const d = await ctx.call<{ job: Record<string, unknown> }>(b.exec, 'exec.job', { id: last });
      const j = d.job;
      const out: Record<string, unknown> = { id: last, state: j['state'] };
      for (const k of ['startedAt', 'endedAt', 'exitCode', 'summary', 'progress'] as const) if (j[k] !== undefined && j[k] !== null) out[k] = j[k];
      return out;
    } catch {
      return { id: last, state: 'unknown' };
    }
  }

  async getBatch(idIn: string, ctx: PackContext): Promise<Record<string, unknown>> {
    const b = this.batch(idIn);
    const data = await ctx.call<ExecItems>(b.exec, 'exec.docs.batch.items', { batchId: b.id });
    const reviews = this.reviews(b.id);
    const counts = { total: data.total, ok: 0, failed: 0, pending: 0, review: { pending: 0, accepted: 0, edited: 0, rejected: 0 } as Record<ReviewStatus, number> };
    const items = data.items.map((it) => {
      counts[it.status] += 1;
      const review = reviews.get(it.index);
      if (it.status === 'ok') counts.review[review?.status ?? 'pending'] += 1;
      const out: Record<string, unknown> = { ...it };
      if (review !== undefined) out['review'] = review;
      // 导出与审阅表用改后的值，原值保留在 result.output
      if (it.result?.output !== undefined) out['effective'] = { ...it.result.output, ...(review?.edits ?? {}) };
      return out;
    });
    const job = await this.#latestJob(b, ctx);
    return {
      ...b,
      instruction: data.instruction,
      schema: data.schema,
      model: data.model,
      job: job ?? null,
      counts,
      items,
    };
  }

  async resumeBatch(idIn: string, onlyFailed: boolean, ctx: PackContext): Promise<Record<string, unknown>> {
    const b = this.batch(idIn);
    const job = await this.#latestJob(b, ctx);
    if (job !== undefined && ACTIVE_STATES.has(String(job['state']))) throw new RpcError(RpcErrorCode.conflict, `batch ${b.name} is still running (job ${String(job['id'])})`);
    let reset: number[] = [];
    if (onlyFailed) reset = (await ctx.call<{ removed: number[] }>(b.exec, 'exec.docs.batch.reset', { batchId: b.id, which: 'failed' })).removed;
    const { command } = await ctx.call<{ command: string[] }>(b.exec, 'exec.docs.batch.command', { batchId: b.id });
    const next = await this.#submit(b, command, ctx);
    return { id: b.id, jobId: next.id, reset };
  }

  setReview(p: { batch?: unknown; item?: unknown; status?: unknown; edits?: unknown }): Record<string, unknown> {
    const b = this.batch(String(p.batch ?? ''));
    const item = p.item;
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item >= b.total) throw bad(`item must be an index in [0, ${b.total - 1}]`);
    if (typeof p.status !== 'string' || !REVIEW_STATUSES.includes(p.status as ReviewStatus)) throw bad(`status must be one of ${REVIEW_STATUSES.join(', ')}`);
    if (p.edits !== undefined && (typeof p.edits !== 'object' || p.edits === null || Array.isArray(p.edits))) throw bad('edits must be an object of field → value');
    const now = Date.now();
    const edits = p.edits === undefined ? null : JSON.stringify(p.edits);
    this.db
      .prepare('INSERT INTO docs_reviews(batch, item, status, edits, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(batch, item) DO UPDATE SET status = excluded.status, edits = excluded.edits, updated_at = excluded.updated_at')
      .run(b.id, item, p.status, edits, now);
    const out: Record<string, unknown> = { batch: b.id, item, status: p.status, updatedAt: now };
    if (p.edits !== undefined) out['edits'] = p.edits;
    return out;
  }

  // -------------------------------------------------------------------------
  // 工作区 agent 的动作（W3）：直接做、审批通过或授权自动批准后由 hub 调用

  executeAction(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> | undefined {
    switch (action['type']) {
      case 'docs.batch.create': {
        const caller: CallerInfo = { sessionId: 'agent', owner: String(action['owner']), user: String(action['user']), cwd: undefined };
        return this.createBatch((action['params'] ?? {}) as Record<string, unknown>, caller, ctx);
      }
      case 'docs.batch.resume':
        return this.resumeBatch(String(action['batch']), action['onlyFailed'] === true, ctx);
      case 'docs.files.write':
        return ctx.call(String(action['exec']), 'exec.docs.files.write', { project: action['project'], sub: action['sub'], path: action['path'], content: action['content'], ...(action['encoding'] === 'base64' ? { encoding: 'base64' } : {}), ...(action['replace'] === true ? { replace: true } : {}) });
      default:
        return undefined;
    }
  }

  /** 电脑离线时可以排队的动作（T3）：开始 / 续跑批次、写文件。 */
  deferrable(action: Record<string, unknown>): { exec: string; title: string } | undefined {
    switch (action['type']) {
      case 'docs.batch.create': {
        const p = (action['params'] ?? {}) as Record<string, unknown>;
        return { exec: typeof p['exec'] === 'string' && p['exec'].length > 0 ? p['exec'] : 'local', title: `批次「${String(p['name'] ?? '')}」` };
      }
      case 'docs.batch.resume': {
        let b: DocsBatch;
        try {
          b = this.batch(String(action['batch']));
        } catch {
          return undefined;
        }
        return { exec: b.exec, title: action['onlyFailed'] === true ? `重做批次「${b.name}」失败的条目` : `续跑批次「${b.name}」` };
      }
      case 'docs.files.write':
        return { exec: String(action['exec']), title: `写入 ${String(action['sub'] ?? '')}/${String(action['path'] ?? '')}` };
      default:
        return undefined;
    }
  }

  /** 工作区动作 → 授权类别：开始 / 续跑批次用 docs.batch，只重做失败项用 docs.redo。 */
  grantFor(action: Record<string, unknown>): GrantMapping | undefined {
    if (action['type'] === 'docs.batch.create') return { action: 'docs.batch' };
    if (action['type'] === 'docs.batch.resume') return action['onlyFailed'] === true ? { action: 'docs.redo' } : { action: 'docs.batch' };
    return undefined;
  }

  // -------------------------------------------------------------------------
  // 批次结束时的通知（framework.md §5）

  async onEvent(event: AoEvent, ctx: PackContext): Promise<void> {
    if (event.type !== EventTypes.jobTerminal || event.origin === 'hub' || event.subject.job === undefined) return;
    const b = this.batchByJob(event.subject.job);
    if (b === undefined) return;
    let data: ExecItems | undefined;
    try {
      data = await ctx.call<ExecItems>(b.exec, 'exec.docs.batch.items', { batchId: b.id });
    } catch (error) {
      ctx.log(`[docs] cannot read items of ${b.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const state = String(event.payload['state'] ?? '');
    const m = batchMessage(b, state, data, typeof event.payload['summary'] === 'string' ? event.payload['summary'] : undefined);
    const items = data?.items ?? [];
    const failed = items.filter((i) => i.status === 'failed');
    const ok = items.filter((i) => i.status === 'ok').length;
    // 常设授权（W2）：批次正常结束但有失败项时，依据 retry.format（全部是格式错误）或 docs.redo 授权自动只重做失败项
    // （先决定重做再发结束事件：已经自动重做时，这次结束不叫醒工作区 agent，等重做结束再叫醒，V2）
    let redo: string | undefined;
    let redoJob: string | undefined;
    if (state === 'completed' && failed.length > 0 && b.jobIds.length < MAX_AUTO_JOBS && ctx.useGrant !== undefined) {
      const kinds = new Set(failed.map((i) => i.result?.errorKind ?? 'model'));
      const allFormat = kinds.size === 1 && kinds.has('format');
      const g = ctx.useGrant(
        { action: allFormat ? ['retry.format', 'docs.redo'] : ['docs.redo'], owner: b.owner, facts: { errorKind: kinds.size === 1 ? [...kinds][0] : 'mixed' } },
        { text: `重做「${b.name}」失败的 ${failed.length} 份`, subject: { job: event.subject.job } },
      );
      if (g !== undefined) {
        try {
          const r = await this.resumeBatch(b.id, true, ctx);
          redoJob = String(r['jobId']);
          redo = `已依据授权 ${g.id} 自动重做失败的 ${failed.length} 份（作业 ${redoJob}）。`;
        } catch (error) {
          redo = `依据授权 ${g.id} 自动重做失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }
    }
    const kinds: Record<string, number> = {};
    for (const i of failed) {
      const k = i.result?.errorKind ?? 'model';
      kinds[k] = (kinds[k] ?? 0) + 1;
    }
    const payload: Record<string, unknown> = { batch: b.id, name: b.name, state, title: m.title, ok, failed: failed.length, total: data?.total ?? b.total, kinds };
    if (redoJob !== undefined) payload['redoJob'] = redoJob;
    if (data === undefined) payload['unread'] = true;
    ctx.emit({
      type: DocsEvents.batchFinished,
      severity: 'info',
      dedupeKey: `docs:batch:${event.subject.job}:finished`,
      subject: { job: event.subject.job },
      payload,
      owner: b.owner,
      user: b.user,
    });
    ctx.notify({ ...m, body: redo === undefined ? m.body : `${redo}\n${m.body}`, dedupeKey: `docs:batch:${event.subject.job}`, owner: b.owner });
  }

  /**
   * 批次结束给工作区 agent 的系统消息（V2）；只有 agent 自己发起的批次才叫醒（由 hub 核对 ref）。
   * 已依据授权自动重做失败项时这次不叫醒（null），等重做结束。
   */
  agentNotice(event: AoEvent): AgentNotice | null | undefined {
    if (event.type !== DocsEvents.batchFinished) return undefined;
    const p = event.payload;
    if (typeof p['redoJob'] === 'string') return null;
    const batch = String(p['batch']);
    const name = String(p['name'] ?? batch);
    const state = String(p['state'] ?? '');
    const ok = Number(p['ok'] ?? 0);
    const failed = Number(p['failed'] ?? 0);
    const total = Number(p['total'] ?? 0);
    const kinds = (p['kinds'] ?? {}) as Record<string, number>;
    const why = Object.entries(kinds)
      .map(([k, n]) => `${describeKind(k as ErrorKind)} ${n} 份`)
      .join('，');
    const pending = total - ok - failed;
    let head: string;
    if (state === 'killed') head = `批量处理「${name}」已停止：${ok}/${total} 份完成`;
    else if (pending > 0) head = `批量处理「${name}」中止：${ok}/${total} 份完成（${String(p['title'] ?? state)}）`;
    else head = `批量处理「${name}」完成：${ok}/${total} 份成功`;
    if (failed > 0) head += `，${failed} 份失败（${why}）`;
    const next =
      p['unread'] === true
        ? '结果暂时读不到，稍后用 ws_batch get 再试。'
        : `用 ws_batch（op=get，batch=${batch}）读每份的结果，再按用户原来的要求继续（例如用 write / ws_write 写成绩表）。${failed > 0 ? '失败的可以告诉用户，或在用户要求 / 有授权时用 ws_batch redo 重做。' : ''}`;
    return { ref: batch, kind: 'batch', text: `[系统] ${head}；批次 ${batch}。${next}` };
  }

  /** 工作区 agent 读批次结果（V2）：只限本任务的批次；每份给出状态、生效的输出（含审阅修改）或错误，总长度有上限。 */
  workspaceRead(task: string, kind: string, id: string, opts: { maxChars?: number }, ctx: PackContext): Promise<Record<string, unknown>> | undefined {
    if (kind !== 'batch') return undefined;
    return (async () => {
      const b = this.batch(id);
      if (b.owner !== task) throw bad(`batch ${id} does not belong to this workspace`);
      const d = await this.getBatch(b.id, ctx);
      const max = opts.maxChars ?? 24_000;
      const items = (d['items'] ?? []) as (ExecItem & { effective?: Record<string, unknown>; review?: ReviewState })[];
      const out: Record<string, unknown>[] = [];
      let used = 0;
      let omitted = 0;
      for (const it of items) {
        const row: Record<string, unknown> = { index: it.index, file: it.label, path: it.path, status: it.status };
        if (it.effective !== undefined) row['output'] = clipValues(it.effective, 1_500);
        if (it.status === 'failed') {
          row['error'] = String(it.result?.error ?? '').slice(0, 300);
          row['errorKind'] = it.result?.errorKind ?? 'model';
        }
        if (it.review !== undefined) row['review'] = it.review.status;
        const size = JSON.stringify(row).length;
        if (used + size > max) {
          omitted++;
          continue;
        }
        used += size;
        out.push(row);
      }
      const fields = Object.keys(((d['schema'] ?? {}) as { properties?: Record<string, unknown> }).properties ?? {});
      const r: Record<string, unknown> = { id: b.id, name: b.name, dir: b.dir, counts: d['counts'], job: d['job'], fields, items: out };
      if (omitted > 0) r['omitted'] = omitted;
      return r;
    })();
  }

  /** 批次的结果表（V3）：第一列为文件，其余列来自输出 schema（x-column 或 title 作列名，number/integer 为数字列），行为成功的条目（含审阅修改）。 */
  resultTable(task: string, kind: string, ref: string, ctx: PackContext): Promise<ResultTable | undefined> | undefined {
    if (kind !== 'batch') return undefined;
    return (async () => {
      const b = this.batch(ref);
      if (b.owner !== task) return undefined;
      const d = await this.getBatch(b.id, ctx);
      const props = (((d['schema'] ?? {}) as { properties?: Record<string, Record<string, unknown>> }).properties ?? {}) as Record<string, Record<string, unknown>>;
      const keys = Object.keys(props);
      const fileKey = ['file', '_file', '__file'].find((k) => !keys.includes(k))!;
      const columns: ResultTable['columns'] = [{ key: fileKey, label: '文件', kind: 'text' }];
      for (const k of keys) {
        const p = props[k] ?? {};
        const label = typeof p['x-column'] === 'string' && p['x-column'].length > 0 ? p['x-column'] : typeof p['title'] === 'string' && p['title'].length > 0 ? p['title'] : k;
        const t = p['type'];
        columns.push({ key: k, label, kind: t === 'number' || t === 'integer' ? 'number' : 'text' });
      }
      const items = (d['items'] ?? []) as (ExecItem & { effective?: Record<string, unknown> })[];
      const rows: ResultTable['rows'] = [];
      for (const it of items) {
        if (it.status !== 'ok' || it.effective === undefined) continue;
        const row: ResultTable['rows'][number] = { [fileKey]: it.label };
        for (const k of keys) {
          const v = it.effective[k];
          row[k] = v === undefined || v === null ? null : typeof v === 'number' ? v : typeof v === 'string' ? v : typeof v === 'boolean' ? (v ? '是' : '否') : JSON.stringify(v);
        }
        rows.push(row);
      }
      if (rows.length === 0) return undefined;
      const counts = (d['counts'] ?? {}) as { total?: number; ok?: number; failed?: number };
      return { title: `${b.name} 结果表`, columns, rows, note: `批次 ${b.id}：${counts.ok ?? rows.length}/${counts.total ?? b.total} 份成功${(counts.failed ?? 0) > 0 ? `，${counts.failed} 份失败` : ''}` };
    })();
  }

  /** 批次事件的中文描述；批次作业自己的结束事件不再单列（由 docs.batch.finished 代表）。 */
  describeEvent(event: AoEvent): EventLine | null | undefined {
    const p = event.payload;
    if (event.type === DocsEvents.batchStarted) {
      const batch = String(p['batch']);
      return { icon: 'timer', text: `开始处理「${String(p['name'])}」：共 ${String(p['total'])} 份`, ref: { type: 'batch', id: batch }, card: { type: 'batch', batch, state: 'started', total: p['total'] } };
    }
    if (event.type === DocsEvents.batchFinished) {
      const batch = String(p['batch']);
      const failed = Number(p['failed'] ?? 0);
      return {
        icon: p['state'] === 'completed' && failed === 0 ? 'done' : 'fail',
        text: String(p['title']),
        ref: { type: 'batch', id: batch },
        card: { type: 'batch', batch, state: String(p['state']), ok: p['ok'], failed, total: p['total'] },
      };
    }
    if (event.type === EventTypes.jobTerminal && event.subject.job !== undefined && this.#db !== undefined && this.batchByJob(event.subject.job) !== undefined) return null;
    return undefined;
  }

  /** 值守页：任务名下还在处理的批次（批次作业由批次代表，内核不再单列）。 */
  async watchItems(owner: string, ctx: PackContext): Promise<{ items: WatchItem[]; jobs: string[] }> {
    const items: WatchItem[] = [];
    const jobs: string[] = [];
    for (const b of this.batches().filter((x) => x.owner === owner).slice(0, 20)) {
      jobs.push(...b.jobIds);
      const job = await this.#latestJob(b, ctx);
      if (job === undefined || !ACTIVE_STATES.has(String(job['state']))) continue;
      let done = 0;
      let total = b.total;
      try {
        const data = await ctx.call<ExecItems>(b.exec, 'exec.docs.batch.items', { batchId: b.id });
        done = data.items.filter((i) => i.status !== 'pending').length;
        total = data.total;
      } catch {
        // 读不到条目：只报告在运行
      }
      const grants = (ctx.activeGrants?.(owner) ?? []).filter((g) => g.action === 'retry.format' || g.action === 'docs.redo');
      items.push({
        id: b.id,
        kind: 'batch',
        title: `批次「${b.name}」`,
        state: job['state'] === 'admitting' ? 'queued' : 'running',
        next: `处理中 ${done}/${total}`,
        onTrouble: grants.length > 0 ? grants.map((g) => grantSummary(g)).join('；') : '失败的条目留给你审阅后决定是否重做',
        progress: { done, total },
        ref: { type: 'batch', id: b.id },
      });
    }
    return { items, jobs };
  }

  handlers(ctx: PackContext): Map<string, PackHandler> {
    const h = new Map<string, PackHandler>();
    const execOf = (p: unknown): string => {
      const e = (p as { exec?: unknown } | undefined)?.exec;
      return typeof e === 'string' && e.length > 0 ? e : 'local';
    };
    h.set('docs.files.list', (p) => ctx.call(execOf(p), 'exec.docs.files.list', { dir: (p as { dir?: unknown }).dir }));
    h.set('docs.files.read', (p) => {
      const q = p as { path?: unknown; maxChars?: unknown };
      return ctx.call(execOf(p), 'exec.docs.files.read', { path: q.path, ...(typeof q.maxChars === 'number' ? { maxChars: q.maxChars } : {}) });
    });
    h.set('docs.batch.create', (p, caller) => {
      const params = (p ?? {}) as Record<string, unknown>;
      // 电脑离线（T3）：整个批次排队，电脑上线后再列文件、开始处理
      const deferred = ctx.deferIfOffline?.({ type: 'docs.batch.create', owner: caller.owner, user: caller.user, params }, caller.owner, caller.user);
      return deferred ?? this.createBatch(params, caller, ctx);
    });
    h.set('docs.batch.list', () => this.batches());
    h.set('docs.batch.get', (p) => this.getBatch(String((p as { id?: unknown }).id ?? ''), ctx));
    h.set('docs.batch.resume', (p, caller) => {
      const q = p as { id?: unknown; onlyFailed?: unknown };
      const deferred = ctx.deferIfOffline?.({ type: 'docs.batch.resume', batch: String(q.id ?? ''), onlyFailed: q.onlyFailed === true }, caller.owner, caller.user);
      return deferred ?? this.resumeBatch(String(q.id ?? ''), q.onlyFailed === true, ctx);
    });
    h.set('docs.review.set', (p) => this.setReview((p ?? {}) as Record<string, unknown>));
    h.set('docs.models.providers', () => PROVIDERS.map((x) => ({ ...x, keyEnv: keyEnvFor(x.id) })));
    h.set('docs.models.get', () => this.modelInfo());
    h.set('docs.models.set', (p) => this.setModel((p ?? {}) as Record<string, unknown>));
    h.set('docs.models.test', (p) => this.testModel((p ?? {}) as { provider?: string; model?: string; baseUrl?: string; apiKey?: string }));
    return h;
  }
}

/** 批次结束的通知文字，例如「三班作文」完成：44/46 份，2 份失败（输出格式不符）。 */
export function batchMessage(b: Pick<DocsBatch, 'name' | 'total'>, state: string, data: Pick<ExecItems, 'items' | 'total'> | undefined, summary: string | undefined): { severity: 'info' | 'warn'; title: string; body: string } {
  const total = data?.total ?? b.total;
  const items = data?.items ?? [];
  const ok = items.filter((i) => i.status === 'ok').length;
  const failedItems = items.filter((i) => i.status === 'failed');
  const pending = total - ok - failedItems.length;
  const kinds = new Map<string, number>();
  for (const i of failedItems) {
    const k = describeKind(i.result?.errorKind ?? 'model');
    kinds.set(k, (kinds.get(k) ?? 0) + 1);
  }
  const why = [...kinds].map(([k, n]) => (kinds.size === 1 ? k : `${k} ${n}`)).join('，');
  const failedText = failedItems.length > 0 ? `，${failedItems.length} 份失败（${why}）` : '';
  const listFailed = failedItems.slice(0, 5).map((i) => `· ${i.label}：${(i.result?.error ?? '').slice(0, 120)}`);
  if (state === 'killed') {
    return { severity: 'info', title: `「${b.name}」已停止：${ok}/${total} 份已完成${failedText}`, body: ['未处理的可以续跑（docs.batch.resume）。', ...listFailed].join('\n') };
  }
  if (pending > 0) {
    const reason = summary?.includes('API key') === true ? describeKind('auth') : (summary ?? state);
    return { severity: 'warn', title: `「${b.name}」中止：${ok}/${total} 份已完成${failedText}`, body: [`原因：${reason}`, '处理后可以续跑（docs.batch.resume）。', ...listFailed].join('\n') };
  }
  if (failedItems.length === 0) return { severity: 'info', title: `「${b.name}」完成：${ok}/${total} 份`, body: '点开审阅。' };
  return { severity: 'warn', title: `「${b.name}」完成：${ok}/${total} 份${failedText}`, body: ['点开审阅；失败的可以只重做失败项（docs.batch.resume onlyFailed）。', ...listFailed].join('\n') };
}

