// 工作区视图的内核部分（W2；ao-desk design/workspace.md §2–§3）：事件的中文描述（离开摘要、对话卡片）、
// 离开摘要的拼装、时间文字。领域包经 HubPack.describeEvent 描述自己的事件，内核只描述内核与通用作业事件。

import { EventTypes, type AoEvent } from '../domain/event.ts';
import type { EventLine } from './interfaces.ts';
import type { Approval, OnTimeout } from './store.ts';
import { grantRemaining, GRANT_ACTIONS, type Grant } from './grants.ts';

const pad = (n: number): string => String(n).padStart(2, '0');

/** 时间点的中文说法：今天 14:05 / 明天 09:00 / 3月5日 09:00。 */
export function fmtWhen(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const day = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(d) - day(new Date(now))) / 86_400_000);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  if (diff === -1) return `昨天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

/** 时长的中文说法：约 5 分钟 / 约 2 小时 / 约 3 天。 */
export function fmtDuration(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `约 ${min} 分钟`;
  const h = Math.round(min / 60);
  if (h < 48) return `约 ${h} 小时`;
  return `约 ${Math.round(h / 24)} 天`;
}

export const ON_TIMEOUT_TEXT: Record<OnTimeout, string> = {
  deny: '超时按拒绝处理',
  pause: '超时则暂停相关工作、继续等你',
  remind: '超时再提醒一次并延长一次',
};

const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v));

/** 内核认识的事件（审批、授权、定时器、作业结束、矩阵结束）；不认识或不进摘要的返回 undefined。 */
export function describeKernelEvent(e: AoEvent): EventLine | undefined {
  const p = e.payload;
  switch (e.type) {
    case EventTypes.jobTerminal: {
      const job = e.subject.job;
      const ref = job === undefined ? undefined : { type: 'job', id: job };
      const name = str(p['name']) || (job ?? '作业');
      const state = str(p['state']);
      const line = (icon: EventLine['icon'], text: string): EventLine => (ref === undefined ? { icon, text } : { icon, text, ref });
      if (state === 'completed') return line('done', `作业「${name}」完成`);
      if (state === 'killed') return line('done', `作业「${name}」已停止`);
      if (state === 'failed' || state === 'lost') {
        const why = [p['failure'] === undefined ? '' : str(p['failure']), str(p['evidence']).slice(0, 80)].filter((x) => x.length > 0).join('：');
        return line('fail', `作业「${name}」${state === 'lost' ? '失联' : '失败'}${why.length > 0 ? `（${why}）` : ''}`);
      }
      return undefined;
    }
    case EventTypes.matrixDone:
      return {
        icon: Number(p['failed'] ?? 0) > 0 ? 'fail' : 'done',
        text: `矩阵「${str(p['name'])}」结束：完成 ${str(p['completed'] ?? '?')}/${str(p['total'] ?? '?')}`,
        ...(e.subject.matrix === undefined ? {} : { ref: { type: 'matrix', id: e.subject.matrix } }),
      };
    case EventTypes.grantUsed: {
      const grant = str(p['grant']);
      const implicit = p['implicit'] === true;
      const remaining = p['remaining'];
      const left = implicit ? '' : typeof remaining === 'number' ? `（剩 ${remaining} 次）` : '（不限次数）';
      const via = implicit ? `按${str(p['label']) || '交代单'}` : `依据授权 ${grant} `;
      const text = `${via}自动${str(p['text'])}${left}`;
      const card: Record<string, unknown> = { type: 'grant', grant, action: str(p['action']), implicit };
      if (typeof remaining === 'number') card['remaining'] = remaining;
      if (e.subject.approval !== undefined) card['approval'] = e.subject.approval;
      if (e.subject.job !== undefined) card['job'] = e.subject.job;
      return { icon: 'redo', text, ref: implicit ? { type: 'event', id: e.id } : { type: 'grant', id: grant }, card };
    }
    case EventTypes.grantEnded: {
      const grant = str(p['grant']);
      const why = p['reason'] === 'expired' ? '已到期' : '已用完';
      return { icon: 'wait', text: `授权 ${grant}（${str(p['label'])}）${why}，之后同类事项会先问你`, ref: { type: 'grant', id: grant }, card: { type: 'grant-ended', grant, reason: str(p['reason']) } };
    }
    case EventTypes.approvalRequest: {
      const id = e.subject.approval ?? '';
      // 规则提议：对话里已经有带“记住 / 不用”的规则卡（D47），审批卡只在待确认与手机推送里出现
      const act = p['action'];
      if (typeof act === 'object' && act !== null && (act as Record<string, unknown>)['type'] === 'rule.accept') return { icon: 'wait', text: `等你决定：${str(p['title'])}`, ref: { type: 'approval', id } };
      return { icon: 'wait', text: `等你决定：${str(p['title'])}`, ref: { type: 'approval', id }, card: { type: 'approval', approval: id, title: str(p['title']), risk: str(p['risk']), kind: str(p['kind']) } };
    }
    case EventTypes.approvalAnswer: {
      const id = e.subject.approval ?? '';
      const status = str(p['status']);
      const via = str(p['via']);
      if (status === 'approved') return { icon: 'done', text: `已批准：${str(p['title'])}${via.length > 0 ? `（${via}）` : ''}`, ref: { type: 'approval', id } };
      if (status === 'denied') return { icon: 'fail', text: `已拒绝：${str(p['title'])}${via.length > 0 ? `（${via}）` : ''}`, ref: { type: 'approval', id } };
      if (status === 'expired') return { icon: 'fail', text: `审批超时，按拒绝处理：${str(p['title'])}`, ref: { type: 'approval', id } };
      return undefined;
    }
    case EventTypes.approvalReminded:
      return { icon: 'wait', text: `审批超时，已再提醒一次并延长：${str(p['title'])}`, ref: { type: 'approval', id: e.subject.approval ?? '' } };
    case EventTypes.approvalPaused: {
      const paused = Array.isArray(p['paused']) ? (p['paused'] as unknown[]).map(str) : [];
      return {
        icon: 'wait',
        text: `审批超时：${str(p['title'])}；${paused.length > 0 ? `${paused.join('，')}，` : ''}继续等你决定`,
        ref: { type: 'approval', id: e.subject.approval ?? '' },
      };
    }
    case EventTypes.timerDue:
      if (p['kind'] === 'report') return undefined;
      return { icon: p['error'] === undefined ? 'timer' : 'fail', text: `定时器到点：${str(p['text'])}${p['error'] === undefined ? '' : `（未能启动：${str(p['error'])}）`}`, ...(e.subject.timer === undefined ? {} : { ref: { type: 'timer', id: e.subject.timer } }) };
    default:
      return undefined;
  }
}

export interface AwayEntry {
  icon: EventLine['icon'];
  text: string;
  ref?: { type: string; id: string };
  at: number;
}

const MAX_ENTRIES = 60;

/**
 * 离开摘要：按时间列出离开期间的事件描述；审批请求不逐条列出，改为在末尾列出仍在等待的审批。
 * 条目过多时，完成类合并成一行计数。
 */
export function buildAway(events: readonly AoEvent[], describe: (e: AoEvent) => EventLine | undefined, pending: readonly Approval[], now = Date.now()): AwayEntry[] {
  const out: AwayEntry[] = [];
  for (const e of events) {
    if (e.type === EventTypes.approvalRequest) continue;
    const line = describe(e);
    if (line === undefined) continue;
    out.push({ icon: line.icon, text: line.text, ...(line.ref === undefined ? {} : { ref: line.ref }), at: e.createdAt });
  }
  let entries = out;
  if (entries.length > MAX_ENTRIES) {
    const done = entries.filter((x) => x.icon === 'done');
    const rest = entries.filter((x) => x.icon !== 'done').slice(-(MAX_ENTRIES - 1));
    entries = [...(done.length > 0 ? [{ icon: 'done' as const, text: `${done.length} 件事已完成`, at: done[done.length - 1]!.at }] : []), ...rest];
  }
  for (const a of pending) {
    const left = a.timedOutAt === undefined ? `，${fmtWhen(a.expiresAt, now)}前${ON_TIMEOUT_TEXT[a.onTimeout].replace(/^超时/, '未答则')}` : '（已超时，相关工作已暂停）';
    entries.push({ icon: 'wait', text: `等你决定：${a.title}${left}`, ref: { type: 'approval', id: a.id }, at: a.createdAt });
  }
  return entries;
}

/** 授权的一句话，例如“基础设施失败后原样重跑：依据授权 g_3 自动处理（剩 2 次）”。label 省略时取内核类别的说明。 */
export function grantSummary(g: Grant, label?: string): string {
  const remaining = grantRemaining(g);
  const name = label ?? GRANT_ACTIONS.find((a) => a.id === g.action)?.label ?? g.action;
  return `${name}：依据授权 ${g.id} 自动处理${remaining === undefined ? '' : `（剩 ${remaining} 次）`}${g.expiresAt === undefined ? '' : `，${fmtWhen(g.expiresAt)}到期`}`;
}
