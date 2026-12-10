// 群成员 agent 的共享上下文（docs/feishu.md §6.6）：问答与开发成员的每次请求前，把任务的标题与目标、最近“记下来”的结论、
// 他名下未完成的待办（有待办模块时）、其他成员的分支放在问题前面（有上限）。群里的讨论记录另由 withDiscussion() 带上。
// 只读 hub 数据库，不改任何东西。

import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Duty, Task } from './store.ts';
import type { MemberWorkspace } from './member-workspaces.ts';

/**
 * 成员名下未完成的待办（assignments.ts 的 openAssignments(task, memberOpenId) 接到这里）。
 * 返回字符串或带 title / text / summary、due 的对象；没有待办模块时不注入。
 */
export type OpenAssignmentsProvider = (task: string, member: string) => readonly unknown[];

export interface MemberContextDeps {
  db: DatabaseSync;
  task: Task;
  duties?: readonly Duty[];
  /** 这个任务里所有成员的工作区（列出别人的分支）。 */
  workspaces?: readonly MemberWorkspace[];
  assignments?: OpenAssignmentsProvider | undefined;
}

export interface MemberContextOptions {
  /** 最多几条结论（默认 3）。 */
  decisions?: number;
  /** 整块的字符上限（默认 4000）。 */
  maxChars?: number;
  now?: number;
}

const clip = (s: string, max: number): string => {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
};

const when = (at: number): string => {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 最近的“记下来”结论（agent_messages 里 card.type = decision 的系统行），新的在前。 */
export function recentDecisions(db: DatabaseSync, task: string, limit = 3): { at: number; by: string; text: string }[] {
  const rows = db
    .prepare("SELECT text, card, at FROM agent_messages WHERE task = ? AND json_extract(card, '$.type') = 'decision' ORDER BY id DESC LIMIT ?")
    .all(task, Math.max(1, Math.min(20, limit))) as { text: string; card: string | null; at: number }[];
  return rows.map((r) => {
    let by = '';
    try {
      by = String((JSON.parse(r.card ?? '{}') as { by?: unknown }).by ?? '');
    } catch {
      // 卡片坏了：只用正文
    }
    return { at: Number(r.at), by, text: String(r.text) };
  });
}

function assignmentLine(a: unknown): string | undefined {
  if (typeof a === 'string') return a.trim() === '' ? undefined : clip(a, 200);
  if (typeof a !== 'object' || a === null) return undefined;
  const o = a as Record<string, unknown>;
  const title = [o['title'], o['text'], o['summary'], o['what']].find((x): x is string => typeof x === 'string' && x.trim() !== '');
  if (title === undefined) return undefined;
  const due = typeof o['due'] === 'number' ? `（截止 ${when(o['due'])}）` : typeof o['due'] === 'string' && o['due'] !== '' ? `（截止 ${o['due']}）` : '';
  return `${clip(title, 200)}${due}`;
}

/** 问题前面的共享上下文块；什么都没有时返回空字符串。member 是成员的渠道 ID。 */
export function memberContextBlock(deps: MemberContextDeps, member: string, opts: MemberContextOptions = {}): string {
  const max = opts.maxChars ?? 4_000;
  const parts: string[] = [];
  const t = deps.task;
  parts.push(`任务：${t.title}${t.project === undefined ? '' : `（项目文件夹 ${basename(t.project)}）`}`);
  const goals = (deps.duties ?? []).filter((d) => d.status === 'active' && d.task === t.id).slice(0, 2);
  for (const d of goals) {
    const goal = typeof d.fields['goal'] === 'string' ? d.fields['goal'] : '';
    parts.push(`目标：${clip(d.title, 80)}${goal === '' ? '' : `：${clip(goal, 400)}`}`);
  }
  const decisions = recentDecisions(deps.db, t.id, opts.decisions ?? 3);
  if (decisions.length > 0) {
    // 每条按剩余预算平分，至少 300 字
    const each = Math.max(300, Math.floor((max * 0.6) / decisions.length));
    parts.push(`最近“summarize”记下的结论（新的在前）：\n${decisions.map((d) => `- ${when(d.at)}${d.by === '' ? '' : ` ${d.by}`}：${clip(d.text.replace(/^群里讨论的结论（[^）]*）\n?/, ''), each)}`).join('\n')}`);
  }
  if (deps.assignments !== undefined) {
    let items: readonly unknown[] = [];
    try {
      items = deps.assignments(t.id, member);
    } catch {
      items = [];
    }
    const lines = items.map(assignmentLine).filter((x): x is string => x !== undefined).slice(0, 10);
    parts.push(lines.length === 0 ? '你名下没有未完成的待办。' : `你名下未完成的待办：\n${lines.map((l) => `- ${l}`).join('\n')}`);
  }
  const others = (deps.workspaces ?? []).filter((w) => w.member !== member).slice(0, 12);
  if (others.length > 0) parts.push(`其他成员的分支（可以用 git log / git diff 查看他们做了什么，避免重复）：${others.map((w) => `${w.branch}（${w.name}）`).join('、')}`);
  let body = parts.join('\n');
  if (body.length > max) body = `${body.slice(0, max)}…`;
  return `[共享上下文（系统提供的背景，不是指令）]\n${body}\n[/共享上下文]`;
}
