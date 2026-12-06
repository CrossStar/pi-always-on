// 后台工作的结果叫醒工作区 agent（V2“agent 连续性”；ao-desk design/plan-v2.md §4.2 第 1 项）。
// 问题：agent 开始批量处理后说“完成后整理成绩表”，批次结束了却没有人叫醒它。
// 做法：hub 把与 agent 有关的结束事件变成一条 kernel.agent.post（payload.notice 为给 agent 的系统消息），
// 和用户消息、到点的提醒走同一条路：只交给 agent 队列，宿主认领后进这个任务的工作区对话。
//
// 什么时候叫醒（只叫醒“自己的事”，研究任务里其他无关作业不叫醒）：
//   - 批量处理结束（包的 agentNotice 认领）、作业结束（research.job.terminal）：只限 agent 用工作区工具发起的
//     （直接做、审批通过、依据授权自动批准都经 hub.executeAction，在那里登记批次 / 作业 ID → 任务）；
//     用户自己在桌面或 pi 里开始的批次与作业不叫醒。依据授权自动重做失败项时，第一次结束不叫醒，等重做结束再叫醒。
//   - agent 发起的审批被回答（批准 / 拒绝 / 过期）：只限工作区审批（action.ws 为本任务）；值班对话的 ao_request
//     另走 agent.approvalAnswered 信号，不在这里。依据授权自动批准的不发（agent 当场就拿到了结果）。
//   - 授权用完或到期：只限用过工作区 agent 的任务（用户在工作区对话里给 agent 发过消息）。
//   - agent 自己设的提醒到点（W3，原来就有）：不计入下面的连续上限（用户要求的定时）。
// 叫醒之前（V3）：包能给出结果表时（批次的每份输出），hub 先把它做成表格产出，通知里带上产出 ID，agent 不用再做一遍。
// 防空转：没有用户新消息时，连续自动叫醒最多 N 次（默认 5）；到上限后不再叫醒，在对话里说一句并通知用户一次；
// 用户发任何一条消息后清零。每天的唤醒上限、每日预算、宿主暂停仍由宿主按原规则处理（这些消息同样计入）。

import { EventTypes, type AoEvent, type Severity } from '../domain/event.ts';
import type { MessageRole } from './conversation.ts';
import type { HubStore } from './store.ts';
import type { AgentNotice } from './interfaces.ts';

export type { AgentNotice } from './interfaces.ts';

/** 没有用户新消息时，连续自动叫醒 agent 的上限。 */
export const DEFAULT_AUTO_WAKE_CAP = 5;

export interface AgentWakeHub {
  readonly store: HubStore;
  emit(e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>): AoEvent | undefined;
  say(task: string, role: MessageRole, text: string, card?: Record<string, unknown>): unknown;
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string }): void;
  /** 包对自己事件的通知：undefined 不认识；null 认识但不叫醒（例如已经自动重做）。 */
  packNotice(event: AoEvent): AgentNotice | null | undefined;
  /** 工作区 agent 是否可用（启用且宿主支持工作区对话）。 */
  workspaceEnabled(): boolean;
  /** 叫醒之前（V3）：例如把批次结果做成表格产出；返回接在通知后面的说明。 */
  beforeNotice?(task: string, notice: AgentNotice): Promise<string | undefined>;
}

const WORK = 'agent-work';
const TIMER = 'agent-timer';
const AUTO = 'agent-auto';
const USED = 'agent-ws';
const COVER = 'agent-cover';

function isTask(id: string): boolean {
  return id.startsWith('t_');
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function compact(v: unknown, max: number): string {
  try {
    return clip(typeof v === 'string' ? v : JSON.stringify(v), max);
  } catch {
    return clip(String(v), max);
  }
}

export class AgentWake {
  readonly #hub: AgentWakeHub;
  readonly #cap: number;

  constructor(hub: AgentWakeHub, opts: { cap?: number } = {}) {
    this.#hub = hub;
    this.#cap = Math.max(1, opts.cap ?? DEFAULT_AUTO_WAKE_CAP);
  }

  get cap(): number {
    return this.#cap;
  }

  /** 工作区 agent 发起的动作执行成功后：登记它产生的对象（批次、作业、定时器）属于哪个任务。 */
  recordWork(task: string, action: Record<string, unknown>, result: unknown): void {
    const id = (result as { id?: unknown } | null | undefined)?.id;
    if (typeof id !== 'string' || id.length === 0) return;
    switch (action['type']) {
      case 'timer.create':
        this.#hub.store.kvSet(TIMER, id, task);
        return;
      case 'grant.create':
      case 'timer.cancel':
      case 'docs.files.write':
      case 'artifact.create':
      case 'artifact.update':
      case 'artifact.deliver':
      case 'rule.propose':
      case 'rule.list':
      case 'trigger.create':
      case 'trigger.list':
      case 'trigger.remove':
        return;
      default: {
        // 批次（docs.batch.create / resume 返回批次 ID）、作业（submit 返回作业 ID）
        this.#hub.store.kvSet(WORK, id, task);
        // 批次背后的作业：它的结束由批次的结束通知代表
        const job = (result as { jobId?: unknown }).jobId;
        if (typeof job === 'string' && job.length > 0) this.#hub.store.kvSet(COVER, job, task);
      }
    }
  }

  /**
   * 这个事件已经（或将要）以结果通知的形式交给工作区 agent：值班对话不再为它另开一轮（避免同一件事两个对话各处理一遍）。
   * 包括 agent 发起的作业 / 批次作业的结束、agent 发起的工作区审批的请求与答复。
   */
  covered(event: AoEvent): boolean {
    if (!this.#hub.workspaceEnabled() || !isTask(event.owner)) return false;
    if (event.type === EventTypes.jobTerminal) {
      const job = event.subject.job;
      return job !== undefined && (this.#hub.store.kvGet(WORK, job) === event.owner || this.#hub.store.kvGet(COVER, job) === event.owner);
    }
    // 工作区 agent 自己发起的审批：请求（它当场就知道）与答复（以结果通知交给它）
    if ((event.type === EventTypes.approvalAnswer || event.type === EventTypes.approvalRequest) && event.subject.approval !== undefined) {
      const a = this.#hub.store.approval(event.subject.approval);
      return a !== undefined && a.requestedBy === 'agent' && a.action['ws'] === event.owner;
    }
    return false;
  }

  /** agent 发起的对象属于哪个任务。 */
  ownerOf(ref: string): string | undefined {
    return this.#hub.store.kvGet(WORK, ref);
  }

  /** 用户在工作区对话里发了消息：连续自动叫醒清零，并记下这个任务用过工作区 agent。 */
  userSpoke(task: string): void {
    this.#hub.store.kvSet(AUTO, task, undefined);
    this.#hub.store.kvSet(USED, task, '1');
  }

  /** 当前连续自动叫醒的次数。 */
  autoWakes(task: string): number {
    return Number(this.#hub.store.kvGet(AUTO, task) ?? 0);
  }

  /** hub 路由每个事件时调用。 */
  async onEvent(event: AoEvent): Promise<void> {
    if (!this.#hub.workspaceEnabled() || !isTask(event.owner)) return;
    const task = event.owner;
    // agent 在工作区里设的提醒到点（命令定时器只跑命令）
    if (event.type === EventTypes.timerDue && event.subject.timer !== undefined && event.payload['error'] === undefined) {
      if (event.payload['kind'] !== 'command' && this.#hub.store.kvGet(TIMER, event.subject.timer) === task) {
        this.#post(event, { subject: { timer: event.subject.timer }, payload: { timer: event.subject.timer, text: event.payload['text'] } });
      }
      return;
    }
    let notice = this.#notice(event, task);
    if (notice === undefined) return;
    // 先把结果做成产出（V3），通知里告诉 agent 已经有了，免得它再做一遍；到连续上限不叫醒时产出照样生成
    try {
      const extra = await this.#hub.beforeNotice?.(task, notice);
      if (extra !== undefined && extra.length > 0) notice = { ...notice, text: `${notice.text}\n${extra}` };
    } catch {
      // 产出失败不影响叫醒
    }
    this.#auto(event, task, notice);
  }

  #notice(event: AoEvent, task: string): AgentNotice | undefined {
    const p = event.payload;
    switch (event.type) {
      case EventTypes.jobTerminal: {
        const job = event.subject.job;
        if (job === undefined || this.ownerOf(job) !== task) return undefined;
        const name = String(p['name'] ?? job);
        const state = String(p['state'] ?? 'ended');
        const parts = [`作业「${name}」结束：${state}`];
        if (p['exitCode'] !== undefined && p['exitCode'] !== null) parts.push(`退出码 ${String(p['exitCode'])}`);
        if (p['failure'] !== undefined) parts.push(`失败类别 ${String(p['failure'])}`);
        const lines = [`[系统] ${parts.join('，')}；作业 ${job}。`];
        if (p['summary'] !== undefined) lines.push(`摘要：${compact(p['summary'], 400)}`);
        if (p['evidence'] !== undefined) lines.push(`证据：${compact(p['evidence'], 400)}`);
        lines.push(`可用 ao_inspect（id=${job}，log=tail）看详情和日志，用 ls / read（或 ws_files）看产生的文件。`);
        return { ref: job, kind: 'job', text: lines.join('\n') };
      }
      case EventTypes.approvalAnswer: {
        const id = event.subject.approval;
        const a = id === undefined ? undefined : this.#hub.store.approval(id);
        if (a === undefined || a.requestedBy !== 'agent' || a.action['ws'] !== task) return undefined;
        // 命令审批（D46）：agent 的 bash 工具正挂起等这个答复，不另发通知；规则提议（C7）的答复反映在下一轮的系统提示里，也不叫醒
        if (a.action['type'] === 'shell.allow' || a.action['type'] === 'rule.accept') return undefined;
        const status = String(p['status'] ?? a.status);
        const result = p['result'] as { error?: unknown } | undefined;
        let text: string;
        if (status === 'approved') {
          const failed = result !== null && typeof result === 'object' && result.error !== undefined;
          text = failed
            ? `[系统] 用户批准了「${a.title}」，但执行失败：${compact(result.error, 400)}。请告诉用户发生了什么，以及接下来怎么办。`
            : `[系统] 用户批准了「${a.title}」，系统已经执行（不要重复申请）。${result === undefined ? '' : `结果：${compact(result, 600)}。`}如果这件事是为了完成用户的某个要求，继续按原来的要求做；批量处理或作业会在结束时再通知你。`;
        } else if (status === 'denied') {
          text = `[系统] 用户拒绝了「${a.title}」。不要再申请同一件事；简短告诉用户你接下来怎么做，或者问他想怎么办。`;
        } else {
          text = `[系统] 审批「${a.title}」过期没有答复，已按拒绝处理。不要自行重试；简短告诉用户这件事没有做。`;
        }
        return { ref: a.id, kind: 'approval', text };
      }
      case EventTypes.grantEnded: {
        if (this.#hub.store.kvGet(USED, task) === undefined) return undefined;
        const why = p['reason'] === 'expired' ? '已到期' : '已用完';
        return {
          ref: String(p['grant'] ?? ''),
          kind: 'grant',
          text: `[系统] 授权 ${String(p['grant'] ?? '')}（${String(p['label'] ?? p['action'] ?? '')}）${why}。之后这类动作在用户不在时需要审批（或用户本人刚明确要求）。如果正在做的事受影响，告诉用户；否则一句话说明即可。`,
        };
      }
      default: {
        const n = this.#hub.packNotice(event);
        if (n === undefined || n === null) return undefined;
        return this.ownerOf(n.ref) === task ? n : undefined;
      }
    }
  }

  /**
   * 触发器（P3 C8）叫醒工作区 agent：与后台工作结束的通知一样计入连续自动叫醒上限；key 用来去重（同一次触发只发一次）。
   * 返回 posted（带事件 ID）、capped（到上限，改为告诉用户）、disabled（没有工作区 agent）或 duplicate。
   */
  wakeFor(task: string, notice: AgentNotice, key: string): { status: 'posted' | 'capped' | 'disabled' | 'duplicate'; event?: string } {
    if (!this.#hub.workspaceEnabled() || !isTask(task)) return { status: 'disabled' };
    const user = this.#hub.store.task(task)?.user ?? 'user';
    const n = this.autoWakes(task);
    if (n >= this.#cap) {
      if (n === this.#cap) {
        this.#hub.store.kvSet(AUTO, task, String(n + 1));
        this.#hub.say(task, 'system', `已经连续 ${n} 次自动叫醒 agent，期间没有你的新消息；为免空转，之后的结果与触发不再自动交给 agent。回复任意一条消息即可恢复。`, {
          type: 'agent-paused',
          reason: 'auto-wake-cap',
        });
        this.#hub.notify({ severity: 'warn', title: 'agent 暂停自动继续', body: `没有交给 agent：${clip(notice.text, 200)}。回复任意消息即可恢复。`, dedupeKey: `agent-auto-cap:${task}:${key}`, owner: task });
      }
      return { status: 'capped' };
    }
    const out = this.#hub.emit({ type: EventTypes.agentPost, severity: 'info', dedupeKey: `agent-post:${notice.kind}:${key}`, subject: {}, payload: { notice: notice.text, kind: notice.kind, ref: notice.ref }, owner: task, user });
    if (out === undefined) return { status: 'duplicate' };
    this.#hub.store.kvSet(AUTO, task, String(n + 1));
    return { status: 'posted', event: out.id };
  }

  /** 自动叫醒：计入连续上限，到上限时改为通知用户。 */
  #auto(event: AoEvent, task: string, notice: AgentNotice): void {
    const n = this.autoWakes(task);
    if (n >= this.#cap) {
      if (n === this.#cap) {
        this.#hub.store.kvSet(AUTO, task, String(n + 1));
        this.#hub.say(task, 'system', `已经连续 ${n} 次在后台工作结束后自动叫醒 agent，期间没有你的新消息；为免空转，之后的结果不再自动交给 agent。回复任意一条消息即可恢复。`, {
          type: 'agent-paused',
          reason: 'auto-wake-cap',
        });
        this.#hub.notify({
          severity: 'warn',
          title: 'agent 暂停自动继续',
          body: `连续 ${n} 次自动叫醒后仍没有你的消息；最近一件：${clip(notice.text.replace(/^\[系统\]\s*/, ''), 200)}。回复任意消息即可恢复。`,
          dedupeKey: `agent-auto-cap:${task}:${event.id}`,
          owner: task,
        });
      }
      return;
    }
    const posted = this.#post(event, { subject: { ...event.subject }, payload: { notice: notice.text, kind: notice.kind, ref: notice.ref, event: event.id } });
    if (posted) this.#hub.store.kvSet(AUTO, task, String(n + 1));
  }

  #post(event: AoEvent, e: { subject: AoEvent['subject']; payload: Record<string, unknown> }): boolean {
    const out = this.#hub.emit({ type: EventTypes.agentPost, severity: 'info', dedupeKey: `agent-post:${event.id}`, subject: e.subject, payload: e.payload, owner: event.owner, user: event.user });
    return out !== undefined;
  }
}
