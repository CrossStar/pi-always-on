// 成员动态（docs/feishu.md §6.6“成员动态”）：开发成员每次请求的记录，以及按成员汇总的动态卡。
// 主人版（私下发）多一段“待你处理”（审阅、冲突）；群里的版本只有进展。表在 hub 数据库中（CREATE IF NOT EXISTS）。

import type { DatabaseSync } from 'node:sqlite';
import { assignmentLine, type Assignment } from './assignments.ts';
import type { MemberReview } from './member-review.ts';
import type { MemberWorkspace } from './member-workspaces.ts';

/** exec.member.status 的结果（形状见 src/kernel/exec/member-git.ts；hub 不引用 exec 的代码）。 */
export interface MemberBranchStatus {
  ownerBranch?: string;
  ahead: number;
  behind: number;
  files: number;
  stat: string;
  commits: { sha: string; at: number; author: string; subject: string }[];
  newCommits?: { sha: string; at: number; author: string; subject: string }[];
  lastCommitAt: number;
  head: string;
}

export interface MemberRequest {
  id: number;
  task: string;
  member: string;
  name: string;
  /** 请求的一行摘要。 */
  text: string;
  at: number;
  sha?: string;
  files?: number;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_requests(id INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, member TEXT NOT NULL, name TEXT NOT NULL,
  text TEXT NOT NULL, at INTEGER NOT NULL, sha TEXT, files INTEGER);
CREATE INDEX IF NOT EXISTS member_requests_task ON member_requests(task, at);
`;

type Row = Record<string, string | number | null>;
const toRow = (r: Row): MemberRequest => ({
  id: Number(r['id']),
  task: String(r['task']),
  member: String(r['member']),
  name: String(r['name']),
  text: String(r['text']),
  at: Number(r['at']),
  ...(r['sha'] === null || r['sha'] === undefined ? {} : { sha: String(r['sha']) }),
  ...(r['files'] === null || r['files'] === undefined ? {} : { files: Number(r['files']) }),
});

export class MemberRequests {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    this.#db.exec(MIGRATION);
  }

  add(r: Omit<MemberRequest, 'id' | 'at'>, now = Date.now()): MemberRequest {
    const info = this.#db
      .prepare('INSERT INTO member_requests(task, member, name, text, at, sha, files) VALUES(?,?,?,?,?,?,?)')
      .run(r.task, r.member, r.name.slice(0, 80), r.text.slice(0, 300), now, r.sha ?? null, r.files ?? null);
    return toRow(this.#db.prepare('SELECT * FROM member_requests WHERE id = ?').get(Number(info.lastInsertRowid)) as Row);
  }

  since(task: string, since: number, member?: string): MemberRequest[] {
    const rows = this.#db.prepare('SELECT * FROM member_requests WHERE task = ? AND at > ? ORDER BY at').all(task, since) as Row[];
    return rows.map(toRow).filter((r) => member === undefined || r.member === member);
  }

  last(task: string, member: string): MemberRequest | undefined {
    const r = this.#db.prepare('SELECT * FROM member_requests WHERE task = ? AND member = ? ORDER BY at DESC LIMIT 1').get(task, member) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }
}

/** 请求的一行摘要（去掉“任务主人的审阅意见”之类的前缀里的换行）。 */
export function requestSummary(text: string, max = 60): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

const hhmm = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** 一个成员在这段时间里的材料（由 member-collab 收集）。 */
export interface MemberDigestInput {
  workspace: MemberWorkspace;
  role?: string;
  requests: MemberRequest[];
  status?: MemberBranchStatus;
  statusError?: string;
  reviews: MemberReview[];
}

/**
 * 动态卡正文。privateVersion：主人版（加上“待你处理”）。返回 active：这段时间里有没有任何动静（没有时定时日报不发）。
 */
export function buildMemberDigest(o: {
  members: readonly MemberDigestInput[];
  assignments: readonly Assignment[];
  since: number;
  now: number;
  privateVersion: boolean;
}): { body: string; active: boolean; pending: number } {
  const out: string[] = [];
  let active = false;
  let pending = 0;
  for (const m of o.members) {
    const w = m.workspace;
    const st = m.status;
    const head = `**${w.name}**${m.role === undefined ? '' : `（${m.role}）`} · 分支 ${w.branch}`;
    const rel =
      st === undefined
        ? m.statusError === undefined
          ? ''
          : ` · 读不到分支：${m.statusError.slice(0, 80)}`
        : ` · 比 ${st.ownerBranch ?? 'HEAD'} 多 ${st.ahead} 个提交${st.behind > 0 ? `、落后 ${st.behind} 个` : ''}`;
    out.push(`${head}${rel}`);
    if (m.requests.length > 0) {
      active = true;
      out.push(`· 处理请求 ${m.requests.length} 个：`);
      for (const r of m.requests.slice(-8)) out.push(`  - ${hhmm(r.at)} ${requestSummary(r.text)}${r.sha === undefined ? '（没有改文件）' : `（提交 ${r.sha}，${r.files ?? 0} 个文件）`}`);
      if (m.requests.length > 8) out.push(`  - ……还有 ${m.requests.length - 8} 个`);
    } else out.push('· 这段时间没有新的请求');
    const fresh = st?.newCommits ?? [];
    if (fresh.length > 0) {
      active = true;
      out.push(`· 新提交 ${fresh.length} 个：${fresh.slice(0, 5).map((c) => `${c.sha} ${requestSummary(c.subject, 40)}`).join('；')}${fresh.length > 5 ? '……' : ''}`);
    }
    if (st !== undefined && st.files > 0) {
      const lines = st.stat.split('\n');
      const files = lines.slice(0, -1).slice(0, 8).map((l) => l.trim());
      out.push(`· 待合并的改动（${lines.at(-1)?.trim() ?? `${st.files} 个文件`}）：`);
      for (const f of files) out.push(`  - ${f}`);
      if (st.files > files.length) out.push(`  - ……共 ${st.files} 个文件`);
    }
    const mine = o.assignments.filter((a) => a.assignee === w.member);
    if (mine.length > 0) {
      const open = mine.filter((a) => a.status === 'open');
      out.push(`· 分工：完成 ${mine.length - open.length}/${mine.length}${open.length === 0 ? '' : `，进行中 ${open.map((a) => `#${a.no}`).join(' ')}`}`);
    }
    if (o.privateVersion) {
      const todo: string[] = [];
      for (const r of m.reviews) {
        if (r.status === 'open') todo.push(`审阅待处理（${r.commits} 个提交、${r.files} 个文件，${hhmm(r.createdAt)} 提交）：在审阅卡上点【合并】或【退回】`);
        if (r.status === 'conflict') todo.push(`合并有冲突，等 pi 解决：git merge ${r.branch}${r.note === undefined ? '' : `（${r.note}）`}`);
      }
      if (todo.length > 0) {
        pending += todo.length;
        out.push('· **待你处理**：');
        for (const t of todo) out.push(`  - ${t}`);
      }
    }
    out.push('');
  }
  // 分给还没有工作树的人（查看 / 协作 / 问答成员）的分工
  const withTree = new Set(o.members.map((m) => m.workspace.member));
  const others = o.assignments.filter((a) => !withTree.has(a.assignee));
  const doneRecently = o.assignments.filter((a) => a.status === 'done' && (a.doneAt ?? 0) > o.since);
  if (doneRecently.length > 0) active = true;
  if (o.assignments.length > 0) {
    const open = o.assignments.filter((a) => a.status === 'open');
    out.push(`**分工进度**：完成 ${o.assignments.length - open.length}/${o.assignments.length}${doneRecently.length === 0 ? '' : `（这段时间完成 ${doneRecently.map((a) => `#${a.no}`).join(' ')}）`}`);
    for (const a of others.filter((x) => x.status === 'open').slice(0, 10)) out.push(`· ${assignmentLine(a)}`);
    for (const a of o.members.length === 0 ? [] : open.filter((x) => withTree.has(x.assignee)).slice(0, 10)) out.push(`· ${assignmentLine(a)}`);
  }
  const body = out.join('\n').trim();
  return { body: body.length === 0 ? '还没有开发成员的工作树，也没有分工。' : body, active, pending };
}
