// 后台 agent 宿主（design.md §12、D21、D22、D30、D35）。
// 本目录是全仓库唯一 import pi-durable / pi-ai 的地方；其余代码只看到 api.ts 的 BackgroundAgent。
// 宿主只通过 AgentHubApi 影响外部，权限的最终判定在 hub / exec（§16.4）。

import { mkdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { insideWith, isAbsAny, pathFor, relSlash } from '../kernel/common/exec-path.ts';

import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { Models, ModelThinkingLevel, MutableModels } from '@earendil-works/pi-ai';
import {
  ConversationBusy,
  type Conversation,
  type ConversationId,
  createRegistry,
  defineDoc,
  defineExtension,
  defineSignal,
  Harness,
  type HarnessSettings,
  LiveDoc,
  MemoryStorage,
  type ModelRef,
  type Report,
  type SettledSubmissionRecord,
  type Storage,
  type SubmissionRecord,
  type EntryId,
  type SubmissionId,
  section,
  type TaskId,
  type ToolExecutionApi,
  type ToolPark,
  type ToolRegistration,
  UsageDoc,
} from '@earendil-works/pi-durable';
import { defineTool } from './define-tool.ts';
import { arr, bool, int, map, num, obj, oneOf, opt, str, union, unknown } from '@earendil-works/pi-schema';

import type { AskUsage } from '../kernel/hub/interfaces.ts';
import { EventTypes, type AoEvent, type Severity, wantsWake } from '../kernel/domain/event.ts';
import type { AgentHostConfig, AgentHubApi, ApprovalAnswer, BackgroundAgent, DutyHubApi, ModelChoice, WsAction, WsActResult, WsCite } from './api.ts';
import { CHAT_SYSTEM_PROMPT, DUTY_SYSTEM_PROMPT, MEMBER_SYSTEM_PROMPT, type DutyInfo, renderArtifacts, renderBatchResult, renderDataset, renderPlatform, renderDutyInput, renderWorkspaceInput, type PostAttachment, type TaskInfo, WORKSPACE_PI_SYSTEM_PROMPT, WORKSPACE_SYSTEM_PROMPT, type WorkspacePost } from './format.ts';
import { WsExecEnv } from './exec-env.ts';
import { createPiTools } from './pi-tools.ts';
import { entryThinking, type StreamView, WsStreamer } from './stream.ts';
import { assertLocalDisk, defaultFsTypeProbe, type FsTypeProbe } from './fs-check.ts';
import { registerCustomProviders } from './providers.ts';
import { withFetch } from './net.ts';
import { fetchVia, type ProxySetting } from '../kernel/net/proxy.ts';

// ---------------------------------------------------------------------------------------------
// 默认值（design.md §12.5）

const DEFAULT_MAX_WAKES = 48;
const DEFAULT_RUN_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 3;
const APPROVAL_WAIT_MS = 24 * 60 * 60 * 1000;
const CLAIM_LIMIT = 20;
const DUTY_MAX_TURNS = 40;
const CHAT_MAX_TURNS = 12;
const WS_MAX_TURNS = 24;
/** pi 工具集（D46）下工作区对话一轮最多的工具回合。 */
const WS_PI_MAX_TURNS = 80;
/** 每次唤醒给工作区对话看的最近消息条数。 */
const WS_CONTEXT_MESSAGES = 30;
const SEEN_KEEP = 2000;
const LOG_BYTES_DEFAULT = 6000;
const LOG_BYTES_MAX = 20000;
const FILE_BYTES_DEFAULT = 8000;
const FILE_BYTES_MAX = 32000;
/** 附件图片直接给能看图的模型：每张上限与每次唤醒最多几张。 */
const IMAGE_INLINE_MAX = 5 * 1024 * 1024;
const IMAGE_INLINE_COUNT = 4;
const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

/** 附件的图片类型（按扩展名，其次 mime）；不是模型能看的图片时 undefined。 */
function imageMime(a: { name: string; path: string; mime?: string }): string | undefined {
  const ext = (a.name.split('.').pop() ?? '').toLowerCase();
  return IMAGE_MIME[ext] ?? (a.mime !== undefined && Object.values(IMAGE_MIME).includes(a.mime) ? a.mime : undefined);
}

/** 事件载荷里的附件（hub 已核对过路径）。 */
function attachmentsOf(raw: unknown): PostAttachment[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null && typeof (x as Record<string, unknown>)['path'] === 'string')
    .map((x) => ({
      path: String(x['path']),
      name: typeof x['name'] === 'string' ? x['name'] : String(x['path']).split('/').pop()!,
      ...(typeof x['size'] === 'number' ? { size: x['size'] } : {}),
      ...(typeof x['mime'] === 'string' ? { mime: x['mime'] } : {}),
    }));
}

// ---------------------------------------------------------------------------------------------
// 宿主自己的持久状态（与 pi-durable 对话同库、同提交）

type OwnerRec = {
  conversationId: number;
  title: string;
  project?: string;
  exec?: string;
  duty?: string;
  createdAt: number;
};
/** 工作区对话（W3）：每个任务一条持久对话；lastMessage 为已经给模型看过的最后一条 hub 对话消息 ID。 */
type WsRec = { conversationId: number; title: string; lastMessage: number; createdAt: number };
/** 群成员“开发”对话：成员工作区 ID（mw_…）→ 对话与工作树。 */
type MemberRec = { conversationId: number; task: string; name: string; folder: string; branch: string; exec: string };
type OwnersState = { owners: Record<string, OwnerRec>; chat?: number; ws?: Record<string, WsRec>; guests?: Record<string, number>; members?: Record<string, MemberRec> };
type ApprovalRec = { taskId: number; owner: string; title: string; at: number };
type ApprovalsState = { approvals: Record<string, ApprovalRec> };
type DailyState = { day: string; baseCost: number; wakes: Record<string, number>; runs: number; notified: string[] };
type SeenState = { ids: string[] };
type UsageLike = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };

const smallDoc = { checkpointWhen: (_v: unknown, _ops: unknown, info: { deltasSinceBase: number }) => info.deltasSinceBase >= 32 };

const OwnersDoc = defineDoc<OwnersState>({ kind: 'ao.agent.owners', version: 1, scope: 'session', initial: () => ({ owners: {} }), ...smallDoc });
const ApprovalsDoc = defineDoc<ApprovalsState>({ kind: 'ao.agent.approvals', version: 1, scope: 'session', initial: () => ({ approvals: {} }), ...smallDoc });
const DailyDoc = defineDoc<DailyState>({
  kind: 'ao.agent.daily',
  version: 1,
  scope: 'session',
  initial: () => ({ day: '', baseCost: 0, wakes: {}, runs: 0, notified: [] }),
  ...smallDoc,
});
/** 每个值班对话已提交过的事件 ID（跨重投去重；与提交同一次 commit）。 */
const SeenDoc = defineDoc<SeenState>({
  kind: 'ao.agent.seen',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ ids: [] }),
  ...smallDoc,
});

/** 审批结果信号：ao_request 挂起在 key = 审批 ID 上。 */
export const ApprovalSignal = defineSignal({
  name: 'ao.approval',
  version: 1,
  schema: obj({ status: oneOf(['approved', 'denied', 'expired']), result: opt(unknown()) }),
});

// ---------------------------------------------------------------------------------------------
// 小工具

function parseModel(spec: string): ModelRef {
  const i = spec.indexOf('/');
  if (i <= 0 || i === spec.length - 1) throw new Error(`agent-host: model must be "provider/model", got "${spec}"`);
  return { provider: spec.slice(0, i), modelId: spec.slice(i + 1) };
}

function modelName(ref: ModelRef | undefined): string {
  return ref === undefined ? 'unknown' : `${ref.provider}/${ref.modelId}`;
}

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface DocReadResult {
  file?: string;
  path?: string;
  kind?: string;
  page_count?: number;
  truncated?: boolean;
  pages?: { page: number | null; label?: string; text?: string; image?: { path: string; mime: string; width?: number; height?: number; data?: string } }[];
}

/** ws_doc read 的结果 → 工具输出：分页文字；扫描页的图片在模型能看图时作为图片内容附上（D45）。 */
export function docReadOutput(r: DocReadResult, vision: boolean): { output: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean } {
  const out: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [];
  let buf = `--- ${r.path ?? r.file ?? ''}（${r.kind ?? ''}${r.page_count === undefined ? '' : `，共 ${r.page_count} 页`}${r.truncated === true ? '，已截断' : ''}）---\n`;
  let skipped = 0;
  for (const p of r.pages ?? []) {
    const head = p.label !== undefined ? `[工作表 ${p.label}]` : p.page === null ? '' : `[第 ${p.page} 页]`;
    buf += `${head}${head.length > 0 ? '\n' : ''}${p.text ?? ''}\n\n`;
    if (p.image !== undefined) {
      if (vision && p.image.data !== undefined) {
        buf += `（第 ${p.page ?? 1} 页是图片，见下图；引用时原文照图上的字转写，并说明来自图片）\n`;
        out.push({ type: 'text', text: buf });
        out.push({ type: 'image', data: p.image.data, mimeType: p.image.mime });
        buf = '';
      } else {
        skipped += 1;
        buf += `（第 ${p.page ?? 1} 页是扫描页 / 图片：${p.image.path}）\n`;
      }
    }
  }
  if (skipped > 0) buf += vision ? `\n另有 ${skipped} 页图片超过一次能看的上限，可以用 pages 分批读。` : `\n有 ${skipped} 页是扫描页 / 图片，当前模型不能看图：这些页的内容读不到（需要能看图的模型，在 设置 › 模型 里选择支持图片的模型）。`;
  if (buf.length > 0) out.push({ type: 'text', text: buf });
  return { output: out };
}

function text(s: string, isError = false): { output: { type: 'text'; text: string }[]; isError?: boolean } {
  return isError ? { output: [{ type: 'text', text: s }], isError: true } : { output: [{ type: 'text', text: s }] };
}

function toJson(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…（截断，共 ${s.length} 字符）`;
}

function compactJson(value: unknown, max: number): string {
  try {
    return clip(JSON.stringify(value), max);
  } catch {
    return clip(String(value), max);
  }
}

function isTaskOwner(owner: string): boolean {
  return owner.startsWith('t_');
}

/**
 * 项目内相对路径：拒绝 `..`、拒绝项目根之外的绝对路径；项目根之内的绝对路径转成相对路径。
 */
export function projectRelativePath(path: string, root: string | undefined): string {
  if (path.includes('\0')) throw new Error('invalid path');
  let rel = path.trim();
  const absolute = isAbsAny(rel) || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel) || rel.startsWith('~');
  if (absolute) {
    // 项目根在执行端：按根的写法比较（Windows 根不分大小写、\ 与 / 都算分隔符），与 hub 所在系统无关
    const pm = root === undefined ? undefined : pathFor(root);
    if (pm === undefined || root === undefined || root.trim() === '' || rel.startsWith('~') || pathFor(rel) !== pm || !insideWith(pm, pm.resolve(rel), pm.resolve(root))) {
      throw new Error(`path ${path} is outside the project root${root === undefined ? '' : ` ${root}`}`);
    }
    rel = relSlash(pm, pm.resolve(root), pm.resolve(rel));
  }
  const parts = rel.split(/[\\/]+/).filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) throw new Error(`path ${path} must not contain ".."`);
  if (parts.length === 0) throw new Error('path must name a file inside the project');
  return parts.join('/');
}

function assistantText(entry: { model?: readonly unknown[] } | undefined): string {
  const out: string[] = [];
  for (const m of entry?.model ?? []) {
    const msg = m as { role?: string; content?: unknown };
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const block of msg.content as { type?: string; text?: string }[]) {
      if (block.type === 'text' && typeof block.text === 'string') out.push(block.text);
    }
  }
  return out.join('\n').trim();
}

// ---------------------------------------------------------------------------------------------

export interface AgentHostDeps {
  /** pi-ai Models；省略时加载 pi-ai 内置 provider（凭据来自环境变量）。测试传 faux provider。 */
  models?: Models;
  now?: () => number;
  /** 'memory'：不落盘、跳过文件系统检查（测试用）。 */
  storage?: 'memory';
  /** 文件系统类型探针（测试模拟网络文件系统）。 */
  fsType?: FsTypeProbe;
  /** 生成重试策略（默认最多重试 2 次）；测试用 0 让模型错误立即触发回退。 */
  retry?: { maxRetries: number; baseDelayMs?: number };
  /**
   * 出站代理设置（V2）：undefined = 看环境变量 HTTPS_PROXY / ALL_PROXY；'direct' = 直连；其余为代理地址。
   * 默认读 process.env.AO_PROXY（daemon 把 config.proxy / setup.proxy.set 的设置放在那里，运行中修改立即生效）。
   */
  proxy?: ProxySetting;
  /** 模型请求用的 fetch（覆盖代理设置；测试用）。 */
  fetch?: typeof fetch;
}

/** 宿主实现额外提供的调试能力（不在 BackgroundAgent 契约内）。 */
export interface AgentHost extends BackgroundAgent {
  /** 等待当前所有被跟踪的运行结束（挂起等审批的运行除外，它们要等信号）。 */
  whenSettled(): Promise<void>;
  /** 一次性补全（交付关卡的清单检查，P3 C6）：triage 角色的模型，不进任何对话；预算用完时抛错。 */
  complete(req: { system: string; user: string }): Promise<string>;
}

export function createAgentHost(config: AgentHostConfig, hub: AgentHubApi, deps: AgentHostDeps = {}): AgentHost {
  const now = deps.now ?? Date.now;
  const maxWakes = config.maxWakesPerTaskPerDay ?? DEFAULT_MAX_WAKES;
  const runTimeoutMs = config.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const closer = new AbortController();
  const ctx: Context = withAbortSignal(closer.signal, BACKGROUND_CONTEXT);

  let harness: Harness | undefined;
  let models: Models | undefined;
  let started = false;
  let closed = false;
  let paused: string | undefined;
  let consecutiveFailures = 0;

  // 内存镜像（启动时从文档加载，变更时与文档一起写）
  const owners = new Map<string, OwnerRec>();
  const convOwner = new Map<number, string>();
  /** 工作区对话（W3）：任务 → 记录；对话 ID → 任务。 */
  const wsRecs = new Map<string, WsRec>();
  const wsConv = new Map<number, string>();
  /**
   * 来宾对话：共享群里“问答”成员的提问，每个任务一条独立对话（不和你的对话混用），
   * 工具锁死在这个任务上（不能借 owner 参数看别的任务，按作业 ID 查看时核对归属）。对话 ID → 任务。
   */
  const guestConv = new Map<number, string>();
  const guestInfo = new Map<string, { project?: string; exec: string; title: string }>();
  /**
   * 群成员“开发”对话：每个成员工作区一条，只有 pi 的文件与命令工具（没有 web、没有领域工具），
   * 工具带着成员工作区 ID 调 hub（hub 只放行他的工作树，命令在沙箱里）。对话 ID → 成员工作区 ID。
   */
  const memberConv = new Map<number, string>();
  const memberRecs = new Map<string, MemberRec>();
  /** 已经转达过的回答条目（同一条回答不重复说）。 */
  const repliedEntries = new Set<string>();
  const approvals = new Map<string, ApprovalRec>();
  /** 宿主还不认识的审批答复（工具尚未登记 ID 时的竞态）；10 分钟内登记即投递，否则丢弃。 */
  const earlyAnswers = new Map<string, { answer: ApprovalAnswer; at: number }>();
  let daily: DailyState = { day: '', baseCost: 0, wakes: {}, runs: 0, notified: [] };
  let todayCost = 0;
  const supervisors = new Set<Promise<void>>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const counters = { claimed: 0, submitted: 0, duplicates: 0, digestOnly: 0, skippedBudget: 0, skippedWakes: 0, skippedPaused: 0, runsDone: 0, runsFailed: 0, timeouts: 0, fallbacks: 0 };
  let lastError: { at: number; message: string } | undefined;
  let lastFallback: { at: number; owner: string; from: string; to: string; ok: boolean } | undefined;
  const reports: { at: number; kind: string; message: string }[] = [];

  const roleChoice = (role: 'triage' | 'chat'): ModelChoice => config.models.roles?.[role] ?? config.models.default;
  /** 工作区 agent 的工具集（D46）：默认 pi。 */
  const piMode = (config.tools ?? 'pi') === 'pi';
  const wsMaxTurns = piMode ? WS_PI_MAX_TURNS : WS_MAX_TURNS;
  /** thinking：配置写了就用；没写时推理模型默认 medium，其余 off（D46）。 */
  function thinkingOf(choice: ModelChoice): ModelThinkingLevel | undefined {
    if (choice.thinking !== undefined) return choice.thinking as ModelThinkingLevel;
    let ref: ModelRef;
    try {
      ref = parseModel(choice.model);
    } catch {
      return undefined;
    }
    const m = models?.getModel(ref.provider, ref.modelId);
    if (m === undefined) return undefined;
    return (m.reasoning ? 'medium' : 'off') as ModelThinkingLevel;
  }
  /** 工作区的文件夹与机器（每次唤醒时由 wsInfo 刷新；执行环境用它）。 */
  const wsPlaces = new Map<string, { project?: string; exec: string }>();

  function noteError(e: unknown): void {
    lastError = { at: now(), message: errText(e) };
  }

  function h(): Harness {
    if (harness === undefined) throw new Error('agent-host: not started');
    return harness;
  }

  function armTimer(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!closed) fn();
    }, ms);
    t.unref?.();
    timers.add(t);
  }

  async function agentModel(api: ToolExecutionApi, context: Context): Promise<string> {
    try {
      return modelName((await api.agent(context)).model);
    } catch {
      return 'unknown';
    }
  }

  function ownerFor(api: ToolExecutionApi, explicit: string | undefined): string | undefined {
    // 来宾对话：只能是它的任务，忽略模型给出的 owner
    const locked = guestConv.get(Number(api.conversationId));
    if (locked !== undefined) return locked;
    return explicit ?? convOwner.get(Number(api.conversationId)) ?? wsConv.get(Number(api.conversationId));
  }

  /**
   * 文件工具的项目根与执行端：先用对话里记下的（值班唤醒时随事件更新），缺的向 hub 查任务登记
   * （项目根是任务的文件夹，执行端是任务的 exec，没有时为 hub 的本机 exec）。
   * 只问过问题、从没值过班的任务在对话里没有记录，以前因此读不了文件。
   */
  async function placeFor(owner: string | undefined, rec: { project?: string; exec?: string } | undefined, explicitExec: string | undefined): Promise<{ project: string; exec: string } | undefined> {
    let project = rec?.project;
    let exec = explicitExec ?? rec?.exec;
    if ((project === undefined || exec === undefined) && owner !== undefined && isTaskOwner(owner)) {
      const info = await hub.wsInfo(owner).catch(() => undefined);
      project ??= info?.project;
      exec ??= info?.exec;
    }
    return project === undefined || exec === undefined ? undefined : { project, exec };
  }

  // -------------------------------------------------------------------------------------------
  // 工具（design.md §12.3）：没有 bash / write / edit。

  const InspectParams = obj({
    id: opt(str({ description: '作业 ID；省略时列出本任务的作业' })),
    log: opt(oneOf(['none', 'tail'], { description: "'tail'：同时读取日志尾部" })),
    source: opt(str({ description: '日志源，例如 stdout、stderr、ao.log' })),
    maxBytes: opt(int({ minimum: 200, maximum: LOG_BYTES_MAX })),
    active: opt(oneOf(['all', 'active'])),
    owner: opt(str({ description: '任务或会话 ID（问答对话用）；值班对话默认本任务' })),
  });
  const aoInspect = defineTool({
    name: 'ao_inspect',
    description: '只读查看作业：不带 id 列出本任务的作业；带 id 显示作业详情（状态、判定、证据、指标）；log=tail 时附带日志尾部（有字节上限）。',
    parameters: InspectParams,
    replay: 'safe',
    async execute(args, api) {
      const owner = ownerFor(api, args.owner);
      if (args.id === undefined) {
        const groups = await hub.jobsList({ ...(owner === undefined ? {} : { owner }), ...(args.active === 'active' ? { active: true } : {}), limit: 30 });
        const lines: string[] = [];
        for (const g of groups) for (const j of g.jobs.slice(0, 30)) lines.push(`[${g.exec}] ${compactJson(j, 400)}`);
        return text(lines.length === 0 ? 'No jobs.' : lines.join('\n'));
      }
      const job = await hub.jobGet(args.id);
      const locked = guestConv.get(Number(api.conversationId));
      if (locked !== undefined && (job as { owner?: unknown } | undefined)?.owner !== locked) return text('只能查看本任务的作业。', true);
      const parts = [compactJson(job, 4000)];
      if (args.log === 'tail') {
        const maxBytes = Math.min(args.maxBytes ?? LOG_BYTES_DEFAULT, LOG_BYTES_MAX);
        const log = await hub.logsRead({ id: args.id, maxBytes, ...(args.source === undefined ? {} : { source: args.source }) });
        parts.push(`--- log ${log.source} (size ${log.size} bytes, last ≤${maxBytes} bytes) ---`, log.text.slice(-maxBytes));
      }
      return text(parts.join('\n'));
    },
  });

  const ReadParams = obj({
    path: str({ description: '项目根内的相对路径' }),
    maxBytes: opt(int({ minimum: 200, maximum: FILE_BYTES_MAX })),
    owner: opt(str()),
    exec: opt(str()),
  });
  const aoRead = defineTool({
    name: 'ao_read',
    description: '只读读取本任务项目根内的文件（例如 EXPERIMENTS.md、question.md、配置）；不能读项目根之外的路径。',
    parameters: ReadParams,
    replay: 'safe',
    async execute(args, api) {
      const owner = ownerFor(api, args.owner);
      const locked = guestConv.get(Number(api.conversationId));
      const rec = owner === undefined ? undefined : locked !== undefined ? guestInfo.get(locked) : owners.get(owner);
      // 来宾对话不能指定别的 exec
      const place = await placeFor(owner, rec, locked !== undefined ? undefined : args.exec);
      if (place === undefined) return text('本任务没有已知的项目根或执行端（exec），无法读文件。', true);
      const { project, exec } = place;
      const path = projectRelativePath(args.path, project);
      const maxBytes = Math.min(args.maxBytes ?? FILE_BYTES_DEFAULT, FILE_BYTES_MAX);
      const r = await hub.fileRead({ exec, project, path, maxBytes });
      return text(`--- ${path} (${r.size} bytes${r.truncated ? `, truncated to ${maxBytes}` : ''}) ---\n${r.text}`);
    },
  });

  const LedgerParams = obj({
    text: str({ description: '要追加的记录段落（Markdown，中文，带证据指针）', minLength: 1, maxLength: 8000 }),
    file: opt(str({ description: '默认 EXPERIMENTS.md' })),
  });
  const aoLedgerAppend = defineTool({
    name: 'ao_ledger_append',
    description: '向本任务项目的实验记录（默认 EXPERIMENTS.md）追加一段；只能追加，自动带 agent 标记与模型名。',
    parameters: LedgerParams,
    async execute(args, api, context) {
      const owner = ownerFor(api, undefined);
      const rec = owner === undefined ? undefined : owners.get(owner);
      const place = await placeFor(owner, rec, undefined);
      if (place === undefined) return text('本任务没有已知的项目根或执行端，无法写实验记录。', true);
      const model = await agentModel(api, context);
      const file = args.file === undefined ? undefined : projectRelativePath(args.file, place.project);
      const r = await hub.ledgerAppend({ exec: place.exec, project: place.project, text: args.text, model, ...(file === undefined ? {} : { file }) });
      return text(`已追加到 ${r.path}（model ${model}）`);
    },
  });

  const NoteParams = obj({ text: str({ minLength: 1, maxLength: 2000 }), duty: opt(str({ description: '交代单 ID；默认本任务最近的交代单' })) });
  const aoNote = defineTool({
    name: 'ao_note',
    description: '在交代单中追加一条进度说明（简短）。',
    parameters: NoteParams,
    async execute(args, api, context) {
      const owner = ownerFor(api, undefined);
      const duty = args.duty ?? (owner === undefined ? undefined : owners.get(owner)?.duty);
      if (duty === undefined) return text('没有可用的交代单。', true);
      const model = await agentModel(api, context);
      await hub.dutyNote(duty, `${args.text}\n— agent (${model})`);
      return text(`已写入交代单 ${duty}`);
    },
  });

  const NotifyParams = obj({
    severity: oneOf(['info', 'warn', 'error']),
    title: str({ minLength: 1, maxLength: 120 }),
    body: str({ maxLength: 4000 }),
  });
  const aoNotify = defineTool({
    name: 'ao_notify',
    description: '给用户发通知（飞书）。只用于需要用户知道或处理的事；同一件事不要重复发。',
    parameters: NotifyParams,
    async execute(args, api, context) {
      const owner = ownerFor(api, undefined) ?? 'agent';
      const model = await agentModel(api, context);
      await hub.notify({ owner, severity: args.severity as Severity, title: args.title, body: `${args.body}\n— agent (${model})` });
      return text('已发送');
    },
  });

  /** 登记一个审批并挂起当前工具调用，等审批结果信号（ao_request 与 bash，D46）。 */
  async function parkForApproval(api: ToolExecutionApi, owner: string, title: string, id: string, context: Context): Promise<ToolPark<{ approvalId: string }>> {
    const rec: ApprovalRec = { taskId: Number(api.taskId), owner, title, at: now() };
    approvals.set(id, rec);
    await api.commit(async (tx) => {
      (await tx.doc(ApprovalsDoc)).approvals[id] = rec;
    }, context);
    const early = earlyAnswers.get(id);
    if (early !== undefined) {
      earlyAnswers.delete(id);
      armTimer(0, () => void deliverApproval(early.answer));
    }
    return { kind: 'sleep', signals: [ApprovalSignal.key(id)], until: api.now() + APPROVAL_WAIT_MS, checkpoint: { approvalId: id } };
  }

  const RequestParams = obj({
    title: str({ minLength: 1, maxLength: 160, description: '给用户看的一句话' }),
    action: obj(
      {
        type: oneOf(['retry', 'stop', 'smoke', 'analysis', 'resume'], { description: '重跑、停止、冒烟运行、白名单分析脚本、从 checkpoint 续跑' }),
        jobId: opt(str()),
      },
      { open: true },
    ),
    evidence: arr(str({ maxLength: 600 }), { minItems: 1, maxItems: 10, description: '证据：日志行、作业字段、记录行' }),
    duty: opt(str()),
  });
  type RequestCheckpoint = { approvalId: string };
  const aoRequest = defineTool<typeof RequestParams, JsonValue, RequestCheckpoint>({
    name: 'ao_request',
    description: '申请需要审批的动作（重跑、停止、冒烟运行、运行白名单分析脚本、续跑）。调用会等待用户审批（最长 24 小时），返回审批结果。',
    parameters: RequestParams,
    replay: 'safe',
    async execute(args, api, context) {
      const parked = api.checkpoint?.approvalId;
      if (parked !== undefined) {
        const state = await api.readSignal(ApprovalSignal, parked, context);
        if (state?.kind === 'value') {
          const v = state.value;
          const result = v.result === undefined ? '' : `\nresult: ${compactJson(v.result, 2000)}`;
          return text(`审批 ${parked}: ${v.status}${result}`, v.status !== 'approved');
        }
        return text(`审批 ${parked}: 24 小时内无答复（视为未批准）`, true);
      }
      const owner = ownerFor(api, undefined) ?? 'agent';
      const model = await agentModel(api, context);
      // 先查 memo：replay-safe 的重跑不重复申请。
      let approvalId = await api.memo<string>('ao.approvalId', context);
      if (approvalId === undefined) {
        const duty = args.duty ?? owners.get(owner)?.duty;
        const { id } = await hub.requestApproval({
          owner,
          title: args.title,
          action: { ...(toJson(args.action) as Record<string, JsonValue>), requestedByModel: model },
          evidence: args.evidence,
          ...(duty === undefined ? {} : { duty }),
        });
        approvalId = await api.memo('ao.approvalId', id, context);
      }
      return parkForApproval(api as unknown as ToolExecutionApi, owner, args.title, approvalId, context);
    },
    async cancel(_args, api, context) {
      const id = api.checkpoint?.approvalId;
      if (id === undefined) return;
      approvals.delete(id);
      await api.commit(async (tx) => {
        delete (await tx.doc(ApprovalsDoc)).approvals[id];
      }, context);
    },
  });

  // -------------------------------------------------------------------------------------------
  // 工作区工具（W3；ao-desk design/workspace.md §5）：都经 hub.ws*，风险判定在 hub。

  function wsTaskOf(api: ToolExecutionApi): string | undefined {
    return wsConv.get(Number(api.conversationId));
  }

  /** pi 文件与命令工具用：工作区对话的任务，或成员开发对话的成员工作区 ID。 */
  function piTaskOf(api: ToolExecutionApi): string | undefined {
    return wsConv.get(Number(api.conversationId)) ?? memberConv.get(Number(api.conversationId));
  }

  const CiteParam = opt(
    obj(
      {
        message: int({ description: '用户消息的 id（<m id> 或 <ao-new-message id>）' }),
        quote: str({ minLength: 2, maxLength: 400, description: '这条消息里要求这件事的原话（逐字摘录）' }),
      },
      { description: '只有用户本人刚刚明确要求了正是这件事时才填' },
    ),
  );

  async function act(api: ToolExecutionApi, action: WsAction, cite: { message: number; quote: string } | undefined): Promise<ReturnType<typeof text>> {
    const task = wsTaskOf(api);
    if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
    const c: WsCite | undefined = cite === undefined ? undefined : { message: cite.message, quote: cite.quote };
    const r: WsActResult = await hub.wsAct({ task, action, ...(c === undefined ? {} : { cite: c }) });
    const detail = r.result === undefined ? '' : `\n${compactJson(r.result, 1500)}`;
    return text(`${r.text}${r.via === undefined ? '' : `（依据：${r.via}）`}${detail}`, r.status === 'denied' || r.status === 'failed');
  }

  const FilesParams = obj({
    op: oneOf(['list', 'read'], { description: 'list：列目录；read：读文字（.txt/.md/.docx 等）' }),
    path: opt(str({ description: '工作区文件夹内的相对路径，或用户给过的绝对路径；省略为文件夹本身' })),
    maxChars: opt(int({ minimum: 200, maximum: FILE_BYTES_MAX })),
  });
  const wsFiles = defineTool({
    name: 'ws_files',
    description: '只读：列出工作区文件夹（或其子目录）的文件，或读一个文件的文字。',
    parameters: FilesParams,
    replay: 'safe',
    async execute(args, api) {
      const task = wsTaskOf(api);
      if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
      const r = await hub.wsFiles({ task, op: args.op as 'list' | 'read', ...(args.path === undefined ? {} : { path: args.path }), ...(args.maxChars === undefined ? {} : { maxChars: args.maxChars }) });
      if (args.op === 'list') {
        const entries = (r['entries'] ?? []) as { name: string; isDir: boolean; size: number; supported?: boolean }[];
        const lines = entries.slice(0, 300).map((e) => `${e.isDir ? '[目录] ' : ''}${e.name}${e.isDir ? '' : ` (${e.size} B${e.supported === true ? '，可批量处理' : ''})`}`);
        return text(`${String(r['dir'] ?? '')}：${entries.length} 项\n${lines.join('\n')}${entries.length > 300 ? '\n…' : ''}`);
      }
      return text(`--- ${String(r['path'] ?? '')}${r['truncated'] === true ? '（已截断）' : ''} ---\n${String(r['text'] ?? '')}`);
    },
  });

  const FieldParam = obj({
    name: str({ minLength: 1, maxLength: 40 }),
    type: opt(oneOf(['string', 'number', 'integer', 'boolean'])),
    description: opt(str({ maxLength: 300 })),
    enum: opt(arr(str({ maxLength: 60 }), { maxItems: 30 })),
    source: opt(bool({ description: '要求注明来源（文件、页码、原文摘录），系统会核对摘录是否真在原文里；参数表类的数值字段建议打开' })),
  });
  const BatchParams = obj({
    op: oneOf(['start', 'resume', 'redo', 'get'], { description: 'start：对一批文件开始处理；resume：续跑未完成的；redo：只重做失败的；get：读批次的结果（只读）' }),
    name: opt(str({ maxLength: 80, description: 'start：批次名，例如“三班期中作文”' })),
    instruction: opt(str({ maxLength: 8000, description: 'start：对每份文件要做什么' })),
    fields: opt(arr(FieldParam, { minItems: 1, maxItems: 30, description: 'start：每份文件要输出的字段' })),
    dir: opt(str({ description: 'start：文件夹（相对工作区或用户给过的绝对路径）；省略为工作区文件夹' })),
    files: opt(arr(str(), { maxItems: 2000, description: 'start：只处理这些文件' })),
    batch: opt(str({ description: 'resume / redo / get：批次 ID' })),
    maxChars: opt(int({ minimum: 2000, maximum: 60000, description: 'get：结果的总长度上限（默认 24000）' })),
    cite: CiteParam,
  });
  const wsBatch = defineTool({
    name: 'ws_batch',
    description: '批量处理（spend）：用模型逐份处理文件夹里的文件并输出结构化结果；或续跑、重做失败项。用户不在且没有授权时会变成审批。op=get 只读：读本工作区某个批次的计数与每份的输出（整理成绩表等用）。',
    parameters: BatchParams,
    async execute(args, api) {
      if (args.op === 'get') {
        const task = wsTaskOf(api);
        if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
        if (args.batch === undefined) return text('get 需要 batch。', true);
        const r = await hub.wsBatch({ task, batch: args.batch, ...(args.maxChars === undefined ? {} : { maxChars: args.maxChars }) });
        return text(renderBatchResult(r));
      }
      if (args.op === 'start') {
        if (args.name === undefined || args.instruction === undefined || args.fields === undefined) return text('start 需要 name、instruction 与 fields。', true);
        const properties: Record<string, unknown> = {};
        for (const f of args.fields) {
          properties[f.name] = {
            // 带来源的字段允许 null（资料里找不到时）
            type: f.source === true ? [f.type ?? 'string', 'null'] : (f.type ?? 'string'),
            ...(f.description === undefined ? {} : { description: f.description }),
            // 模型常把“没有枚举”写成 enum: []：空列表不算约束（否则每份输出都不合格）
            ...(f.enum === undefined || f.enum.length === 0 ? {} : { enum: f.enum }),
            ...(f.source === true ? { 'x-source': true } : {}),
          };
        }
        const schema = { type: 'object', required: args.fields.map((f) => f.name), properties };
        const action: WsAction = { kind: 'batch.create', name: args.name, instruction: args.instruction, schema, ...(args.dir === undefined ? {} : { dir: args.dir }), ...(args.files === undefined ? {} : { files: args.files }) };
        return act(api, action, args.cite);
      }
      if (args.batch === undefined) return text(`${args.op} 需要 batch。`, true);
      return act(api, { kind: 'batch.resume', batch: args.batch, onlyFailed: args.op === 'redo' }, args.cite);
    },
  });

  const RunParams = obj({
    op: oneOf(['submit', 'stop']),
    name: opt(str({ maxLength: 80 })),
    category: opt(oneOf(['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'], { description: 'submit 必填' })),
    command: opt(str({ maxLength: 4000, description: 'submit：shell 命令' })),
    cwd: opt(str({ description: 'submit：工作目录；省略为工作区文件夹' })),
    exec: opt(str({ maxLength: 60, description: 'submit：执行端；省略为本机，只能填工作区概况里 <machines> 列出的名字' })),
    job: opt(str({ description: 'stop：作业 ID' })),
    cite: CiteParam,
  });
  const wsRun = defineTool({
    name: 'ws_run',
    description: '提交一个 shell 作业（spend，需要 category）或停止本工作区的作业（irreversible，只看授权，否则审批）。',
    parameters: RunParams,
    async execute(args, api) {
      if (args.op === 'stop') {
        if (args.job === undefined) return text('stop 需要 job。', true);
        return act(api, { kind: 'job.stop', job: args.job }, undefined);
      }
      if (args.name === undefined || args.category === undefined || args.command === undefined) return text('submit 需要 name、category 与 command。', true);
      return act(api, { kind: 'run.submit', name: args.name, category: args.category, command: args.command, ...(args.cwd === undefined ? {} : { cwd: args.cwd }), ...(args.exec === undefined ? {} : { exec: args.exec }) }, args.cite);
    },
  });

  const TimerParams = obj({
    op: oneOf(['create', 'cancel']),
    text: opt(str({ maxLength: 500, description: 'create：到点要做什么（到点时会叫醒你）' })),
    in: opt(str({ description: '多久之后，例如 30m、2h、1d' })),
    at: opt(int({ description: '时间戳（毫秒）' })),
    cron: opt(str({ description: '周期，例如 "0 8 * * 1"（每周一 8:00）' })),
    tz: opt(str()),
    command: opt(str({ maxLength: 4000, description: '到点直接运行这条命令（不叫醒你）' })),
    cwd: opt(str()),
    category: opt(oneOf(['prep', 'check', 'analysis'])),
    timer: opt(str({ description: 'cancel：定时器 ID' })),
    cite: CiteParam,
  });
  const wsTimer = defineTool({
    name: 'ws_timer',
    description: '为本工作区设一个提醒或定时命令（spend），或取消一个定时器。',
    parameters: TimerParams,
    async execute(args, api) {
      if (args.op === 'cancel') {
        if (args.timer === undefined) return text('cancel 需要 timer。', true);
        return act(api, { kind: 'timer.cancel', timer: args.timer }, args.cite);
      }
      if (args.text === undefined) return text('create 需要 text。', true);
      const action: WsAction = {
        kind: 'timer.create',
        text: args.text,
        ...(args.in === undefined ? {} : { in: args.in }),
        ...(args.at === undefined ? {} : { at: args.at }),
        ...(args.cron === undefined ? {} : { cron: args.cron }),
        ...(args.tz === undefined ? {} : { tz: args.tz }),
        ...(args.command === undefined ? {} : { command: { command: args.command, ...(args.cwd === undefined ? {} : { cwd: args.cwd }), ...(args.category === undefined ? {} : { category: args.category }) } }),
      };
      return act(api, action, args.cite);
    },
  });

  const WriteParams = obj({
    path: str({ description: '输出/<文件名> 或 outputs/<文件名>（.csv/.md/.txt/.tsv/.json）' }),
    content: str({ maxLength: 2_000_000 }),
  });
  const wsWrite = defineTool({
    name: 'ws_write',
    description: '把文字（表格 CSV、Markdown 文档等）写进工作区的输出目录；只能写 输出/ 或 outputs/ 下，重名时自动加序号，不覆盖。',
    parameters: WriteParams,
    async execute(args, api) {
      return act(api, { kind: 'file.write', path: args.path, content: args.content }, undefined);
    },
  });

  /** 当前对话的模型能否看图（pi-ai 目录里的 input 含 image）。 */
  async function canSeeImages(api: ToolExecutionApi, context: Context): Promise<boolean> {
    try {
      const ref = (await api.agent(context)).model;
      if (ref === undefined || ref === null) return false;
      return api.models.getModel(ref.provider, ref.modelId)?.input.includes('image') === true;
    } catch {
      return false;
    }
  }

  const ChartParam = obj(
    {
      kind: oneOf(['line', 'bar', 'scatter', 'heatmap'], { description: 'line：趋势（loss 曲线）；bar：分类比较（成绩分布）；scatter：两个数值的关系（x 须为数字）；heatmap：矩阵（series 为行，x 为列）' }),
      title: opt(str({ maxLength: 200 })),
      x: obj({ label: opt(str({ maxLength: 200 })), values: arr(union([str({ maxLength: 200 }), num()]), { minItems: 1, description: '类别或横坐标' }) }, { open: true }),
      series: arr(obj({ name: str({ minLength: 1, maxLength: 120 }), values: arr(num(), { description: '与 x.values 一一对应，长度相同' }) }, { open: true }), { minItems: 1 }),
      y: opt(obj({ label: opt(str({ maxLength: 200 })), min: opt(num()), max: opt(num()) }, { open: true })),
    },
    { open: true, description: 'type=chart 时的图表规格（数据直接写在里面，客户端绘制）' },
  );
  const TableParam = obj(
    {
      columns: arr(obj({ key: str({ minLength: 1, maxLength: 80 }), label: str({ maxLength: 120 }), kind: opt(oneOf(['number', 'text'])) }, { open: true }), { minItems: 1, maxItems: 100 }),
      rows: arr(map(unknown()), { description: '每行一个对象，键为列的 key，值为文字、数字或 null；最多 5000 行' }),
    },
    { open: true, description: 'type=table 时的表格；type=xlsx 时为只有一张工作表的工作簿' },
  );
  const SlideParam = obj(
    {
      title: str({ minLength: 1, maxLength: 200, description: '这一页的标题' }),
      bullets: opt(arr(str({ maxLength: 1_000 }), { maxItems: 15, description: '要点（每条一句，可用 **粗体**；前面每两个空格缩进一级，最多三级）；一页最多 15 条' })),
      table: opt(TableParam),
      notes: opt(str({ maxLength: 5_000, description: '演讲者备注' })),
    },
    { open: true, description: '一页幻灯片；表格最多 20 行、10 列（更多就拆页，或另做 xlsx）' },
  );
  const ArtifactParams = obj({
    op: oneOf(['create', 'update', 'list', 'get', 'deliver'], { description: 'create：新产出；update：给已有产出生成新版本；list：列出本工作区的产出；get：读某个产出的内容；deliver：交付（先过检查关卡）' }),
    type: opt(
      oneOf(['table', 'doc', 'chart', 'html', 'code', 'docx', 'xlsx', 'pptx', 'file'], {
        description: 'create 必填。docx / xlsx / pptx：生成 Word / Excel / PowerPoint 文件；file：把工作区文件夹里已有的文件（path）展示给用户；update 时可不给（类型不变）',
      }),
    ),
    id: opt(str({ maxLength: 120, description: 'update / get：产出 ID（art_…）' })),
    title: opt(str({ maxLength: 120, description: 'create 必填（file 可省略，默认文件名）：简短的名字，例如“成绩分布”；docx / xlsx / pptx 的文件名为 <标题>.<扩展名>' })),
    content: opt(str({ maxLength: 1_000_000, description: 'doc：Markdown；docx：Word 文档的 Markdown（# 标题、段落、**粗体**、列表、| 表格 |、> 引用）；html：完整的自包含 HTML 页面；code：源代码' })),
    language: opt(str({ maxLength: 40, description: 'code：语言，例如 python' })),
    filename: opt(str({ maxLength: 80, description: 'code（可选）：文件名，例如 analyze.py' })),
    chart: opt(ChartParam),
    table: opt(TableParam),
    sheets: opt(arr(obj({ name: str({ maxLength: 31, description: '工作表名' }), table: TableParam }, { open: true }), { minItems: 1, maxItems: 20, description: 'xlsx：多张工作表（只有一张时用 table）' })),
    slides: opt(arr(SlideParam, { minItems: 1, maxItems: 60, description: 'pptx：每页内容（标题页由 title 自动生成，不用写）' })),
    path: opt(str({ maxLength: 500, description: 'file：工作区文件夹里的文件（相对路径，例如 “输出/分析报告.pdf”）；update 时不给就重新读同一个文件' })),
    note: opt(str({ maxLength: 500, description: '这个版本改了什么（一句话）' })),
    version: opt(int({ minimum: 1, description: 'get：版本（默认最新）' })),
    deliver: opt(bool({ description: 'create / update：做完直接交付（先过检查关卡）' })),
    tags: opt(arr(str({ maxLength: 60 }), { maxItems: 10, description: 'deliver：交付标签（例如插件模板的 id），让挂在 deliver:<标签> 上的关卡生效' })),
  });
  const wsArtifact = defineTool({
    name: 'ws_artifact',
    description:
      '产出：把成品交给用户，显示在工作区的“产出”里，并在 输出/ 下留一份文件。应用内查看用 table / doc / chart / html / code；' +
      '用户要 Word / Excel / PPT 文件（报告、成绩表 Excel、汇报 PPT）用 docx / xlsx / pptx（给结构化内容，系统生成文件）；' +
      '展示用户或脚本已经做好的文件（PDF、图片、网页、Office 文件等）用 file + path。修改已有产出用 update（生成新版本），不要再 create 一个。直接做，不需要审批。',
    parameters: ArtifactParams,
    async execute(args, api) {
      const task = wsTaskOf(api);
      if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
      if (args.op === 'deliver') {
        if (args.id === undefined) return text('deliver 需要 id（用 list 查看）。', true);
        return act(api, { kind: 'artifact.deliver', id: args.id, ...(args.tags === undefined ? {} : { tags: args.tags }) }, undefined);
      }
      if (args.op === 'list' || args.op === 'get') {
        if (args.op === 'get' && args.id === undefined) return text('get 需要 id。', true);
        const r = await hub.wsArtifacts({ task, ...(args.op === 'get' && args.id !== undefined ? { id: args.id } : {}), ...(args.version === undefined ? {} : { version: args.version }) });
        return text(renderArtifacts(r));
      }
      const body = {
        ...(args.content === undefined ? {} : { content: args.content }),
        ...(args.language === undefined ? {} : { language: args.language }),
        ...(args.chart === undefined ? {} : { chart: args.chart }),
        ...(args.table === undefined ? {} : { table: args.table }),
        ...(args.sheets === undefined ? {} : { sheets: args.sheets }),
        ...(args.slides === undefined ? {} : { slides: args.slides }),
        ...(args.path === undefined ? {} : { path: args.path }),
        ...(args.note === undefined ? {} : { note: args.note }),
        ...(args.deliver === true ? { deliver: true } : {}),
        ...(args.tags === undefined ? {} : { tags: args.tags }),
      };
      if (args.op === 'create') {
        if (args.type === undefined) return text('create 需要 type。', true);
        if (args.title === undefined && args.type !== 'file') return text('create 需要 title。', true);
        return act(api, { kind: 'artifact.create', type: args.type, ...(args.title === undefined ? {} : { title: args.title }), ...body, ...(args.filename === undefined ? {} : { filename: args.filename }) }, undefined);
      }
      if (args.id === undefined) return text('update 需要 id（用 list 查看）。', true);
      return act(api, { kind: 'artifact.update', id: args.id, ...(args.type === undefined ? {} : { type: args.type }), ...(args.title === undefined ? {} : { title: args.title }), ...body }, undefined);
    },
  });

  const BriefParams = obj({
    op: oneOf(['read', 'propose'], { description: 'read：看交代与有效授权；propose：提议一条授权（由用户批准）' }),
    action: opt(str({ description: 'propose：授权类别，例如 docs.redo、retry.format、docs.batch、submit.analysis、timer.create' })),
    maxUses: opt(int({ minimum: 1, maximum: 1000 })),
    expiresIn: opt(str({ description: '例如 3d、12h' })),
    reason: opt(str({ maxLength: 600 })),
  });
  const wsBrief = defineTool({
    name: 'ws_brief',
    description: '读本工作区的交代与有效授权；或提议一条新授权（会发审批卡给用户，只能在主设备上批）。',
    parameters: BriefParams,
    async execute(args, api) {
      const task = wsTaskOf(api);
      if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
      if (args.op === 'read') {
        const info = await hub.wsInfo(task);
        const lines = [
          `工作区「${info.title}」${info.project === undefined ? '' : ` 文件夹 ${info.project}`}；用户${info.present ? '在场' : '不在'}`,
          ...(info.grants.length === 0 ? ['没有有效授权（用户不在时花费类动作都会问他）'] : info.grants.map((g) => `授权 ${g.id}：${g.label}（${g.action}${g.remaining === undefined ? '' : `，剩 ${g.remaining} 次`}）`)),
          ...info.duties.map((d) => `交代单 ${d.id}「${d.title}」：${compactJson(d.fields, 800)}`),
        ];
        return text(lines.join('\n'));
      }
      if (args.action === undefined || args.reason === undefined) return text('propose 需要 action 与 reason。', true);
      return act(api, { kind: 'grant.propose', action: args.action, reason: args.reason, ...(args.maxUses === undefined ? {} : { maxUses: args.maxUses }), ...(args.expiresIn === undefined ? {} : { expiresIn: args.expiresIn }) }, undefined);
    },
  });

  const SkillParams = obj({
    op: oneOf(['read', 'list'], { description: 'read：读一份插件技能文档；list：列出本工作区启用的插件与技能文档' }),
    plugin: opt(str({ maxLength: 60, description: 'read：插件 id，例如 power-econ' })),
    file: opt(str({ maxLength: 300, description: 'read：技能文档的路径（系统提示里列出的 file）' })),
  });
  const wsSkill = defineTool({
    name: 'ws_skill',
    description: '只读：读本工作区启用的插件里的技能文档（领域规则、任务模板、检查清单），或列出有哪些。系统提示里“按需读取”的文档在用到时先读。',
    parameters: SkillParams,
    replay: 'safe',
    async execute(args, api) {
      const task = wsTaskOf(api);
      if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
      if (args.op === 'list') {
        const info = await hub.wsInfo(task);
        if (info.plugins === undefined || info.plugins.length === 0) return text('本工作区没有启用插件。');
        const lines = info.plugins.flatMap((p) => [
          `${p.name}（${p.id} ${p.version}）：工具 ${p.tools.map((t) => t.name).join('、') || '无'}`,
          ...p.skills.map((s) => `  - file=${s.file}「${s.title}」${s.always ? '（常驻）' : ''}${s.when === undefined ? '' : `：${s.when}`}`),
        ]);
        return text(lines.join('\n'));
      }
      if (args.plugin === undefined || args.file === undefined) return text('read 需要 plugin 与 file。', true);
      const r = await hub.wsSkill({ task, plugin: args.plugin, file: args.file });
      return text(`--- ${r.plugin} / ${r.file}「${r.title}」${r.truncated ? '（已截断）' : ''} ---\n${r.text}`);
    },
  });

  const RuleParams = obj({
    op: oneOf(['propose', 'list'], { description: 'propose：提议一条工作规则（用户确认后生效）；list：列出本工作区的规则' }),
    text: opt(str({ maxLength: 500, description: 'propose：规则本身，一两句话、可执行、以后也适用，例如“估算里送出工程按业主自建计”' })),
    scope: opt(str({ maxLength: 200, description: 'propose：适用范围，例如“投资估算表”“所有报告”' })),
    reason: opt(str({ maxLength: 600, description: 'propose：为什么提议（引用用户的纠正或演示）' })),
    source: opt(oneOf(['conversation', 'demonstration'], { description: 'propose：来自对话里的纠正（默认）或用户的演示' })),
    message: opt(int({ description: 'propose：用户那条消息的 id' })),
  });
  const wsRule = defineTool({
    name: 'ws_rule',
    description: '工作规则（规则记忆）：用户纠正你或演示了做法之后，提议一条以后自动遵守的规则（用户确认后进入系统提示）；或列出已有规则。',
    parameters: RuleParams,
    async execute(args, api) {
      if (args.op === 'list') return act(api, { kind: 'rule.list' }, undefined);
      if (args.text === undefined || args.reason === undefined) return text('propose 需要 text 与 reason。', true);
      return act(
        api,
        { kind: 'rule.propose', text: args.text, reason: args.reason, ...(args.scope === undefined ? {} : { scope: args.scope }), ...(args.source === undefined ? {} : { source: args.source as 'conversation' | 'demonstration' }), ...(args.message === undefined ? {} : { message: args.message }) },
        undefined,
      );
    },
  });

  const TriggerParams = obj({
    op: oneOf(['create', 'list', 'remove'], { description: 'create：新建触发器；list：列出本工作区的触发器（含插件声明的）；remove：删除（插件声明的不能删）' }),
    title: opt(str({ maxLength: 120, description: 'create：简短的名字，例如“评审意见放进来”' })),
    glob: opt(str({ maxLength: 500, description: 'create（四选一）：工作区文件夹里的文件通配，例如 评审意见/*.docx；新增、修改、删除时触发' })),
    url: opt(str({ maxLength: 500, description: 'create（四选一）：网页地址，内容变化时触发（至少每小时检查一次）' })),
    value: opt(str({ maxLength: 500, description: 'create（四选一）：数据文件（.xlsx / .csv，可带通配），例如 价格库/*.xlsx；配合 cell 或 column（+ key）与 threshold，值的相对变化超过阈值时触发' })),
    cell: opt(str({ maxLength: 200, description: 'value：单元格，例如 Sheet1!C3（逗号分隔多个）' })),
    column: opt(str({ maxLength: 100, description: 'value：数值列名，例如 单价' })),
    key: opt(arr(str({ maxLength: 100 }), { maxItems: 5, description: 'value：区分各行的列，例如 ["设备", "规格"]' })),
    latest: opt(str({ maxLength: 100, description: 'value：同一 key 有多行时取这一列最大的那行，例如 日期' })),
    threshold: opt(num({ description: 'value：相对变化阈值（小数，0.05 即 5%）' })),
    tool: opt(str({ maxLength: 80, description: 'create（四选一）：插件的检查工具 <插件>__<工具>，返回 { changed, summary, data? }' })),
    every: opt(str({ maxLength: 20, description: 'create：检查间隔，例如 1h、1d（网页默认 6h，工具默认 1h，文件默认 1 分钟）' })),
    say: opt(str({ maxLength: 2000, description: 'create：触发时你要做什么，例如“逐条按评审意见修改报告并列出修改位置”' })),
    id: opt(str({ maxLength: 120, description: 'remove：触发器 ID' })),
  });
  const wsTrigger = defineTool({
    name: 'ws_trigger',
    description: '监测与触发：文件放进来 / 变了、网页更新、插件检查到数据越过阈值时叫醒你，按 say 处理。直接做。',
    parameters: TriggerParams,
    async execute(args, api) {
      if (args.op === 'list') return act(api, { kind: 'trigger.list' }, undefined);
      if (args.op === 'remove') {
        if (args.id === undefined) return text('remove 需要 id。', true);
        return act(api, { kind: 'trigger.remove', id: args.id }, undefined);
      }
      if (args.title === undefined || args.say === undefined) return text('create 需要 title 与 say。', true);
      const watch: Record<string, unknown> = {};
      if (args.glob !== undefined) watch['glob'] = args.glob;
      if (args.url !== undefined) watch['url'] = args.url;
      if (args.tool !== undefined) watch['tool'] = args.tool;
      if (args.value !== undefined) watch['value'] = args.value;
      // 只有 value 监测才带这些字段（模型常把没用到的填成 0 / 空数组）
      if (args.value !== undefined) for (const k of ['cell', 'column', 'key', 'latest', 'threshold'] as const) if (args[k] !== undefined) watch[k] = args[k];
      if (args.every !== undefined) watch['every'] = args.every;
      return act(api, { kind: 'trigger.create', title: args.title, say: args.say, watch }, undefined);
    },
  });

  const DatasetColumnParam = obj({
    key: str({ maxLength: 60, description: '列标识：字母（可为中文）开头，字母数字与 _，例如 capacity_mw 或 装机容量' }),
    label: opt(str({ maxLength: 120, description: '列名（给人看）' })),
    type: oneOf(['text', 'number', 'date', 'bool'], { description: 'text 文字；number 数字；date 日期（2024-06-30、2024-06 或 2024）；bool 是 / 否' }),
    unit: opt(str({ maxLength: 40, description: '单位，例如 元/kW、MW、万元' })),
  });
  const DatasetParams = obj({
    op: oneOf(['list', 'describe', 'query', 'stats', 'create', 'upsert', 'delete'], {
      description: 'list：列出数据集；describe：表结构与样例；query：按条件查行；stats：数字列的分布（对标）；create：新建（要 schema）；upsert：写入行（有主键时按主键更新）；delete：按条件删行',
    }),
    id: opt(str({ maxLength: 60, description: '数据集 id（list 之外都要）' })),
    where: opt(
      map(unknown(), {
        description: '条件（各列之间为“且”）：{ 列: 值 } 相等；{ 列: [值…] } 其中之一；{ 列: { op: ">=", value: 2020 } }，op 为 = != > < >= <= like in；同一列多个条件写成数组 [{op,value},{op,value}]',
      }),
    ),
    select: opt(arr(str({ maxLength: 60 }), { maxItems: 50, description: 'query：只取这些列' })),
    orderBy: opt(arr(str({ maxLength: 80 }), { maxItems: 5, description: 'query：排序，例如 ["-单位造价"]（- 为倒序）或 ["年份 desc"]' })),
    limit: opt(int({ minimum: 1, maximum: 2000, description: 'query：最多返回几行（默认 200）' })),
    offset: opt(int({ minimum: 0 })),
    column: opt(str({ maxLength: 60, description: 'stats：数字列' })),
    groupBy: opt(str({ maxLength: 60, description: 'stats：按这一列分组（例如 省份）' })),
    rows: opt(arr(map(unknown()), { maxItems: 5000, description: 'upsert：每行 { 列: 值 }；有主键时主键列必填，只改给出的列' })),
    title: opt(str({ maxLength: 120, description: 'create：数据集名称' })),
    description: opt(str({ maxLength: 2000, description: 'create：说明（口径、来源）' })),
    columns: opt(arr(DatasetColumnParam, { maxItems: 200, description: 'create：列' })),
    key: opt(arr(str({ maxLength: 60 }), { maxItems: 8, description: 'create：主键列（upsert 按它们匹配已有行），例如 ["项目名称"]' })),
    cite: CiteParam,
  });
  const wsDataset = defineTool({
    name: 'ws_dataset',
    description:
      '数据集（跨项目、用户级，例如决算指标库、设备价格库、各省政策参数表）：list / describe / query / stats 只读，直接做；create / upsert / delete 会改数据：用户不在且没有授权（dataset.write）时变成审批。' +
      '查询是结构化的（where / select / orderBy），不写 SQL；对标用 stats（个数、最小、最大、平均、中位数、四分位）。',
    parameters: DatasetParams,
    async execute(args, api) {
      const task = wsTaskOf(api);
      if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
      const action: WsAction = {
        kind: 'dataset',
        op: args.op as 'list',
        ...(args.id === undefined ? {} : { id: args.id }),
        ...(args.where === undefined ? {} : { where: args.where as Record<string, unknown> }),
        ...(args.select === undefined ? {} : { select: args.select }),
        ...(args.orderBy === undefined ? {} : { orderBy: args.orderBy }),
        ...(args.limit === undefined ? {} : { limit: args.limit }),
        ...(args.offset === undefined ? {} : { offset: args.offset }),
        ...(args.column === undefined ? {} : { column: args.column }),
        ...(args.groupBy === undefined ? {} : { groupBy: args.groupBy }),
        ...(args.rows === undefined ? {} : { rows: args.rows as Record<string, unknown>[] }),
        ...(args.title === undefined ? {} : { title: args.title }),
        ...(args.description === undefined ? {} : { description: args.description }),
        ...(args.columns === undefined ? {} : { schema: { columns: args.columns, ...(args.key === undefined ? {} : { key: args.key }) } }),
      };
      const c = args.cite;
      const r = await hub.wsAct({ task, action, ...(c === undefined ? {} : { cite: { message: c.message, quote: c.quote } }) });
      if (r.status === 'done') return text(renderDataset(args.op, r.result));
      return text(`${r.text}${r.via === undefined ? '' : `（依据：${r.via}）`}`, r.status === 'denied' || r.status === 'failed');
    },
  });

  // 平台分析工具（参数表、两表对比、对标、敏感性、情景）：hub 侧计算，直接做
  async function platform(api: ToolExecutionApi, op: 'params_table' | 'compare' | 'benchmark' | 'sensitivity' | 'scenarios', args: Record<string, unknown>): Promise<ReturnType<typeof text>> {
    const task = wsTaskOf(api);
    if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) if (v !== undefined) clean[k] = v;
    const r = await hub.wsAct({ task, action: { kind: 'platform', op, args: clean } });
    if (r.status === 'done') return text(`${r.text}\n${renderPlatform(op, r.result)}`);
    return text(`${r.text}${r.via === undefined ? '' : `（依据：${r.via}）`}`, r.status === 'denied' || r.status === 'failed');
  }
  const SaveParam = opt(str({ maxLength: 300, description: '把结果存成工作区 JSON（只能在 输出/ 下），例如 输出/敏感性分析.json；插件工具或 fill_mapped 可以读它' }));
  const TitleParam = opt(str({ maxLength: 120, description: '存为产出（表格；敏感性另有龙卷风图与临界值表）的标题；同标题再存出新版本' }));
  const TargetParam = opt(
    obj({
      output: str({ maxLength: 200, description: '模型输出路径，例如 indicators.equity_irr' }),
      threshold: union([num(), str({ maxLength: 200 })], { description: '阈值：数字，或基准输出里的路径（例如 indicators.benchmark_irr）' }),
    }),
  );
  const wsParams = defineTool({
    name: 'ws_params',
    description:
      '整理参数表（平台能力）：字段清单来自插件的数据结构（schema: "<插件>/<id>"）或 fields；values 为 { 键: 值 | { value, unit?, source: { file, page?, quote? } } }（可与 base 指向的已有参数 JSON 合并）。' +
      '统一单位（万元 / 元 / 亿元、kW / MW、kWh / 万kWh、% 与小数……换算到字段单位，比例存小数）、核对枚举与必填、逐条带来源；返回参数、缺项、没有来源的参数，默认存为表格产出（来源可点开）；save 存成 输出/ 下的 JSON（插件工具读它）。',
    parameters: obj({
      schema: opt(str({ maxLength: 120, description: '插件的数据结构 <插件>/<id>，例如 power-econ/params' })),
      fields: opt(arr(map(unknown()), { maxItems: 500, description: '没有插件数据结构时自己给字段：[{ key, label?, type?: number|integer|text|bool|enum|rate, unit?, enum?, required?, group? }]' })),
      values: opt(map(unknown(), { description: '取值：{ 键: 值 | { value, unit?, source } }；带单位的文字（"1.2 亿元"、"3.5%"）也行' })),
      base: opt(str({ maxLength: 300, description: '工作区里已有的参数 JSON（例如 输出/参数表.json），values 覆盖它' })),
      required: opt(arr(str({ maxLength: 80 }), { maxItems: 200, description: '另外要求必填的键' })),
      save: SaveParam,
      title: TitleParam,
      artifact: opt(bool({ description: 'false：不存为产出（默认存）' })),
    }),
    async execute(args, api) {
      return platform(api, 'params_table', args as Record<string, unknown>);
    },
  });
  const TableInput = union([str({ maxLength: 300 }), arr(map(unknown()), { maxItems: 5000 })], { description: '行数组 [{ name, amount }…]，或工作区里的 .json / .csv / .xlsx 文件' });
  const wsCompare = defineTool({
    name: 'ws_compare',
    description: '两表对比 / 偏差分析（平台能力）：按项目对齐（键、规整后的名称、包含），各数值列的 A、B、偏差额、偏差率，超过阈值或一边缺项的标出，合计行；例如估算 vs 概算、两版报价。',
    parameters: obj({
      a: TableInput,
      b: TableInput,
      a_label: opt(str({ maxLength: 40, description: 'A 的名称，例如 估算' })),
      b_label: opt(str({ maxLength: 40, description: 'B 的名称，例如 概算' })),
      key: opt(str({ maxLength: 80, description: '项目列（默认 name / 名称 / 项目 / 第一个文字列）' })),
      columns: opt(arr(str({ maxLength: 80 }), { maxItems: 8, description: '要比的数值列（默认两表共有的数值列）' })),
      threshold: opt(num({ description: '偏差率阈值（小数，默认 0.05）' })),
      sheet: opt(str({ maxLength: 80, description: '.xlsx 的工作表（默认第一个）' })),
      save: SaveParam,
      title: TitleParam,
    }),
    async execute(args, api) {
      return platform(api, 'compare', args as Record<string, unknown>);
    },
  });
  const wsBenchmark = defineTool({
    name: 'ws_benchmark',
    description: '对标（平台能力）：本项目的指标与数据集（ws_dataset）里符合条件的行比较：样本数、P25 / 中位数 / P75、本项目所处分位，低于 P25 或高于 P75 的标出。',
    parameters: obj({
      dataset: str({ maxLength: 60, description: '数据集 id' }),
      where: opt(map(unknown(), { description: '筛选条件（同 ws_dataset），例如 { 类型: "陆上风电" }' })),
      metrics: opt(arr(obj({ column: str({ maxLength: 60 }), value: num(), label: opt(str({ maxLength: 80 })) }), { maxItems: 20, description: '[{ column: 数据集的数字列, value: 本项目的值, label? }]' })),
      values: opt(map(num(), { description: '或 { 列: 本项目的值 }' })),
      save: SaveParam,
      title: TitleParam,
    }),
    async execute(args, api) {
      return platform(api, 'benchmark', args as Record<string, unknown>);
    },
  });
  const wsSensitivity = defineTool({
    name: 'ws_sensitivity',
    description:
      '敏感性分析（平台能力）：反复运行一个声明了 model 的插件工具（tool: "<插件>__<工具>"，base 是它的输入），对 variables（模型输入路径，默认全部）逐个按 range（默认 ±5%、±10%）变化，' +
      '给出各输出、变化量、敏感系数，龙卷风图（ChartSpec）；target 给出时用二分法求每个变量让输出达到阈值的临界变化幅度。相同输入只算一次，运行次数有上限。',
    parameters: obj({
      tool: str({ maxLength: 80, description: '声明了 model 的插件工具，例如 power_econ__fin_model' }),
      base: opt(map(unknown(), { description: '基准输入（这个工具的输入 JSON）' })),
      variables: opt(arr(str({ maxLength: 200 }), { maxItems: 20, description: '要变的输入路径（默认工具声明的全部 model.inputs）' })),
      range: opt(arr(num(), { maxItems: 12, description: '相对变化，例如 [-0.1, -0.05, 0.05, 0.1]' })),
      outputs: opt(arr(str({ maxLength: 200 }), { maxItems: 12, description: '要看的输出路径（默认全部 model.outputs）' })),
      target: TargetParam,
      search: opt(arr(num(), { maxItems: 2, description: '求临界值的搜索范围 [下限, 上限]（默认 [-0.6, 1]）' })),
      save: SaveParam,
      title: TitleParam,
    }),
    async execute(args, api) {
      return platform(api, 'sensitivity', args as Record<string, unknown>);
    },
  });
  const wsScenarios = defineTool({
    name: 'ws_scenarios',
    description: '情景分析（平台能力）：对声明了 model 的插件工具，按 axes（输入路径 × 取值，最多 4 个轴、120 个组合）逐个运行，给出各情景的输出矩阵；target 给出时标出是否达到。',
    parameters: obj({
      tool: str({ maxLength: 80, description: '声明了 model 的插件工具，例如 power_econ__fin_model' }),
      base: opt(map(unknown(), { description: '基准输入' })),
      axes: arr(obj({ path: str({ maxLength: 200 }), values: arr(unknown(), { maxItems: 20 }), labels: opt(arr(str({ maxLength: 80 }), { maxItems: 20 })) }), { maxItems: 4, description: '[{ path: "scenario.hours_basis", values: ["P50", "P75", "P90"], labels? }]' }),
      outputs: opt(arr(str({ maxLength: 200 }), { maxItems: 12 })),
      target: TargetParam,
      save: SaveParam,
      title: TitleParam,
    }),
    async execute(args, api) {
      return platform(api, 'scenarios', args as Record<string, unknown>);
    },
  });

  const dutyTools: ToolRegistration[] = [aoInspect, aoRead, aoLedgerAppend, aoNote, aoNotify, aoRequest] as unknown as ToolRegistration[];
  const chatTools: ToolRegistration[] = [aoInspect, aoRead] as unknown as ToolRegistration[];
  // pi 工具集（D46）：read / bash / edit / write / grep / find / ls / web_search / web_fetch，经 hub 在工作区所在的机器上执行
  const piTools = createPiTools({
    hub,
    taskOf: piTaskOf,
    park: (api, owner, title, approvalId, context) => parkForApproval(api, owner, title, approvalId, context),
    readApproval: async (api, id, context) => {
      const state = await api.readSignal(ApprovalSignal, id, context);
      return state?.kind === 'value' ? { status: state.value.status } : undefined;
    },
    forgetApproval: async (api, id, context) => {
      approvals.delete(id);
      await api.commit(async (tx) => {
        delete (await tx.doc(ApprovalsDoc)).approvals[id];
      }, context);
    },
  });
  const wsDomainTools: ToolRegistration[] = [wsBatch, wsRun, wsTimer, wsArtifact, wsBrief, wsSkill, wsRule, wsTrigger, wsDataset, wsParams, wsCompare, wsBenchmark, wsSensitivity, wsScenarios] as unknown as ToolRegistration[];
  const wsClassicTools: ToolRegistration[] = [wsFiles as unknown as ToolRegistration, ...wsDomainTools.slice(0, 3), wsWrite as unknown as ToolRegistration, ...wsDomainTools.slice(3)];
  /** 扩展里登记两种模式的全部工具；每个对话用 tools 过滤出本模式的（classic 去掉 pi 工具，pi 去掉 ws_files / ws_write）。 */
  const wsOwnTools: ToolRegistration[] = [...wsClassicTools, ...piTools];
  /** 没启用的领域包的工具（hub 按 config.packs 下发 hiddenTools）：不出现在工作区对话的工具集里（扩展里仍登记，旧对话能回放）。 */
  const hiddenTools = new Set(config.hiddenTools ?? []);
  const wsTools: ToolRegistration[] = (piMode ? [aoInspect as unknown as ToolRegistration, ...piTools, ...wsDomainTools] : [aoInspect as unknown as ToolRegistration, ...wsClassicTools]).filter((t) => !hiddenTools.has(t.name));
  const hiddenNote = hiddenTools.size === 0 ? '' : `\n\n这个部署没有启用以下工具，忽略上文对它们的说明：${[...hiddenTools].sort().join('、')}。`;

  const ToolsExt = defineExtension({ name: 'ao-tools', tools: dutyTools });
  const DutyExt = defineExtension({ name: 'ao-duty', sections: [section('ao-duty', () => DUTY_SYSTEM_PROMPT)] });
  const ChatExt = defineExtension({ name: 'ao-chat', sections: [section('ao-chat', () => CHAT_SYSTEM_PROMPT)] });
  /** 成员开发对话的工具：pi 工具集去掉 web_search / web_fetch，加上 share_file（把工作树里的文件发到任务绑定的群）。 */
  const ShareParams = obj({
    path: str({ minLength: 1, maxLength: 1000, description: 'File path inside the member worktree (relative or absolute)' }),
    as: opt(oneOf(['file', 'doc'])),
    caption: opt(str({ maxLength: 2000, description: 'One or two sentences shown with the file' })),
  });
  const shareFile = defineTool({
    name: 'share_file',
    description:
      'Post a file from this member worktree to the task\'s shared Feishu group (everyone there sees it), attributed to the member. as="doc" turns a Markdown/text file into a Feishu cloud doc. At most 20 MB; secrets (.env, keys, .ssh, credentials) are refused.',
    parameters: ShareParams,
    async execute(args, api) {
      const task = piTaskOf(api);
      if (task === undefined || memberConv.get(Number(api.conversationId)) === undefined) return text('share_file 只在群成员的开发对话里可用。', true);
      if (hub.wsShare === undefined) return text('这个 hub 还不支持 share_file。', true);
      try {
        const r = await hub.wsShare({ task, path: args.path, ...(args.as === undefined ? {} : { as: args.as }), ...(args.caption === undefined ? {} : { caption: args.caption }) });
        if (r['ok'] !== true) return text(String(r['message'] ?? '没能分享'), true);
        return text(`已发到群里：${String(r['name'] ?? args.path)}${args.as === 'doc' ? '（云文档）' : ''}`);
      } catch (e) {
        return text(e instanceof Error ? e.message : String(e), true);
      }
    },
  });
  const memberTools: ToolRegistration[] = [...piTools.filter((t) => t.name !== 'web_search' && t.name !== 'web_fetch'), shareFile as unknown as ToolRegistration];
  const MemberExt = defineExtension({ name: 'ao-member', tools: memberTools, sections: [section('ao-member', () => MEMBER_SYSTEM_PROMPT)] });
  const WsExt = defineExtension({ name: 'ao-workspace', tools: wsOwnTools, sections: [section('ao-workspace', () => (piMode ? WORKSPACE_PI_SYSTEM_PROMPT : WORKSPACE_SYSTEM_PROMPT) + hiddenNote)] });

  // -------------------------------------------------------------------------------------------
  // 插件工具（D44）：所有工作区见过的插件工具都登记在同一个扩展 ao-plugins 里（名字全局唯一：<插件>__<工具>），
  // 每个工作区对话用 tools 过滤只开放自己启用的那些；是否启用、风险判定与运行都在 hub（agent.wsAct plugin.tool）。
  // 插件说明与常驻技能文档是 ao-plugins 的提示段，按对话所属的工作区渲染。
  type PluginInfo = NonNullable<Awaited<ReturnType<AgentHubApi['wsInfo']>>['plugins']>[number];
  const pluginRegs = new Map<string, ToolRegistration>();
  const pluginSigs = new Map<string, string>();
  const pluginPrompts = new Map<string, string>();
  /** 工作区 → 上次配置进对话的插件工具名（本进程内；重启后第一次唤醒会重新配置）。 */
  const wsConfigured = new Map<string, string>();
  let registryRef: ReturnType<typeof createRegistry> | undefined;
  const PluginsSection = section('ao-plugins', (input) => {
    const task = wsConv.get(Number(input.conversationId));
    return task === undefined ? undefined : pluginPrompts.get(task);
  });
  let pluginsExt = defineExtension({ name: 'ao-plugins', tools: [], sections: [PluginsSection] });

  const CITE_SCHEMA = {
    type: 'object',
    description: '只有用户本人刚刚明确要求了正是这件事时才填：引用他的消息',
    properties: { message: { type: 'integer', description: '用户消息的 id' }, quote: { type: 'string', minLength: 2, maxLength: 400, description: '这条消息里要求这件事的原话' } },
    required: ['message', 'quote'],
  };

  function renderPluginResult(r: WsActResult): string {
    const res = r.result as { output?: unknown; durationMs?: number } | undefined;
    const head = `${r.text}${r.via === undefined ? '' : `（依据：${r.via}${typeof res?.durationMs === 'number' ? `，用时 ${(res.durationMs / 1000).toFixed(1)} 秒` : ''}）`}`;
    if (res === undefined || res.output === undefined) return head;
    let out: string;
    try {
      out = JSON.stringify(res.output, null, 1);
    } catch {
      out = String(res.output);
    }
    return `${head}\n输出：\n${clip(out, 30_000)}`;
  }

  function pluginToolReg(p: PluginInfo, t: PluginInfo['tools'][number]): ToolRegistration {
    const write = t.risk === 'write';
    const props = (t.input['properties'] ?? {}) as Record<string, unknown>;
    const parameters: Record<string, unknown> = write ? { ...t.input, properties: { ...props, _cite: CITE_SCHEMA } } : t.input;
    return defineTool({
      name: t.name,
      description:
        `【插件 ${p.name}】${t.title}：${t.description}` +
        (write ? '（会改写工作区文件：用户不在且没有授权时变成审批；用户刚要求过就在 _cite 里引用他的原话）' : t.risk === 'compute' ? '（确定性计算，直接运行）' : '（只读）'),
      parameters,
      async execute(args, api, context) {
        const task = wsTaskOf(api);
        if (task === undefined) return text('这个工具只在工作区对话里可用。', true);
        const { _cite, ...input } = (args ?? {}) as Record<string, unknown>;
        const c = _cite as { message?: unknown; quote?: unknown } | undefined;
        const cite: WsCite | undefined = write && c !== undefined && typeof c.message === 'number' && typeof c.quote === 'string' ? { message: c.message, quote: c.quote } : undefined;
        const r = await hub.wsAct({ task, action: { kind: 'plugin.tool', plugin: p.id, tool: t.tool, input }, ...(cite === undefined ? {} : { cite }) });
        // 分页的读取结果（core-docs doc_read 等，D45）：按页给文字，扫描页在模型能看图时作为图片附上
        const out = (r.result as { ok?: unknown; output?: unknown } | undefined)?.output as DocReadResult | undefined;
        if (r.status === 'done' && out !== undefined && out !== null && Array.isArray(out.pages)) return docReadOutput(out, await canSeeImages(api, context));
        return text(renderPluginResult(r), r.status === 'denied' || r.status === 'failed');
      },
    }) as unknown as ToolRegistration;
  }

  /** 把工作区启用的插件工具与提示配置进它的对话（每次唤醒时核对，变了才提交）。 */
  async function syncPlugins(task: string, conv: Conversation, view: Awaited<ReturnType<AgentHubApi['wsInfo']>>): Promise<void> {
    // 插件说明与常驻技能（D44），加上生效的工作规则（C7）：同一个提示段，按对话所属的工作区渲染
    const sectionText = [view.pluginPrompt, view.rulesPrompt].filter((x): x is string => x !== undefined && x.length > 0).join('\n\n');
    if (sectionText === '') pluginPrompts.delete(task);
    else pluginPrompts.set(task, sectionText);
    let changed = false;
    for (const p of view.plugins ?? []) {
      for (const t of p.tools) {
        const sig = JSON.stringify([p.id, p.name, t.tool, t.title, t.description, t.risk, t.input]);
        if (pluginSigs.get(t.name) === sig) continue;
        pluginSigs.set(t.name, sig);
        pluginRegs.set(t.name, pluginToolReg(p, t));
        changed = true;
      }
    }
    if (changed) {
      pluginsExt = defineExtension({ name: 'ao-plugins', tools: [...pluginRegs.values()], sections: [PluginsSection] });
      registryRef?.install(pluginsExt);
    }
    const names = (view.plugins ?? []).flatMap((p) => p.tools.map((t) => t.name));
    // 工具集、模型与 thinking 也一起核对（换了模式或 agent.model.set 换了模型后，已有对话跟着改，D46）
    const choice = roleChoice('chat');
    const thinking = thinkingOf(choice);
    const sig = JSON.stringify([piMode, choice.model, thinking ?? null, names.map((n) => [n, pluginSigs.get(n)])]);
    if (wsConfigured.get(task) === sig) return;
    await conv.configure(
      {
        extensions: [ToolsExt, WsExt, pluginsExt],
        tools: [...wsTools, ...names.map((n) => pluginRegs.get(n)!)],
        model: parseModel(choice.model),
        thinkingLevel: thinking ?? null,
        maxTurns: wsMaxTurns,
      },
      ctx,
    );
    wsConfigured.set(task, sig);
  }

  const settings: HarnessSettings = {
    extensions: [ToolsExt],
    followUpMode: 'all',
    steeringMode: 'all',
    afterFailedRun: 'keep',
    toolExecution: 'sequential',
    retry: { maxRetries: deps.retry?.maxRetries ?? 2, ...(deps.retry?.baseDelayMs === undefined ? {} : { baseDelayMs: deps.retry.baseDelayMs }) },
  };

  // -------------------------------------------------------------------------------------------
  // 预算与唤醒计数（§12.5）

  async function totalCost(): Promise<number> {
    const usage = await h().usage(ctx);
    let sum = 0;
    for (const [key, u] of Object.entries(usage.models)) sum += usageCost(key, u as unknown as UsageLike);
    for (const u of Object.values(usage.tools)) sum += Number((u as unknown as UsageLike).cost?.total ?? 0);
    return sum;
  }

  /** provider 报告的花费；没报（为 0）但模型目录里有单价时，按 token 估算。 */
  function usageCost(key: string, u: UsageLike): number {
    const reported = Number(u.cost?.total ?? 0);
    if (reported > 0) return reported;
    let ref: ModelRef;
    try {
      ref = parseModel(key);
    } catch {
      return 0;
    }
    const rates = models?.getModel(ref.provider, ref.modelId)?.cost;
    if (rates === undefined) return 0;
    const n = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return (n(u.input) * n(rates.input) + n(u.output) * n(rates.output) + n(u.cacheRead) * n(rates.cacheRead) + n(u.cacheWrite) * n(rates.cacheWrite)) / 1e6;
  }

  /** 跨天时重置计数；刷新今日花费。 */
  async function refreshDaily(): Promise<void> {
    const total = await totalCost();
    const today = localDay(now());
    if (daily.day !== today) {
      daily = await h().commit(async (tx) => {
        const d = await tx.doc(DailyDoc);
        if (d.day !== today) {
          d.day = today;
          d.baseCost = total;
          d.wakes = {};
          d.runs = 0;
          d.notified = [];
        }
        return JSON.parse(JSON.stringify(d)) as DailyState;
      }, ctx);
    }
    todayCost = Math.max(0, total - daily.baseCost);
  }

  function budgetExhausted(): boolean {
    return config.dailyBudgetUsd !== undefined && todayCost >= config.dailyBudgetUsd;
  }

  /** 每天每个键只有第一次返回 true（键记在 DailyDoc，重启不重复）。 */
  async function onceToday(key: string): Promise<boolean> {
    if (daily.notified.includes(key)) return false;
    const fresh = await h().commit(async (tx) => {
      const d = await tx.doc(DailyDoc);
      if (d.notified.includes(key)) return false;
      d.notified.push(key);
      return true;
    }, ctx);
    daily.notified.push(key);
    return fresh;
  }

  /** 每天每个键只通知一次。 */
  async function notifyOnce(key: string, params: { owner: string; severity: Severity; title: string; body: string }): Promise<void> {
    if (await onceToday(key)) await hub.notify(params);
  }

  // -------------------------------------------------------------------------------------------
  // 对话

  async function ensureDutyConversation(owner: string, task: TaskInfo | undefined): Promise<Conversation> {
    const known = owners.get(owner);
    if (known !== undefined) {
      const c = await h().conversation(known.conversationId as unknown as ConversationId, ctx);
      if (c !== undefined) return c;
    }
    const choice = roleChoice('triage');
    const title = task?.title ?? owner;
    const rec: OwnerRec = { conversationId: 0, title, createdAt: now(), ...(task?.project === undefined ? {} : { project: task.project }) };
    const conv = await h().createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: parseModel(choice.model),
          ...(thinkingOf(choice) === undefined ? {} : { thinkingLevel: thinkingOf(choice)! }),
          extensions: [ToolsExt, DutyExt],
          tools: dutyTools,
          instructions: `本对话值守的${isTaskOwner(owner) ? '任务' : '会话'}：${title}（${owner}）。`,
          maxTurns: DUTY_MAX_TURNS,
        },
        init: async (tx, id) => {
          rec.conversationId = Number(id);
          (await tx.doc(OwnersDoc)).owners[owner] = { ...rec };
        },
      },
      ctx,
    );
    rec.conversationId = Number(conv.id);
    owners.set(owner, rec);
    convOwner.set(rec.conversationId, owner);
    return conv;
  }

  /** 工作区对话（W3）：每个任务一条，用 chat 角色的模型。 */
  async function ensureWsConversation(task: string, title: string): Promise<Conversation> {
    const known = wsRecs.get(task);
    if (known !== undefined) {
      const c = await h().conversation(known.conversationId as unknown as ConversationId, ctx);
      if (c !== undefined) return c;
    }
    const choice = roleChoice('chat');
    const rec: WsRec = { conversationId: 0, title, lastMessage: known?.lastMessage ?? 0, createdAt: now() };
    const conv = await h().createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: parseModel(choice.model),
          ...(thinkingOf(choice) === undefined ? {} : { thinkingLevel: thinkingOf(choice)! }),
          extensions: [ToolsExt, WsExt, pluginsExt],
          tools: wsTools,
          instructions: `本对话属于工作区：${title}（${task}）。`,
          maxTurns: wsMaxTurns,
        },
        init: async (tx, id) => {
          rec.conversationId = Number(id);
          const doc = await tx.doc(OwnersDoc);
          doc.ws = { ...(doc.ws ?? {}), [task]: { ...rec } };
        },
      },
      ctx,
    );
    rec.conversationId = Number(conv.id);
    wsRecs.set(task, rec);
    wsConv.set(rec.conversationId, task);
    return conv;
  }

  /** 一条对话自己的累计用量（pi.usage）：群成员的每日额度按本轮前后的差算。 */
  async function convUsage(conv: Conversation): Promise<AskUsage> {
    const sum: AskUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, costUsd: 0 };
    try {
      const u = await h().snapshot(UsageDoc, conv.id, ctx);
      const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      for (const [key, raw] of Object.entries(u?.models ?? {})) {
        const x = raw as unknown as UsageLike & { totalTokens?: number };
        sum.input += n(x.input);
        sum.output += n(x.output);
        sum.cacheRead += n(x.cacheRead);
        sum.cacheWrite += n(x.cacheWrite);
        sum.tokens += n(x.totalTokens) > 0 ? n(x.totalTokens) : n(x.input) + n(x.output) + n(x.cacheRead) + n(x.cacheWrite);
        sum.costUsd += usageCost(key, x);
      }
    } catch {
      // 读不到用量：只按请求数计
    }
    return sum;
  }

  async function reportUsage(conv: Conversation, before: AskUsage, cb: ((u: AskUsage) => void) | undefined): Promise<void> {
    if (cb === undefined) return;
    const after = await convUsage(conv);
    const d = (k: keyof AskUsage): number => Math.max(0, after[k] - before[k]);
    cb({ input: d('input'), output: d('output'), cacheRead: d('cacheRead'), cacheWrite: d('cacheWrite'), tokens: d('tokens'), costUsd: d('costUsd') });
  }

  /**
   * 已有的问答 / 成员 / 后台问答对话：模型和 thinking 跟上当前配置（agent.model.set 换了模型后，旧对话不再停在原来的模型上，
   * 例如原来的厂商余额用完了）。同一条对话、同一配置只核对一次。
   */
  const modelSynced = new Map<number, string>();
  async function syncModel(conv: Conversation, id: number): Promise<Conversation> {
    const choice = roleChoice('chat');
    const thinking = thinkingOf(choice);
    const sig = JSON.stringify([choice.model, thinking ?? null]);
    if (modelSynced.get(id) === sig) return conv;
    await conv.configure({ model: parseModel(choice.model), thinkingLevel: thinking ?? null }, ctx);
    modelSynced.set(id, sig);
    return conv;
  }

  /** 共享群“问答”成员用的只读对话：每个任务一条，只有 ao_inspect / ao_read，锁定在这个任务。 */
  async function ensureGuestConversation(task: string): Promise<Conversation> {
    const snap = await h().snapshot(OwnersDoc, ctx);
    const existing = snap?.guests?.[task];
    if (existing !== undefined) {
      const c = await h().conversation(existing as unknown as ConversationId, ctx);
      if (c !== undefined) {
        guestConv.set(existing, task);
        return syncModel(c, existing as unknown as number);
      }
    }
    const choice = roleChoice('chat');
    const conv = await h().createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: parseModel(choice.model),
          ...(thinkingOf(choice) === undefined ? {} : { thinkingLevel: thinkingOf(choice)! }),
          extensions: [ToolsExt, ChatExt],
          tools: chatTools,
          maxTurns: CHAT_MAX_TURNS,
        },
        init: async (tx, id) => {
          const d = await tx.doc(OwnersDoc);
          d.guests = { ...(d.guests ?? {}), [task]: Number(id) };
        },
      },
      ctx,
    );
    guestConv.set(Number(conv.id), task);
    return conv;
  }

  /** 共享群“开发”成员用的对话：每个成员工作区一条，工具锁定在他的工作树。 */
  async function ensureMemberConversation(id: string, info: Omit<MemberRec, 'conversationId'>): Promise<Conversation> {
    const known = memberRecs.get(id);
    if (known !== undefined) {
      const c = await h().conversation(known.conversationId as unknown as ConversationId, ctx);
      if (c !== undefined) {
        const rec = { ...info, conversationId: known.conversationId };
        memberRecs.set(id, rec);
        memberConv.set(rec.conversationId, id);
        return syncModel(c, rec.conversationId);
      }
    }
    const choice = roleChoice('chat');
    const rec: MemberRec = { ...info, conversationId: 0 };
    const conv = await h().createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: parseModel(choice.model),
          ...(thinkingOf(choice) === undefined ? {} : { thinkingLevel: thinkingOf(choice)! }),
          extensions: [MemberExt],
          tools: memberTools,
          instructions: `本对话属于群成员「${info.name}」的工作树：分支 ${info.branch}，文件夹 ${info.folder}。`,
          maxTurns: wsMaxTurns,
        },
        init: async (tx, cid) => {
          rec.conversationId = Number(cid);
          const d = await tx.doc(OwnersDoc);
          d.members = { ...(d.members ?? {}), [id]: { ...rec } };
        },
      },
      ctx,
    );
    rec.conversationId = Number(conv.id);
    memberRecs.set(id, rec);
    memberConv.set(rec.conversationId, id);
    return conv;
  }

  async function ensureChatConversation(): Promise<Conversation> {
    const snap = await h().snapshot(OwnersDoc, ctx);
    if (snap?.chat !== undefined) {
      const c = await h().conversation(snap.chat as unknown as ConversationId, ctx);
      if (c !== undefined) return syncModel(c, snap.chat as unknown as number);
    }
    const choice = roleChoice('chat');
    return h().createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: parseModel(choice.model),
          ...(thinkingOf(choice) === undefined ? {} : { thinkingLevel: thinkingOf(choice)! }),
          extensions: [ToolsExt, ChatExt],
          tools: chatTools,
          maxTurns: CHAT_MAX_TURNS,
        },
        init: async (tx, id) => {
          (await tx.doc(OwnersDoc)).chat = Number(id);
        },
      },
      ctx,
    );
  }

  // -------------------------------------------------------------------------------------------
  // 运行监督：超时、模型回退、连续失败（§12.5、D30）

  async function checkTimeout(owner: string, conv: Conversation, subId: SubmissionId): Promise<void> {
    try {
      const sub = await h().submission(subId, ctx);
      const rec = sub === undefined ? undefined : await sub.status(ctx);
      if (rec === undefined || rec.status === 'done' || rec.status === 'unanswered') return;
      const live = await h().snapshot(LiveDoc, conv.id, ctx);
      const run = live?.run;
      const parked = (live?.tools ?? []).some((t) => t.status === 'sleeping' || t.status === 'waiting');
      if (run === undefined || parked || rec.status === 'queued') {
        // 还在排队，或在等审批：不算运行时长，过一段时间再看。
        armTimer(runTimeoutMs, () => void checkTimeout(owner, conv, subId));
        return;
      }
      counters.timeouts++;
      await h().abortTask(run.taskId, ctx);
      await hub.notify({ owner, severity: 'warn', title: '后台 agent 单轮运行超时，已中止', body: `运行超过 ${Math.round(runTimeoutMs / 60000)} 分钟，已中止；相关事件请人工查看。` });
    } catch (e) {
      if (!closed) noteError(e);
    }
  }

  async function tryFallback(owner: string, conv: Conversation, failed: SettledSubmissionRecord, role: 'triage' | 'chat'): Promise<SettledSubmissionRecord> {
    const primary = roleChoice(role).model;
    let current = failed;
    for (const spec of config.models.fallback ?? []) {
      if (spec === primary) continue;
      let ref: ModelRef;
      try {
        ref = parseModel(spec);
      } catch {
        continue;
      }
      if (models?.getModel(ref.provider, ref.modelId) === undefined) continue;
      counters.fallbacks++;
      await conv.configure({ model: ref }, ctx);
      try {
        const sub = await conv.submit({ type: 'continue' }, ctx);
        current = await sub.wait(ctx);
      } catch (e) {
        if (e instanceof ConversationBusy) break;
        throw e;
      }
      const ok = current.status === 'done';
      lastFallback = { at: now(), owner, from: primary, to: spec, ok };
      if (ok || (current.reason !== 'model_error' && current.reason !== 'no_model')) break;
    }
    // 值班对话固定用 triage 模型、工作区对话固定用 chat 模型（D30）：回退只用于本轮。
    await conv.configure({ model: parseModel(primary) }, ctx);
    return current;
  }

  // -------------------------------------------------------------------------------------------
  // 实时片段（思考、回答文字、工具步骤 → agent.wsStream）：每个正在运行的工作区对话一个视图监视

  const streams = new Map<number, { s: WsStreamer; refs: number; stop: () => Promise<unknown> }>();
  /** hub 不支持 agent.wsStream（旧版本）时关掉，不再尝试。 */
  let streamOff = false;

  async function openStream(task: string, conv: Conversation): Promise<WsStreamer | undefined> {
    const send = hub.wsStream;
    if (streamOff || send === undefined) return undefined;
    const key = Number(conv.id);
    const known = streams.get(key);
    if (known !== undefined) {
      known.refs++;
      return known.s;
    }
    const s = new WsStreamer({
      task,
      send: (p) => send.call(hub, p),
      now,
      onError: (e) => {
        if ((e as { code?: unknown }).code === -32601) {
          streamOff = true;
          return true;
        }
        return false;
      },
    });
    const rec = { s, refs: 1, stop: async (): Promise<unknown> => undefined };
    streams.set(key, rec);
    try {
      const w = await conv.watch(ctx, { min: 1, max: 40 });
      s.feed(w.value as unknown as StreamView);
      w.start(async (call) => {
        if (call.kind === 'value') s.feed(call.value as unknown as StreamView);
      });
      rec.stop = () => w.stop();
    } catch (e) {
      if (!closed) noteError(e);
    }
    return s;
  }

  function closeStream(conv: Conversation): void {
    const key = Number(conv.id);
    const rec = streams.get(key);
    if (rec === undefined || --rec.refs > 0) return;
    streams.delete(key);
    rec.s.close();
    void rec.stop().catch(() => undefined);
  }

  /** 工作区对话的一轮结束：把回答记进 hub 的任务对话（经 agent.message 推给界面与手机）。 */
  async function deliverReply(task: string, conv: Conversation, subId: SubmissionId, settled: SettledSubmissionRecord, stream?: WsStreamer): Promise<void> {
    let rec: SubmissionRecord = settled;
    if (settled.status !== 'done' || settled.type !== 'input') {
      // 回退模型续上的一轮：原输入可能已经被回答
      const sub = await h().submission(subId, ctx);
      const st = sub === undefined ? undefined : await sub.status(ctx);
      if (st !== undefined) rec = st;
    }
    if (rec.status === 'done' && rec.type === 'input' && rec.answer !== undefined) {
      const answerId: EntryId = rec.answer;
      const key = `${conv.id}:${String(answerId)}`;
      if (repliedEntries.has(key)) return;
      repliedEntries.add(key);
      const entry = await conv.commit((tx) => tx.entry(answerId), ctx);
      const answer = assistantText(entry);
      // 思考文字：这一轮实时收集的（含工具调用前的几次生成）；没有时用回答条目自身的
      if (stream !== undefined) await stream.seen(Number(answerId), 1_000);
      const live = stream?.thinking();
      const own = entryThinking(entry);
      const thinking = live !== undefined && live.text.length >= own.length ? live : own.length > 0 ? { text: own } : undefined;
      if (answer.length > 0) await hub.wsSay({ task, text: answer, ...(thinking === undefined ? {} : { thinking }) });
      return;
    }
    if (rec.status === 'unanswered' && !(rec.reason === 'aborted' && closed)) {
      await hub.wsSay({ task, role: 'system', text: `后台 agent 没能完成这次回复（${rec.reason ?? '未知原因'}）；消息已保存，可以稍后再说一次。` });
    }
  }

  function supervise(owner: string, conv: Conversation, subId: SubmissionId, opts: { ws?: string } = {}): void {
    const role: 'triage' | 'chat' = opts.ws === undefined ? 'triage' : 'chat';
    const p = (async () => {
      const sub = await h().submission(subId, ctx);
      if (sub === undefined) return;
      if (runTimeoutMs > 0) armTimer(runTimeoutMs, () => void checkTimeout(owner, conv, subId));
      const stream = opts.ws === undefined ? undefined : await openStream(opts.ws, conv).catch(() => undefined);
      let settled: SettledSubmissionRecord;
      try {
        settled = await sub.wait(ctx);
        if (settled.status === 'unanswered' && (settled.reason === 'model_error' || settled.reason === 'no_model')) {
          settled = await tryFallback(owner, conv, settled, role);
        }
        if (opts.ws !== undefined) await deliverReply(opts.ws, conv, subId, settled, stream).catch((e: unknown) => noteError(e));
      } finally {
        if (stream !== undefined) closeStream(conv);
      }
      if (settled.status === 'done') {
        counters.runsDone++;
        consecutiveFailures = 0;
        return;
      }
      counters.runsFailed++;
      if (settled.reason === 'aborted' && closed) return;
      consecutiveFailures++;
      noteError(`run for ${owner} ended unanswered: ${settled.reason}${settled.detail === undefined ? '' : ` (${compactJson(settled.detail, 300)})`}`);
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && paused === undefined) {
        paused = `连续 ${consecutiveFailures} 次运行失败（最近：${settled.reason}）`;
        await hub.notify({ owner, severity: 'error', title: '后台 agent 已暂停', body: `${paused}。事件将进入摘要，重启宿主后恢复。` });
      }
    })().catch((e: unknown) => {
      if (!closed) noteError(e);
    });
    supervisors.add(p);
    void p.finally(() => supervisors.delete(p));
  }

  // -------------------------------------------------------------------------------------------
  // 审批结果 → 信号

  async function deliverApproval(answer: ApprovalAnswer): Promise<void> {
    const rec = approvals.get(answer.id);
    if (rec === undefined || harness === undefined || closed) return;
    const result = toJson(answer.result);
    try {
      await h().signal(rec.taskId as unknown as TaskId, ApprovalSignal, answer.id, { status: answer.status, ...(result === undefined ? {} : { result }) }, ctx);
      approvals.delete(answer.id);
      await h().commit(async (tx) => {
        delete (await tx.doc(ApprovalsDoc)).approvals[answer.id];
      }, ctx);
    } catch (e) {
      if (!closed) noteError(e);
    }
  }

  function onApprovalAnswered(answer: ApprovalAnswer): void {
    if (closed) return;
    if (approvals.has(answer.id)) {
      void deliverApproval(answer);
      return;
    }
    // 不认识的审批：多半不是 agent 申请的，忽略；只短暂保留以覆盖“工具尚未登记”的竞态。
    const cutoff = now() - 10 * 60 * 1000;
    for (const [k, v] of earlyAnswers) if (v.at < cutoff) earlyAnswers.delete(k);
    if (earlyAnswers.size < 100) earlyAnswers.set(answer.id, { answer, at: now() });
  }

  // -------------------------------------------------------------------------------------------
  // 事件处理

  async function handleGroup(batchId: string, owner: string, events: AoEvent[]): Promise<void> {
    const ids = events.map((e) => e.id);
    if (!events.some((e) => wantsWake(e))) {
      counters.digestOnly += events.length;
      await hub.ack(ids);
      return;
    }
    await refreshDaily();
    if (paused !== undefined) {
      counters.skippedPaused += events.length;
      await hub.ack(ids);
      return;
    }
    if (budgetExhausted()) {
      counters.skippedBudget += events.length;
      await notifyOnce('budget', {
        owner,
        severity: 'warn',
        title: '后台 agent 今日预算已用完',
        body: `今日模型花费 $${todayCost.toFixed(2)} ≥ 上限 $${config.dailyBudgetUsd}；之后的事件只做规则处理并进入摘要。`,
      });
      await hub.ack(ids);
      return;
    }
    if ((daily.wakes[owner] ?? 0) >= maxWakes) {
      counters.skippedWakes += events.length;
      await notifyOnce(`wakes:${owner}`, {
        owner,
        severity: 'warn',
        title: '后台 agent 今日唤醒次数已达上限',
        body: `${owner} 今日已唤醒 ${daily.wakes[owner] ?? 0} 次（上限 ${maxWakes}）；之后的事件进入摘要。`,
      });
      await hub.ack(ids);
      return;
    }

    const task = isTaskOwner(owner) ? await hub.task(owner) : undefined;
    const conv = await ensureDutyConversation(owner, task);
    const rec = owners.get(owner)!;
    const dutyIds = [...new Set([...events.map((e) => e.subject.brief).filter((b): b is string => b !== undefined), ...(rec.duty === undefined ? [] : [rec.duty])])];
    const duties: DutyInfo[] = [];
    for (const id of dutyIds.slice(0, 3)) {
      const d = await hub.duty(id);
      if (d !== undefined) duties.push(d);
    }
    const lastExec = events[events.length - 1]?.origin;
    const lastDuty = [...events].reverse().find((e) => e.subject.brief !== undefined)?.subject.brief ?? rec.duty;
    const project = task?.project ?? rec.project;
    const title = task?.title ?? rec.title;

    const subId = await h().commit(async (tx) => {
      const seen = await tx.doc(SeenDoc, conv.id);
      const fresh = events.filter((e) => !seen.ids.includes(e.id));
      if (fresh.length === 0) return undefined;
      const content = renderDutyInput({ owner, batchId, task: task ?? { id: owner, title, ...(project === undefined ? {} : { project }) }, duties, events: fresh });
      const id = await conv.admit(tx, { type: 'input', content, requestId: `ao:${fresh[0]!.id}` });
      seen.ids.push(...fresh.map((e) => e.id));
      if (seen.ids.length > SEEN_KEEP) seen.ids.splice(0, seen.ids.length - SEEN_KEEP);
      const d = await tx.doc(DailyDoc);
      d.wakes[owner] = (d.wakes[owner] ?? 0) + 1;
      d.runs++;
      const o = (await tx.doc(OwnersDoc)).owners[owner];
      if (o !== undefined) {
        o.title = title;
        if (project !== undefined) o.project = project;
        if (lastExec !== undefined) o.exec = lastExec;
        if (lastDuty !== undefined) o.duty = lastDuty;
      }
      return id;
    }, ctx);

    rec.title = title;
    if (project !== undefined) rec.project = project;
    if (lastExec !== undefined) rec.exec = lastExec;
    if (lastDuty !== undefined) rec.duty = lastDuty;

    if (subId === undefined) {
      counters.duplicates += events.length;
    } else {
      counters.submitted++;
      daily.wakes[owner] = (daily.wakes[owner] ?? 0) + 1;
      daily.runs++;
      supervise(owner, conv, subId);
    }
    // 已持久提交（或早已处理过）才 ack；ack 失败时 hub 重投，按 SeenDoc 去重。
    await hub.ack(ids);
  }

  /** 工作区消息（W3）：唤醒这个任务的工作区对话，带上上次以来的对话；回答在这一轮结束时记进 hub。 */
  /** 工作区对话的模型能否看图（pi-ai 目录里的 input 含 image）。 */
  function wsSeesImages(): boolean {
    try {
      const ref = parseModel(roleChoice('chat').model);
      return models?.getModel(ref.provider, ref.modelId)?.input.includes('image') === true;
    } catch {
      return false;
    }
  }

  /** 新消息附件里的图片（png / jpg / webp / gif，每张不超过 5 MB，最多 4 张）：经 hub 在工作区所在的机器上读出字节。 */
  async function attachedImages(task: string, posts: readonly WorkspacePost[]): Promise<{ path: string; data: string; mimeType: string }[]> {
    const want = posts.flatMap((p) => p.attachments ?? []).filter((a) => imageMime(a) !== undefined && (a.size === undefined || a.size <= IMAGE_INLINE_MAX));
    if (want.length === 0 || !wsSeesImages()) return [];
    const out: { path: string; data: string; mimeType: string }[] = [];
    for (const a of want.slice(0, IMAGE_INLINE_COUNT)) {
      try {
        const chunks: Buffer[] = [];
        for (let offset = 0; ; ) {
          const r = await hub.wsFs({ task, op: 'read', path: a.path, offset, length: IMAGE_INLINE_MAX });
          if (r['ok'] !== true || Number(r['size'] ?? 0) > IMAGE_INLINE_MAX) break;
          const buf = Buffer.from(String(r['data'] ?? ''), 'base64');
          chunks.push(buf);
          offset += buf.length;
          if (r['eof'] === true || buf.length === 0) {
            out.push({ path: a.path, data: Buffer.concat(chunks).toString('base64'), mimeType: imageMime(a)! });
            break;
          }
        }
      } catch (e) {
        // 读不到就只给路径，模型可以自己用工具读
        noteError(e);
      }
    }
    return out;
  }

  async function handleWorkspace(task: string, events: AoEvent[]): Promise<void> {
    const ids = events.map((e) => e.id);
    await refreshDaily();
    // 只有后台结果通知（V2）时，说明文字里不说“这条消息”
    const what = events.every((e) => typeof e.payload['notice'] === 'string') ? '后台工作的结果通知' : '这条消息';
    const refuse = async (key: string, why: string): Promise<void> => {
      // 不调用模型时也要给用户一个说法（每天每个工作区每种原因一次）
      if (await onceToday(key)) await hub.wsSay({ task, role: 'system', text: why });
      await hub.ack(ids);
    };
    if (paused !== undefined) {
      counters.skippedPaused += events.length;
      return refuse(`ws-paused:${task}`, `后台 agent 已暂停（${paused}），${what}没有交给模型；重启宿主后恢复。`);
    }
    if (budgetExhausted()) {
      counters.skippedBudget += events.length;
      return refuse(`ws-budget:${task}`, `后台 agent 今日预算已用完（$${todayCost.toFixed(2)}），${what}没有交给模型。`);
    }
    if ((daily.wakes[task] ?? 0) >= maxWakes) {
      counters.skippedWakes += events.length;
      return refuse(`ws-wakes:${task}`, `这个工作区今天已唤醒后台 agent ${daily.wakes[task] ?? 0} 次（上限 ${maxWakes}），${what}没有交给模型。`);
    }
    let view: Awaited<ReturnType<AgentHubApi['wsInfo']>>;
    try {
      view = await hub.wsInfo(task);
    } catch (e) {
      // 任务已不存在：确认掉，免得反复重投
      if (/unknown task/.test(errText(e))) {
        await hub.ack(ids);
        return;
      }
      throw e;
    }
    wsPlaces.set(task, { exec: view.exec, ...(view.project === undefined ? {} : { project: view.project }) });
    const conv = await ensureWsConversation(task, view.title);
    try {
      await syncPlugins(task, conv, view);
    } catch (e) {
      // 插件工具配置不进去不影响这一轮的其他工具
      noteError(e);
    }
    const rec = wsRecs.get(task)!;
    const lines = await hub.wsMessages({ task, after: rec.lastMessage, limit: WS_CONTEXT_MESSAGES });
    const posts: WorkspacePost[] = events.map((e) => {
      const p = e.payload;
      if (typeof p['timer'] === 'string') return { timer: p['timer'], text: String(p['text'] ?? '') };
      // 后台工作的结果（批次、作业、审批答复、授权结束，V2）
      if (typeof p['notice'] === 'string') return { notice: String(p['kind'] ?? 'notice'), text: p['notice'] };
      const files = attachmentsOf(p['attachments']);
      return { message: Number(p['message']), text: String(p['text'] ?? ''), ...(files.length === 0 ? {} : { attachments: files }) };
    });
    // 能看图的模型：附件里的图片直接作为图片内容给它（在事务外读，读不到就只给路径）
    const images = await attachedImages(task, posts);
    // 新消息本身单独给出，不在对话记录里重复
    const fresh = new Set(posts.map((p) => p.message).filter((m): m is number => m !== undefined));
    const context = lines.filter((m) => !fresh.has(m.id));
    const last = Math.max(rec.lastMessage, ...lines.map((m) => m.id));
    const subId = await h().commit(async (tx) => {
      const seen = await tx.doc(SeenDoc, conv.id);
      const freshEvents = events.filter((e) => !seen.ids.includes(e.id));
      if (freshEvents.length === 0) return undefined;
      const body = renderWorkspaceInput({ view, lines: context, posts, images: new Set(images.map((i) => i.path)) });
      const content = images.length === 0 ? body : [{ type: 'text' as const, text: body }, ...images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType }))];
      const id = await conv.admit(tx, { type: 'input', content, requestId: `ao:${freshEvents[0]!.id}` });
      seen.ids.push(...freshEvents.map((e) => e.id));
      if (seen.ids.length > SEEN_KEEP) seen.ids.splice(0, seen.ids.length - SEEN_KEEP);
      const d = await tx.doc(DailyDoc);
      d.wakes[task] = (d.wakes[task] ?? 0) + 1;
      d.runs++;
      const doc = await tx.doc(OwnersDoc);
      const w = doc.ws?.[task];
      if (w !== undefined) {
        w.lastMessage = last;
        w.title = view.title;
      }
      return id;
    }, ctx);
    rec.lastMessage = last;
    rec.title = view.title;
    if (subId === undefined) counters.duplicates += events.length;
    else {
      counters.submitted++;
      daily.wakes[task] = (daily.wakes[task] ?? 0) + 1;
      daily.runs++;
      supervise(task, conv, subId, { ws: task });
    }
    await hub.ack(ids);
  }

  let pumpChain: Promise<void> = Promise.resolve();
  let pumpQueued = false;

  async function pumpOnce(): Promise<void> {
    if (closed || harness === undefined) return;
    const claim = await hub.claim(CLAIM_LIMIT);
    if (claim.events.length === 0) return;
    counters.claimed += claim.events.length;
    const groups = new Map<string, AoEvent[]>();
    for (const e of claim.events) {
      const list = groups.get(e.owner);
      if (list === undefined) groups.set(e.owner, [e]);
      else list.push(e);
    }
    for (const [owner, events] of groups) {
      // 工作区消息（W3）进这个任务的工作区对话；其余事件照旧进值班对话
      const posts = events.filter((e) => e.type === EventTypes.agentPost);
      const rest = events.filter((e) => e.type !== EventTypes.agentPost);
      try {
        if (posts.length > 0) await handleWorkspace(owner, posts);
      } catch (e) {
        // 不 ack：hub 会重投；pi-durable 按事件 ID 去重。
        noteError(e);
      }
      if (rest.length === 0) continue;
      try {
        await handleGroup(claim.batchId, owner, rest);
      } catch (e) {
        // 不 ack：hub 会重投；pi-durable 按事件 ID 去重。
        noteError(e);
      }
    }
  }

  function pump(): Promise<void> {
    const next = pumpChain.then(pumpOnce, pumpOnce);
    pumpChain = next.catch((e: unknown) => noteError(e));
    return next;
  }

  function onAvailable(): void {
    if (closed || !started || pumpQueued) return;
    pumpQueued = true;
    void pumpChain.then(() => {
      pumpQueued = false;
      return pump();
    }).catch((e: unknown) => noteError(e));
  }

  // -------------------------------------------------------------------------------------------

  const self: AgentHost = {
    async start() {
      if (started) return;
      const m = deps.models ?? (await import('@earendil-works/pi-ai/providers/all')).builtinModels();
      if ((config.providers ?? []).length > 0) {
        // 自定义 OpenAI 兼容服务（W3）：需要可变的模型目录
        if (!('setProvider' in m)) throw new Error('agent-host: custom providers need a mutable model catalog');
        registerCustomProviders(m as MutableModels, config.providers);
      }
      models = withFetch(m, deps.fetch ?? fetchVia(deps.proxy ?? (() => process.env['AO_PROXY'])));
      for (const spec of [config.models.default.model, ...Object.values(config.models.roles ?? {}).map((c) => c.model)]) {
        const ref = parseModel(spec); // 配置错误尽早暴露
        if (models.getModel(ref.provider, ref.modelId) === undefined) noteError(`model ${spec} is not in the pi-ai catalog`);
      }
      let storage: Storage;
      if (deps.storage === 'memory') {
        storage = new MemoryStorage();
      } else {
        await mkdir(config.storageDir, { recursive: true, mode: 0o700 });
        await assertLocalDisk(config.storageDir, deps.fsType ?? defaultFsTypeProbe);
        const { openNodeSqliteStorage } = await import('@earendil-works/pi-durable/storage/sqlite/node');
        storage = await openNodeSqliteStorage(join(config.storageDir, 'durable.sqlite'));
      }
      const registry = createRegistry();
      registryRef = registry;
      registry.install(ToolsExt);
      registry.install(DutyExt);
      registry.install(ChatExt);
      registry.install(MemberExt);
      registry.install(WsExt);
      registry.install(pluginsExt);
      // 交付关卡的清单检查（P3 C6）：hub 经 host.complete 借用 agent 的模型做一次性补全
      const serve = (hub as Partial<DutyHubApi>).serve;
      if (typeof serve === 'function') serve.call(hub, 'host.complete', async (p: unknown) => ({ text: await self.complete(p as { system: string; user: string }) }));
      harness = await Harness.open(
        storage,
        {
          models,
          registry,
          settings,
          // 工作区对话的执行环境（D46）：文件与命令经 hub 到工作区所在的机器；值班与问答对话没有
          env: async (target) => {
            // 成员的开发对话：文件与命令经 hub 到他的工作树（hub 按成员工作区核对路径，命令在沙箱里）
            const mid = memberConv.get(Number(target.conversationId));
            const mrec = mid === undefined ? undefined : memberRecs.get(mid);
            if (mid !== undefined && mrec !== undefined) return new WsExecEnv({ hub, task: mid, folder: mrec.folder, exec: mrec.exec });
            const task = wsConv.get(Number(target.conversationId));
            if (!piMode || task === undefined) return undefined;
            let place = wsPlaces.get(task);
            if (place === undefined) {
              const v = await hub.wsInfo(task);
              place = { exec: v.exec, ...(v.project === undefined ? {} : { project: v.project }) };
              wsPlaces.set(task, place);
            }
            if (place.project === undefined) return undefined;
            return new WsExecEnv({ hub, task, folder: place.project, exec: place.exec });
          },
          ...(deps.now === undefined ? {} : { now: deps.now }),
          onReport: (r: Report) => {
            reports.push({ at: now(), kind: r.kind, message: errText(r.error) });
            if (reports.length > 20) reports.shift();
          },
        },
        ctx,
      );
      const o = await harness.snapshot(OwnersDoc, ctx);
      for (const [owner, rec] of Object.entries(o?.owners ?? {})) {
        owners.set(owner, { ...rec });
        convOwner.set(rec.conversationId, owner);
      }
      for (const [task, rec] of Object.entries(o?.ws ?? {})) {
        wsRecs.set(task, { ...rec });
        wsConv.set(rec.conversationId, task);
      }
      for (const [task, id] of Object.entries(o?.guests ?? {})) guestConv.set(id, task);
      for (const [id, rec] of Object.entries(o?.members ?? {})) {
        memberRecs.set(id, { ...rec });
        memberConv.set(rec.conversationId, id);
      }
      const a = await harness.snapshot(ApprovalsDoc, ctx);
      for (const [id, rec] of Object.entries(a?.approvals ?? {})) approvals.set(id, { ...rec });
      const d = await harness.snapshot(DailyDoc, ctx);
      if (d !== undefined) daily = JSON.parse(JSON.stringify(d)) as DailyState;
      hub.onApprovalAnswered(onApprovalAnswered);
      hub.onAvailable(onAvailable);
      harness.resume();
      started = true;
      // 上次进程留下的未结束输入：继续监督（超时、回退、失败计数）。
      for (const s of (await harness.inspect(ctx)).submissions) {
        const ws = s.type === 'input' ? wsConv.get(Number(s.conversationId)) : undefined;
        const owner = s.type === 'input' ? (convOwner.get(Number(s.conversationId)) ?? ws) : undefined;
        const conv = owner === undefined ? undefined : await harness.conversation(s.conversationId, ctx);
        if (owner !== undefined && conv !== undefined) supervise(owner, conv, s.id, ws === undefined ? {} : { ws });
      }
      await pump();
    },

    pump,

    async ask(owner, question, opts) {
      if (!started) throw new Error('agent-host: not started');
      await refreshDaily();
      if (budgetExhausted()) return `（后台 agent 今日预算已用完：$${todayCost.toFixed(2)}，未调用模型）`;
      if (opts?.member !== undefined) {
        // 共享群里“开发”成员：在他自己的工作树里改文件、在沙箱里运行命令；独立对话
        const m = opts.member;
        const mconv = await ensureMemberConversation(m.workspace.id, { task: owner, name: m.name, folder: m.workspace.folder, branch: m.workspace.branch, exec: m.workspace.exec });
        const before = await convUsage(mconv);
        const head = `[共享群成员「${m.name}」的请求。你只代表他在工作树 ${m.workspace.folder}（分支 ${m.workspace.branch}）里工作：文件工具只能用这个文件夹里的路径，bash 在沙箱里运行（没有网络），不能提交作业；不要 git commit（系统会在回答后提交）。用中文，第一行先给一句结论。]`;
        const msub = await mconv.submit({ type: 'input', content: `${head}\n${question}` }, ctx);
        const mset = await msub.wait(ctx);
        await reportUsage(mconv, before, opts.onUsage);
        if (mset.status !== 'done' || mset.type !== 'input') return `（未回答：${mset.reason ?? mset.status}）`;
        const mentry = await mconv.commit((tx) => tx.entry(mset.answer), ctx);
        return assistantText(mentry);
      }
      if (opts?.guest !== undefined) {
        // 共享群里“问答”成员的提问：只读、只限这个任务、独立对话
        const info = await hub.wsInfo(owner);
        guestInfo.set(owner, { exec: info.exec, title: info.title, ...(info.project === undefined ? {} : { project: info.project }) });
        const gconv = await ensureGuestConversation(owner);
        const gbefore = await convUsage(gconv);
        const head = `[共享群成员「${opts.guest}」的提问。你只能回答关于任务「${info.title}」的问题，只能用只读工具查看这个任务的作业、日志和项目文件；不要提及或推测其他任务、其他人的信息；不能执行任何操作，需要操作时请对方找任务主人。用中文，先给一句结论，少用内部 ID 和工具名。]`;
        const gsub = await gconv.submit({ type: 'input', content: `${head}\n${question}` }, ctx);
        const gset = await gsub.wait(ctx);
        await reportUsage(gconv, gbefore, opts.onUsage);
        if (gset.status !== 'done' || gset.type !== 'input') return `（未回答：${gset.reason ?? gset.status}）`;
        const gentry = await gconv.commit((tx) => tx.entry(gset.answer), ctx);
        return assistantText(gentry);
      }
      const conv = await ensureChatConversation();
      const rec = owners.get(owner);
      const head = `[提问来自 ${isTaskOwner(owner) ? '任务' : '会话'} ${owner}${rec === undefined ? '' : `「${rec.title}」`}]`;
      const sub = await conv.submit({ type: 'input', content: `${head}\n${question}` }, ctx);
      const settled = await sub.wait(ctx);
      if (settled.status !== 'done' || settled.type !== 'input') return `（未回答：${settled.reason ?? settled.status}）`;
      const answerId = settled.answer;
      const entry = await conv.commit((tx) => tx.entry(answerId), ctx);
      return assistantText(entry);
    },

    async complete(req) {
      if (!started || models === undefined) throw new Error('agent-host: not started');
      await refreshDaily();
      if (budgetExhausted()) throw new Error(`后台 agent 今日预算已用完（$${todayCost.toFixed(2)}），没有调用模型`);
      const ref = parseModel(roleChoice('triage').model);
      const model = models.getModel(ref.provider, ref.modelId);
      if (model === undefined) throw new Error(`model ${modelName(ref)} is not in the catalog`);
      const r = await models.completeSimple(model, { systemPrompt: req.system, messages: [{ role: 'user', content: req.user, timestamp: now() }] }, { maxTokens: 4_096 });
      if (r.stopReason === 'error' || r.stopReason === 'aborted') throw new Error(r.errorMessage ?? r.stopReason);
      return r.content
        .filter((b): b is { type: 'text'; text: string } => (b as { type?: string }).type === 'text')
        .map((b) => b.text)
        .join('');
    },

    status() {
      const choice = (role: 'triage' | 'chat'): string => `${roleChoice(role).model}${roleChoice(role).thinking === undefined ? '' : ` (${roleChoice(role).thinking})`}`;
      return {
        host: hostname(),
        pid: process.pid,
        storage: deps.storage === 'memory' ? 'memory' : join(config.storageDir, 'durable.sqlite'),
        started,
        closed,
        paused: paused ?? null,
        models: { triage: choice('triage'), chat: choice('chat'), fallback: config.models.fallback ?? [] },
        conversations: Object.fromEntries([...owners].map(([owner, r]) => [owner, { conversation: r.conversationId, title: r.title, project: r.project, exec: r.exec, duty: r.duty }])),
        workspaces: Object.fromEntries([...wsRecs].map(([task, r]) => [task, { conversation: r.conversationId, title: r.title, lastMessage: r.lastMessage }])),
        today: { day: daily.day, costUsd: Number(todayCost.toFixed(4)), runs: daily.runs, wakes: { ...daily.wakes } },
        limits: { dailyBudgetUsd: config.dailyBudgetUsd ?? null, maxWakesPerTaskPerDay: maxWakes, runTimeoutMs },
        pendingApprovals: [...approvals].map(([id, r]) => ({ id, owner: r.owner, title: r.title, at: r.at })),
        runningRuns: supervisors.size,
        counters: { ...counters },
        lastError: lastError ?? null,
        lastFallback: lastFallback ?? null,
        reports: reports.slice(-5),
      };
    },

    async whenSettled() {
      while (supervisors.size > 0) await Promise.allSettled([...supervisors]);
    },

    async close() {
      if (closed) return;
      closed = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const r of streams.values()) {
        r.s.close();
        void r.stop().catch(() => undefined);
      }
      streams.clear();
      const hs = harness;
      // 先关 harness（运行中的任务停在检查点，下次启动续跑），再取消宿主自己的等待。
      if (hs !== undefined) await hs.close(BACKGROUND_CONTEXT);
      closer.abort();
      await Promise.allSettled([...supervisors]);
    },
  };
  return self;
}
