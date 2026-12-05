// `/ao` 面板（design.md §18.3）：列表 → 详情 → 原始日志；审批页。键盘操作，按 ? 显示调试信息。

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { truncateToWidth } from '@earendil-works/pi-tui';
import type { HubClient } from '../../client/hub-client.ts';
import { duration, shortJob, type JobSummary } from './format.ts';

type View = 'list' | 'detail' | 'logs' | 'approvals';

interface ApprovalRow {
  id: string;
  kind: string;
  title: string;
  risk: string;
  evidence: string[];
  status: string;
  createdAt: number;
}

interface Theme {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

const STATE_COLOR: Record<string, string> = { running: 'accent', completed: 'success', failed: 'error', lost: 'error', killed: 'warning', admitting: 'dim' };
const RANK: Record<string, number> = { failed: 1, lost: 1, running: 2, admitting: 2, killed: 3, completed: 4 };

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
    let logText = '';
    let logSource: string | undefined;
    let logSources: string[] = [];
    let logScroll = 0;
    let debug = false;
    const scopes = ['task', 'project', 'all'] as const;
    const scopeNames: Record<string, string> = { task: '本任务', project: '本项目', all: '全部' };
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
        jobs.sort((a, b) => (RANK[a.state] ?? 5) - (RANK[b.state] ?? 5) || b.createdAt - a.createdAt);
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
        logText = r.text;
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

    const header = (tabs: string): string => theme.fg('accent', theme.bold(`ao ─ ${tabs}`));

    const renderList = (width: number): string[] => {
      const now = Date.now();
      const lines = [header(`${scopeNames[scopes[scopeIndex] ?? 'task'] ?? ''}  需要你(${approvals.length})  作业(${jobs.length})   Tab 范围 · a 审批 · Enter 详情 · l 日志 · r 刷新 · ? 调试 · Esc 关闭`)];
      if (approvals.length > 0) lines.push(theme.fg('warning', `⚠ ${approvals.length} 项待审批：${approvals[0]?.title ?? ''}${approvals.length > 1 ? ' …' : ''}（按 a 处理）`));
      if (jobs.length === 0) lines.push(theme.fg('dim', '  （暂无任务）'));
      jobs.forEach((j, i) => {
        const age = j.endedAt !== undefined ? duration(j.endedAt - (j.startedAt ?? j.createdAt)) : duration(now - (j.startedAt ?? j.createdAt));
        const extra = j.failure !== undefined ? ` ${j.failure}` : j.verdict !== undefined && j.verdict !== 'consistent' ? ` ${j.verdict}` : '';
        const id = debug ? j.id : shortJob(j.id);
        const owner = scopes[scopeIndex] === 'task' ? '' : `  ${theme.fg('dim', (j as JobSummary & { ownerLabel?: string }).ownerLabel ?? '')}`;
        const row = `${i === selected ? '› ' : '  '}${theme.fg(STATE_COLOR[j.state] ?? 'dim', j.state.padEnd(9))} ${id}  ${j.name}  ${theme.fg('dim', j.category)}  ${age}${extra}  ${theme.fg('dim', j.exec)}${owner}`;
        lines.push(row);
      });
      if (message.length > 0) lines.push(theme.fg('error', message));
      return lines.map((l) => truncateToWidth(l, width));
    };

    const renderDetail = (width: number): string[] => {
      const lines = [header('详情   l 日志 · Esc 返回')];
      const d = detail;
      if (d === undefined) return [...lines, theme.fg('dim', '加载中…')];
      const j = d['job'] as JobSummary;
      const m = d['metrics'] as { progress?: { done?: number; total?: number; eta?: number }; metrics?: Record<string, number>; phase?: string } | undefined;
      const now = Date.now();
      lines.push(theme.bold(`${j.name}   ${debug ? j.id : shortJob(j.id)} · ${j.category} · 第 ${j.attempt} 次 · ${j.state}`));
      lines.push(`位置   exec@${String(d['exec'])} · ${j.spec.launcher ?? j.kind}${j.handle?.['slurmJobId'] !== undefined ? ` · Slurm ${String(j.handle['slurmJobId'])}` : ''}`);
      lines.push(`时间   ${j.endedAt !== undefined ? `结束于 ${duration(now - j.endedAt)} 前，用时 ${duration(j.endedAt - (j.startedAt ?? j.createdAt))}` : `已运行 ${duration(now - (j.startedAt ?? j.createdAt))}`}`);
      if (m?.progress !== undefined) {
        const p = m.progress;
        const frac = p.total !== undefined && p.total > 0 ? Math.min(1, (p.done ?? 0) / p.total) : undefined;
        const bar = frac === undefined ? '' : `${'▰'.repeat(Math.round(frac * 10))}${'▱'.repeat(10 - Math.round(frac * 10))} `;
        lines.push(`进度   ${bar}${p.done ?? '?'}/${p.total ?? '?'}${p.eta === undefined ? '' : ` · ETA ${duration(p.eta * 1000)}`}`);
      }
      if (m?.phase !== undefined) lines.push(`阶段   ${m.phase}`);
      if (m?.metrics !== undefined) lines.push(`指标   ${Object.entries(m.metrics).slice(0, 8).map(([k, v]) => `${k} ${Number.isInteger(v) ? v : v.toPrecision(4)}`).join('   ')}`);
      if (j.verdict !== undefined) lines.push(`判定   ${theme.fg(j.state === 'completed' ? 'success' : 'error', `${j.state} · ${j.verdict}`)}${j.exitCode === undefined ? '' : ` · exit ${j.exitCode}`}`);
      if (j.failure !== undefined) lines.push(`类别   ${j.failure} · ${j.failureEvidence ?? ''}`);
      if (j.summary !== undefined) lines.push(`摘要   ${j.summary}`);
      if (j.brief !== undefined) lines.push(`委托   ${j.brief}${j.matrix === undefined ? '' : ` · 矩阵 ${j.matrix.id}[${j.matrix.cell}]`}`);
      lines.push(`日志   ${logSources.join(' · ') || '—'}`);
      if (j.runDir !== undefined) lines.push(`目录   ${j.runDir}`);
      if (debug) {
        lines.push(theme.fg('dim', `handle ${JSON.stringify(j.handle ?? {})}`));
        lines.push(theme.fg('dim', `command ${typeof j.spec.command === 'string' ? j.spec.command : (j.spec.command ?? []).join(' ')}`));
        lines.push(theme.fg('dim', `adapters ${JSON.stringify(d['adapters'] ?? [])}`));
      }
      return lines.map((l) => truncateToWidth(l, width));
    };

    const renderLogs = (width: number): string[] => {
      const rows = Math.max(5, (tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ?? 30) - 4;
      const all = logText.split('\n');
      const end = Math.max(0, all.length - logScroll);
      const slice = all.slice(Math.max(0, end - rows), end);
      return [
        header(`日志 ${logSource ?? ''}   Tab 切换来源（${logSources.join('/')}）· ↑↓ 滚动 · Esc 返回${logScroll > 0 ? ' · 已暂停跟随' : ' · 跟随中'}`),
        ...slice.map((l) => truncateToWidth(l, width)),
      ];
    };

    const renderApprovals = (width: number): string[] => {
      const lines = [header('审批   y 同意 · 1/2… 选项 · n 拒绝 · Esc 返回（研究类审批只在 pi 中处理）')];
      if (approvals.length === 0) lines.push(theme.fg('dim', '  （没有待审批事项）'));
      approvals.forEach((a, i) => {
        lines.push(`${i === approvalSel ? '› ' : '  '}${theme.fg(a.kind === 'research' ? 'accent' : 'warning', a.kind === 'research' ? '研究' : '运维')}  ${a.title}  ${theme.fg('dim', `${a.risk} · ${debug ? a.id : shortJob(a.id)}`)}`);
        if (i === approvalSel) {
          for (const ev of a.evidence.slice(0, 4)) lines.push(theme.fg('dim', `      证据 ${ev}`));
          const choices = (a as unknown as { action?: { choices?: { label: string }[] } }).action?.choices ?? [];
          if (choices.length > 0) lines.push(theme.fg('accent', `      选项 ${choices.map((c, k) => `${k + 1} ${c.label}`).join(' · ')}`));
        }
      });
      if (message.length > 0) lines.push(theme.fg('error', message));
      return lines.map((l) => truncateToWidth(l, width));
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
        if (keybindings.matches(data, 'tui.select.cancel')) {
          if (view === 'list') {
            clearInterval(timer);
            done();
            return;
          }
          view = view === 'logs' ? 'detail' : 'list';
          logScroll = 0;
          rerender();
          return;
        }
        if (data === '?') debug = !debug;
        else if (view === 'list') {
          if (up) selected = Math.max(0, selected - 1);
          else if (down) selected = Math.min(jobs.length - 1, selected + 1);
          else if (keybindings.matches(data, 'tui.select.confirm')) {
            view = 'detail';
            detail = undefined;
            void loadDetail();
          } else if (data === 'l') {
            view = 'logs';
            logSource = undefined;
            void loadDetail().then(loadLogs);
          } else if (data === 'a') view = 'approvals';
          else if (data === 'r') void loadList();
          else if (data === '\t') {
            scopeIndex = (scopeIndex + 1) % scopes.length;
            selected = 0;
            void loadList();
          }
        } else if (view === 'detail') {
          if (data === 'l') {
            view = 'logs';
            void loadLogs();
          }
        } else if (view === 'logs') {
          if (up) logScroll += 1;
          else if (down) logScroll = Math.max(0, logScroll - 1);
          else if (data === '\t' && logSources.length > 0) {
            const i = logSources.indexOf(logSource ?? '');
            logSource = logSources[(i + 1) % logSources.length];
            logScroll = 0;
            void loadLogs();
          }
        } else if (view === 'approvals') {
          const a = approvals[approvalSel];
          if (up) approvalSel = Math.max(0, approvalSel - 1);
          else if (down) approvalSel = Math.min(approvals.length - 1, approvalSel + 1);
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
      invalidate,
      dispose(): void {
        clearInterval(timer);
      },
    };
  });
}
