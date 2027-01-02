// `/ao` 面板（design.md §18.3）：列表 → 详情 → 原始日志；审批页。键盘操作，按 ? 显示调试信息。

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, type TuiMouseEvent } from '@earendil-works/pi-tui';
import type { HubClient } from '../../client/hub-client.ts';
import { compareJobs, duration, shortJob, type JobSummary } from './format.ts';
import { renderTerminalText } from './term-render.ts';
import { approvalLines } from '../../kernel/hub/approval-text.ts';
import { CATEGORY_LABEL, STATE_VIEW, cell, footer, jobNote, panelHeight, renderListView, rule, scrollWindow, titleBar, type KeyHint } from './panel-view.ts';

type View = 'list' | 'detail' | 'logs' | 'approvals';

interface ApprovalRow {
  id: string;
  kind: string;
  title: string;
  risk: string;
  evidence: string[];
  status: string;
  createdAt: number;
  what?: string;
  why?: string;
  cost?: string;
  ifDenied?: string;
}

interface Theme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  bg?(color: string, text: string): string;
}


export async function openPanel(ctx: ExtensionContext, client: HubClient): Promise<void> {
  if (ctx.mode !== 'tui') {
    ctx.ui.notify('/ao panel requires interactive mode', 'error');
    return;
  }
  await ctx.ui.custom<void>((tui, rawTheme, keybindings, done) => {
    const theme = rawTheme as unknown as Theme;
    let view: View = 'list';
    let jobs: (JobSummary & { exec: string })[] = [];
    let approvals: ApprovalRow[] = [];
    let selected = 0;
    let approvalSel = 0;
    let detail: Record<string, unknown> | undefined;
    let logRaw = '';
    let logsFrom: 'list' | 'detail' = 'list';
    const openLogs = (from: 'list' | 'detail'): void => {
      logsFrom = from;
      view = 'logs';
      logScroll = 0;
      if (from === 'list') {
        logSource = undefined;
        logRaw = '';
        logLines = [];
        void loadDetail().then(loadLogs);
      } else void loadLogs();
    };
    let logLines: string[] = [];
    let logSource: string | undefined;
    let logSources: string[] = [];
    let logScroll = 0;
    /** 详情、审批页的正文滚动位置（行）。 */
    let bodyScroll = 0;
    /** 审批页换了选中项：下次渲染时滚到它。 */
    let snapToSelection = false;
    /** 按视图滚动 n 行（正数向下）：列表移动选中行，详情与审批滚正文，日志向上翻看旧内容。 */
    const scrollBy = (n: number): void => {
      if (view === 'list') selected = Math.max(0, Math.min(jobs.length - 1, selected + n));
      else if (view === 'logs') logScroll = Math.max(0, logScroll - n);
      else bodyScroll = Math.max(0, bodyScroll + n);
    };
    const page = (): number => Math.max(1, height() - 6);
    let debug = false;
    const scopes = ['task', 'project', 'all'] as const;
    let scopeIndex = 0;
    let message = '';
    let cache: { width: number; lines: string[] } | undefined;

    const invalidate = (): void => {
      cache = undefined;
    };
    const rerender = (): void => {
      invalidate();
      tui.requestRender();
    };

    const loadList = async (): Promise<void> => {
      try {
        const groups = await client.call<{ exec: string; jobs: JobSummary[] }[]>('jobs.list', { limit: 100, scope: scopes[scopeIndex] });
        jobs = groups.flatMap((g) => g.jobs.map((j) => ({ ...j, exec: g.exec })));
        jobs.sort(compareJobs);
        approvals = (await client.call<ApprovalRow[]>('approvals.list', { status: 'pending', scope: scopes[scopeIndex] })) ?? [];
        selected = Math.min(selected, Math.max(0, jobs.length - 1));
        approvalSel = Math.min(approvalSel, Math.max(0, approvals.length - 1));
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      rerender();
    };
    const loadDetail = async (): Promise<void> => {
      const job = jobs[selected];
      if (job === undefined) return;
      try {
        detail = await client.call<Record<string, unknown>>('jobs.get', { id: job.id });
        logSources = ((detail['sources'] as { source: string }[] | undefined) ?? []).map((s) => s.source);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      rerender();
    };
    const loadLogs = async (): Promise<void> => {
      const job = jobs[selected];
      if (job === undefined) return;
      try {
        const r = await client.call<{ text: string; source: string }>('logs.read', { id: job.id, source: logSource, maxBytes: 65_536 });
        logSource = r.source;
        if (r.text !== logRaw) {
          logRaw = r.text;
          // 无头终端渲染：进度条折叠成最新一行，保留颜色
          logLines = await renderTerminalText(r.text, { cols: 240, colors: true });
        }
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      rerender();
    };

    void loadList();
    const timer = setInterval(() => {
      if (view === 'list' || view === 'approvals') void loadList();
      else if (view === 'detail') void loadDetail();
      else if (view === 'logs' && logScroll === 0) void loadLogs();
    }, 2_000);
    timer.unref();

    /** 面板总高度：约半屏（panelHeight），不再占满终端。 */
    const height = (): number => panelHeight((tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ?? 30);
    const field = (label: string, value: string): string => `${theme.fg('muted', cell(label, 6))}${value}`;
    /** 标题、分隔线 ×2、底部按键、可能的错误行之外，剩下的都给正文；正文超出时按 bodyScroll 滚动。 */
    const frame = (width: number, title: string, right: string, body: string[], keys: (readonly KeyHint[])[], scrollable = true): string[] => {
      const room = height() - 4 - (message.length > 0 ? 1 : 0);
      let shown = body.slice(0, Math.max(1, room));
      if (scrollable) {
        const w = scrollWindow(body, room, bodyScroll, theme);
        bodyScroll = w.scroll;
        shown = w.lines;
      }
      return [titleBar(theme, title, right, width), rule(theme, width), ...shown, ...(message.length > 0 ? [theme.fg('error', message)] : []), rule(theme, width), footer(theme, keys)].map((l) =>
        truncateToWidth(l, width),
      );
    };

    const renderList = (width: number): string[] =>
      renderListView(
        // 列表外的固定行：标题、范围、分隔线 ×2、表头、位置提示、底部按键，需要决定的事再占 2 行
        { jobs, approvals, selected, scope: scopes[scopeIndex] ?? 'task', debug, message, now: Date.now(), maxRows: height() - 7 - (approvals.length > 0 ? 2 : 0) - (message.length > 0 ? 1 : 0) },
        theme,
        width,
      );

    const renderDetail = (width: number): string[] => {
      const d = detail;
      if (d === undefined) return frame(width, '作业详情', '', [theme.fg('muted', '加载中…')], [[['Esc', '返回']]]);
      const j = d['job'] as JobSummary;
      const m = d['metrics'] as { progress?: { done?: number; total?: number; eta?: number }; metrics?: Record<string, number>; phase?: string } | undefined;
      const now = Date.now();
      const v = STATE_VIEW[j.state] ?? { icon: '·', label: j.state, color: 'muted' };
      const body: string[] = [];
      body.push(`${theme.bold(j.name)}  ${theme.fg(v.color, `${v.icon} ${v.label}`)}${jobNote(j).length > 0 ? theme.fg(j.failure !== undefined ? 'error' : 'muted', ` · ${jobNote(j)}`) : ''}`);
      body.push('');
      body.push(field('类别', `${CATEGORY_LABEL[j.category] ?? j.category}${j.attempt > 1 ? theme.fg('muted', ` · 第 ${j.attempt} 次尝试`) : ''}`));
      body.push(field('机器', `${String(d['exec'])} ${theme.fg('muted', `· ${j.spec.launcher ?? j.kind}`)}${j.handle?.['slurmJobId'] !== undefined ? theme.fg('muted', ` · Slurm ${String(j.handle['slurmJobId'])}`) : ''}`));
      body.push(field('时间', j.endedAt !== undefined ? `用时 ${duration(j.endedAt - (j.startedAt ?? j.createdAt))}${theme.fg('muted', ` · ${duration(now - j.endedAt)} 前结束`)}` : `已运行 ${duration(now - (j.startedAt ?? j.createdAt))}`));
      if (m?.progress !== undefined) {
        const p = m.progress;
        const frac = p.total !== undefined && p.total > 0 ? Math.min(1, (p.done ?? 0) / p.total) : undefined;
        const bar = frac === undefined ? '' : `${theme.fg('accent', '▰'.repeat(Math.round(frac * 20)))}${theme.fg('dim', '▱'.repeat(20 - Math.round(frac * 20)))} `;
        body.push(field('进度', `${bar}${p.done ?? '?'}/${p.total ?? '?'}${p.eta === undefined ? '' : theme.fg('muted', ` · 预计还要 ${duration(p.eta * 1000)}`)}`));
      }
      if (m?.phase !== undefined) body.push(field('阶段', m.phase));
      if (m?.metrics !== undefined) body.push(field('指标', Object.entries(m.metrics).slice(0, 8).map(([k, val]) => `${theme.fg('muted', k)} ${Number.isInteger(val) ? val : val.toPrecision(4)}`).join('   ')));
      if (j.exitCode !== undefined) body.push(field('退出码', String(j.exitCode)));
      if (j.failureEvidence !== undefined) body.push(field('证据', theme.fg('error', j.failureEvidence)));
      if (j.summary !== undefined) body.push(field('摘要', j.summary));
      if (j.brief !== undefined) body.push(field('交代单', `${j.brief}${j.matrix === undefined ? '' : ` · 矩阵 ${j.matrix.id}[${j.matrix.cell}]`}`));
      body.push(field('日志', logSources.join(theme.fg('dim', ' · ')) || theme.fg('muted', '—')));
      if (j.runDir !== undefined) body.push(field('目录', theme.fg('muted', j.runDir)));
      if (debug) {
        body.push('');
        body.push(theme.fg('dim', `id ${j.id} · verdict ${j.verdict ?? '-'} · handle ${JSON.stringify(j.handle ?? {})}`));
        body.push(theme.fg('dim', `command ${typeof j.spec.command === 'string' ? j.spec.command : (j.spec.command ?? []).join(' ')}`));
        body.push(theme.fg('dim', `adapters ${JSON.stringify(d['adapters'] ?? [])}`));
      }
      return frame(width, '作业详情', theme.fg('muted', shortJob(j.id)), body, [[['Enter', '看日志'], ['滚轮 PgUp PgDn', '滚动']], [['?', debug ? '隐藏调试' : '调试'], ['Esc', '返回列表']]]);
    };

    const renderLogs = (width: number): string[] => {
      const room = Math.max(1, height() - 5 - (message.length > 0 ? 1 : 0));
      const all = logLines;
      logScroll = Math.max(0, Math.min(logScroll, all.length - room));
      const end = Math.max(0, all.length - logScroll);
      const slice = all.slice(Math.max(0, end - room), end);
      const sources = logSources.map((x) => (x === logSource ? theme.bold(theme.fg('accent', `[${x}]`)) : theme.fg('muted', x))).join(' ');
      const follow = logScroll > 0 ? theme.fg('warning', `已暂停跟随（向上 ${logScroll} 行）`) : theme.fg('success', '● 跟随最新');
      return frame(width, '日志', follow, [`${theme.fg('muted', '来源')} ${sources || theme.fg('muted', '—')}`, ...slice], [
        [['↑↓ 滚轮', '滚动'], ['PgUp PgDn', '翻页'], ['←→', '切换来源']],
        [['d', '详情'], ['Esc', logsFrom === 'detail' ? '返回详情' : '返回列表']],
      ], false);
    };

    const renderApprovals = (width: number): string[] => {
      const body: string[] = [];
      if (approvals.length === 0) body.push(theme.fg('muted', '  没有待审批的事项。'));
      let selLine = 0;
      approvals.forEach((a, i) => {
        const sel = i === approvalSel;
        if (sel) selLine = body.length;
        const kind = a.kind === 'research' ? theme.fg('accent', '研究') : theme.fg('warning', '运维');
        body.push(`${sel ? theme.fg('accent', '›') : ' '} ${kind}  ${sel ? theme.bold(a.title) : a.title}  ${theme.fg('dim', debug ? a.id : shortJob(a.id))}`);
        if (sel) {
          // 白话四行（与飞书卡片相同），再列证据
          for (const line of approvalLines({ ...a, kind: a.kind === 'research' ? 'research' : 'ops', risk: a.risk as Parameters<typeof approvalLines>[0]['risk'] })) body.push(`      ${line}`);
          for (const ev of a.evidence.slice(0, 4)) body.push(`      ${theme.fg('muted', '证据')} ${ev}`);
          const choices = (a as unknown as { action?: { choices?: { label: string }[] } }).action?.choices ?? [];
          if (choices.length > 0) body.push(`      ${theme.fg('muted', '选项')} ${choices.map((c, k) => `${theme.fg('accent', String(k + 1))} ${c.label}`).join('   ')}`);
          if (a.kind === 'research') body.push(`      ${theme.fg('muted', '研究类决定会改变实验结论或目标，请看清再批（手机上不能批研究类决定）')}`);
        }
      });
      // 换了选中项：滚到它的标题行（之后滚轮、翻页可以自由移动）
      if (snapToSelection) {
        bodyScroll = Math.max(0, selLine - 1);
        snapToSelection = false;
      }
      const sel = approvals[approvalSel];
      const hasChoices = ((sel as unknown as { action?: { choices?: unknown[] } } | undefined)?.action?.choices?.length ?? 0) > 0;
      return frame(width, '待审批', approvals.length > 0 ? theme.fg('warning', `${approvals.length} 项`) : '', body, [
        approvals.length > 0 ? [['↑↓', '选择'], ['滚轮', '滚动'], ...(hasChoices ? ([['1-9', '选择选项']] as KeyHint[]) : ([['y', '同意']] as KeyHint[])), ['n', '拒绝']] : [],
        [['Esc', '返回列表']],
      ]);
    };

    return {
      render(width: number): string[] {
        if (cache?.width === width) return cache.lines;
        const lines = view === 'list' ? renderList(width) : view === 'detail' ? renderDetail(width) : view === 'logs' ? renderLogs(width) : renderApprovals(width);
        cache = { width, lines };
        return lines;
      },
      handleInput(data: string): void {
        message = '';
        const up = keybindings.matches(data, 'tui.select.up');
        const down = keybindings.matches(data, 'tui.select.down');
        // ←→：列表里切换范围，日志里切换来源（Tab 仍然可用，等同于 →）
        const left = data === '\u001b[D' || data === '\u001bOD' || keybindings.matches(data, 'tui.editor.cursorLeft');
        const right = data === '\u001b[C' || data === '\u001bOC' || keybindings.matches(data, 'tui.editor.cursorRight') || data === '\t';
        if (keybindings.matches(data, 'tui.select.cancel')) {
          if (view === 'list') {
            clearInterval(timer);
            done();
            return;
          }
          view = view === 'logs' ? logsFrom : 'list';
          logScroll = 0;
          bodyScroll = 0;
          rerender();
          return;
        }
        const pageUp = keybindings.matches(data, 'tui.select.pageUp') || matchesKey(data, 'pageUp');
        const pageDown = keybindings.matches(data, 'tui.select.pageDown') || matchesKey(data, 'pageDown');
        if (data === '?') debug = !debug;
        else if (pageUp || pageDown) scrollBy(pageDown ? page() : -page());
        else if (view === 'list') {
          if (up) selected = Math.max(0, selected - 1);
          else if (down) selected = Math.min(jobs.length - 1, selected + 1);
          // Enter（或 l）直接看日志；d 看详情
          else if ((keybindings.matches(data, 'tui.select.confirm') || data === 'l') && jobs.length > 0) openLogs('list');
          else if (data === 'd' && jobs.length > 0) {
            view = 'detail';
            detail = undefined;
            bodyScroll = 0;
            void loadDetail();
          } else if (data === 'a') {
            view = 'approvals';
            bodyScroll = 0;
            snapToSelection = true;
          }
          else if (data === 'r') void loadList();
          else if (left || right) {
            scopeIndex = (scopeIndex + (right ? 1 : scopes.length - 1)) % scopes.length;
            selected = 0;
            void loadList();
          }
        } else if (view === 'detail') {
          if (data === 'l' || keybindings.matches(data, 'tui.select.confirm')) openLogs('detail');
        } else if (view === 'logs') {
          if (data === 'd') {
            view = 'detail';
            bodyScroll = 0;
            void loadDetail();
          } else if (up) logScroll += 1;
          else if (down) logScroll = Math.max(0, logScroll - 1);
          else if ((left || right) && logSources.length > 0) {
            const i = Math.max(0, logSources.indexOf(logSource ?? ''));
            logSource = logSources[(i + (right ? 1 : logSources.length - 1)) % logSources.length];
            logScroll = 0;
            void loadLogs();
          }
        } else if (view === 'approvals') {
          const a = approvals[approvalSel];
          if (up || down) {
            approvalSel = up ? Math.max(0, approvalSel - 1) : Math.min(approvals.length - 1, approvalSel + 1);
            snapToSelection = true;
          }
          else if ((data === 'y' || data === 'n' || /^[1-9]$/.test(data)) && a !== undefined) {
            // 数字键选择带选项审批的第 N 个选项（如 1 续跑、2 从头重跑）
            const choices = ((a as unknown as { action?: { choices?: { value: string }[] } }).action?.choices ?? []).map((c) => c.value);
            const choice = /^[1-9]$/.test(data) ? choices[Number(data) - 1] : undefined;
            if (/^[1-9]$/.test(data) && choice === undefined) return;
            void client
              .call('approvals.answer', { id: a.id, decision: data === 'n' ? 'denied' : choice === undefined ? 'approved' : `approved:${choice}` })
              .then(() => loadList())
              .catch((error: unknown) => {
                message = error instanceof Error ? error.message : String(error);
                rerender();
              });
          }
        }
        rerender();
      },
      /** 全屏模式下的鼠标滚轮（pi 把滚轮事件交给指针下的组件）：和 ↑↓ 一样按视图滚动；其他鼠标事件不处理。 */
      handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
        if (event.type !== 'wheel' || event.wheelDelta === undefined || event.wheelDelta === 0) return undefined;
        message = '';
        scrollBy(event.wheelDelta);
        rerender();
        return { handled: true };
      },
      invalidate,
      dispose(): void {
        clearInterval(timer);
      },
    };
  });
}
