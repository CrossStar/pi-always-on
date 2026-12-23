// 任务群顶部“任务状态”“结论”两个文档标签页的内容（纯函数，hub 定时刷新、summarize 时追加）。

export interface StatusJob {
  name: string;
  state: string;
  exec: string;
  startedAt?: number;
  createdAt: number;
  endedAt?: number;
  failure?: string;
}

export interface StatusInput {
  title: string;
  project?: string;
  exec?: string;
  driver?: string;
  driverOnline: boolean;
  jobs: StatusJob[];
  approvals: { title: string; createdAt: number }[];
  /** 有工作树的成员：名字、分支。 */
  members: { name: string; branch: string }[];
  /** 最近的结论（新的在前）。 */
  decisions: { at: number; by: string; text: string }[];
  now: number;
}

const STATE: Record<string, string> = { running: '运行中', admitting: '提交中', completed: '✓ 完成', failed: '✗ 失败', lost: '? 失联', killed: '■ 已停止' };

export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 60 ? `${m} 分钟` : m < 2_880 ? `${Math.floor(m / 60)} 小时${m % 60 > 0 ? ` ${m % 60} 分` : ''}` : `${Math.floor(m / 1_440)} 天`;
}

export function stamp(at: number): string {
  const d = new Date(at);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** markdown 里一行的特殊字符：表格分隔符和换行。 */
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();

/**
 * “任务状态”文档：正在运行、待审批、最近结束、成员、最近结论。
 * 不含“更新于”这种每次都变的内容之外的易变字段（运行时长按分钟取整），内容没变就不用重写文档。
 */
export function statusMarkdown(s: StatusInput): string {
  const out: string[] = [`# ${s.title} · 任务状态`, ''];
  const where = [s.exec === undefined ? undefined : `机器 ${s.exec}`, s.project === undefined ? undefined : `项目 \`${s.project}\``, s.driver === undefined ? '没有 pi 在驱动' : `pi ${s.driverOnline ? '在线' : '离线'}（${s.driver}）`].filter((x) => x !== undefined);
  out.push(where.join(' · '), '');
  const running = s.jobs.filter((j) => j.state === 'running' || j.state === 'admitting');
  out.push(`## 正在运行（${running.length}）`, '');
  if (running.length === 0) out.push('现在没有正在运行的作业。', '');
  else {
    out.push('| 作业 | 机器 | 已运行 |', '| --- | --- | --- |');
    for (const j of running.slice(0, 20)) out.push(`| ${cell(j.name)} | ${cell(j.exec)} | ${duration(s.now - (j.startedAt ?? j.createdAt))} |`);
    out.push('');
  }
  if (s.approvals.length > 0) {
    out.push(`## 待审批（${s.approvals.length}）`, '');
    for (const a of s.approvals.slice(0, 10)) out.push(`- ${cell(a.title)}（${duration(s.now - a.createdAt)}前）`);
    out.push('');
  }
  const ended = s.jobs.filter((j) => j.endedAt !== undefined).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, 10);
  if (ended.length > 0) {
    out.push('## 最近结束', '', '| 结果 | 作业 | 结束于 | 原因 |', '| --- | --- | --- | --- |');
    for (const j of ended) out.push(`| ${STATE[j.state] ?? j.state} | ${cell(j.name)} | ${stamp(j.endedAt!)} | ${cell(j.failure ?? '')} |`);
    out.push('');
  }
  if (s.members.length > 0) {
    out.push('## 成员的工作树', '');
    for (const m of s.members) out.push(`- ${cell(m.name)}：分支 \`${m.branch}\``);
    out.push('');
  }
  if (s.decisions.length > 0) {
    out.push('## 最近的结论', '');
    for (const d of s.decisions.slice(0, 3)) out.push(`- ${stamp(d.at)}${d.by === '' ? '' : ` ${cell(d.by)}`}：${cell(d.text.split('\n').slice(1).join(' ') || d.text).slice(0, 200)}`);
    out.push('', '完整的结论见“结论”标签页。', '');
  }
  return out.join('\n');
}

/** “结论”文档里追加的一段。 */
export function notesMarkdown(at: number, by: string, messages: number, text: string): string {
  return [`## ${stamp(at)} · ${by} 让我记下（${messages} 条讨论）`, '', text.trim(), ''].join('\n');
}
