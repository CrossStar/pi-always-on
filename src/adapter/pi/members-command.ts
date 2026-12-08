// /ao members：本会话任务的群成员协作（docs/feishu.md §6.6“汇总、审阅与分工”）。
//   /ao members                     每个开发成员的工作树：权限、分支、相对你当前分支的超前 / 落后、改动文件数、最近活动；以及分工
//   /ao members digest              成员动态（完整版，含待你处理的审阅与冲突）
//   /ao members review <名字>       把某个成员的改动做成审阅卡发到你的飞书（【合并】【退回】）
//   /ao members assign <名字> <内容>  分工；/ao members done <编号> 标记完成
// 方法在 hub 的本机套接字上（members.*，member-collab.ts）。

import type { HubClient } from '../../client/hub-client.ts';

interface MemberRow {
  member: string;
  name: string;
  role?: string;
  branch: string;
  folder: string;
  ahead?: number;
  behind?: number;
  files?: number;
  lastActivity: number;
  lastRequest?: string;
  review?: { id: string; status: string };
  error?: string;
}

interface AssignmentRow {
  no: number;
  assigneeName: string;
  text: string;
  by: string;
  status: 'open' | 'done';
}

const ROLE: Record<string, string> = { viewer: '查看', collaborator: '协作', qa: '问答', dev: '开发', full: '完全' };

function ago(at: number, now = Date.now()): string {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  if (m < 60) return `${m} 分钟前`;
  if (m < 2_880) return `${Math.floor(m / 60)} 小时前`;
  return `${Math.floor(m / 1_440)} 天前`;
}

export const MEMBERS_USAGE = '/ao members [digest | review <名字> | assign <名字> <内容> | done <编号>]';

/** 执行 /ao members 子命令，返回给人看的文字。 */
export async function membersCommand(args: string[], c: HubClient): Promise<string> {
  const [op = '', ...rest] = args;
  switch (op) {
    case '':
    case 'list': {
      const r = await c.call<{ ownerBranch?: string; members: MemberRow[]; assignments: AssignmentRow[] }>('members.list', {}, 120_000);
      const base = r.ownerBranch ?? 'HEAD';
      const lines: string[] = [];
      if (r.members.length === 0) lines.push('这个任务还没有开发成员的工作树（群里授权“开发”后，成员第一次发消息时建）。');
      for (const m of r.members) {
        const rel = m.error !== undefined ? `读不到分支：${m.error}` : `比 ${base} 多 ${m.ahead ?? 0} 个提交、落后 ${m.behind ?? 0} 个 · 改动 ${m.files ?? 0} 个文件`;
        const review = m.review === undefined ? '' : m.review.status === 'conflict' ? ' · ⚠ 合并有冲突待解决' : ' · 审阅待处理';
        lines.push(`${m.name}（${ROLE[m.role ?? ''] ?? m.role ?? '已无权限'}） ${m.branch}  ${rel} · 最近活动 ${ago(m.lastActivity)}${review}`);
        if (m.lastRequest !== undefined) lines.push(`    最近请求：${m.lastRequest}`);
      }
      const open = r.assignments.filter((a) => a.status === 'open');
      if (r.assignments.length > 0) {
        lines.push('', `分工：完成 ${r.assignments.length - open.length}/${r.assignments.length}`);
        for (const a of open) lines.push(`  #${a.no} ${a.assigneeName}：${a.text}（${a.by} 分配）`);
      }
      lines.push('', `${MEMBERS_USAGE}；审阅：git diff ${base}...<分支>`);
      return lines.join('\n');
    }
    case 'digest': {
      const r = await c.call<{ title: string; text: string }>('members.digest', {}, 120_000);
      return `${r.title}\n${r.text}`;
    }
    case 'review': {
      const name = rest.join(' ').trim();
      if (name === '') throw new Error('用法：/ao members review <名字>');
      const r = await c.call<{ ok: boolean; message: string }>('members.review', { name }, 120_000);
      return r.message;
    }
    case 'assign': {
      const [name = '', ...words] = rest;
      const text = words.join(' ').trim();
      if (name === '' || text === '') throw new Error('用法：/ao members assign <名字> <内容>');
      const a = await c.call<AssignmentRow>('members.assign', { name, text });
      return `已分工 #${a.no}：${a.assigneeName} —— ${a.text}（群里也会收到）`;
    }
    case 'done': {
      const no = Number((rest[0] ?? '').replace(/^#/, ''));
      if (!Number.isInteger(no) || no <= 0) throw new Error('用法：/ao members done <编号>');
      const a = await c.call<AssignmentRow>('members.done', { no });
      return `#${a.no} ${a.assigneeName}：${a.text} ✓`;
    }
    default:
      throw new Error(`用法：${MEMBERS_USAGE}`);
  }
}
