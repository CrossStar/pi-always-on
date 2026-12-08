// 内核事件模型（design.md §3.4、§4.3）。事件不可变；投递状态记在 hub 的投递表里。

export type Severity = 'info' | 'warn' | 'error' | 'approval';

export interface EventSubject {
  job?: string;
  matrix?: string;
  brief?: string;
  timer?: string;
  approval?: string;
}

export interface AoEvent {
  /** 产生方内单调递增的序号；跨角色传递时由接收方重新编号。 */
  seq: number;
  /** 全局唯一，跨角色去重。 */
  id: string;
  /** 产生方 peer 名，例如 "moon"、"hub"。 */
  origin: string;
  /** 同一 origin 内的去重键。 */
  dedupeKey: string;
  /** 带包名前缀，例如 research.job.terminal、kernel.timer.due。 */
  type: string;
  severity: Severity;
  subject: EventSubject;
  /** 只放摘要和指针，不放日志正文。 */
  payload: Record<string, unknown>;
  /** 提交它的会话或客户端（路由用）。 */
  owner: string;
  user: string;
  createdAt: number;
}

export type NewEvent = Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'> & { createdAt?: number };

export const EventTypes = {
  jobStarted: 'research.job.started',
  jobTerminal: 'research.job.terminal',
  jobAlert: 'research.job.alert',
  jobLog: 'research.job.log',
  matrixProgress: 'research.matrix.progress',
  matrixDone: 'research.matrix.done',
  resourceReminder: 'research.resource.reminder',
  timerDue: 'kernel.timer.due',
  approvalRequest: 'kernel.approval.request',
  approvalAnswer: 'kernel.approval.answer',
  /** 审批超时后按 remind 策略提醒并延长一次。 */
  approvalReminded: 'kernel.approval.reminded',
  /** 审批按 pause 策略超时：相关对象已暂停，审批保持等待。 */
  approvalPaused: 'kernel.approval.paused',
  /** 依据授权（或交代单、自主模式的隐含授权）自动处理了一件事。 */
  grantUsed: 'kernel.grant.used',
  /** 使用中的授权用完或到期。 */
  grantEnded: 'kernel.grant.ended',
  userMessage: 'kernel.user.message',
  /** 用户在工作区对话里发给后台 agent 的消息（或 agent 设的定时器到点）：只交给 agent 的工作区对话（W3）。 */
  agentPost: 'kernel.agent.post',
  external: 'kernel.external',
  /** 开发成员的一次请求做完（回答并提交到 member/<slug>）：只告诉主人的 pi，不叫醒（member-collab.ts）。 */
  memberDone: 'kernel.member.done',
  /** 主人在飞书上合并了成员的分支：告诉 pi（工作目录的 HEAD 变了），不叫醒。 */
  memberMerged: 'kernel.member.merged',
  /** 合并成员分支有冲突（已放弃合并）：叫醒主人的 pi 去合并并解决冲突。 */
  memberMergeConflict: 'kernel.member.merge-conflict',
} as const;

/** 哪些事件需要唤醒一个 LLM 消费者（其余只进摘要）。 */
export function wantsWake(event: Pick<AoEvent, 'type' | 'severity' | 'payload'>): boolean {
  if (event.severity === 'error' || event.severity === 'approval') return true;
  switch (event.type) {
    case EventTypes.jobTerminal:
      // 定时命令（ao_timer command）成功结束只记录，不叫醒；失败照常叫醒
      return !(event.payload['timer'] !== undefined && event.payload['state'] === 'completed');
    case EventTypes.userMessage:
      // 绑定群里别人的留言：进收件箱，但不叫醒 agent（不能让别人间接指挥你的 pi）
      return event.payload['member'] !== true;
    case EventTypes.matrixDone:
    case EventTypes.timerDue:
    case EventTypes.approvalAnswer:
    case EventTypes.agentPost:
    case EventTypes.memberMergeConflict:
      return true;
    case EventTypes.jobAlert:
      return event.severity === 'warn';
    default:
      return false;
  }
}
