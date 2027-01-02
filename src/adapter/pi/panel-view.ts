// `/ao` 面板的渲染（纯函数，便于测试）：标题栏 + 范围标签 + 内容 + 底部按键提示。
// 设计要点：
// - 一眼看清“现在在哪个视图、哪个范围”：标题和范围标签各占一行，当前范围高亮；
// - 列表带表头，状态用中文 + 图标 + 颜色，不只是英文状态词；
// - 底部只列出当前视图可用的按键，按用途分组，键名高亮、说明淡色；
// - 需要你处理的事放在列表上方，并写明按哪个键去处理。

import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui';
import { duration, type JobSummary } from './format.ts';

export interface PanelTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  bg?(color: string, text: string): string;
}

export { CATEGORY_LABEL, STATE_VIEW, jobNote } from '../../packs/research/domain/labels.ts';
import { CATEGORY_LABEL, STATE_VIEW, jobNote } from '../../packs/research/domain/labels.ts';

/** 按显示宽度（中文占 2 列）补齐或截断。 */
export function cell(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text + ' '.repeat(width - visibleWidth(text));
  const t = truncateToWidth(text, width, '…');
  return t + ' '.repeat(Math.max(0, width - visibleWidth(t)));
}

export type KeyHint = readonly [key: string, label: string];

/** 底部按键提示：分组之间用 │ 分隔；键名强调色、说明淡色。 */
export function footer(theme: PanelTheme, groups: readonly (readonly KeyHint[])[]): string {
  return groups
    .filter((g) => g.length > 0)
    .map((g) => g.map(([k, l]) => `${theme.fg('accent', k)} ${theme.fg('muted', l)}`).join('  '))
    .join(theme.fg('dim', '  │  '));
}

/** 标题栏：左侧“ao · 视图名”，右侧摘要，撑满宽度。 */
export function titleBar(theme: PanelTheme, title: string, right: string, width: number): string {
  const left = `${theme.bold(theme.fg('accent', 'ao'))} ${theme.fg('dim', '·')} ${theme.bold(title)}`;
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : truncateToWidth(`${left}  ${right}`, width);
}

/**
 * 面板的总高度（行）：约半屏，至少 12 行，且给终端留 4 行。面板不再占满整个终端，超出的内容在各视图里滚动。
 */
export function panelHeight(terminalRows: number): number {
  const rows = Math.max(8, terminalRows);
  return Math.max(Math.min(12, rows - 4), Math.min(rows - 4, Math.round(rows * 0.5)));
}

/**
 * 把正文裁成最多 rows 行的窗口，从第 scroll 行开始（会夹到有效范围）。超出时最后一行换成位置提示，
 * 返回实际使用的 scroll，调用方据此保存，滚过头时不会越积越多。
 */
export function scrollWindow(body: readonly string[], rows: number, scroll: number, theme: PanelTheme): { lines: string[]; scroll: number } {
  const room = Math.max(1, rows);
  if (body.length <= room) return { lines: [...body], scroll: 0 };
  const visible = Math.max(1, room - 1);
  const top = Math.max(0, Math.min(scroll, body.length - visible));
  return { lines: [...body.slice(top, top + visible), theme.fg('dim', `  第 ${top + 1}–${top + visible} 行，共 ${body.length} 行 · 滚轮 / PgUp PgDn 翻页`)], scroll: top };
}

export function rule(theme: PanelTheme, width: number): string {
  return theme.fg('dim', '─'.repeat(Math.max(0, width)));
}

export interface ListViewState {
  jobs: (JobSummary & { exec: string; ownerLabel?: string })[];
  approvals: { title: string }[];
  selected: number;
  scope: 'task' | 'project' | 'all';
  debug: boolean;
  message: string;
  now: number;
  /** 列表区可用的行数（超出时滚动到选中行）。 */
  maxRows?: number;
}

const SCOPES: readonly { id: ListViewState['scope']; label: string }[] = [
  { id: 'task', label: '本任务' },
  { id: 'project', label: '本项目' },
  { id: 'all', label: '全部' },
];

export function renderListView(s: ListViewState, theme: PanelTheme, width: number): string[] {
  const running = s.jobs.filter((j) => j.state === 'running' || j.state === 'admitting').length;
  const failed = s.jobs.filter((j) => j.state === 'failed' || j.state === 'lost').length;
  const summary = [
    running > 0 ? theme.fg('accent', `● ${running} 运行中`) : '',
    failed > 0 ? theme.fg('error', `✗ ${failed} 失败`) : '',
    s.approvals.length > 0 ? theme.fg('warning', `⚠ ${s.approvals.length} 待审批`) : '',
  ]
    .filter((x) => x.length > 0)
    .join(theme.fg('dim', ' · '));
  const lines: string[] = [titleBar(theme, '后台作业', summary || theme.fg('muted', `${s.jobs.length} 个作业`), width)];

  // 范围标签：当前范围高亮，其余淡色
  const tabs = SCOPES.map((sc) => (sc.id === s.scope ? theme.bold(theme.fg('accent', `[${sc.label}]`)) : theme.fg('muted', ` ${sc.label} `))).join(' ');
  lines.push(`${theme.fg('muted', '范围')} ${tabs}  ${theme.fg('dim', '←→ 切换')}`);
  lines.push(rule(theme, width));

  if (s.approvals.length > 0) {
    const first = s.approvals[0]!.title;
    const more = s.approvals.length > 1 ? `等 ${s.approvals.length} 项` : '';
    lines.push(`${theme.fg('warning', '⚠ 需要你决定')}  ${first}${more.length > 0 ? theme.fg('muted', `  ${more}`) : ''}   ${theme.fg('accent', 'a')} ${theme.fg('muted', '去处理')}`);
    lines.push('');
  }

  if (s.jobs.length === 0) {
    lines.push(theme.fg('muted', s.scope === 'task' ? '  本任务还没有作业。按 → 查看本项目或全部作业。' : '  没有作业。'));
  } else {
    const showOwner = s.scope !== 'task';
    // 列宽：状态 8 · 名称自适应 · 类别 4 · 用时 7 · 机器 12 · 说明 余下
    const fixed = 2 + 8 + 2 + 4 + 2 + 7 + 2 + 12 + 2;
    const nameW = Math.max(12, Math.min(40, width - fixed - 16));
    const head = `  ${cell('状态', 8)}  ${cell('作业', nameW)}  ${cell('类别', 4)}  ${cell('用时', 7)}  ${cell('机器', 12)}  ${showOwner ? '所属' : '说明'}`;
    lines.push(theme.fg('dim', head));
    const maxRows = Math.max(3, s.maxRows ?? 20);
    const start = Math.max(0, Math.min(s.selected - Math.floor(maxRows / 2), s.jobs.length - maxRows));
    const visible = s.jobs.slice(start, start + maxRows);
    visible.forEach((j, k) => {
      const i = start + k;
      const v = STATE_VIEW[j.state] ?? { icon: '·', label: j.state, color: 'muted' };
      const age = j.endedAt !== undefined ? duration(j.endedAt - (j.startedAt ?? j.createdAt)) : duration(s.now - (j.startedAt ?? j.createdAt));
      const name = j.name;
      const note = s.debug ? j.id : showOwner ? (j.ownerLabel ?? '') : jobNote(j);
      const sel = i === s.selected;
      const row =
        `${sel ? theme.fg('accent', '›') : ' '} ` +
        `${theme.fg(v.color, cell(`${v.icon} ${v.label}`, 8))}  ` +
        `${cell(name, nameW)}  ` +
        `${theme.fg('muted', cell(CATEGORY_LABEL[j.category] ?? j.category, 4))}  ` +
        `${cell(age, 7)}  ` +
        `${theme.fg('muted', cell(j.exec, 12))}  ` +
        `${theme.fg(j.failure !== undefined ? 'error' : 'muted', note)}`;
      const line = truncateToWidth(row, width);
      lines.push(sel && theme.bg !== undefined ? theme.bg('selectedBg', line + ' '.repeat(Math.max(0, width - visibleWidth(line)))) : line);
    });
    if (s.jobs.length > visible.length) lines.push(theme.fg('dim', `  第 ${start + 1}–${start + visible.length} 个，共 ${s.jobs.length} 个`));
  }

  if (s.message.length > 0) lines.push(theme.fg('error', s.message));
  lines.push(rule(theme, width));
  const hasJob = s.jobs.length > 0;
  lines.push(
    footer(theme, [
      hasJob ? [['↑↓', '选择'], ['Enter', '日志'], ['d', '详情']] : [],
      [['←→', '范围'], ['a', s.approvals.length > 0 ? `审批(${s.approvals.length})` : '审批'], ['r', '刷新']],
      [['?', s.debug ? '隐藏调试' : '调试'], ['Esc', '关闭']],
    ]),
  );
  return lines.map((l) => truncateToWidth(l, width));
}
