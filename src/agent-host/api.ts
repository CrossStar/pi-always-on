// agent 宿主与 hub 之间的接口（design.md §12、D21、D22、D30、D35）。
// 宿主只通过这个接口影响外部；权限的最终判定在 hub / exec（§16.4）。宿主与 hub 同进程时直接调用，
// 异机时由 RPC 适配（hub 提供同名方法 agent.*）。

import type { AoEvent, Severity } from '../kernel/domain/event.ts';

export interface AgentClaim {
  batchId: string;
  events: AoEvent[];
}

export interface ApprovalAnswer {
  id: string;
  status: 'approved' | 'denied' | 'expired';
  result?: unknown;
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
  /** 每日花费上限（美元）；超出后只做规则处理。 */
  dailyBudgetUsd?: number;
  /** 每个任务每日唤醒上限。 */
  maxWakesPerTaskPerDay?: number;
  /** 单轮运行时长上限（毫秒）。 */
  runTimeoutMs?: number;
}

/** 系统其余部分看到的后台 agent（design.md §12.1）。 */
export interface BackgroundAgent {
  start(): Promise<void>;
  /** 主动拉取一次（通常由 onAvailable 触发）。 */
  pump(): Promise<void>;
  ask(owner: string, question: string): Promise<string>;
  status(): Record<string, unknown>;
  close(): Promise<void>;
}
