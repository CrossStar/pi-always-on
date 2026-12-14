// 后台 agent 的工作区动作（W3；ao-desk design/workspace.md §5）：agent 宿主经 agent.ws* 调用，hub 在这里按风险等级判定。
// 风险等级与默认处理（判定都在 hub，宿主绕不过去）：
//   read（列目录、读文件、读交代与授权）          直接做；路径限工作区文件夹，或用户在对话里给过的绝对路径
//   spend（批量处理、续跑、提交作业、设定时、取消定时） 用户在场 → 直接做；
//                                               否则用户本人在这段对话里、N 分钟内（默认 30）明确要求过这件事（cite）→ 直接做；
//                                               否则走审批：先找匹配的长期授权（用掉一次、记 kernel.grant.used），没有就发审批卡
//   reversible（重做失败项）                     cite 有效 → 直接做；否则审批（授权 docs.redo 可自动批准）
//   reversible（写文件）                         只写进 <文件夹>/输出/ 或 <文件夹>/outputs/，不覆盖已有文件 → 直接做
//   reversible（产出，V3）                      存进 hub（有版本，旧版保留），副本只写 <文件夹>/输出/ → 直接做；
//                                               更新只替换这个产出自己写过的副本（路径由 hub 记录，agent 指定不了）
//   irreversible（停止作业）                     只看授权（stop），没有就发审批卡；在场与 cite 都不算
//   owner（提议新授权）                          总是发审批卡（研究类：只能在主设备上批，手机不能放宽）
//   external（对外发送）                         目前没有这类工具；以后加的一律每次问
// cite 规则：agent 引用一条用户消息（ID + 原文片段）。hub 核对：属于本任务、是用户发的、在窗口内、片段确实出现在原文里，
// 且这条消息还没被用来做过同一类动作（每条消息每类动作最多一次）。“是否正好是这件事”由模型判断，hub 只做可核对的部分，
// 依据写进卡片与审计（via = request:<消息 ID>）。
// 所有执行都经 hub.executeAction（与审批通过后、授权自动批准时同一条路径），执行后在对话里记一张卡片。

import { isAbsAny, joinLike, pathFor, resolveUnder, type ResolvedPath, type ResolveResult } from '../common/exec-path.ts';
import { RpcError, RpcErrorCode } from '../rpc/peer.ts';
import { parseDelay } from './timers.ts';
import type { AgentMessage, Conversation, MessageAttachment, MessageRole } from './conversation.ts';
import type { AdmissionDecision, ApprovalRequest } from './interfaces.ts';
import type { Grant } from './grants.ts';
import type { Approval, HubStore, Risk, Task } from './store.ts';
import {
  ARTIFACT_INPUT_TYPES,
  ARTIFACT_TYPE_LABEL,
  ArtifactError,
  artifactNote,
  artifactPayload,
  artifactTitle,
  codeFileName,
  fileKindLabel,
  MAX_FILE_BYTES,
  OFFICE_KINDS,
  officeSource,
  pathPayload,
  renderOffice,
  type Artifact,
  type ArtifactInputType,
  type ArtifactPayload,
  type ArtifactStore,
  type ArtifactType,
  type OfficeKind,
} from './artifacts.ts';
import { notEnabledError, REMOTE_COMPUTE } from './extensions.ts';
import { packNotEnabledError } from './packs.ts';
import { failureLines, type DeliverResult } from './gates.ts';
import type { AgentPluginView, PluginStore } from '../plugins/store.ts';
import type { DatasetStore } from '../datasets/store.ts';
import { schemaErrors, type ToolRunResult } from '../plugins/runtime.ts';
import { PLATFORM_OP_TITLE, PLATFORM_OPS, type PlatformOp } from './platform.ts';

/** 工作区的出口目录名（只往这里写）。 */
export const OUTPUT_DIRS = ['输出', 'outputs'] as const;
/** 默认的 cite 窗口：用户的消息在这么久之内才算“刚要求过”。 */
export const DEFAULT_REQUEST_WINDOW_MS = 30 * 60_000;
const WRITE_EXTS = /\.(txt|md|csv|tsv|json)$/i;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const DOCS_FORMATS = /\.(txt|md|docx|pdf|png|jpe?g|bmp|tiff?|webp|xlsx|xlsm|pptx)$/i;
/** ws_doc read 交给 agent 的页面图片：张数与总字节上限。 */
const DOC_IMAGES_MAX = 8;
const DOC_IMAGES_MAX_BYTES = 8 * 1024 * 1024;
const JOB_CATEGORIES = ['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'];

// ---------------------------------------------------------------------------------------------
// 宿主与 hub 之间的数据形状（agent-host/api.ts 引用这里）

export interface WorkspaceInfo {
  task: string;
  title: string;
  project?: string;
  /** 文件与命令所在的 exec。 */
  exec: string;
  /** 用户此刻是否在场（任务主驾驶在场，或图形客户端在前台）。 */
  present: boolean;
  grants: { id: string; action: string; label: string; remaining?: number; expiresAt?: number }[];
  duties: { id: string; title: string; fields: Record<string, unknown> }[];
  /** cite 窗口（分钟）。 */
  requestWindowMinutes: number;
  outputDirs: string[];
  /** 可以用 ws_run exec 提交作业的远程机器（只在“远程计算”扩展启用且有远程执行端时给出，V4）。 */
  machines?: string[];
  /** 本工作区启用的插件（D44）：每个工具在 agent 里名为 <插件>__<工具>。没有启用插件时省略。 */
  plugins?: AgentPluginView[];
  /** 插件说明与常驻技能文档（进系统提示，总长有上限）。 */
  pluginPrompt?: string;
  /** 生效的工作规则（C7，进系统提示，总长有上限）。没有时省略。 */
  rulesPrompt?: string;
  /** bash 工具实际用的 shell（工作区所在的机器报告的）：Windows 上没有 Git Bash 时是 PowerShell。问不到时省略。 */
  shell?: { kind: 'bash' | 'sh' | 'powershell' | 'cmd'; label: string };
}

export interface WorkspaceMessage {
  id: number;
  role: MessageRole;
  text: string;
  card?: Record<string, unknown>;
  /** 用户消息附带的文件（工作区文件夹里的相对路径）。 */
  attachments?: MessageAttachment[];
  at: number;
}

export type WsAction =
  | { kind: 'batch.create'; name: string; instruction: string; schema: Record<string, unknown>; dir?: string; files?: string[] }
  | { kind: 'batch.resume'; batch: string; onlyFailed?: boolean }
  | { kind: 'run.submit'; name: string; category: string; command: string | string[]; cwd?: string; launcher?: string; exec?: string }
  | { kind: 'job.stop'; job: string }
  | { kind: 'timer.create'; text: string; in?: string; at?: number; cron?: string; tz?: string; command?: { command: string | string[]; cwd?: string; category?: string } }
  | { kind: 'timer.cancel'; timer: string }
  | { kind: 'file.write'; path: string; content: string }
  | {
      kind: 'artifact.create';
      type: ArtifactInputType;
      title?: string;
      content?: string;
      language?: string;
      chart?: unknown;
      table?: unknown;
      sheets?: unknown;
      slides?: unknown;
      path?: string;
      filename?: string;
      note?: string;
      /** 做完就交付（先过关卡，C6）。 */
      deliver?: boolean;
      tags?: string[];
    }
  | { kind: 'artifact.update'; id: string; type?: ArtifactInputType; title?: string; content?: string; language?: string; chart?: unknown; table?: unknown; sheets?: unknown; slides?: unknown; path?: string; note?: string; deliver?: boolean; tags?: string[] }
  /** 交付产出（C6）：先跑本工作区启用的插件里匹配的关卡；拦截的关卡不通过时不交付。 */
  | { kind: 'artifact.deliver'; id: string; tags?: string[] }
  /** 规则记忆（C7）：提议一条规则（用户确认后生效）、列出。 */
  | { kind: 'rule.propose'; text: string; scope?: string; reason: string; source?: 'conversation' | 'demonstration'; message?: number }
  | { kind: 'rule.list' }
  /** 监测与触发（C8）。 */
  | { kind: 'trigger.create'; title: string; watch: Record<string, unknown>; say: string }
  | { kind: 'trigger.list' }
  | { kind: 'trigger.remove'; id: string }
  /** 数据集（C9）：list / describe / query / stats 只读；create / upsert / delete 同 spend（插件声明 agentWritable 的直接做）。 */
  | {
      kind: 'dataset';
      op: DatasetOp;
      id?: string;
      where?: Record<string, unknown>;
      select?: string[];
      orderBy?: string | string[];
      limit?: number;
      offset?: number;
      rows?: Record<string, unknown>[];
      title?: string;
      description?: string;
      schema?: Record<string, unknown>;
      column?: string;
      groupBy?: string;
    }
  | { kind: 'grant.propose'; action: string; maxUses?: number; expiresIn?: string; condition?: Record<string, unknown>; reason: string }
  /** 运行本工作区启用的插件工具（D44）：read / compute 直接做，write 同 spend（在场、cite、授权 plugin.write、否则审批）。 */
  | { kind: 'plugin.tool'; plugin: string; tool: string; input: Record<string, unknown> }
  /** 平台通用工具（参数表、两表对比、对标、敏感性、情景）：计算与只写 输出/ 下的结果和产出，直接做。 */
  | { kind: 'platform'; op: PlatformOp; args: Record<string, unknown> };

export type DatasetOp = 'list' | 'describe' | 'query' | 'stats' | 'create' | 'upsert' | 'delete';
export const DATASET_OPS: readonly DatasetOp[] = ['list', 'describe', 'query', 'stats', 'create', 'upsert', 'delete'];
const DATASET_WRITES: readonly DatasetOp[] = ['create', 'upsert', 'delete'];

export type WsKind = WsAction['kind'];
export const WS_KINDS: readonly WsKind[] = [
  'batch.create',
  'batch.resume',
  'run.submit',
  'job.stop',
  'timer.create',
  'timer.cancel',
  'file.write',
  'artifact.create',
  'artifact.update',
  'artifact.deliver',
  'grant.propose',
  'plugin.tool',
  'rule.propose',
  'rule.list',
  'trigger.create',
  'trigger.list',
  'trigger.remove',
  'dataset',
  'platform',
];

/** 引用的用户消息：ID 与原文片段。 */
export interface WsCite {
  message: number;
  quote: string;
}

export interface WsActResult {
  /** done：已执行；approval：已发审批卡，等用户；denied：被规则拒绝；failed：执行出错。 */
  status: 'done' | 'approval' | 'denied' | 'failed';
  text: string;
  /** 执行依据：present | request:<消息 ID> | grant:<授权 ID> | direct。 */
  via?: string;
  result?: unknown;
  approval?: string;
}

/** 门：direct（规则本身就是保护）、spend、reversible、irreversible、owner（只能本人放宽）。 */
type Gate = 'direct' | 'spend' | 'reversible' | 'irreversible' | 'owner';

interface Plan {
  gate: Gate;
  risk: Risk;
  action: Record<string, unknown>;
  title: string;
  evidence: string[];
}

/** hub 提供给工作区动作的能力（HubService 实现）。 */
export interface WorkspaceHub {
  readonly store: HubStore;
  readonly conversation: Conversation;
  /** 产出（V3）。 */
  readonly artifacts: ArtifactStore;
  /** 插件（D44）。 */
  readonly plugins: PluginStore;
  /** 数据集（C9）。 */
  readonly datasets: DatasetStore;
  workspaceExec(task: string): string;
  /** 某个领域包是否启用（config.json 的 packs）。 */
  hasPack(name: string): boolean;
  /** exec 名是否指本机（V4）。 */
  isLocalExec(name: string): boolean;
  /** 用户自己的机器：本机或经中继主动连出的电脑（T3），不属于“远程计算”扩展。 */
  isOwnMachine(name: string): boolean;
  /** 主动连出的电脑此刻离线（T3）。 */
  execOffline(name: string): boolean;
  /** 除本机与用户电脑外已配置的执行端。 */
  remoteExecs(): string[];
  /** 扩展是否启用（V4）。 */
  extensionEnabled(id: string): boolean;
  userPresent(task: string): boolean;
  activeGrants(owner: string): Grant[];
  grantLabel(action: string): string;
  grantActionIds(): string[];
  admitFor(method: string, params: Record<string, unknown>, owner: string): AdmissionDecision;
  prepareFor(method: string, params: Record<string, unknown>): Record<string, unknown>;
  requestOps(req: ApprovalRequest): { approval: Approval; grant?: Grant; done?: Promise<unknown> };
  executeAction(action: Record<string, unknown>): Promise<unknown>;
  callExec<T = unknown>(exec: string, method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  locateJob(raw: string): Promise<{ exec: string; id: string }>;
  requestWindowMs(): number;
  /** 读包管理的、属于任务的对象（例如批次结果，V2）。 */
  workspaceRead(task: string, kind: string, id: string, opts: { maxChars?: number }): Promise<Record<string, unknown>>;
  /** 工作区的生效规则（C7）在系统提示里的一段。 */
  rulesPrompt(task: string): string | undefined;
  /** 触发器（C8）属于哪个工作区。 */
  triggerTask(id: string): string | undefined;
}

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

/** 一条已解析的路径（执行端或本地回退给的）是否可用：在文件夹里，或是用户在对话里给过的路径（或其下）。返回执行端写法的绝对路径。 */
export function pickScoped(it: ResolvedPath, project: string | undefined, userTexts: readonly string[]): string {
  if (it.error !== undefined) throw bad(it.error);
  if (it.inside) return it.path;
  // 用户给过的路径：它本身或它的某个上级目录（至少两级，避免 "/" 之类；盘符不算一级）出现在用户的消息里
  if (it.ancestors.some((cur) => userTexts.some((t) => t.includes(cur)))) return it.path;
  throw bad(`${it.raw.trim()} is outside the workspace folder${project === undefined ? '' : ` ${project}`} and the user has not given this path in the conversation`);
}

/**
 * 工作区里的路径（hub 本地按文件夹写法解析；执行端在线时 WorkspaceActions 改由执行端解析，见 #resolve）：
 * 相对路径按文件夹解析（不许 ..）；绝对路径要在文件夹里，或是用户在对话里给过的路径（或其下）。
 */
export function scopedPath(raw: string | undefined, project: string | undefined, userTexts: readonly string[]): string {
  const r = resolveUnder(pathFor(project ?? raw?.trim() ?? ''), project, [raw ?? '']);
  return pickScoped(r.items[0]!, project, userTexts);
}

/** 写文件的目标：必须落在 <文件夹>/输出/ 或 <文件夹>/outputs/ 之下，扩展名为 txt/md/csv/tsv/json。绝对路径由调用方先换成相对路径（执行端解析），这里的本地换算只是回退。 */
export function outputTarget(raw: string, project: string | undefined): { sub: string; rel: string } {
  if (project === undefined) throw bad('this workspace has no folder, so there is no outputs directory to write to');
  if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) throw bad('path is required');
  let p = raw.trim();
  if (isAbsAny(p)) {
    const it = resolveUnder(pathFor(project), project, [p]).items[0]!;
    if (it.error !== undefined || !it.inside) throw bad(`writes are only allowed under ${joinLike(project, OUTPUT_DIRS[0])} or ${joinLike(project, OUTPUT_DIRS[1])}`);
    p = it.rel ?? '';
  }
  const parts = p.split(/[\\/]+/).filter((x) => x !== '' && x !== '.');
  if (parts.includes('..')) throw bad(`path ${raw} must not contain ".."`);
  const sub = parts[0];
  if (sub === undefined || !(OUTPUT_DIRS as readonly string[]).includes(sub) || parts.length < 2) {
    throw bad(`writes are only allowed under ${OUTPUT_DIRS.map((d) => `${d}/`).join(' or ')} of the workspace folder (e.g. ${OUTPUT_DIRS[0]}/成绩表.csv)`);
  }
  const rel = parts.slice(1).join('/');
  if (!WRITE_EXTS.test(rel)) throw bad('only .txt, .md, .csv, .tsv and .json files can be written');
  return { sub, rel };
}

/** cite 是否成立；不成立时返回原因。 */
export function citeProblem(msg: AgentMessage | undefined, task: string, quote: string, now: number, windowMs: number): string | undefined {
  if (msg === undefined || msg.task !== task) return 'the cited message is not in this conversation';
  if (msg.role !== 'user') return 'the cited message was not written by the user';
  if (now - msg.at > windowMs) return `the cited message is older than ${Math.round(windowMs / 60_000)} minutes`;
  const q = quote.trim();
  if (q.length < 2) return 'quote the user\'s words that ask for this action';
  if (!msg.text.includes(q)) return 'the quote does not appear in the cited message';
  return undefined;
}

function str(v: unknown, what: string, max = 2_000): string {
  if (typeof v !== 'string' || v.trim().length === 0) throw bad(`${what} is required`);
  return v.trim().slice(0, max);
}

function commandText(c: string | string[]): string {
  return typeof c === 'string' ? c : c.join(' ');
}

/** 产出的核对错误转成参数错误（原样交给模型改正）。 */
function artifactArgs<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ArtifactError) throw bad(error.message);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------

export class WorkspaceActions {
  readonly #hub: WorkspaceHub;
  readonly #now: () => number;

  constructor(hub: WorkspaceHub, now: () => number = Date.now) {
    this.#hub = hub;
    this.#now = now;
  }

  #task(id: string): Task {
    const t = this.#hub.store.task(id);
    if (t === undefined) throw bad(`unknown task ${id}`);
    return t;
  }

  info(taskId: string): WorkspaceInfo {
    const t = this.#task(taskId);
    const out: WorkspaceInfo = {
      task: t.id,
      title: t.title,
      exec: this.#hub.workspaceExec(t.id),
      present: this.#hub.userPresent(t.id),
      grants: this.#hub.activeGrants(t.id).map((g) => {
        const r: WorkspaceInfo['grants'][number] = { id: g.id, action: g.action, label: this.#hub.grantLabel(g.action) };
        if (g.maxUses !== undefined) r.remaining = Math.max(0, g.maxUses - g.used);
        if (g.expiresAt !== undefined) r.expiresAt = g.expiresAt;
        return r;
      }),
      duties: this.#hub.store
        .duties('active')
        .filter((d) => d.task === t.id)
        .slice(0, 3)
        .map((d) => ({ id: d.id, title: d.title, fields: d.fields })),
      requestWindowMinutes: Math.round(this.#hub.requestWindowMs() / 60_000),
      outputDirs: [...OUTPUT_DIRS],
    };
    if (t.project !== undefined) out.project = t.project;
    if (this.#hub.extensionEnabled(REMOTE_COMPUTE)) {
      const machines = this.#hub.remoteExecs();
      if (machines.length > 0) out.machines = machines;
    }
    const pv = this.#hub.plugins.agentView(t.id);
    if (pv.plugins.length > 0) out.plugins = pv.plugins;
    if (pv.prompt !== undefined) out.pluginPrompt = pv.prompt;
    const rp = this.#hub.rulesPrompt(t.id);
    if (rp !== undefined) out.rulesPrompt = rp;
    return out;
  }

  /** 读本工作区启用的插件里的技能文档（read 级，D44）。 */
  skill(taskId: string, plugin: string, file: string): { plugin: string; file: string; title: string; text: string; truncated: boolean } {
    const t = this.#task(taskId);
    try {
      return this.#hub.plugins.skill(t.id, str(plugin, 'plugin', 60), str(file, 'file', 300));
    } catch (error) {
      if (error instanceof RpcError) throw error;
      throw bad(error instanceof Error ? error.message : String(error));
    }
  }

  messages(taskId: string, after: number | undefined, limit: number | undefined): WorkspaceMessage[] {
    this.#task(taskId);
    return this.#hub.conversation.after(taskId, after ?? 0, limit ?? 30).map((m) => {
      const r: WorkspaceMessage = { id: m.id, role: m.role, text: m.text, at: m.at };
      if (m.card !== undefined) r.card = m.card;
      if (m.attachments !== undefined) r.attachments = m.attachments;
      return r;
    });
  }

  /** 工作区文件夹里的路径交给执行端解析（stat 时带上是否存在、是不是文件）；见 #resolve。 */
  async resolvePaths(taskId: string, raws: readonly string[], stat = false): Promise<ResolveResult> {
    return this.#resolve(this.#task(taskId), raws, stat);
  }

  /**
   * 工作区文件夹里的路径交给工作区所在的执行端解析（它用本机的路径规则：Windows 电脑上是 C:\…）；hub 把文件夹与
   * 原始路径当不透明字符串。执行端离线或引擎较旧（没有 exec.agent.fs.resolve）时才在 hub 上按文件夹的写法解析。
   */
  async #resolve(t: Task, raws: readonly string[], stat = false): Promise<ResolveResult & { local?: true }> {
    const exec = this.#hub.workspaceExec(t.id);
    if (!this.#hub.execOffline(exec)) {
      try {
        return await this.#hub.callExec<ResolveResult>(exec, 'exec.agent.fs.resolve', { ...(t.project === undefined ? {} : { folder: t.project }), paths: raws, ...(stat ? { stat: true } : {}) });
      } catch (error) {
        const old = error instanceof RpcError && (error.code === RpcErrorCode.methodNotFound || /unknown method|method not found/i.test(error.message));
        const offline = error instanceof RpcError && error.code === RpcErrorCode.execOffline;
        if (!old && !offline) throw error;
      }
    }
    return { ...resolveUnder(pathFor(t.project ?? raws.find((r) => r.trim() !== '') ?? ''), t.project, raws), local: true };
  }

  async #scoped(t: Task, raw: string | undefined): Promise<ResolvedPath & { folder?: string }> {
    const r = await this.#resolve(t, [raw ?? '']);
    const it = r.items[0]!;
    pickScoped(it, t.project, this.#hub.conversation.userTexts(t.id));
    return r.folder === undefined ? it : { ...it, folder: r.folder };
  }

  /** 列目录 / 读文字（read 级，直接做）。 */
  async files(taskId: string, op: 'list' | 'read', rawPath: string | undefined, maxChars: number | undefined): Promise<Record<string, unknown>> {
    const t = this.#task(taskId);
    const it = await this.#scoped(t, rawPath);
    const path = it.path;
    const exec = this.#hub.workspaceExec(t.id);
    if (op === 'list') return this.#hub.callExec(exec, 'exec.docs.files.list', { dir: path });
    const limit = Math.max(200, Math.min(maxChars ?? 8_000, 32_000));
    if (DOCS_FORMATS.test(path)) return this.#hub.callExec(exec, 'exec.docs.files.read', { path, maxChars: limit });
    // 其他文本文件：按项目根读（exec 侧再做一次越界检查）；文件夹外（用户给过的路径）按它所在的目录读
    const inFolder = it.inside && it.folder !== undefined && it.rel !== undefined && it.rel !== '';
    const root = inFolder ? it.folder! : it.dir;
    const rel = inFolder ? it.rel! : it.name;
    const r = await this.#hub.callExec<{ text: string; size: number; truncated: boolean }>(exec, 'exec.fileRead', { project: root, path: rel, maxBytes: limit });
    return { path, text: r.text, size: r.size, truncated: r.truncated };
  }

  /** 读本工作区的批次结果（read 级，直接做；V2）：计数与每份的输出（截断）。只能读属于本任务的批次。 */
  async batch(taskId: string, batch: string, maxChars: number | undefined): Promise<Record<string, unknown>> {
    const t = this.#task(taskId);
    const id = str(batch, 'batch', 120);
    const limit = Math.max(2_000, Math.min(maxChars ?? 24_000, 60_000));
    return this.#hub.workspaceRead(t.id, 'batch', id, { maxChars: limit });
  }

  /** 读本工作区的产出（read 级，V3）：不给 id 时列出（不带内容），给 id 时取某个版本的完整内容。
   *  file 类不带字节；引擎生成的 Office 文件把它的来源（Markdown、工作表、幻灯片）放在 content 里，便于 agent 改了再 update。 */
  artifacts(taskId: string, rawId: string | undefined, version: number | undefined): { artifacts: Artifact[] } | { artifact: Artifact } {
    const t = this.#task(taskId);
    if (rawId === undefined || rawId.trim() === '') return { artifacts: this.#hub.artifacts.list(t.id) };
    const id = this.#hub.artifacts.resolve(rawId.trim(), t.id);
    const a = id === undefined ? undefined : this.#hub.artifacts.get(id, version, false);
    if (a === undefined) throw bad(`unknown artifact ${rawId}${version === undefined ? '' : ` v${version}`} in this workspace`);
    const src = this.#hub.artifacts.source(a.id, a.version);
    if (src !== undefined && src.kind !== 'path') a.content = src.kind === 'docx' ? src.content : JSON.stringify(src.kind === 'xlsx' ? { sheets: src.sheets } : { slides: src.slides });
    return { artifact: a };
  }

  /** 工作区文件夹里的一个文件（file 类产出）：相对路径与字节。路径必须在文件夹里（exec 侧再按真实路径查一次符号链接）。 */
  async #folderFile(t: Task, raw: unknown): Promise<{ rel: string; payload: ArtifactPayload; data: string }> {
    if (t.project === undefined) throw bad('this workspace has no folder; a file artifact shows a file from the workspace folder');
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) throw bad('path is required: the file inside the workspace folder, e.g. “输出/成绩分析.pdf”');
    // 由执行端解析（相对路径从文件夹算起；绝对路径要在文件夹里）
    const res = await this.#resolve(t, [raw.trim()]);
    const it = res.items[0]!;
    const root = res.folder ?? t.project;
    if (it.error !== undefined && /\.\./.test(it.error)) throw bad(`path ${raw} is outside the workspace folder; only files inside ${root} can be shown`);
    if (it.error !== undefined) throw bad(it.error);
    if (!it.inside || it.rel === undefined || it.rel === '') throw bad(`path ${raw} is outside the workspace folder; only files inside ${root} can be shown`);
    const rel = it.rel;
    let r: { data: string; size: number };
    try {
      r = await this.#hub.callExec<{ data: string; size: number }>(this.#hub.workspaceExec(t.id), 'exec.fileReadBase64', { project: root, path: rel, maxBytes: MAX_FILE_BYTES });
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcErrorCode.execOffline) throw error;
      throw bad(`cannot read ${rel}: ${error instanceof Error ? error.message : String(error)}${/at most/.test(String(error)) ? ' (a file artifact is limited to 8 MB per version)' : ''}`);
    }
    return { rel, payload: artifactArgs(() => pathPayload(rel, r.size)), data: r.data };
  }

  // -------------------------------------------------------------------------------------------
  // 批量处理前核对输入：文件不在就直接退回给 agent，并告诉它工作区里实际有什么（而不是建一个注定失败的批次）

  async #list(exec: string, dir: string): Promise<{ name: string; path: string; isDir: boolean; supported: boolean }[] | undefined> {
    try {
      const r = await this.#hub.callExec<{ entries: { name: string; path: string; isDir: boolean; supported: boolean }[] }>(exec, 'exec.docs.files.list', { dir });
      return r.entries;
    } catch {
      return undefined;
    }
  }

  /** 工作区里能批量处理的文件（根目录与一级子目录），给 agent 改正路径用。 */
  async #inventory(exec: string, project: string | undefined): Promise<string> {
    if (project === undefined) return '';
    const root = await this.#list(exec, project);
    if (root === undefined) return '';
    const lines: string[] = [];
    for (const e of root.filter((x) => !x.isDir && x.supported).slice(0, 20)) lines.push(e.path);
    for (const d of root.filter((x) => x.isDir).slice(0, 10)) {
      const sub = await this.#list(exec, d.path);
      const ok = (sub ?? []).filter((x) => !x.isDir && x.supported);
      if (ok.length > 0) lines.push(`${d.path}/（${ok.length} 个可处理的文件，例如 ${ok.slice(0, 3).map((x) => x.name).join('、')}）`);
    }
    return lines.length === 0 ? '工作区里没有找到可以批量处理的文件（支持 .txt、.md、.docx）。' : `工作区里可以处理的文件：\n${lines.join('\n')}`;
  }

  /** items 是 #resolve(…, stat=true) 的结果：执行端报告了是否存在；引擎较旧时（本地回退，没有 kind）按目录列出再比对。 */
  async #requireFiles(exec: string, items: readonly ResolvedPath[], project: string | undefined): Promise<void> {
    // 电脑离线（T3）：核对不了，批次排队后由电脑上的 prepare 再核对
    if (this.#hub.execOffline(exec)) return;
    const missing: string[] = [];
    const byDir = new Map<string, string[]>();
    for (const it of items) {
      if (it.kind !== undefined) {
        if (it.kind !== 'file') missing.push(it.path);
      } else byDir.set(it.dir, [...(byDir.get(it.dir) ?? []), it.path]);
    }
    for (const [dir, ps] of byDir) {
      const entries = await this.#list(exec, dir);
      const have = new Set((entries ?? []).filter((e) => !e.isDir).map((e) => e.path));
      for (const p of ps) if (!have.has(p)) missing.push(p);
    }
    if (missing.length > 0) {
      throw bad(`这些文件不存在：${missing.slice(0, 10).join('、')}${missing.length > 10 ? ` 等 ${missing.length} 个` : ''}。请先列目录（ls 或 ws_files）确认路径（相对路径从工作区根目录算起）。${await this.#inventory(exec, project)}`);
    }
  }

  async #requireSupportedIn(exec: string, dir: string, project: string | undefined): Promise<void> {
    if (this.#hub.execOffline(exec)) return;
    const entries = await this.#list(exec, dir);
    if (entries === undefined) throw bad(`文件夹不存在：${dir}。${await this.#inventory(exec, project)}`);
    if (!entries.some((e) => !e.isDir && e.supported)) throw bad(`${dir} 里没有可以批量处理的文件（支持 .txt、.md、.docx）。${await this.#inventory(exec, project)}`);
  }

  async #plan(t: Task, a: WsAction): Promise<Plan> {
    const ws = t.id;
    const exec = this.#hub.workspaceExec(t.id);
    const userTexts = (): string[] => this.#hub.conversation.userTexts(t.id);
    // 批量处理属于 docs 包：没启用时直接说明（agent 的工具集里本来也没有 ws_batch，旧宿主仍可能调用）
    if ((a.kind === 'batch.create' || a.kind === 'batch.resume') && !this.#hub.hasPack('docs')) throw packNotEnabledError('docs', '批量处理');
    switch (a.kind) {
      case 'batch.create': {
        const name = str(a.name, 'name', 80);
        const instruction = str(a.instruction, 'instruction', 8_000);
        if (typeof a.schema !== 'object' || a.schema === null) throw bad('schema is required');
        const params: Record<string, unknown> = { exec, name, instruction, schema: a.schema };
        let where: string;
        if (Array.isArray(a.files) && a.files.length > 0) {
          const res = await this.#resolve(t, a.files.slice(0, 2_000).map((f) => String(f)), true);
          const files = res.items.map((it) => ({ path: pickScoped(it, t.project, userTexts()) }));
          await this.#requireFiles(exec, res.items, t.project);
          params['files'] = files;
          where = `${files.length} 个文件`;
        } else {
          const dir = pickScoped((await this.#resolve(t, [typeof a.dir === 'string' ? a.dir : ''])).items[0]!, t.project, userTexts());
          await this.#requireSupportedIn(exec, dir, t.project);
          params['dir'] = dir;
          where = dir;
        }
        return {
          gate: 'spend',
          risk: 'spend',
          action: { type: 'docs.batch.create', ws, owner: t.id, user: t.user, params },
          title: `开始批量处理「${name}」（${where}）`,
          evidence: [`要求：${instruction.slice(0, 300)}`, `输出字段：${Object.keys((a.schema as { properties?: Record<string, unknown> }).properties ?? {}).join('、')}`],
        };
      }
      case 'batch.resume': {
        const batch = str(a.batch, 'batch', 120);
        const onlyFailed = a.onlyFailed === true;
        return {
          gate: onlyFailed ? 'reversible' : 'spend',
          risk: onlyFailed ? 'reversible' : 'spend',
          action: { type: 'docs.batch.resume', ws, batch, onlyFailed },
          title: onlyFailed ? `重做批次 ${batch} 失败的条目` : `续跑批次 ${batch} 未完成的条目`,
          evidence: [`批次 ${batch}`],
        };
      }
      case 'run.submit': {
        const name = str(a.name, 'name', 80);
        if (!JOB_CATEGORIES.includes(a.category)) throw bad(`category must be one of ${JOB_CATEGORIES.join(', ')}`);
        if ((typeof a.command !== 'string' && !Array.isArray(a.command)) || a.command.length === 0) throw bad('command is required');
        // 本机与用户自己的电脑（T3）以外的执行端、调度器 launcher 属于“远程计算”扩展（V4）
        const target = a.exec === undefined || a.exec === '' ? exec : a.exec;
        const launcher = a.launcher ?? 'local';
        if (!this.#hub.isOwnMachine(target) || launcher !== 'local') {
          if (!this.#hub.extensionEnabled(REMOTE_COMPUTE)) throw notEnabledError(REMOTE_COMPUTE);
          if (!this.#hub.isOwnMachine(target) && !this.#hub.remoteExecs().includes(target)) throw bad(`unknown machine ${target}; available: ${this.#hub.remoteExecs().join(', ') || '(none)'}`);
        }
        const cwd = (await this.#scoped(t, a.cwd)).path;
        const request: Record<string, unknown> = {
          name,
          category: a.category,
          spec: { command: a.command, cwd, launcher },
          owner: t.id,
          user: t.user,
        };
        return {
          gate: 'spend',
          risk: 'spend',
          action: { type: 'submit', ws, exec: this.#hub.isLocalExec(target) ? exec : target, request: this.#hub.prepareFor('run.submit', request) },
          title: `提交作业「${name}」（${a.category}${this.#hub.isLocalExec(target) ? '' : `，${target}`}）`,
          evidence: [commandText(a.command).slice(0, 600), `目录 ${cwd}`],
        };
      }
      case 'job.stop': {
        const { exec: jexec, id } = await this.#hub.locateJob(str(a.job, 'job', 120));
        const detail = await this.#hub.callExec<{ job?: { owner?: string; name?: string } }>(jexec, 'exec.job', { id });
        if (detail.job?.owner !== t.id) throw bad(`job ${id} does not belong to this workspace`);
        const name = detail.job.name ?? id;
        return {
          gate: 'irreversible',
          risk: 'irreversible',
          action: { type: 'stop', ws, exec: jexec, jobId: id, name },
          title: `停止作业「${name}」`,
          evidence: [`作业 ${id}`],
        };
      }
      case 'timer.create': {
        const text = str(a.text, 'text', 500);
        if (a.in === undefined && a.at === undefined && a.cron === undefined) throw bad('timer needs in, at or cron');
        if (a.in !== undefined) parseDelay(a.in);
        const timer: Record<string, unknown> = { text };
        for (const k of ['in', 'at', 'cron', 'tz'] as const) if (a[k] !== undefined) timer[k] = a[k];
        let what = a.cron !== undefined ? `按 ${a.cron}` : a.in !== undefined ? `${a.in} 后` : new Date(a.at ?? 0).toISOString();
        if (a.command !== undefined) {
          const c = a.command;
          if ((typeof c.command !== 'string' && !Array.isArray(c.command)) || c.command.length === 0) throw bad('command must be a non-empty string or argv array');
          const category = c.category ?? 'check';
          if (!['prep', 'check', 'analysis'].includes(category)) throw bad('scheduled commands can only be prep, check or analysis');
          timer['command'] = { command: c.command, cwd: (await this.#scoped(t, c.cwd)).path, category, exec };
          what += `运行 ${commandText(c.command).slice(0, 120)}`;
        }
        return {
          gate: 'spend',
          risk: 'spend',
          action: { type: 'timer.create', ws, owner: t.id, user: t.user, timer },
          title: `设定时：${text}（${what}）`,
          evidence: [what],
        };
      }
      case 'timer.cancel': {
        const id = str(a.timer, 'timer', 120);
        return { gate: 'spend', risk: 'spend', action: { type: 'timer.cancel', ws, owner: t.id, timer: id }, title: `取消定时器 ${id}`, evidence: [`定时器 ${id}`] };
      }
      case 'file.write': {
        // 绝对路径交给执行端换成文件夹里的相对路径（它知道自己的路径规则），再按输出目录核对
        let target = a.path;
        if (typeof target === 'string' && t.project !== undefined && isAbsAny(target.trim())) {
          const it = (await this.#resolve(t, [target.trim()])).items[0]!;
          if (it.error === undefined && it.inside) target = it.rel ?? '';
          else throw bad(`writes are only allowed under ${joinLike(t.project, OUTPUT_DIRS[0])} or ${joinLike(t.project, OUTPUT_DIRS[1])}`);
        }
        const { sub, rel } = outputTarget(target, t.project);
        if (typeof a.content !== 'string') throw bad('content must be text');
        if (Buffer.byteLength(a.content, 'utf8') > MAX_WRITE_BYTES) throw bad('content is larger than 2 MB');
        return {
          gate: 'direct',
          risk: 'reversible',
          action: { type: 'docs.files.write', ws, exec, project: t.project!, sub, path: rel, content: a.content },
          title: `写文件 ${sub}/${rel}`,
          evidence: [],
        };
      }
      case 'artifact.create': {
        const type = a.type;
        if (!ARTIFACT_INPUT_TYPES.includes(type)) throw bad(`type must be one of ${ARTIFACT_INPUT_TYPES.join(', ')}`);
        const stored: ArtifactType = type === 'docx' || type === 'xlsx' || type === 'pptx' ? 'file' : type;
        let title: string;
        let payload: ArtifactPayload;
        let data: string | undefined;
        const note = artifactArgs(() => artifactNote(a.note));
        if (type === 'file') {
          const strayed = (['content', 'chart', 'table', 'sheets', 'slides'] as const).filter((k) => a[k] !== undefined && a[k] !== null);
          if (strayed.length > 0) throw bad(`a file artifact shows an existing file given by path; it does not take ${strayed.join('/')} (to generate Word / Excel / PowerPoint use type docx / xlsx / pptx)`);
          const f = await this.#folderFile(t, a.path);
          title = artifactArgs(() => artifactTitle(a.title ?? f.rel.split('/').pop()));
          payload = f.payload;
          data = f.data;
        } else if (stored === 'file') {
          title = artifactArgs(() => artifactTitle(a.title));
          const r = artifactArgs(() => renderOffice(title, officeSource(type as OfficeKind, title, a)));
          payload = r.payload;
          data = r.data.toString('base64');
        } else {
          if (a.path !== undefined) throw bad(`path is only for type file (showing an existing file); a ${type} artifact takes its content directly`);
          if (a.sheets !== undefined || a.slides !== undefined) throw bad(`sheets / slides are for type xlsx / pptx; a ${type} artifact does not take them`);
          const nonFile = type as Exclude<ArtifactType, 'file'>;
          title = artifactArgs(() => artifactTitle(a.title));
          payload = artifactArgs(() => artifactPayload(nonFile, a));
          if (type === 'code') artifactArgs(() => codeFileName(title, payload.language, a.filename));
        }
        const same = this.#hub.artifacts.list(t.id).find((x) => x.title === title && x.type === stored);
        if (same !== undefined) throw bad(`this workspace already has a ${stored} artifact titled “${title}” (${same.id}, v${same.version}); use update with id=${same.id} to make a new version instead of a duplicate, or choose a different title`);
        const action: Record<string, unknown> = { type: 'artifact.create', ws, exec, artType: stored, title, payload };
        if (data !== undefined) action['data'] = data;
        if (t.project !== undefined) action['project'] = t.project;
        if (note !== undefined) action['note'] = note;
        if (a.filename !== undefined && type === 'code') action['filename'] = a.filename;
        const label = payload.file === undefined ? ARTIFACT_TYPE_LABEL[stored] : fileKindLabel(payload.file.name);
        return { gate: 'direct', risk: 'reversible', action, title: `新产出「${title}」（${label}）`, evidence: [] };
      }
      case 'artifact.update': {
        const raw = str(a.id, 'id', 120);
        const id = this.#hub.artifacts.resolve(raw, t.id);
        const prev = id === undefined ? undefined : this.#hub.artifacts.latest(id);
        if (id === undefined || prev === undefined) throw bad(`unknown artifact ${raw} in this workspace; use ws_artifact list to see the ids`);
        const src = prev.payload.source;
        const kind: ArtifactInputType = prev.type === 'file' ? (src === undefined || src.kind === 'path' ? 'file' : src.kind) : prev.type;
        if (a.type !== undefined && a.type !== kind) throw bad(`artifact ${id} is a ${kind} artifact; update keeps the type (create a new ${a.type} artifact instead)`);
        const title = a.title === undefined ? undefined : artifactArgs(() => artifactTitle(a.title));
        const note = artifactArgs(() => artifactNote(a.note));
        let payload: ArtifactPayload;
        let data: string | undefined;
        if (kind === 'file') {
          // 已有文件：新版本重新读一次（给了 path 就换成那个文件）
          const strayed = (['content', 'chart', 'table', 'sheets', 'slides'] as const).filter((k) => a[k] !== undefined && a[k] !== null);
          if (strayed.length > 0) throw bad(`artifact ${id} shows an existing file; update re-reads it (optionally from a new path) and does not take ${strayed.join('/')}`);
          const f = await this.#folderFile(t, a.path ?? (src?.kind === 'path' ? src.path : prev.path));
          payload = f.payload;
          data = f.data;
        } else if ((OFFICE_KINDS as readonly string[]).includes(kind)) {
          if (a.path !== undefined) throw bad(`path is only for file artifacts that show an existing file; ${id} is generated (${kind})`);
          const finalTitle = title ?? prev.title;
          const r = artifactArgs(() => renderOffice(finalTitle, officeSource(kind as OfficeKind, finalTitle, a, src)));
          payload = r.payload;
          data = r.data.toString('base64');
        } else {
          if (title === undefined && a.content === undefined && a.chart === undefined && a.table === undefined && a.language === undefined) throw bad('update needs a new title or new content/chart/table');
          payload = artifactArgs(() => artifactPayload(prev.type, a, prev.payload));
          if (a.sheets !== undefined || a.slides !== undefined || a.path !== undefined) throw bad(`sheets / slides / path do not apply to a ${prev.type} artifact`);
        }
        const action: Record<string, unknown> = { type: 'artifact.update', ws, exec, id, payload };
        if (data !== undefined) action['data'] = data;
        if (t.project !== undefined) action['project'] = t.project;
        if (title !== undefined) action['title'] = title;
        if (note !== undefined) action['note'] = note;
        return { gate: 'direct', risk: 'reversible', action, title: `更新产出「${title ?? prev.title}」（v${prev.version + 1}）`, evidence: [] };
      }
      case 'grant.propose': {
        if (!this.#hub.grantActionIds().includes(a.action)) throw bad(`action must be one of ${this.#hub.grantActionIds().join(', ')}`);
        const reason = str(a.reason, 'reason', 600);
        const grant: Record<string, unknown> = { action: a.action, scope: { task: t.id } };
        if (a.maxUses !== undefined) {
          if (!Number.isInteger(a.maxUses) || a.maxUses < 1) throw bad('maxUses must be a positive integer');
          grant['maxUses'] = a.maxUses;
        }
        if (a.expiresIn !== undefined) grant['expiresAt'] = this.#now() + parseDelay(a.expiresIn);
        if (a.condition !== undefined) grant['condition'] = a.condition;
        const label = this.#hub.grantLabel(a.action);
        const extra = [a.maxUses === undefined ? '' : `最多 ${a.maxUses} 次`, a.expiresIn === undefined ? '' : `${a.expiresIn} 内有效`].filter((x) => x.length > 0).join('，');
        return {
          gate: 'owner',
          risk: 'reversible',
          action: { type: 'grant.create', ws, owner: t.id, grant, note: `agent 提议：${reason}` },
          title: `新增授权：${label}（本工作区${extra.length > 0 ? `，${extra}` : ''}）`,
          evidence: [reason],
        };
      }
      case 'plugin.tool': {
        const plugin = str(a.plugin, 'plugin', 60);
        const name = str(a.tool, 'tool', 60);
        let found: ReturnType<PluginStore['enabledTool']>;
        try {
          found = this.#hub.plugins.enabledTool(t.id, plugin, name);
        } catch (error) {
          throw bad(error instanceof Error ? error.message : String(error));
        }
        const { manifest, tool } = found;
        if (t.project === undefined) throw bad('this workspace has no folder; plugin tools run inside the workspace folder');
        const input = a.input ?? {};
        if (typeof input !== 'object' || input === null || Array.isArray(input)) throw bad('input must be a JSON object');
        const problem = schemaErrors(tool.input, input);
        if (problem !== undefined) throw bad(`插件工具 ${plugin}.${name} 的输入不符合它的 input schema：${problem}`);
        const write = tool.risk === 'write';
        return {
          gate: write ? 'spend' : 'direct',
          risk: write ? 'reversible' : tool.risk === 'compute' ? 'spend' : 'read',
          action: { type: 'plugin.tool', ws, exec, plugin, tool: name, title: tool.title, risk: tool.risk, input, cwd: t.project },
          title: `${write ? '用' : '运行'}插件工具「${tool.title}」（${manifest.name}${write ? '，会改写工作区文件' : ''}）`,
          evidence: [`${plugin}.${name}`, JSON.stringify(input).slice(0, 600)],
        };
      }
      case 'artifact.deliver': {
        const raw = str(a.id, 'id', 120);
        const id = this.#hub.artifacts.resolve(raw, t.id);
        const prev = id === undefined ? undefined : this.#hub.artifacts.latest(id);
        if (id === undefined || prev === undefined) throw bad(`unknown artifact ${raw} in this workspace; use ws_artifact list to see the ids`);
        const tags = Array.isArray(a.tags) ? a.tags.filter((x): x is string => typeof x === 'string').slice(0, 10) : [];
        return { gate: 'direct', risk: 'reversible', action: { type: 'artifact.deliver', ws, id, ...(tags.length > 0 ? { tags } : {}) }, title: `交付产出「${prev.title}」（v${prev.version}）`, evidence: [] };
      }
      case 'rule.propose': {
        const text = str(a.text, 'text', 500);
        const reason = str(a.reason, 'reason', 600);
        const action: Record<string, unknown> = { type: 'rule.propose', ws, owner: t.id, user: t.user, text, reason, source: a.source === 'demonstration' ? 'demonstration' : 'conversation' };
        if (typeof a.scope === 'string' && a.scope.trim() !== '') action['scope'] = a.scope.trim().slice(0, 200);
        if (typeof a.message === 'number' && Number.isInteger(a.message)) action['message'] = a.message;
        return { gate: 'direct', risk: 'reversible', action, title: `提议工作规则：${text.slice(0, 80)}`, evidence: [] };
      }
      case 'rule.list':
        return { gate: 'direct', risk: 'read', action: { type: 'rule.list', ws }, title: '列出工作规则', evidence: [] };
      case 'trigger.create': {
        const title = str(a.title, 'title', 120);
        const say = str(a.say, 'say', 2_000);
        if (typeof a.watch !== 'object' || a.watch === null) throw bad('watch is required: { glob } | { tool, every? } | { url, every? }');
        return { gate: 'direct', risk: 'reversible', action: { type: 'trigger.create', ws, title, watch: a.watch, say }, title: `新建触发器「${title}」`, evidence: [] };
      }
      case 'trigger.list':
        return { gate: 'direct', risk: 'read', action: { type: 'trigger.list', ws }, title: '列出触发器', evidence: [] };
      case 'trigger.remove': {
        const id = str(a.id, 'id', 120);
        if (this.#hub.triggerTask(id) !== t.id) throw bad(`unknown trigger ${id} in this workspace; use ws_trigger list`);
        return { gate: 'direct', risk: 'reversible', action: { type: 'trigger.remove', ws, id }, title: `删除触发器 ${id}`, evidence: [] };
      }
      case 'dataset': {
        const op = a.op;
        if (!DATASET_OPS.includes(op)) throw bad(`op must be one of ${DATASET_OPS.join(', ')}`);
        const action: Record<string, unknown> = { type: 'dataset', ws, owner: t.id, user: t.user, op };
        for (const k of ['id', 'where', 'select', 'orderBy', 'limit', 'offset', 'rows', 'title', 'description', 'schema', 'column', 'groupBy'] as const) {
          if (a[k] !== undefined) action[k] = a[k];
        }
        if (op !== 'list' && (typeof a.id !== 'string' || a.id.trim() === '')) throw bad(`${op} needs id (ws_dataset list shows the datasets)`);
        const id = typeof a.id === 'string' ? a.id.trim() : '';
        if (!DATASET_WRITES.includes(op)) return { gate: 'direct', risk: 'read', action, title: op === 'list' ? '列出数据集' : `读数据集 ${id}`, evidence: [] };
        const d = op === 'create' ? undefined : this.#hub.datasets.get(id);
        if (op !== 'create' && d === undefined) throw bad(`没有数据集 ${id}（ws_dataset list 查看已有的）`);
        if (op === 'upsert' && (!Array.isArray(a.rows) || a.rows.length === 0)) throw bad('upsert needs rows: [{ 列: 值 }]');
        if (op === 'delete' && (a.where === undefined || Object.keys(a.where).length === 0)) throw bad('delete needs where');
        if (op === 'create' && (typeof a.title !== 'string' || a.schema === undefined)) throw bad('create needs title and schema: { columns: [{ key, label, type: text|number|date|bool, unit? }], key?: [列…] }');
        const name = d === undefined ? id : `「${d.title}」（${id}）`;
        const title =
          op === 'create' ? `新建数据集 ${id}「${String(a.title)}」` : op === 'upsert' ? `写入数据集${name}：${a.rows!.length} 行` : `删除数据集${name}里符合条件的行：${JSON.stringify(a.where).slice(0, 200)}`;
        const evidence = op === 'upsert' ? [JSON.stringify(a.rows!.slice(0, 5)).slice(0, 600) + (a.rows!.length > 5 ? ` …（共 ${a.rows!.length} 行）` : '')] : [title];
        // 插件声明 agentWritable 的数据集：直接写（插件自己维护的表）
        if (d?.agentWritable === true && op !== 'create') return { gate: 'direct', risk: 'reversible', action, title, evidence };
        return { gate: 'spend', risk: 'reversible', action, title, evidence };
      }
      case 'platform': {
        const op = a.op;
        if (!PLATFORM_OPS.includes(op)) throw bad(`op must be one of ${PLATFORM_OPS.join(', ')}`);
        const args = a.args ?? {};
        if (typeof args !== 'object' || args === null || Array.isArray(args)) throw bad('args must be a JSON object');
        let detail = '';
        if (op === 'sensitivity' || op === 'scenarios') {
          if (typeof args['tool'] !== 'string' || args['tool'].trim() === '') throw bad('tool is required: a plugin tool that declares a model, written <plugin>__<tool>');
          if (t.project === undefined) throw bad('this workspace has no folder; plugin tools run inside the workspace folder');
          try {
            detail = `：${this.#hub.plugins.modelTool(t.id, args['tool'].trim()).tool.title}`;
          } catch (error) {
            throw bad(error instanceof Error ? error.message : String(error));
          }
        } else if (op === 'benchmark' && typeof args['dataset'] === 'string') detail = `：${args['dataset']}`;
        else if (op === 'params_table' && typeof args['schema'] === 'string') detail = `：${args['schema']}`;
        const action: Record<string, unknown> = { type: 'platform', ws, exec, op, args };
        if (t.project !== undefined) action['project'] = t.project;
        return { gate: 'direct', risk: 'read', action, title: `${PLATFORM_OP_TITLE[op]}${detail}`, evidence: [] };
      }
      default:
        throw bad(`unknown action kind ${String((a as { kind?: unknown }).kind)}`);
    }
  }

  /** 按风险等级判定并执行（或发审批卡）。 */
  async act(taskId: string, action: WsAction, cite: WsCite | undefined): Promise<WsActResult> {
    const t = this.#task(taskId);
    const plan = await this.#plan(t, action);
    const run = async (via: string): Promise<WsActResult> => {
      try {
        let result = await this.#hub.executeAction(plan.action);
        // 插件工具自己失败（退出码、超时、输出不合格、没有 uv）：结果里 ok=false，连同 stderr 末尾交给模型
        const r = result as Partial<ToolRunResult> | undefined;
        if (plan.action['type'] === 'artifact.deliver') return deliverText(result as DeliverResult, via);
        if ((plan.action['type'] === 'artifact.create' || plan.action['type'] === 'artifact.update') && (action as { deliver?: boolean }).deliver === true) {
          const made = result as { id?: string };
          const tags = (action as { tags?: unknown }).tags;
          const d = (await this.#hub.executeAction({ type: 'artifact.deliver', ws: t.id, id: made.id, ...(Array.isArray(tags) ? { tags } : {}) })) as DeliverResult;
          const dt = deliverText(d, via);
          return { ...dt, result: { ...(result as Record<string, unknown>), delivery: d }, text: `已完成：${plan.title}。${dt.text}` };
        }
        if (plan.action['type'] === 'plugin.tool' && r !== undefined && r.ok === false) {
          const tail = (r.stderrTail ?? '').trim();
          return { status: 'failed', via, result, text: `插件工具失败：${plan.title}：${r.error ?? 'unknown error'}${tail === '' ? '' : `\nstderr 末尾：\n${tail.slice(-1_500)}`}` };
        }
        // 输出里的页面图片（core-docs doc_read 的扫描页，D45）：读出字节附上，交给能看图的 agent
        if (plan.action['type'] === 'plugin.tool' && r?.ok === true) result = await this.#attachImages(plan.action, result);
        return { status: 'done', via, result, text: `已完成：${plan.title}` };
      } catch (error) {
        return { status: 'failed', via, text: `执行失败：${plan.title}：${error instanceof Error ? error.message : String(error)}` };
      }
    };
    if (plan.gate === 'direct') return run('direct');
    const ask = (risk: Risk, title: string, kind: 'ops' | 'research' = 'ops'): Promise<WsActResult> => this.#ask(t, plan, risk, title, kind);
    if (plan.gate === 'owner') return ask(plan.risk, plan.title, 'research');

    let via: string | undefined;
    let note: string | undefined;
    if (plan.gate === 'spend' && this.#hub.userPresent(t.id)) via = 'present';
    else if (plan.gate !== 'irreversible' && cite !== undefined) {
      const key = `${cite.message}:${action.kind}`;
      const problem = this.#hub.store.kvGet('agent-cite', key) !== undefined ? 'the cited message was already used for this kind of action' : citeProblem(this.#hub.conversation.get(cite.message), t.id, String(cite.quote ?? ''), this.#now(), this.#hub.requestWindowMs());
      if (problem === undefined) via = `request:${cite.message}`;
      else note = problem;
    }
    if (via !== undefined) {
      // 提交作业：在场或用户要求过也照样过领域包的准入（准入拒绝或要求审批时照办）
      if (plan.action['type'] === 'submit') {
        const request = plan.action['request'] as Record<string, unknown>;
        const d = this.#hub.admitFor('run.submit', { ...request, exec: plan.action['exec'] }, t.id);
        if (d.decision === 'deny') return { status: 'denied', text: `准入拒绝：${d.reason}` };
        if (d.decision === 'ask') return ask(d.approval.risk, d.approval.title);
      }
      if (via.startsWith('request:')) this.#hub.store.kvSet('agent-cite', `${cite!.message}:${action.kind}`, String(this.#now()));
      return run(via);
    }
    const r = await ask(plan.risk, plan.title);
    return note === undefined ? r : { ...r, text: `${r.text}（cite 未采用：${note}）` };
  }

  /**
   * 插件工具输出里的页面图片（约定：output.pages[].image.path 为工作区内的相对路径，例如 core-docs doc_read 的扫描页，D45）：
   * 读出字节（base64）附在 image.data 上，交给能看图的 agent（最多 DOC_IMAGES_MAX 张、DOC_IMAGES_MAX_BYTES 字节）。
   */
  async #attachImages(action: Record<string, unknown>, result: unknown): Promise<unknown> {
    const r = (result as { output?: unknown } | undefined)?.output as { pages?: { image?: { path?: unknown; data?: string; bytes?: number } }[] } | undefined;
    if (r === undefined || r === null || !Array.isArray(r.pages)) return result;
    let n = 0;
    let bytes = 0;
    for (const p of r.pages) {
      if (p?.image === undefined || typeof p.image.path !== 'string') continue;
      if (n >= DOC_IMAGES_MAX || bytes + (p.image.bytes ?? 0) > DOC_IMAGES_MAX_BYTES) break;
      try {
        const f = await this.#hub.callExec<{ data: string; size: number }>(String(action['exec']), 'exec.fileReadBase64', { project: action['cwd'], path: p.image.path, maxBytes: 4 * 1024 * 1024 });
        p.image.data = f.data;
        n += 1;
        bytes += f.size;
      } catch {
        // 图片读不到：agent 仍然拿到文字与路径
      }
    }
    return result;
  }

  async #ask(t: Task, plan: Plan, risk: Risk, title: string, kind: 'ops' | 'research'): Promise<WsActResult> {
    const why = kind === 'research' ? '这是要你拿主意的事，agent 不能自己定' : (ASK_WHY[risk] ?? '这件事比较重要，agent 不能自己定');
    const r = this.#hub.requestOps({
      kind,
      risk,
      title,
      action: plan.action,
      evidence: plan.evidence.length > 0 ? plan.evidence : [title],
      requestedBy: 'agent',
      owner: t.id,
      user: t.user,
      what: `后台 agent 要${title}`,
      why,
      ifDenied: '不做这件事，agent 会告诉你或换别的办法',
    });
    if (r.grant !== undefined && r.done !== undefined) {
      const result = (await r.done) as { error?: unknown } | undefined;
      if (result !== null && typeof result === 'object' && 'error' in result && result.error !== undefined) {
        return { status: 'failed', via: `grant:${r.grant.id}`, approval: r.approval.id, text: `依据授权 ${r.grant.id} 执行失败：${String(result.error)}` };
      }
      return { status: 'done', via: `grant:${r.grant.id}`, approval: r.approval.id, result, text: `已依据授权 ${r.grant.id} 完成：${title}` };
    }
    return {
      status: 'approval',
      approval: r.approval.id,
      text: `已请用户决定（审批 ${r.approval.id}）：${title}。批准后由 hub 直接执行，不需要你再做；现在结束这一轮，告诉用户在等他决定。`,
    };
  }
}

/** 后台 agent 的动作为什么要你批（按风险）。 */
const ASK_WHY: Partial<Record<Risk, string>> = {
  spend: '会占用计算资源或花钱，你不在时要你点头',
  irreversible: '做了以后撤不回来',
  external: '会把东西发到外面（别人能看到）',
  reversible: '会改变之后的做法',
};

/** 交付结果给 agent 的说明：被拦下时是 failed（列出不通过的项，便于改正后重新交付）。 */
export function deliverText(d: DeliverResult, via: string): WsActResult {
  const lines = failureLines(d.gates);
  if (d.already === true) return { status: 'done', via, result: d, text: `产出「${d.title}」v${d.version} 已经是交付状态` };
  if (d.delivered) {
    const head = d.gates.length === 0 ? `已交付「${d.title}」（v${d.version}，没有适用的关卡）` : d.passed ? `已交付「${d.title}」：${d.gates.length} 道关卡全部通过` : `已交付「${d.title}」，但有不拦截的关卡没通过（告诉用户）：\n${lines.join('\n')}`;
    return { status: 'done', via, result: d, text: head };
  }
  return {
    status: 'failed',
    via,
    result: d,
    ...(d.approval === undefined ? {} : { approval: d.approval }),
    text:
      `没有交付「${d.title}」：交付前检查不通过（${d.blocking.join('、')} 拦截）。\n${lines.join('\n')}\n` +
      `按上面的问题改正产出（ws_artifact update）后再交付；确实无法改正时如实告诉用户。` +
      (d.approval === undefined ? '' : `用户也可以在审批 ${d.approval} 里选择“仍然交付”（不用你再申请）。`),
  };
}

/** 工作区动作执行后在对话里的卡片（undefined：由事件卡片代表，或没有卡片）。 */
export function resultCard(action: Record<string, unknown>, result: unknown): { text: string; card: Record<string, unknown> } | undefined {
  const r = (result ?? {}) as Record<string, unknown>;
  switch (action['type']) {
    case 'docs.batch.resume': {
      const reset = Array.isArray(r['reset']) ? r['reset'].length : undefined;
      const card: Record<string, unknown> = { type: 'batch', batch: String(r['id'] ?? action['batch']), state: 'started', job: r['jobId'] };
      if (action['onlyFailed'] === true && reset !== undefined) card['total'] = reset;
      return { text: action['onlyFailed'] === true ? `重做批次失败的 ${reset ?? 0} 份` : '续跑批次未完成的条目', card };
    }
    case 'submit': {
      const req = (action['request'] ?? {}) as Record<string, unknown>;
      const name = String(req['name'] ?? r['name'] ?? '作业');
      return { text: `已提交作业「${name}」`, card: { type: 'job', job: String(r['id'] ?? ''), name, exec: action['exec'], category: req['category'] } };
    }
    case 'stop':
      return { text: `已停止作业「${String(action['name'] ?? action['jobId'])}」`, card: { type: 'job', job: String(action['jobId']), name: action['name'], state: 'stopped' } };
    case 'timer.create':
      return { text: `已设定时：${String(r['text'] ?? '')}`, card: { type: 'timer', timer: String(r['id'] ?? ''), text: r['text'], next: r['dueAt'], ...(r['cron'] === undefined ? {} : { cron: r['cron'] }) } };
    case 'timer.cancel':
      return { text: `已取消定时器 ${String(action['timer'])}`, card: { type: 'timer', timer: String(action['timer']), state: 'cancelled' } };
    case 'docs.files.write':
      return { text: `已写入 ${String(r['path'] ?? '')}`, card: { type: 'file', path: String(r['path'] ?? '') } };
    case 'plugin.tool': {
      // 只读的插件工具不记卡片（同 ws_files）；计算与写文件记一张
      if (action['risk'] === 'read') return undefined;
      const ok = r['ok'] === true;
      const secs = typeof r['durationMs'] === 'number' ? `，${(r['durationMs'] / 1000).toFixed(1)} 秒` : '';
      return {
        text: `${ok ? '插件工具完成' : '插件工具失败'}：「${String(action['title'] ?? action['tool'])}」（${String(action['plugin'])}${secs}）`,
        card: { type: 'plugin-tool', plugin: action['plugin'], tool: action['tool'], ok, ...(typeof r['durationMs'] === 'number' ? { durationMs: r['durationMs'] } : {}), ...(ok ? {} : { error: String(r['error'] ?? '').slice(0, 500) }) },
      };
    }
    case 'artifact.create':
    case 'artifact.update': {
      const version = Number(r['version'] ?? 1);
      const title = String(r['title'] ?? '');
      const t = r['type'] as ArtifactType;
      const file = r['file'] as { name?: unknown; mime?: unknown; size?: unknown } | undefined;
      const label = file !== undefined && typeof file.name === 'string' ? fileKindLabel(file.name) : (ARTIFACT_TYPE_LABEL[t] ?? t);
      return {
        text: version > 1 ? `更新了产出「${title}」（v${version}）` : `新产出「${title}」（${label}）`,
        card: { type: 'artifact', artifact: String(r['id'] ?? ''), version, title, artifactType: t, ...(file === undefined ? {} : { fileName: file.name, mime: file.mime, size: file.size }) },
      };
    }
    case 'dataset': {
      const op = String(action['op']);
      if (op !== 'create' && op !== 'upsert' && op !== 'delete') return undefined;
      const id = String(r['id'] ?? action['id'] ?? '');
      const text =
        op === 'create'
          ? `新建了数据集 ${id}`
          : op === 'upsert'
            ? `数据集 ${id}：新增 ${Number(r['inserted'] ?? 0)} 行、更新 ${Number(r['updated'] ?? 0)} 行（共 ${Number(r['rows'] ?? 0)} 行）`
            : `数据集 ${id}：删除 ${Number(r['deleted'] ?? 0)} 行（剩 ${Number(r['rows'] ?? 0)} 行）`;
      const card: Record<string, unknown> = { type: 'dataset', dataset: id, op };
      for (const k of ['inserted', 'updated', 'deleted', 'rows'] as const) if (typeof r[k] === 'number') card[k] = r[k];
      return { text, card };
    }
    default:
      return undefined;
  }
}
