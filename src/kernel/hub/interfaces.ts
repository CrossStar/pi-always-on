// 内核扩展接口（design.md §3.4）：领域包在 hub 上的钩子、渠道。
// 内核只依赖这些接口，不依赖任何具体的包。

import type { AoEvent, Severity } from '../domain/event.ts';
import type { Approval, Duty, HubStore, Outgoing, Risk } from './store.ts';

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
}

export interface PackContext {
  readonly store: HubStore;
  readonly defaultExec: string;
  /** 调用某个 exec peer。 */
  call<T = unknown>(exec: string, method: string, params?: unknown): Promise<T>;
  requestApproval(req: ApprovalRequest): Approval;
  /** 记录一条 hub 本地事件并路由。 */
  emit(e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>): AoEvent | undefined;
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string }): void;
  presenceOf(owner: string): Presence | 'offline';
  log(message: string): void;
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
  /** 新事件导入后调用（规则处理，例如重跑策略）。 */
  onEvent?(event: AoEvent, ctx: PackContext): Promise<void> | void;
  /** 审批通过后执行动作；不认识的动作返回 undefined。 */
  executeAction?(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> | undefined;
  /** 动作准入：按风险等级与包自己的硬约束判定。不认识的方法返回 undefined。 */
  admit?(req: AdmissionRequest, ctx: PackContext): AdmissionDecision | undefined;
  /** 委托字段校验（DutySchema）。 */
  validateDuty?(duty: Pick<Duty, 'fields'>): string[];
  /** hub 启动时调用一次（例如在 hub 数据库中建包自己的表，表名以包名为前缀）。 */
  init?(ctx: PackContext): void;
  /** 包自己的 RPC 方法（方法名须以 `<包名>.` 开头）；第三个参数为调用方会话的上下文。 */
  handlers?(ctx: PackContext): Map<string, PackHandler>;
  /** hub 周期任务中调用（例如矩阵补位、阶段推进）。 */
  tick?(ctx: PackContext, now: number): Promise<void>;
}

export interface CallerInfo {
  sessionId: string;
  /** 提交作业时的 owner（绑定任务时为任务 ID）。 */
  owner: string;
  user: string;
  cwd: string | undefined;
}

export type PackHandler = (params: unknown, caller: CallerInfo) => unknown;

export interface Card {
  severity: Severity;
  title: string;
  body: string;
  /** 运维审批卡片上的按钮；研究类审批不带按钮。 */
  actions?: { label: string; value: Record<string, unknown> }[];
  /** 可复制的 pi 命令。 */
  hint?: string;
}

export interface Channel {
  readonly name: string;
  send(card: Card, message: Outgoing): Promise<string | undefined>;
  update?(ref: string, card: Card): Promise<void>;
  /** 卡片按钮回调与用户消息。 */
  onAction?(cb: (value: Record<string, unknown>, user: string) => Promise<string | undefined>): void;
  onMessage?(cb: (user: string, text: string) => Promise<void>): void;
  start?(): Promise<void>;
  close?(): Promise<void>;
}
