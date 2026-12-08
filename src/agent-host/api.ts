// agent 宿主与 hub 之间的接口（design.md §12、D21、D22、D30、D35）。
// 宿主只通过这个接口影响外部；权限的最终判定在 hub / exec（§16.4）。宿主与 hub 同进程时直接调用，
// 异机时由 RPC 适配（hub 提供同名方法 agent.*）。

import type { AoEvent, Severity } from '../kernel/domain/event.ts';
import type { AttachResult } from '../kernel/hub/agent-duty.ts';
import type { WorkspaceInfo, WorkspaceMessage, WsAction, WsActResult, WsCite } from '../kernel/hub/agent-actions.ts';
import type { Artifact } from '../kernel/hub/artifacts.ts';
import type { AskUsage, MemberAsk } from '../kernel/hub/interfaces.ts';

export type { AttachResult } from '../kernel/hub/agent-duty.ts';
export type { WorkspaceInfo, WorkspaceMessage, WsAction, WsActResult, WsCite } from '../kernel/hub/agent-actions.ts';
export type { Artifact } from '../kernel/hub/artifacts.ts';

export interface AgentClaim {
  batchId: string;
  events: AoEvent[];
}

export interface ApprovalAnswer {
  id: string;
  status: 'approved' | 'denied' | 'expired';
  result?: unknown;
}

/** 一轮回答的思考文字（推理模型的 reasoning 摘要 / thinking 块）与大致耗时。 */
export interface WsThinking {
  text: string;
  ms?: number;
}

/**
 * 实时片段（agent.wsStream → agent.stream）：一轮（turn）里按顺序的若干段，i 是段的序号。
 * delta 追加到该段的文字；title 是工具步骤的说明（整体替换）；reset 表示从这一段起重来（模型重试）。
 * done 表示这一轮结束（最终回答经 agent.message 到达）。
 */
export interface WsStreamPart {
  i: number;
  kind: 'thinking' | 'text' | 'tool';
  delta?: string;
  title?: string;
  reset?: boolean;
}
export interface WsStreamParams {
  task: string;
  turn: string;
  parts: WsStreamPart[];
  done?: boolean;
}

export interface AgentHubApi {
  /** 认领交给 agent 的事件（hub 已按任务路由）。 */
  claim(limit: number): Promise<AgentClaim>;
  ack(eventIds: string[]): Promise<void>;
  /** 有新事件时回调（宿主据此去 claim）。 */
  onAvailable(cb: () => void): void;
  /** 审批结果（宿主据此唤醒挂起的工具调用）。 */
  onApprovalAnswered(cb: (answer: ApprovalAnswer) => void): void;

  // 只读查询（经 hub 转发到 exec）
  jobsList(params: { owner?: string; active?: boolean; limit?: number }): Promise<{ exec: string; jobs: Record<string, unknown>[] }[]>;
  jobGet(id: string): Promise<Record<string, unknown>>;
  logsRead(params: { id: string; source?: string; maxBytes?: number }): Promise<{ source: string; text: string; size: number }>;
  /** 读项目文件（只读，限交代单的项目根）。 */
  fileRead(params: { exec: string; project: string; path: string; maxBytes?: number }): Promise<{ text: string; size: number; truncated: boolean }>;

  // 有副作用（都由 hub 按策略判定）
  /** 向项目实验记录（默认 EXPERIMENTS.md）追加一段，带 agent 标记与模型名。 */
  ledgerAppend(params: { exec: string; project: string; file?: string; text: string; model: string }): Promise<{ path: string }>;
  /** 申请需要审批的动作：重跑、停止、冒烟运行、白名单分析脚本。返回审批 ID。 */
  requestApproval(params: { owner: string; title: string; action: Record<string, unknown>; evidence: string[]; duty?: string }): Promise<{ id: string }>;
  notify(params: { owner: string; severity: Severity; title: string; body: string }): Promise<void>;

  // 任务与交代单
  task(id: string): Promise<{ id: string; title: string; project?: string } | undefined>;
  duty(id: string): Promise<{ id: string; title: string; fields: Record<string, unknown>; notes: { at: number; by: string; text: string }[] } | undefined>;
  dutyNote(id: string, text: string): Promise<void>;

  // 工作区（W3）：任务的对话与工具；风险判定全在 hub（kernel/hub/agent-actions.ts）
  /** 工作区概况：文件夹、用户是否在场、有效授权、交代单。 */
  wsInfo(task: string): Promise<WorkspaceInfo>;
  /** 对话里 after 之后的消息（正序）。 */
  wsMessages(params: { task: string; after?: number; limit?: number }): Promise<WorkspaceMessage[]>;
  /** 在对话里说一句（agent 的回答，或系统说明）；经 agent.message 推给界面与手机。thinking：这一轮的思考文字（推理模型），随回答存下。 */
  wsSay(params: { task: string; text: string; role?: 'agent' | 'system'; card?: Record<string, unknown>; thinking?: WsThinking }): Promise<void>;
  /** 正在进行的一轮的实时片段（思考、回答、工具步骤）；经 agent.stream 推给正在看的界面，不存。旧 hub 没有时可省略。 */
  wsStream?(params: WsStreamParams): Promise<void>;
  /** 列目录 / 读文字（限工作区文件夹，或用户在对话里给过的绝对路径）。 */
  wsFiles(params: { task: string; op: 'list' | 'read'; path?: string; maxChars?: number }): Promise<Record<string, unknown>>;
  /** 有副作用的工作区动作：hub 按风险等级判定（直接做 / 依据授权 / 发审批卡）。 */
  wsAct(params: { task: string; action: WsAction; cite?: WsCite }): Promise<WsActResult>;
  /** 读本工作区的批次结果（V2）：计数与每份的输出（截断）；只能读属于本任务的批次。 */
  wsBatch(params: { task: string; batch: string; maxChars?: number }): Promise<Record<string, unknown>>;
  /** 读本工作区的产出（V3）：不给 id 时列出（不带内容），给 id 时取某个版本的完整内容。 */
  wsArtifacts(params: { task: string; id?: string; version?: number }): Promise<{ artifacts: Artifact[] } | { artifact: Artifact }>;
  /** 读本工作区启用的插件里的技能文档（D44）。 */
  wsSkill(params: { task: string; plugin: string; file: string }): Promise<{ plugin: string; file: string; title: string; text: string; truncated: boolean }>;
  // pi 工具集（D46）：文件、命令与 web 都经 hub（策略在 kernel/hub/agent-tools.ts），在工作区所在的机器上执行
  /** 文件：op = stat | read | write | mkdir | list | find | grep；预期内的失败返回 { ok: false, code, message }。 */
  wsFs(params: WsFsParams): Promise<Record<string, unknown>>;
  /** 命令：op = start（可能返回 approval）| poll | kill。 */
  wsShell(params: WsShellParams): Promise<Record<string, unknown>>;
  /** web：op = search | fetch（在 hub 上执行，走出站代理）。 */
  wsWeb(params: WsWebParams): Promise<Record<string, unknown>>;
  /**
   * 群成员开发对话的 share_file：把他工作树里的文件发到任务绑定的群（hub 按成员工作区记录核对路径、自己读文件）。
   * 可选：异机宿主要等 SDK 加上 agent.wsShare 的 schema（design/patches/always-on-member-controls.patch）。
   */
  wsShare?(params: WsShareParams): Promise<Record<string, unknown>>;
}

export type WsFsParams = { task: string; op: 'stat' | 'read' | 'write' | 'mkdir' | 'list' | 'find' | 'grep'; path?: string; tool?: 'write' | 'edit' } & Record<string, unknown>;
export type WsShellParams = { task: string; op: 'start' | 'poll' | 'kill'; command?: string; timeout?: number; approval?: string; id?: string; waitMs?: number };
export type WsShareParams = { task: string; path: string; as?: 'file' | 'doc'; caption?: string };
export type WsWebParams = { task: string; op: 'search' | 'fetch'; query?: string; count?: number; url?: string; maxChars?: number };

/** hub → 宿主请求的处理函数。 */
export type HostHandler = (params: unknown) => unknown;

export interface HelloResult {
  protocol: number;
  /** hub 的时钟（毫秒），用于偏差检查。 */
  time: number;
  duty: Record<string, unknown>;
}

/**
 * 带值班令牌的 hub 接口（§12.4）：同进程（runtime/agent-hub-api.ts）与 RPC（rpc-hub-api.ts）两种实现。
 * 所有 AgentHubApi 调用都带上 attach 得到的令牌；hub 只接受最新令牌。
 */
export interface DutyHubApi extends AgentHubApi {
  /** 本宿主在系统中的名字。 */
  readonly host: string;
  /** 当前持有的令牌（未接任时为 undefined）。 */
  readonly token: number | undefined;
  /** 登记为候选宿主（可被迁移为目标）。 */
  hello(info: { version: string; durableVersion?: string }): Promise<HelloResult>;
  /** 用令牌换取值班；没有令牌时申请新令牌。令牌过期或他人在线时抛 conflict。 */
  attach(token: number | undefined): Promise<AttachResult>;
  /** 下载迁移快照的一段（base64）。 */
  readSnapshot(id: string, offset: number, maxBytes: number): Promise<{ data: string; eof: boolean }>;
  /** 注册 hub → 宿主的请求处理（host.status、host.ask、host.doctor、host.checkpoint…）。 */
  serve(method: string, handler: HostHandler): void;
  /** 每次（重新）连上 hub 时回调。 */
  onConnected(cb: () => void): void;
  /** 令牌被收回（迁移到别处）时回调。 */
  onRevoked(cb: (info: { token: number; host: string }) => void): void;
  close(): void;
}

/** 自定义 OpenAI 兼容的模型服务（例如国内厂商或自建网关）：key 从宿主的环境变量 keyEnv 读取，不离开宿主。 */
export interface CustomProviderConfig {
  id: string;
  name?: string;
  /** baseUrl（一般以 /v1 结尾；anthropic-messages 也写 …/v1）。 */
  baseUrl: string;
  keyEnv: string;
  /** 接口格式（D45），默认 chat-completions。 */
  api?: 'chat-completions' | 'responses' | 'anthropic-messages';
  /** 模型能否看图（默认 false；单个模型可覆盖）。 */
  vision?: boolean;
  /** 额外请求头。 */
  headers?: Record<string, string>;
  models: (string | { id: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean; vision?: boolean; thinkingFormat?: string })[];
}

/** 按角色配置的模型（D30）。 */
export interface ModelChoice {
  model: string; // "provider/model"
  thinking?: string;
}

export interface AgentModelsConfig {
  default: ModelChoice;
  roles?: Partial<Record<'triage' | 'ledger' | 'report' | 'chat' | 'explore' | 'compaction', ModelChoice>>;
  fallback?: string[];
}

export interface AgentHostConfig {
  /** pi-durable 存储目录（必须在本地盘）。 */
  storageDir: string;
  models: AgentModelsConfig;
  /** 自定义 OpenAI 兼容的模型服务；模型写成 "<id>/<model>"。 */
  providers?: CustomProviderConfig[];
  /** 每日花费上限（美元）；超出后只做规则处理。 */
  dailyBudgetUsd?: number;
  /** 每个任务每日唤醒上限。 */
  maxWakesPerTaskPerDay?: number;
  /** 单轮运行时长上限（毫秒）。 */
  runTimeoutMs?: number;
  /** 工作区 agent 的工具集（D46）：'pi'（默认）或 'classic'。 */
  tools?: 'pi' | 'classic';
  /** 不给工作区 agent 的工具（没启用的领域包的工具，例如 docs 关闭时的 ws_batch）；旧宿主忽略这个字段。 */
  hiddenTools?: string[];
}

/** 系统其余部分看到的后台 agent（design.md §12.1）。 */
export interface BackgroundAgent {
  start(): Promise<void>;
  /** 主动拉取一次（通常由 onAvailable 触发）。 */
  pump(): Promise<void>;
  /**
   * guest：共享群里“问答”成员的名字；给出时用该任务独立的只读对话回答。
   * member：“开发”成员；给出时用这个成员工作区独立的对话（pi 文件与命令工具，锁定在他的工作树，命令在沙箱里，没有 web）。
   */
  ask(owner: string, question: string, opts?: { guest?: string; member?: MemberAsk; onUsage?: (u: AskUsage) => void }): Promise<string>;
  status(): Record<string, unknown>;
  close(): Promise<void>;
}
