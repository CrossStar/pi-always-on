// 内核扩展接口（design.md §3.4）：领域包在 hub 上的钩子、渠道。
// 内核只依赖这些接口，不依赖任何具体的包。

import type { AoEvent, Severity } from '../domain/event.ts';
import type { CellSource } from './artifacts.ts';
import type { Approval, Duty, HubStore, OnTimeout, Outgoing, Risk } from './store.ts';
import type { Grant, GrantActionDef, GrantQuery } from './grants.ts';

export type Presence = 'present' | 'away';

export interface ApprovalRequest {
  kind: 'ops' | 'research';
  risk: Risk;
  title: string;
  action: Record<string, unknown>;
  evidence: string[];
  requestedBy: string;
  owner: string;
  user: string;
  duty?: string;
  /** 过期时间（毫秒），默认 24 小时。 */
  ttlMs?: number;
  /** 超时策略；省略时取交代单的 onTimeout，再省略为 deny。 */
  onTimeout?: OnTimeout;
  /** 同 ttlMs（优先）。 */
  timeoutMs?: number;
  /**
   * 白话说明（飞书卡片上只显示这几行，不显示命令或证据）：要做什么、为什么要你批、代价（可省略）、不批会怎样。
   * 省略时卡片用标题与风险等级补一句通用的说明。
   */
  what?: string;
  why?: string;
  cost?: string;
  ifDenied?: string;
  /** 总是问主人（不用常设授权、不按自动审批规则）：pi 主动请主人批准的事。 */
  askOwner?: boolean;
}

/** 用掉一次授权时的说明：做了什么（中文短语，例如“原样重跑 train”）与涉及的对象。 */
export interface GrantUse {
  text: string;
  subject?: AoEvent['subject'];
}

/** 审批动作对应的授权类别与事实（由包解释自己的动作）。 */
export interface GrantMapping {
  action: string | readonly string[];
  matrix?: string;
  facts?: Record<string, unknown>;
  /** 带选项的动作：依据哪个类别的授权执行时用哪个选项（类别 → 选项）。 */
  choiceFor?: Record<string, string>;
}

/** 事件的一行中文描述（离开摘要、对话卡片）。 */
export interface EventLine {
  icon: 'done' | 'redo' | 'wait' | 'timer' | 'fail';
  text: string;
  ref?: { type: string; id: string };
  /** 给出时这条事件也作为 agent 的卡片记进任务对话。 */
  card?: Record<string, unknown>;
}

/** 值守项（工作区“值守”页）。 */
export interface WatchItem {
  id: string;
  kind: 'job' | 'batch' | 'matrix' | 'timer' | 'monitor' | 'waiting';
  title: string;
  state: 'running' | 'queued' | 'paused' | 'scheduled' | 'needs-you';
  /** 下一步（中文）。 */
  next: string;
  /** 出问题时会怎么处理（来自授权或交代单）。 */
  onTrouble?: string;
  progress?: { done: number; total: number };
  ref: { type: string; id: string };
}

export interface PackContext {
  readonly store: HubStore;
  readonly defaultExec: string;
  /** spec 没给 cwd 时在 exec 上的默认工作目录（规则见 HubService.defaultCwd）；无法确定时抛错。 */
  defaultCwd?(exec: string, sessionCwd: string | undefined): string;
  /** 调用某个 exec peer。 */
  call<T = unknown>(exec: string, method: string, params?: unknown): Promise<T>;
  requestApproval(req: ApprovalRequest): Approval;
  /** 撤回已经不需要的待审批（例如要停止的作业已经结束）：标为 expired，飞书卡片随之更新。返回撤回的条数。 */
  withdrawApprovals?(match: (a: Approval) => boolean, reason: string): number;
  /** 记录一条 hub 本地事件并路由。 */
  emit(e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>): AoEvent | undefined;
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string }): void;
  presenceOf(owner: string): Presence | 'offline';
  log(message: string): void;
  /** 找到适用的有效授权就用掉一次、记 kernel.grant.used 并返回它；没有则 undefined（W2）。 */
  useGrant?(q: GrantQuery, what: GrantUse): Grant | undefined;
  /** 记一次按交代单或自主模式的自动处理（视作隐含授权；时间线同样显示）。 */
  recordAuto?(owner: string, via: { id: string; label: string }, action: string, what: GrantUse): void;
  /** 任务当前有效的授权（值守页的 onTrouble）。 */
  activeGrants?(owner: string): Grant[];
  /**
   * 动作要去的 exec 是离线的电脑（T3）时把它放进离线队列，返回排队结果；否则 undefined（照常执行）。
   * 动作的目标与说明来自包的 deferrable。
   */
  deferIfOffline?(action: Record<string, unknown>, owner: string, user: string): DeferredWork | undefined;
}

/** 电脑离线时排队的结果（T3）。 */
export interface DeferredWork {
  deferred: true;
  queued: string;
  exec: string;
  title: string;
  message: string;
}

export interface AdmissionRequest {
  method: string;
  params: Record<string, unknown>;
  presence: Presence | 'offline';
  owner: string;
}

export type AdmissionDecision = { decision: 'allow' } | { decision: 'deny'; reason: string } | { decision: 'ask'; approval: Omit<ApprovalRequest, 'owner' | 'user' | 'requestedBy' | 'action'> };

export interface HubPack {
  readonly name: string;
  /** 包所属的扩展（V4）：扩展关闭时包的 RPC 方法返回 -32004（除 ungatedMethods）；tick、onEvent 等钩子照常运行，已有的工作不受影响。 */
  readonly extension?: string;
  /** 扩展关闭时仍可调用的方法（例如解除自主模式这类安全动作）。 */
  readonly ungatedMethods?: readonly string[];
  /** 配置里没写扩展开关时，包自己的状态是否说明用户已在用这个扩展（迁移：是则打开）。在 init 之后调用。 */
  inUse?(ctx: PackContext): boolean;
  /** 为事件生成通知内容（标题、正文、字段、日志）；不处理的事件返回 undefined，由内核用通用格式。 */
  formatNotice?(event: AoEvent, ctx: PackContext): NoticeContent | undefined;
  /** 事件的通知层级（失败和审批固定为 critical，不必返回）；返回 undefined 表示不推送。 */
  noticeTier?(event: AoEvent): NoticeTier | undefined;
  /** 早报 / 周报；返回 undefined 时用内核的通用报告。 */
  report?(input: ReportInput, ctx: PackContext): Promise<NoticeContent | undefined>;
  /** 新事件导入后调用（规则处理，例如重跑策略）。 */
  onEvent?(event: AoEvent, ctx: PackContext): Promise<void> | void;
  /** 审批通过后执行动作；不认识的动作返回 undefined。 */
  executeAction?(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> | undefined;
  /**
   * 动作要在哪台 exec 上执行（T3：电脑离线时把它放进离线队列），以及给人看的说明。
   * 不认识、或不该排队的动作返回 undefined（离线时直接报错）。
   */
  deferrable?(action: Record<string, unknown>, ctx: PackContext): { exec: string; title: string } | undefined;
  /** 动作准入：按风险等级与包自己的硬约束判定。不认识的方法返回 undefined。 */
  admit?(req: AdmissionRequest, ctx: PackContext): AdmissionDecision | undefined;
  /** 委托字段校验（DutySchema）。 */
  validateDuty?(duty: Pick<Duty, 'fields'>): string[];
  /** hub 启动时调用一次（例如在 hub 数据库中建包自己的表，表名以包名为前缀）。 */
  init?(ctx: PackContext): void;
  /** 包自己的 RPC 方法（方法名须以 `<包名>.` 开头）；第三个参数为调用方会话的上下文。 */
  handlers?(ctx: PackContext): Map<string, PackHandler>;
  /** 提交前准备（例如按交代单展开监控规则）；返回修改后的参数。 */
  prepare?(method: string, params: Record<string, unknown>, ctx: PackContext): Record<string, unknown>;
  /** hub 周期任务中调用（例如矩阵补位、阶段推进）。 */
  tick?(ctx: PackContext, now: number): Promise<void>;
  /** 包增加的授权类别。 */
  readonly grantActions?: readonly GrantActionDef[];
  /** 审批动作 → 授权类别（hub 发起审批前据此找授权）；不认识的动作返回 undefined。 */
  grantFor?(action: Record<string, unknown>, ctx: PackContext): GrantMapping | undefined;
  /** 读本包管理的、属于某个任务的对象给工作区 agent（V2；例如 kind = 'batch' 的批次结果）；不认识返回 undefined。 */
  workspaceRead?(task: string, kind: string, id: string, opts: { maxChars?: number }, ctx: PackContext): Promise<Record<string, unknown>> | undefined;
  /** 事件的中文描述；undefined 表示不认识（交给内核），null 表示不进摘要。 */
  describeEvent?(event: AoEvent, ctx: PackContext): EventLine | null | undefined;
  /** 任务名下还在进行的事（批次、矩阵）；jobs 为这些项已涵盖的作业 ID（内核不再单列）。 */
  watchItems?(owner: string, ctx: PackContext): Promise<{ items: WatchItem[]; jobs: string[] }>;
  /** 审批按 pause 策略超时：暂停相关的对象，返回说明（例如“矩阵 sweep 已暂停”）；不相关返回 undefined。 */
  onApprovalTimeout?(approval: Approval, ctx: PackContext): string[] | undefined;
  /** 审批被回答之后（例如恢复因它超时而暂停的矩阵）。 */
  onApprovalAnswered?(approval: Approval, ctx: PackContext): void;
  /**
   * 自己的“后台工作结束”事件给工作区 agent 的通知（V2）：ref 为 agent 发起的对象（例如批次 ID），
   * 只有这个对象是 agent 用工作区工具发起的，hub 才叫醒 agent。undefined：不认识；null：认识但这次不叫醒。
   */
  agentNotice?(event: AoEvent, ctx: PackContext): AgentNotice | null | undefined;
  /**
   * 后台工作的结果表（V3）：叫醒工作区 agent 之前，hub 用它把结果做成一个“表格”产出（例如批次的每份输出）。
   * kind/ref 与 AgentNotice 相同；不认识返回 undefined，没有可列的行时解析为 undefined。
   */
  resultTable?(task: string, kind: string, ref: string, ctx: PackContext): Promise<ResultTable | undefined> | undefined;
}

/** 包给出的结果表（列与行同产出的 TableData）。 */
export interface ResultTable {
  title: string;
  columns: { key: string; label: string; kind?: 'number' | 'text' }[];
  rows: Record<string, string | number | null>[];
  /** 版本说明，例如“3/3 份成功”。 */
  note?: string;
  /** 与 rows 平行的单元格来源（同产出的 TableData.sources，D45）。 */
  sources?: (Record<string, CellSource> | null)[];
}

/** 包给 agent 的结束通知：ref 为 agent 发起的对象 ID（例如批次），text 为系统消息（中文，以“[系统]”开头）。 */
export interface AgentNotice {
  ref: string;
  text: string;
  /** 通知类别（batch / job…），进 kernel.agent.post 的 payload.kind。 */
  kind: string;
}

export interface CallerInfo {
  sessionId: string;
  /** 提交作业时的 owner（绑定任务时为任务 ID）。 */
  owner: string;
  user: string;
  cwd: string | undefined;
}

export type PackHandler = (params: unknown, caller: CallerInfo) => unknown;

/** 卡片类型（决定飞书卡片颜色与是否带按钮，design.md §14.4）。 */
export type CardKind = 'ops-approval' | 'research-approval' | 'error' | 'warn' | 'info' | 'report' | 'progress' | 'status' | 'question';

/**
 * 控制台卡片的一行（owner-console.ts）：一段文字，右边几个按钮。按钮点了以主人身份执行“ao <ao>”（只有主人能点）。
 * 渠道不支持按钮时只显示文字。
 */
export interface ControlRow {
  text?: string;
  buttons?: { label: string; ao: string; primary?: boolean; danger?: boolean }[];
}

/** 通知的结构化附加内容：并排显示的字段、可折叠的详情（例如日志末尾）。 */
export interface NoticeExtra {
  fields?: { label: string; value: string }[];
  details?: { title: string; text: string };
  /** 渠道里要回复到的消息（例如你在飞书话题群里自己开的话题的根消息）。 */
  replyTo?: string;
  /** 附件（例如超长回复的全文），渠道能发文件时作为文件随卡片发出。 */
  attachment?: Attachment;
  /** 只发给主人本人（单聊），不发到任务的话题或绑定群；例如回复里“仅自己可见”的部分。 */
  privateToOwner?: boolean;
  /** 指令按钮：点了以任务主人的身份执行这条文字指令（状态、日报、静音…）；只有主人能点。 */
  commands?: { label: string; cmd: string }[];
  /** 控制台的行（文字 + 按钮，见 ControlRow）。 */
  controls?: ControlRow[];
  /** 这张卡回答了渠道里的哪些消息（渠道自己的消息 ID）：渠道据此把“处理中”标记换成“已完成”，或把进度卡更新成这张卡。 */
  answers?: string[];
  /** 折线图（例如训练曲线）：渠道能画图时放进卡片，否则忽略。 */
  charts?: CardChart[];
  /** 图片：发送时由 hub 读成字节（只读产出库，或任务项目文件夹内的本机文件），渠道能发图时随卡片发出。 */
  images?: NoticeImage[];
}

/**
 * 附件：文字（text，例如超长回复的全文）或二进制文件（data，base64；例如 ao_share 分享的文件）。
 * as：doc = 做成云文档，file = 文件，inline = 能折叠显示的渠道把全文折叠放进卡片本身（放不下时做成云文档），不发文件；省略时按渠道配置。
 */
export interface Attachment {
  name: string;
  text: string;
  data?: string;
  as?: 'file' | 'doc' | 'inline';
  /** as = doc 时 markdown 里引用的本地图片（ref 是 markdown 里写的路径原文，data 为 base64）：渠道建云文档时上传并替换对应的图片块。 */
  images?: { ref: string; name: string; data: string }[];
}

/** 任务群的文档标签页：status 每次整篇替换，notes 每次追加。 */
export type TaskDocKind = 'status' | 'notes';

/** 一张折线图：每条线是 [x, y] 点列（x 一般是步数）。渠道自行降采样。 */
export interface CardChart {
  title: string;
  series: { name: string; points: [number, number][] }[];
  /** 横轴名（例如 step）。 */
  xLabel?: string;
}

/** 通知里的图片引用（存进发件箱，不存字节）。 */
export interface NoticeImage {
  name?: string;
  /** 产出库里 file 类产出的某个版本（png / jpg / gif / webp）。 */
  artifact?: { id: string; version: number };
  /** 本机绝对路径：只允许任务项目文件夹内（任务在本机时）。 */
  path?: string;
}

/**
 * 通知层级：critical 必须知道（审批、失败、需要你处理的系统提醒）；important 值得知道（正式实验成功、批处理完成……）；
 * activity 异动（所有作业的开始与结束、监控告警）。用户按 hub.notify.level 选择推送到哪一级。
 */
export type NoticeTier = 'critical' | 'important' | 'activity';
export type NotifyLevel = 'critical' | 'important' | 'all';

/** 包为某个事件定制的通知内容。 */
export interface NoticeContent extends NoticeExtra {
  title: string;
  body: string;
}

/** 早报 / 周报的输入。 */
export interface ReportInput {
  kind: 'daily' | 'weekly';
  since: number;
  now: number;
  events: readonly AoEvent[];
  pendingApprovals: readonly { id: string; title: string; owner: string; kind: string }[];
  execs: readonly string[];
  label(owner: string): string;
  /** 只看这个任务（群日报）：events 与 pendingApprovals 已按它过滤，包只列它的运行中作业。 */
  owner?: string;
}

export interface Card {
  severity: Severity;
  title: string;
  body: string;
  /** 卡片类型；省略时按 severity 推断。 */
  kind?: CardKind;
  /** 审批卡片上的按钮（运维类与研究类都有，只有主人能按）。 */
  actions?: { label: string; value: Record<string, unknown> }[];
  /** 可复制的 pi 命令。 */
  hint?: string;
  /** 所属任务（用于按任务组织话题）；省略表示总览类卡片。 */
  taskKey?: string;
  /** 审批卡对应的审批及其当前状态（用于处理后原地更新）。 */
  approval?: {
    id: string;
    kind: 'ops' | 'research';
    status: string;
    via?: string;
    answeredAt?: number;
    expiresAt?: number;
    /** 批准后的执行情况（“正在执行…”“已执行：…”“执行失败：…”），白话、简短。 */
    outcome?: string;
  };
  /** 提示渠道这是重要事项（可加急）。 */
  urgent?: boolean;
  /** 并排显示的字段（机器、用时、退出码……）。 */
  fields?: { label: string; value: string }[];
  /** 可折叠的详情（例如最后几行日志）。 */
  details?: { title: string; text: string; format?: 'code' | 'markdown' };
  /** 回复到渠道里的这条消息（话题里），而不是另发一条。 */
  replyTo?: string;
  /** 附件：渠道能发文件时随卡片发出（全文）。 */
  attachment?: Attachment;
  /** 指令按钮（见 NoticeExtra.commands）。 */
  commands?: { label: string; cmd: string }[];
  /** 控制台的行（见 NoticeExtra.controls）。 */
  controls?: ControlRow[];
  /** 这张卡回答的渠道消息（见 NoticeExtra.answers）。 */
  answers?: string[];
  /** 折线图（训练曲线等）；不支持的渠道忽略。 */
  charts?: CardChart[];
  /** 图片字节（hub 发送前从 NoticeImage 解析出来）；不支持的渠道忽略。 */
  images?: { name: string; data: Uint8Array }[];
  /** agent 的提问（rpiv ask_user_question）：渠道把它渲染成选项按钮或表单。 */
  question?: {
    id: string;
    status: 'open' | 'answered' | 'terminal' | 'expired';
    via?: string;
    items: { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] }[];
    /** 已回答时的文字说明。 */
    answerText?: string;
    /** 上一次回答被拒绝的原因（问卷仍然开着）。 */
    error?: string;
    /** 回答已发往 pi，等待确认。 */
    pending?: boolean;
  };
  /**
   * 成员改动的审阅卡（member-collab.ts）：status = open 时渠道显示【合并】按钮和带意见输入框的【退回】；
   * 按钮的值是 { review: id, decision: 'merge' | 'return' }（退回时表单里的 feedback / preset）。line 是处理结果或上次失败的原因。
   */
  review?: { id: string; status: string; line?: string; presets?: string[] };
}

/** 渠道收到的消息的上下文。 */
export interface MessageContext {
  /** 消息属于哪个任务（任务话题，或绑定了任务的群）。 */
  task?: string;
  /** 回复到这条消息所在的话题。 */
  replyTo?: string;
  /** 消息所在的群（渠道自己的 ID）。 */
  chat?: string;
  /** 发送人不是你，而是绑定群里的成员。 */
  member?: boolean;
  /** 成员的权限：查看（默认）或协作（可以处理这个任务的运维审批、回答提问）。 */
  role?: MemberRole;
  /** 发送人的名字（渠道知道时）。 */
  senderName?: string;
  /** 消息里 @ 到的人（不含机器人）。 */
  mentions?: { id: string; name: string }[];
  /** 消息里 @所有人。 */
  mentionAll?: boolean;
  /** 消息（或按钮所在的卡片）在有别人的群里：共享的项目群、没绑定任务的普通群。只有你和机器人的群、单聊里没有这一项。
   *  飞书上的 ao 命令据此决定回复贴在群里还是私信给你（owner-console.ts）。 */
  sharedChat?: boolean;
  /** 上一次 @ 机器人之后群里的讨论（开通“获取群组中所有消息”后才有）。 */
  history?: { name: string; text: string; at: number }[];
  /** 话题群里消息所在话题的根消息（讨论按话题取）。 */
  root?: string;
  /** 这条消息在渠道里的 ID（加“处理中 / 已完成”标记、进度卡用）。 */
  messageId?: string;
  /** 随消息发来的图片、文件（已下载到 hub 的数据目录）；群里讨论中的图片带 fromDiscussion。 */
  media?: InboundMedia[];
  /** 被引用的是我们发出的卡片：它在渠道里的 ID（hub 按发件箱查标题和正文）。 */
  quotedRef?: string;
  /** 被引用的是别人的消息：它的文字。 */
  quoted?: { text: string; from?: string };
}

/** 渠道收到并保存好的图片 / 文件。 */
export interface InboundMedia {
  kind: 'image' | 'file' | 'media';
  /** hub 所在机器上的绝对路径。 */
  path: string;
  name: string;
  mime: string;
  size: number;
  /** 来自群里之前的讨论（不是这条消息本身）。 */
  fromDiscussion?: boolean;
}

/** pi 会话里的一个子 agent（pi-subagents 的 subagents:started / completed / failed 事件）。 */
export interface SubagentItem {
  id: string;
  state: 'running' | 'completed' | 'failed';
  description: string;
  type?: string;
  startedAt: number;
  /** 结束时间（completed / failed）。 */
  endedAt?: number;
  durationMs?: number;
  toolUses?: number;
  tokens?: number;
  /** 失败原因的第一行。 */
  error?: string;
  /** 最近一次有动静（开始、模型消息的用量上报、结束）的时间。 */
  lastActivityAt?: number;
  /** 第几步（工具调用开始的次数）。 */
  steps?: number;
  /** 正在做什么（最近一次工具调用，例如“修改 design/x.md”）。 */
  activity?: string;
}

/** 查看 < 协作 < 问答 < 开发 < 完全（每一档包含上一档）。 */
export type MemberRole = 'viewer' | 'collaborator' | 'qa' | 'dev' | 'full';

export interface TaskMember {
  id: string;
  name: string;
  role: MemberRole;
  /** 到期时间（毫秒），省略表示一直有效。 */
  until?: number;
  addedAt: number;
}

export interface Channel {
  /** 渠道名：config.json 的 hub.channels.<名字>；也是消息来源（payload.via）、审批回答来源的值。 */
  readonly name: string;
  /** 给人看的名字（如“飞书”）；省略时用 name。 */
  readonly label?: string;
  /** 远程渠道（飞书、手机推送）。目前仅作标记：在场时所有渠道（控制台日志除外）都不推送。 */
  readonly remote?: boolean;
  send(card: Card, message: Outgoing): Promise<string | undefined>;
  /** 原地更新已发送的卡片；若渠道改为补发新卡，返回新的 ref。 */
  update?(ref: string, card: Card): Promise<string | void>;
  /** 卡片按钮回调与用户消息。 */
  onAction?(cb: (value: Record<string, unknown>, user: string) => Promise<string | undefined>): void;
  /** context.task：消息发在某个任务的话题里（渠道支持话题时）。 */
  onMessage?(cb: (user: string, text: string, context?: MessageContext) => Promise<void>): void;
  /** 有人在渠道里改了名字（定期刷新群成员名单时发现）：hub 更新成员工作区等记录里的名字。 */
  onNamesChanged?(cb: (changes: { id: string; name: string }[]) => void): void;
  /** 把任务绑定到渠道里的一个群（共享给群成员查看）；chat 为渠道自己的群 ID。 */
  bindChat?(task: string, chat: string): void;
  /** 解除绑定，返回原来的群。 */
  unbindChat?(task: string): string | undefined;
  /** 任务绑定的群（没有则 undefined）。绑定了群的任务，通知在你在场时也照常发到群里。 */
  boundChat?(task: string): string | undefined;
  /** 设置 / 移除（member 为 undefined）任务的协作者；id 为渠道里的用户 ID。 */
  setMember?(task: string, id: string, member: TaskMember | undefined): void;
  /** 任务的协作者。 */
  members?(task: string): TaskMember[];
  /** 群里所有人的默认权限（“授权 @所有人 …”）；undefined 表示查看。 */
  setDefaultRole?(task: string, role: MemberRole | undefined, until?: number): void;
  defaultRole?(task: string): { role: MemberRole; until?: number } | undefined;
  /** 收到的消息已交给 pi 或 agent：加“处理中”标记（飞书：表情回复）。回答发出时（Card.answers）换成“已完成”。 */
  acknowledge?(messageId: string): Promise<void>;
  /** pi 正在处理这条消息时的最新一步（渠道配置了进度卡时显示，否则忽略）。 */
  progress?(messageId: string, text: string, opts?: { force?: boolean; title?: string }): Promise<void>;
  /** 共享群里各成员 agent 的状态板：一张置顶、原地更新的卡片（渠道不支持时忽略）。 */
  memberBoard?(task: string, card: Card, opts?: { renew?: boolean }): Promise<void>;
  /** 任务的状态卡会置顶在哪个群（绑定了普通群时）；没有时 undefined，子 agent 等状态照旧各发各的卡片。 */
  boardChat?(task: string): string | undefined;
  /** 这个任务已经发过置顶状态卡。 */
  hasBoard?(task: string): boolean;
  /** 驱动这个任务的 pi 会话里子 agent 的状态（一张原地更新的卡片；渠道不支持时忽略）。 */
  subagents?(task: string, items: readonly SubagentItem[]): Promise<void>;
  /**
   * 群里记下的讨论（没有 @ 机器人的消息），从游标 cursor 上次推进处开始（“记下来”与群日报各用一个游标）。
   * root：只取这个话题里的；advance：取完把游标推进到最新。
   */
  /** 新建了任务：渠道可以马上为它开好话题（飞书话题群），不必等第一条通知。 */
  taskCreated?(task: string, title: string, body: string): Promise<void>;
  /** 任务关闭了：渠道可以收尾（例如解散为这个任务自动建的群）。 */
  taskClosed?(task: string): Promise<void>;
  /**
   * 给已有任务补建一个专属群（和 topics = chat 下新建任务时一样：建群、绑定、任务关闭时解散）。
   * 已经绑定了群时返回 { chat, created: false }；建不了时抛出原因。
   */
  taskChat?(task: string, title: string): Promise<{ chat: string; created: boolean }>;
  /**
   * 任务群顶部的文档标签页（飞书普通群）：status = “任务状态”（整篇替换），notes = “结论”（追加）。
   * 第一次写时建文档、给群阅读权限并挂成标签。任务没有绑定能挂标签的群时返回 false（不做任何事）。
   */
  taskDoc?(task: string, kind: TaskDocKind, title: string, markdown: string): Promise<boolean>;
  /** 任务的消息发到哪里、谁能看到：绑定了共享群时返回描述（pi 据此按“面向全群”写回复）；只有主人能看到时返回 undefined。 */
  audience?(task: string): string | undefined;
  discussion?(chat: string, cursor: string, opts?: { root?: string; maxAgeMs?: number; advance?: boolean }): { name: string; text: string; at: number }[];
  start?(): Promise<void>;
  close?(): Promise<void>;
}

/**
 * 共享群里“开发”成员的提问（ask 的 member）：在他自己的 git 工作树里（分支 member/<slug>）改文件、在沙箱里运行命令。
 * workspace.id 是成员工作区 ID（mw_…）：宿主的工具都带这个 ID 调 hub，hub 按 member_workspaces 表只放行这个文件夹。
 */
export interface MemberAsk {
  id: string;
  name: string;
  workspace: { id: string; folder: string; branch: string; exec: string };
}

/** 一次提问的模型用量（这条对话本轮前后 pi.usage 的差）：tokens 含缓存读写。 */
export interface AskUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  costUsd: number;
}

/** hub 看到的后台 agent（由组装层注入；内核不依赖 agent-host）。 */
export interface AgentPort {
  status(): Record<string, unknown>;
  /**
   * guest：共享群里“问答”成员的名字；给出时用该任务独立的只读对话回答（不和主人的对话混用）。
   * onUsage：宿主报告这次提问的模型用量时调用（群成员的每日额度）；旧宿主不报告。
   */
  ask(owner: string, question: string, opts?: { guest?: string; member?: MemberAsk; onUsage?: (u: AskUsage) => void }): Promise<string>;
  /** 一次性补全（交付关卡的清单检查，P3 C6）：用 agent 的模型，不进任何对话。 */
  complete?(req: { system: string; user: string }): Promise<string>;
  /** 支持工作区对话（W3）：agent.post 的消息作为 kernel.agent.post 事件交给 agent 队列。 */
  readonly workspace?: boolean;
  /** 刷新缓存的宿主状态（异机宿主经 RPC 查询）。 */
  refresh?(): Promise<void>;
}

/** 规则提议（P3 C7）的审批动作：批准即让规则生效。 */
export const RULE_ACCEPT = 'rule.accept';
