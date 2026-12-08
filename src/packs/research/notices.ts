// 研究包的通知内容（飞书、桌面通知等所有渠道共用）：作业结束卡片与早报 / 周报。
// 目标：在手机上不打开 pi 也能看懂发生了什么、要不要管、下一步是什么。

import type { AoEvent } from '../../kernel/domain/event.ts';
import { EventTypes } from '../../kernel/domain/event.ts';
import type { CardChart, NoticeContent, NoticeTier, PackContext, ReportInput } from '../../kernel/hub/interfaces.ts';
import { CATEGORY_LABEL, FAILURE_ADVICE, STATE_VIEW, VERDICT_LABEL, formatDuration, formatMetric, jobNote, stateText } from './domain/labels.ts';

export interface TargetSpec {
  metric: string;
  value: number;
  tolerance: number;
}

/** 失败后的处理（由 hub 包按交代单与授权算出），用于“下一步”一行。 */
export type NextStep =
  | { mode: 'auto'; via: string; attempt: number; max: number }
  | { mode: 'ask' }
  | { mode: 'grant' }
  | { mode: 'limit'; max: number }
  | undefined;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** 指标：优先目标里提到的，其余按名字排序；最多 6 个。 */
function pickMetrics(metrics: Record<string, number>, targets: readonly TargetSpec[]): [string, number][] {
  const want = new Set(targets.map((t) => t.metric));
  const entries = Object.entries(metrics).filter(([, v]) => typeof v === 'number');
  entries.sort(([a], [b]) => Number(want.has(b)) - Number(want.has(a)) || a.localeCompare(b));
  return entries.slice(0, 6);
}

/**
 * 作业终止事件里的训练曲线（exec 读出的 series）→ 折线图：每个指标一张（量级不同的指标不挤在一起），
 * 目标里提到的指标在前，最多 max 张。
 */
export function seriesCharts(payload: Record<string, unknown>, opts: { targets?: readonly TargetSpec[]; max?: number; prefix?: string } = {}): CardChart[] {
  const raw = payload['series'];
  if (!Array.isArray(raw)) return [];
  const want = new Set((opts.targets ?? []).map((t) => t.metric));
  const list = raw
    .filter((s): s is { name: string; x?: string; points: [number, number][] } => typeof s === 'object' && s !== null && typeof (s as { name?: unknown }).name === 'string' && Array.isArray((s as { points?: unknown }).points))
    .map((s) => ({ ...s, points: s.points.filter((p) => Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number') }))
    .filter((s) => s.points.length >= 2);
  list.sort((a, b) => Number(want.has(b.name)) - Number(want.has(a.name)));
  return list.slice(0, opts.max ?? 2).map((s) => ({
    title: `${opts.prefix ?? ''}${s.name}`,
    series: [{ name: s.name, points: s.points }],
    ...(s.x === undefined || s.x === 'index' ? {} : { xLabel: s.x }),
  }));
}

export function formatJobNotice(event: AoEvent, opts: { targets?: readonly TargetSpec[]; next?: NextStep } = {}): NoticeContent | undefined {
  if (event.type !== EventTypes.jobTerminal) return undefined;
  const p = event.payload;
  const state = String(p['state'] ?? '');
  const name = String(p['name'] ?? event.subject.job ?? '作业');
  const failure = typeof p['failure'] === 'string' ? p['failure'] : undefined;
  const verdict = typeof p['verdict'] === 'string' ? p['verdict'] : undefined;
  const v = STATE_VIEW[state];
  const note = jobNote({ failure, verdict });
  const title = `${v?.icon ?? '·'} ${name} ${v?.label ?? state}${note.length > 0 ? ` · ${note}` : ''}`;

  const fields: { label: string; value: string }[] = [];
  fields.push({ label: '机器', value: event.origin });
  const dur = num(p['durationMs']);
  if (dur !== undefined) fields.push({ label: '用时', value: formatDuration(dur) });
  const category = typeof p['category'] === 'string' ? p['category'] : undefined;
  if (category !== undefined) fields.push({ label: '类别', value: CATEGORY_LABEL[category] ?? category });
  const attempt = num(p['attempt']);
  if (attempt !== undefined && attempt > 1) fields.push({ label: '尝试', value: `第 ${attempt} 次` });
  const exit = num(p['exitCode']);
  if (exit !== undefined) fields.push({ label: '退出码', value: String(exit) });
  const handle = p['handle'] as Record<string, unknown> | undefined;
  if (handle?.['slurmJobId'] !== undefined) fields.push({ label: 'Slurm', value: String(handle['slurmJobId']) });

  const body: string[] = [];
  const evidence = typeof p['evidence'] === 'string' ? p['evidence'] : undefined;
  if (evidence !== undefined) body.push(`**证据**  ${evidence}`);
  if (verdict !== undefined && verdict !== 'consistent' && failure !== undefined && VERDICT_LABEL[verdict] !== undefined) body.push(`**核对**  ${VERDICT_LABEL[verdict]}`);
  const summary = typeof p['summary'] === 'string' ? p['summary'] : undefined;
  if (summary !== undefined && summary !== evidence) body.push(`**摘要**  ${summary}`);

  const targets = opts.targets ?? [];
  const metrics = (p['metrics'] ?? {}) as Record<string, number>;
  const picked = pickMetrics(metrics, targets);
  if (picked.length > 0) body.push(`**指标**  ${picked.map(([k, x]) => `${k} ${formatMetric(x)}`).join(' · ')}`);
  for (const t of targets) {
    const x = num(metrics[t.metric]);
    if (x === undefined) continue;
    const ok = Math.abs(x - t.value) <= t.tolerance;
    body.push(`**目标**  ${t.metric} ${formatMetric(x)}（目标 ${formatMetric(t.value)} ± ${formatMetric(t.tolerance)}）${ok ? '✓ 达到' : '✗ 未达到'}`);
  }

  if (state === 'failed' || state === 'lost') {
    const next = opts.next;
    let line: string;
    if (next?.mode === 'auto') line = `将按${next.via}自动原样重跑（第 ${next.attempt + 1} 次，上限 ${next.max} 次）。`;
    else if (next?.mode === 'ask') line = '已发起审批：是否重跑，见下一张审批卡。';
    else if (next?.mode === 'limit') line = `已达到重跑上限（${next.max} 次），不再自动重跑，需要你处理。`;
    else line = FAILURE_ADVICE[failure ?? 'unknown'] ?? FAILURE_ADVICE['unknown']!;
    body.push(`**下一步**  ${line}`);
  } else if (state === 'killed') {
    body.push(`**说明**  ${verdict === 'stopped' ? '作业是被手动停止的。' : String(p['reason'] ?? '作业被终止。')}`);
  }
  const runDir = typeof p['runDir'] === 'string' ? p['runDir'] : undefined;
  if (runDir !== undefined) body.push(`运行目录 ${runDir}`);

  const tail = Array.isArray(p['logTail']) ? (p['logTail'] as unknown[]).map(String) : [];
  const out: NoticeContent = { title, body: body.join('\n'), fields };
  if (tail.length > 0) out.details = { title: `最后 ${tail.length} 行日志（${String(p['logSource'] ?? 'stdout')}）`, text: tail.join('\n') };
  const charts = seriesCharts(p, { targets });
  if (charts.length > 0) out.charts = charts;
  return out;
}

/**
 * 通知层级（失败与审批由内核固定为 critical）：
 * - important：正式实验成功结束、矩阵全部结束；
 * - activity（异动）：其他作业的结束（成功、手动停止）、作业开始、监控告警。
 */
export function noticeTier(event: AoEvent): NoticeTier | undefined {
  const p = event.payload;
  switch (event.type) {
    case EventTypes.jobTerminal:
      if (p['state'] === 'completed' && p['category'] === 'formal') return 'important';
      return p['state'] === 'failed' || p['state'] === 'lost' ? undefined : 'activity';
    case EventTypes.matrixDone:
      return 'important';
    case EventTypes.jobStarted:
      return 'activity';
    case EventTypes.jobAlert:
      return p['cleared'] === true ? undefined : 'activity';
    default:
      return undefined;
  }
}

const RULE_LABEL: Record<string, string> = {
  nonfinite: '出现 NaN/Inf',
  plateau: '长时间没有进展',
  spike: '突然飙升',
  below: '低于阈值',
  above: '高于阈值',
  drop: '明显下降',
  stalled: '停滞（没有新输出）',
  walltime: '快到时限',
};

/** 监控告警、作业开始、矩阵结束的通知内容。 */
export function formatOtherNotice(event: AoEvent): NoticeContent | undefined {
  const p = event.payload;
  const name = String(p['name'] ?? event.subject.job ?? '作业');
  if (event.type === EventTypes.jobAlert) {
    const rule = String(p['rule'] ?? '');
    const what = String(p['signal'] ?? p['metric'] ?? '');
    const fields = [{ label: '机器', value: event.origin }];
    if (what.length > 0) fields.push({ label: '指标', value: what });
    if (p['value'] !== undefined) fields.push({ label: '当前值', value: typeof p['value'] === 'number' ? formatMetric(p['value']) : String(p['value']) });
    if (typeof p['threshold'] === 'number') fields.push({ label: '阈值', value: formatMetric(p['threshold']) });
    else if (typeof p['baseline'] === 'number') fields.push({ label: '基线', value: formatMetric(p['baseline']) });
    return { title: `⚠ ${name} 告警：${what.length > 0 ? `${what} ` : ''}${RULE_LABEL[rule] ?? rule}`, body: String(p['msg'] ?? ''), fields };
  }
  if (event.type === EventTypes.jobStarted) {
    const fields = [{ label: '机器', value: event.origin }];
    const slurm = p['slurm'] as Record<string, unknown> | undefined;
    if (slurm?.['jobId'] !== undefined) fields.push({ label: 'Slurm', value: String(slurm['jobId']) });
    if (typeof p['host'] === 'string') fields.push({ label: '节点', value: p['host'] });
    return { title: `▶ ${name} 开始运行`, body: '', fields };
  }
  if (event.type === EventTypes.matrixDone) {
    const completed = num(p['completed']) ?? 0;
    const failed = (num(p['failed']) ?? 0) + (num(p['lost']) ?? 0);
    const total = num(p['total']);
    const fields = [
      { label: '完成', value: String(completed) },
      { label: '失败', value: String(failed) },
    ];
    if (total !== undefined) fields.push({ label: '总格数', value: String(total) });
    return { title: `▦ 矩阵 ${name} ${failed > 0 ? '结束，有失败的格子' : '全部完成'}`, body: failed > 0 ? '失败的格子可以单独补跑（/ao matrix 查看）。' : '', fields };
  }
  return undefined;
}

interface RunningJob {
  name: string;
  exec: string;
  owner: string;
  startedAt?: number;
  createdAt: number;
}

/** 早报 / 周报：按任务分组列出结束的作业，再列正在运行的、待审批的。 */
export async function researchReport(input: ReportInput, ctx: Pick<PackContext, 'call'>): Promise<NoticeContent> {
  const terminal = input.events.filter((e) => e.type === EventTypes.jobTerminal);
  const running: RunningJob[] = [];
  const offline: string[] = [];
  for (const exec of input.execs) {
    try {
      const jobs = await ctx.call<RunningJob[]>(exec, 'exec.jobs', { active: true, limit: 50 });
      for (const j of jobs) if (input.owner === undefined || j.owner === input.owner) running.push({ ...j, exec });
    } catch {
      offline.push(exec);
    }
  }
  const count = (states: string[]): number => terminal.filter((e) => states.includes(String(e.payload['state']))).length;
  const completed = count(['completed']);
  const failed = count(['failed', 'lost']);
  const retried = terminal.filter((e) => Number(e.payload['attempt'] ?? 1) > 1).length;
  const day = new Date(input.now);
  const title = `${input.kind === 'weekly' ? '周报' : '早报'} · ${day.getMonth() + 1}月${day.getDate()}日`;
  const fields = [
    { label: '完成', value: String(completed) },
    { label: '失败', value: String(failed) },
    { label: '运行中', value: String(running.length) },
    { label: '待审批', value: String(input.pendingApprovals.length) },
  ];

  const lines: string[] = [];
  if (input.pendingApprovals.length > 0) {
    lines.push('**需要你决定**');
    for (const a of input.pendingApprovals.slice(0, 8)) lines.push(`· [${input.label(a.owner)}] ${a.title}${a.kind === 'research' ? '（研究类，需在 pi 中处理）' : ''}`);
    lines.push('');
  }
  const period = input.kind === 'weekly' ? '本周' : '过去 24 小时';
  if (terminal.length === 0) lines.push(`**${period}没有作业结束。**`);
  else {
    lines.push(`**${period}结束的作业**`);
    const byOwner = new Map<string, AoEvent[]>();
    for (const e of terminal) byOwner.set(e.owner, [...(byOwner.get(e.owner) ?? []), e]);
    let shown = 0;
    for (const [owner, evs] of byOwner) {
      if (shown >= 30) break;
      lines.push(`[${input.label(owner)}]`);
      // 失败的在前
      evs.sort((a, b) => Number(['failed', 'lost'].includes(String(b.payload['state']))) - Number(['failed', 'lost'].includes(String(a.payload['state']))));
      for (const e of evs.slice(0, 10)) {
        const p = e.payload;
        const note = jobNote({ failure: p['failure'] as string | undefined, verdict: p['verdict'] as string | undefined });
        const metrics = Object.entries((p['metrics'] ?? {}) as Record<string, number>).slice(0, 3);
        const parts = [
          `${stateText(String(p['state']))} ${String(p['name'] ?? e.subject.job)}`,
          num(p['durationMs']) === undefined ? '' : formatDuration(Number(p['durationMs'])),
          note,
          Number(p['attempt'] ?? 1) > 1 ? `第 ${String(p['attempt'])} 次` : '',
          metrics.length > 0 ? metrics.map(([k, x]) => `${k} ${formatMetric(x)}`).join(' ') : '',
        ].filter((x) => x.length > 0);
        lines.push(`  ${parts.join(' · ')}`);
        shown += 1;
      }
      if (evs.length > 10) lines.push(`  …另有 ${evs.length - 10} 个`);
    }
    if (retried > 0) lines.push(`其中 ${retried} 个是重跑（第 2 次及以后）。`);
  }
  if (running.length > 0) {
    lines.push('');
    lines.push('**正在运行**');
    for (const j of running.slice(0, 12)) lines.push(`· [${input.label(j.owner)}] ${j.name} · 已运行 ${formatDuration(input.now - (j.startedAt ?? j.createdAt))} · ${j.exec}`);
    if (running.length > 12) lines.push(`…另有 ${running.length - 12} 个`);
  }
  if (offline.length > 0) lines.push(`\n未能连上：${offline.join('、')}（这些机器上的作业未统计）`);
  const alerts = input.events.filter((e) => e.type === EventTypes.jobAlert && e.payload['cleared'] !== true);
  if (alerts.length > 0) lines.push(`\n**监控告警** ${alerts.length} 条：${[...new Set(alerts.map((e) => String(e.payload['rule'] ?? e.payload['msg'] ?? '')))].slice(0, 5).join('、')}`);
  // 训练曲线：有逐步指标的作业各取主要指标一张（正式实验在前），最多 3 张
  const charts: CardChart[] = [];
  const withSeries = [...terminal].filter((e) => Array.isArray(e.payload['series'])).sort((a, b) => Number(b.payload['category'] === 'formal') - Number(a.payload['category'] === 'formal'));
  for (const e of withSeries) {
    if (charts.length >= 3) break;
    charts.push(...seriesCharts(e.payload, { max: 1, prefix: `${String(e.payload['name'] ?? e.subject.job)} · ` }));
  }
  return { title, body: lines.join('\n'), fields, ...(charts.length > 0 ? { charts } : {}) };
}
