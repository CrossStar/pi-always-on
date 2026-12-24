// 科研包在 hub 上的钩子（design.md §8.2、§13.1）：infra 失败重跑策略、审批后动作。提交作业不再按在不在场要审批（docs/approvals.md）。

import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import type { CallerInfo, GrantMapping, HubPack, NoticeContent, NoticeTier, PackContext, PackHandler, ReportInput, WatchItem } from '../../kernel/hub/interfaces.ts';
import type { Approval } from '../../kernel/hub/store.ts';
import type { GrantActionDef } from '../../kernel/hub/grants.ts';
import { grantSummary } from '../../kernel/hub/workspace.ts';
import { MatrixScheduler, type CellDef, type StageDef } from './matrix.ts';
import { Autonomy, type AutonomyProfile } from './autonomy.ts';
import { expandWatch, type WatchRule } from './domain/watch.ts';
import { autoRetryAllowed, TERMINAL, type FailureClass, type JobCategory, type JobState, type RunSpec } from './domain/job.ts';
import { formatJobNotice, formatOtherNotice, noticeTier, researchReport, type NextStep } from './notices.ts';

export interface ResearchBriefFields {
  goal?: string;
  success?: string;
  onFailure?: Partial<Record<FailureClass, string>>;
  retryInfra?: 'ask' | 'auto';
  maxRetriesPerCell?: number;
  allowAutoResume?: boolean;
  targets?: { metric: string; value: number; tolerance: number; source: string }[];
  deviations?: { item: string; reason: string; approved: boolean }[];
  stages?: { name: string; after?: string[]; matrix?: string; command?: string }[];
  watchPreset?: string;
  project?: string;
  /** 项目支持从 checkpoint 续跑（D26）；也可由项目文件 .ao/resume 声明。 */
  resume?: boolean;
}

/**
 * 续跑策略（D26）：默认 ask，即使 retryInfra = auto；只有交代单 allowAutoResume = true 时自动。
 * overrides 留给 hub 的自主层（它的确认配置可以更严或更宽）；给出字段时优先于交代单。
 */
/**
 * 从 checkpoint 续跑的策略：默认自动（在每格次数上限内）；交代单明确写了 retryInfra: 'ask' 或 allowAutoResume: false 时先问你。
 * overrides（自主模式）可以放开。
 */
export function resumePolicy(brief: { fields: Record<string, unknown> } | undefined, overrides?: { allowAutoResume?: boolean }): 'auto' | 'ask' {
  if (overrides?.allowAutoResume === true) return 'auto';
  const f = (brief?.fields ?? {}) as ResearchBriefFields;
  return f.allowAutoResume === false || f.retryInfra === 'ask' ? 'ask' : 'auto';
}

/** 默认的自动处理（没有交代单，或交代单没写 retryInfra）：时间线上的依据。 */
const DEFAULT_VIA = { id: 'default:retry', label: '默认规则（基础设施失败自动重跑）' };

/** 续跑/重跑二选一审批的选项（飞书卡片上各一个按钮，decision = approved:<value>）。 */
export const RESUME_CHOICES = [
  { value: 'resume', label: '从 checkpoint 续跑' },
  { value: 'restart', label: '从头原样重跑' },
] as const;

const DEFAULT_MAX_RETRIES = 2;

interface JobDetail {
  job: {
    id: string;
    name: string;
    category: JobCategory;
    spec: RunSpec;
    attempt: number;
    owner: string;
    user: string;
    brief?: string;
    matrix?: { id: string; cell: string };
    runDir?: string;
  };
}

/**
 * 失败后的处理计划。mode：auto 直接执行（交代单 retryInfra = auto、自主模式、或依据授权）；ask 发起审批；
 * grant 只在有适用授权时执行（没有交代单的作业：没有授权就只通知）。via 为隐含授权的来源（交代单、自主模式）。
 */
type RetryPlan = {
  mode: 'auto' | 'ask' | 'grant';
  action: Record<string, unknown>;
  jobId: string;
  attempt: number;
  brief: string | undefined;
  failure: string;
  via?: { id: string; label: string };
};

/** 科研包增加的授权类别（retry.infra、resume.checkpoint、stop、submit.formal 由内核定义）。 */
const RESEARCH_GRANT_ACTIONS: readonly GrantActionDef[] = [
  { id: 'submit.smoke', label: '后台 agent 提交 smoke 作业' },
  { id: 'submit.explore', label: '后台 agent 提交探索作业' },
  { id: 'submit.check', label: '后台 agent 提交检查作业' },
  { id: 'submit.analysis', label: '后台 agent 提交分析作业' },
  { id: 'submit.prep', label: '后台 agent 提交准备作业' },
];

export class ResearchHubPack implements HubPack {
  readonly name = 'research';
  /** 属于“远程计算”扩展（V4）：关闭时 research.* 返回 -32004；解除自主模式始终可用。 */
  readonly extension = 'remote-compute';
  readonly ungatedMethods = ['research.autonomy.off'] as const;
  readonly grantActions = RESEARCH_GRANT_ACTIONS;
  readonly matrices = new MatrixScheduler();
  readonly autonomy = new Autonomy(this.matrices);

  init(ctx: PackContext): void {
    this.matrices.init(ctx);
    this.autonomy.init(ctx);
    this.matrices.prepareSpec = (spec, brief) => this.#withWatch(spec, brief, ctx);
  }

  /** 配置里没写扩展开关时：已有矩阵、流水线阶段或自主模式档案，说明用户在用远程计算（V4 迁移）。 */
  inUse(ctx: PackContext): boolean {
    const db = ctx.store.db;
    const any = (table: string): boolean => db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined;
    return any('research_matrices') || any('research_stages') || any('research_autonomy_profiles');
  }

  /** 按交代单的 watchPreset / watch 展开监控规则写进 spec.watch（design.md §10.1）。 */
  #withWatch(spec: RunSpec, brief: string | undefined, ctx: PackContext): RunSpec {
    if (spec.watch !== undefined || brief === undefined) return spec;
    const duty = ctx.store.duty(brief);
    if (duty === undefined) return spec;
    const f = duty.fields as ResearchBriefFields & { watch?: WatchRule[] };
    if (f.watchPreset === undefined && (f.watch?.length ?? 0) === 0) return spec;
    const rules = expandWatch(f.watchPreset, f.watch);
    return rules.length === 0 ? spec : { ...spec, watch: rules };
  }

  prepare(method: string, params: Record<string, unknown>, ctx: PackContext): Record<string, unknown> {
    if (method !== 'run.submit') return params;
    const spec = params['spec'] as RunSpec | undefined;
    if (spec === undefined) return params;
    return { ...params, spec: this.#withWatch(spec, typeof params['brief'] === 'string' ? params['brief'] : undefined, ctx) };
  }

  async tick(ctx: PackContext, now: number): Promise<void> {
    await this.autonomy.tick(ctx, now);
    this.matrices.advance(ctx);
    await this.matrices.tick(ctx, now);
    await this.#sweepStopApprovals(ctx, now);
  }

  #lastStopSweep = 0;

  /**
   * 补扫（每 5 分钟）：待审批的“停止作业”里，作业其实已经结束的（例如在别处 scancel 了、结束事件在审批之前就到了）撤回。
   * 结束事件到达时 onEvent 会立即撤回；这里兜底。查不到作业（exec 离线）的不动。
   */
  async #sweepStopApprovals(ctx: PackContext, now: number): Promise<void> {
    if (ctx.withdrawApprovals === undefined || now - this.#lastStopSweep < 5 * 60_000) return;
    this.#lastStopSweep = now;
    for (const a of ctx.store.approvals('pending')) {
      const act = (typeof a.action === 'string' ? JSON.parse(a.action) : a.action) as Record<string, unknown> | undefined;
      if (act?.['type'] !== 'stop' || typeof act['jobId'] !== 'string' || typeof act['exec'] !== 'string') continue;
      let state: string | undefined;
      try {
        state = (await ctx.call<{ job?: { state?: string } }>(act['exec'], 'exec.job', { id: act['jobId'] })).job?.state;
      } catch {
        continue;
      }
      if (state === undefined || !TERMINAL.has(state as JobState)) continue;
      ctx.withdrawApprovals((x) => x.id === a.id, `作业 ${act['jobId']} 已经结束（${state}），不再需要停止`);
    }
  }

  handlers(ctx: PackContext): Map<string, PackHandler> {
    const h = new Map<string, PackHandler>();
    // 自主模式（D28）：确认只能在 pi 中进行（这些方法只对 pi 会话开放）；飞书只能经审批卡片复用已确认的配置
    h.set('research.autonomy.draft', (p) => this.autonomy.draft((p as { profile: AutonomyProfile }).profile));
    h.set('research.autonomy.confirm', (p, caller: CallerInfo) => this.autonomy.confirm((p as { profile: AutonomyProfile }).profile, caller.owner, caller.user));
    h.set('research.autonomy.off', () => {
      this.autonomy.off('by user');
      return { ok: true };
    });
    h.set('research.autonomy.status', () => this.autonomy.status());
    h.set('research.matrix.create', (p, caller: CallerInfo) => {
      if ((p as { mode?: string }).mode === 'external') return this.#createExternal(p, caller, ctx);
      const q = p as { name: string; exec?: string; category?: JobCategory; spec: RunSpec; cells: CellDef[]; concurrency?: number; brief?: string };
      if (q.spec !== undefined && q.spec.cwd === undefined && ctx.defaultCwd !== undefined) q.spec = { ...q.spec, cwd: ctx.defaultCwd(q.exec ?? ctx.defaultExec, caller.cwd) };
      if (q.spec === undefined || typeof q.spec.cwd !== 'string') throw new Error('matrix needs spec with an absolute cwd');
      const m = this.matrices.create({
        name: q.name,
        exec: q.exec ?? ctx.defaultExec,
        owner: caller.owner,
        user: caller.user,
        brief: q.brief,
        category: q.category ?? 'formal',
        base: q.spec,
        cells: q.cells,
        concurrency: q.concurrency ?? q.cells.length,
      });
      // 排队：等自主模式（或 /ao matrix <id> resume）启动
      if ((p as { queued?: boolean }).queued === true) this.matrices.setStatus(m.id, 'paused', 'queued');
      return { ...this.matrices.matrix(m.id), counts: this.matrices.counts(m.id) };
    });
    h.set('research.matrix.list', () => this.matrices.matrices().map((m) => ({ ...m, counts: this.matrices.counts(m.id) })));
    h.set('research.matrix.get', (p) => {
      const id = (p as { id: string }).id;
      const m = this.matrices.matrix(id) ?? this.matrices.matrices().find((x) => x.id.endsWith(id) || x.name === id);
      if (m === undefined) throw new Error(`unknown matrix ${id}`);
      return { ...m, counts: this.matrices.counts(m.id), cells: this.matrices.cells(m.id) };
    });
    h.set('research.matrix.pause', (p) => {
      this.matrices.setStatus((p as { id: string }).id, 'paused', 'paused by user');
      return { ok: true };
    });
    h.set('research.matrix.resume', (p) => {
      this.matrices.setStatus((p as { id: string }).id, 'active');
      return { ok: true };
    });
    h.set('research.pipeline.start', (p, caller: CallerInfo) => {
      const { brief } = p as { brief: string };
      const duty = ctx.store.duty(brief);
      if (duty === undefined) throw new Error(`unknown brief ${brief}`);
      const stages = (duty.fields as ResearchBriefFields).stages as StageDef[] | undefined;
      if (stages === undefined || stages.length === 0) throw new Error('brief has no stages');
      for (const s of stages) if (s.spec === undefined) throw new Error(`stage ${s.name} needs a spec (command, cwd, launcher)`);
      this.matrices.startPipeline(brief, stages, caller.owner, caller.user);
      this.matrices.advance(ctx);
      return { stages: this.matrices.stages(brief) };
    });
    h.set('research.pipeline.status', (p) => this.matrices.stages((p as { brief: string }).brief));
    return h;
  }

  async onEvent(event: AoEvent, ctx: PackContext): Promise<void> {
    if (event.origin !== 'hub') {
      try {
        await this.autonomy.onEvent(event, ctx);
      } catch (error) {
        ctx.log(`[autonomy] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (event.type === EventTypes.matrixProgress && event.origin !== 'hub') {
      this.matrices.mirrorExternal(event);
      return;
    }
    if (event.type !== EventTypes.jobTerminal || event.origin === 'hub') return;
    // 作业已经结束：要停止它的待审批没有意义了，撤回（否则会一直挂着提醒）
    const ended = event.subject.job;
    if (ended !== undefined) {
      const n = ctx.withdrawApprovals?.((a) => {
        const act = (typeof a.action === 'string' ? JSON.parse(a.action) : a.action) as Record<string, unknown> | undefined;
        return act?.['type'] === 'stop' && act['jobId'] === ended && (act['exec'] === undefined || act['exec'] === event.origin);
      }, `作业 ${String(event.payload['name'] ?? ended)} 已经结束（${String(event.payload['state'] ?? '')}），不再需要停止`);
      if (n !== undefined && n > 0) ctx.log(`[research] withdrew ${n} stop approval(s) for ended job ${ended}`);
    }
    let plan = await this.#refinePlan(this.#retryPlan(event, ctx), event, ctx);
    const name = String(event.payload['name'] ?? plan?.jobId ?? '');
    // 常设授权（W2）：要问或只凭授权的计划，先找适用的有效授权；找到就用掉一次并改为自动
    if (plan !== undefined && plan.mode !== 'auto' && ctx.useGrant !== undefined) {
      const m = this.grantFor(plan.action);
      const subject: AoEvent['subject'] = { job: plan.jobId };
      if (plan.brief !== undefined) subject.brief = plan.brief;
      if (m?.matrix !== undefined) subject.matrix = m.matrix;
      // 带选项的动作（续跑 / 重跑）：按类别顺序逐个找，时间线写出实际做的那一种
      for (const category of m === undefined ? [] : typeof m.action === 'string' ? [m.action] : m.action) {
        const choice = m?.choiceFor?.[category];
        const action = choice === undefined ? plan.action : { ...plan.action, choice };
        const g = ctx.useGrant(
          { action: category, owner: event.owner, ...(m?.matrix === undefined ? {} : { matrix: m.matrix }), facts: { ...(m?.facts ?? {}), failure: plan.failure } },
          { text: autoText(action, name, plan.attempt), subject },
        );
        if (g === undefined) continue;
        plan = { ...plan, mode: 'auto', action };
        delete plan.via;
        break;
      }
    }
    // 只凭授权、又没有授权：只通知（没有交代单的作业不做自动处理）
    if (plan?.mode === 'grant') plan = undefined;
    if (plan?.mode === 'auto') {
      // 自动重跑：这一格不结束，直接指向新作业
      ctx.log(`[research] auto ${String(plan.action['type'])} ${plan.jobId} (attempt ${plan.attempt + 1})`);
      try {
        await this.executeAction(plan.action, ctx);
        // 交代单或自主模式的自动处理也记一笔（隐含授权），时间线能说明依据
        if (plan.via !== undefined) {
          const subject: AoEvent['subject'] = { job: plan.jobId };
          if (plan.brief !== undefined) subject.brief = plan.brief;
          ctx.recordAuto?.(event.owner, plan.via, grantCategory(plan.action), { text: autoText(plan.action, name, plan.attempt), subject });
        }
        return;
      } catch (error) {
        ctx.log(`[research] auto retry failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (event.subject.matrix !== undefined) {
      const done = this.matrices.onTerminal(event, ctx);
      if (done?.stage !== undefined) this.matrices.advance(ctx);
    }
    if (plan?.mode === 'ask') {
      // 只有交代单明确写了 retryInfra: 'ask'（或不许自动续跑）时才会走到这里
      const resumeChoice = plan.action['type'] === 'retry-or-resume';
      const used = typeof event.payload['durationMs'] === 'number' ? `，上次已经跑了约 ${Math.round(Number(event.payload['durationMs']) / 60_000)} 分钟` : '';
      ctx.requestApproval({
        kind: 'ops',
        risk: 'spend',
        title: this.#approvalTitle(plan, String(event.payload['name'] ?? plan.jobId)),
        what: resumeChoice
          ? `作业「${name}」因为机器或集群的问题失败了，从上次保存的进度接着跑，或者从头重跑（第 ${plan.attempt + 1} 次）`
          : `作业「${name}」因为机器或集群的问题失败了，原样再跑一次（第 ${plan.attempt + 1} 次）`,
        why: '这项工作的交代单要求失败后先问你再重跑',
        cost: `会再占用一次同样的计算资源${used}`,
        ifDenied: '不再重跑，这个作业就停在失败状态',
        action: plan.action,
        evidence: [
          String(event.payload['evidence'] ?? ''),
          `exec ${event.origin}`,
          typeof event.payload['durationMs'] === 'number' ? `已消耗 ${Math.round(Number(event.payload['durationMs']) / 60_000)} 分钟` : '',
        ].filter((x) => x.length > 0),
        requestedBy: 'rule:research.retry',
        owner: event.owner,
        user: event.user,
        ...(plan.brief === undefined ? {} : { duty: plan.brief }),
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 通知内容（飞书等渠道）：中文状态、字段、证据、指标对照目标、下一步、日志末尾

  formatNotice(event: AoEvent, ctx: PackContext): NoticeContent | undefined {
    if (event.type !== EventTypes.jobTerminal) return formatOtherNotice(event);
    const brief = event.subject.brief === undefined ? undefined : ctx.store.duty(event.subject.brief);
    const fields = (brief?.fields ?? {}) as ResearchBriefFields;
    return formatJobNotice(event, { targets: fields.targets ?? [], next: this.#nextStep(event, ctx, fields) });
  }

  noticeTier(event: AoEvent): NoticeTier | undefined {
    return noticeTier(event);
  }

  report(input: ReportInput, ctx: PackContext): Promise<NoticeContent | undefined> {
    return researchReport(input, ctx);
  }

  /** 失败后会发生什么（只读，不触发任何动作）。 */
  #nextStep(event: AoEvent, ctx: PackContext, fields: ResearchBriefFields): NextStep {
    const p = event.payload;
    if (p['state'] !== 'failed' && p['state'] !== 'lost') return undefined;
    const failure = p['failure'] as FailureClass | undefined;
    if (failure === undefined || !autoRetryAllowed(failure)) return undefined;
    const attempt = Number(p['attempt'] ?? 1);
    const max = fields.maxRetriesPerCell ?? DEFAULT_MAX_RETRIES;
    if (attempt > max) return { mode: 'limit', max };
    if (fields.retryInfra === 'auto') return { mode: 'auto', via: '交代单', attempt, max };
    if (this.autonomy.autoRetry()) return { mode: 'auto', via: '自主模式', attempt, max };
    void ctx;
    if (fields.retryInfra === 'ask') return { mode: 'ask' };
    return { mode: 'auto', via: '默认规则', attempt, max };
  }

  /** infra 失败的重跑策略（D20）：返回 auto / ask，或不处理。 */
  #retryPlan(event: AoEvent, ctx: PackContext): RetryPlan | undefined {
    const p = event.payload;
    if (p['state'] !== 'failed' && p['state'] !== 'lost') return undefined;
    const failure = p['failure'] as FailureClass | undefined;
    if (failure === undefined || !autoRetryAllowed(failure)) return undefined;
    const jobId = event.subject.job;
    if (jobId === undefined) return undefined;
    const brief = event.subject.brief === undefined ? undefined : ctx.store.duty(event.subject.brief);
    const fields = (brief?.fields ?? {}) as ResearchBriefFields;
    const attempt = Number(p['attempt'] ?? 1);
    const max = fields.maxRetriesPerCell ?? DEFAULT_MAX_RETRIES;
    if (attempt > max) {
      ctx.log(`[research] ${jobId} infra failure but retry limit ${max} reached`);
      return undefined;
    }
    const action = { type: 'retry', exec: event.origin, jobId };
    // 基础设施失败默认自动原样重跑（受每格次数上限约束），不再问你；交代单明确写了 retryInfra: 'ask' 时才先问
    if (brief !== undefined && fields.retryInfra === 'auto') return { mode: 'auto', action, jobId, attempt, brief: brief.id, failure, via: { id: `brief:${brief.id}`, label: '交代单' } };
    if (this.autonomy.autoRetry()) return { mode: 'auto', action, jobId, attempt, brief: brief?.id, failure, via: { id: 'autonomy', label: '自主模式' } };
    if (brief !== undefined && fields.retryInfra === 'ask') return { mode: 'ask', action, jobId, attempt, brief: brief.id, failure };
    return { mode: 'auto', action, jobId, attempt, brief: brief?.id, failure, via: DEFAULT_VIA };
  }

  executeAction(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> | undefined {
    switch (action['type']) {
      case 'submit':
        return ctx.call(String(action['exec']), 'exec.submit', action['request']);
      case 'stop':
        return ctx.call(String(action['exec']), 'exec.stop', { id: action['jobId'], approved: true });
      case 'retry':
        return this.#retry(action, ctx);
      case 'retryCells':
        return this.#retryCells(action, ctx);
      case 'resume':
        return this.#resume(action, ctx);
      case 'retry-or-resume': {
        // 审批带选项：choice 由 answerApproval 从 decision `approved:<choice>` 填入；没有选择时按原样重跑（D20 的默认语义）
        const choice = action['choice'] ?? 'restart';
        if (choice === 'resume') return this.#resume(action, ctx);
        if (choice === 'restart') return this.#retry(action, ctx);
        return Promise.reject(new Error(`unknown choice ${String(choice)}; expected resume or restart`));
      }
      case 'autonomy.rearm':
        return Promise.resolve(this.autonomy.rearm(String(action['hash'])));
      default:
        return undefined;
    }
  }

  async #retry(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> {
    const exec = String(action['exec']);
    const detail = await ctx.call<JobDetail>(exec, 'exec.job', { id: action['jobId'] });
    const j = detail.job;
    const request: Record<string, unknown> = {
      name: j.name,
      category: j.category,
      spec: j.spec,
      owner: j.owner,
      user: j.user,
      attempt: j.attempt + 1,
    };
    if (j.brief !== undefined) request['brief'] = j.brief;
    if (j.matrix !== undefined) request['matrix'] = j.matrix;
    const job = await ctx.call<{ id: string }>(exec, 'exec.submit', request);
    ctx.store.indexJob(job.id, exec);
    if (j.matrix !== undefined) {
      this.matrices.rebindCell(j.matrix.id, j.matrix.cell, job.id);
      this.matrices.markResumed(j.matrix.id, j.matrix.cell, undefined);
    }
    return job;
  }

  // -------------------------------------------------------------------------
  // external 矩阵（§9.2）、单格补跑（D25）、从 checkpoint 续跑（D26）

  async #createExternal(p: unknown, caller: CallerInfo, ctx: PackContext): Promise<unknown> {
    const q = p as { name: string; exec?: string; spec: Partial<RunSpec> & { cwd: string }; concurrency?: number; brief?: string; queued?: boolean };
    if (q.spec !== undefined && q.spec.cwd === undefined && ctx.defaultCwd !== undefined) q.spec = { ...q.spec, cwd: ctx.defaultCwd(q.exec ?? ctx.defaultExec, caller.cwd) };
    if (q.spec === undefined || typeof q.spec.cwd !== 'string') throw new Error('matrix needs spec with an absolute cwd');
    const m = this.matrices.createExternal({
      name: q.name,
      exec: q.exec ?? ctx.defaultExec,
      owner: caller.owner,
      user: caller.user,
      brief: q.brief,
      category: 'formal',
      base: { command: [], launcher: 'local', ...q.spec } as RunSpec,
      concurrency: q.concurrency ?? 1,
    });
    if (q.queued === true) this.matrices.setStatus(m.id, 'paused', 'queued');
    // 立即提交，把 gate 的拒绝原因直接返回给调用方（矩阵保持 paused 并记下原因）
    else await this.matrices.submitExternal(ctx, m, true);
    return { ...this.matrices.matrix(m.id), counts: this.matrices.counts(m.id) };
  }

  async #capabilities(ctx: PackContext, exec: string, cwd: string): Promise<{ retryCell?: boolean; resume?: boolean } | undefined> {
    try {
      return await ctx.call<{ retryCell?: boolean; resume?: boolean }>(exec, 'exec.capabilities', { cwd });
    } catch {
      return undefined;
    }
  }

  /** 把通用的重跑计划换成项目能力对应的动作：external 矩阵 → retryCells；支持续跑 → resume / retry-or-resume。 */
  async #refinePlan(plan: RetryPlan | undefined, event: AoEvent, ctx: PackContext): Promise<RetryPlan | undefined> {
    if (plan === undefined) return undefined;
    // 只凭授权的计划在没有授权机制的上下文里（例如测试替身）不做任何事
    if (plan.mode === 'grant' && ctx.useGrant === undefined) return undefined;
    const exec = event.origin;
    const ext = this.matrices.externalByJob(plan.jobId);
    if (ext !== undefined) {
      const caps = await this.#capabilities(ctx, exec, ext.base.cwd);
      if (caps?.retryCell !== true) {
        // 项目没有声明 retryCell：只报告（design.md §8.2）
        ctx.notify({
          severity: 'warn',
          title: `external 矩阵 ${ext.name} 有 infra 失败`,
          body: `项目没有声明 retryCell 能力（tools/matrix.py 不支持 --retry-failed），不自动补跑，请手动处理。\n${String(event.payload['evidence'] ?? '')}`,
          dedupeKey: `research:retrycell-missing:${plan.jobId}`,
          owner: event.owner,
        });
        return undefined;
      }
      return { ...plan, action: { type: 'retryCells', exec, cwd: ext.base.cwd, matrix: ext.name, matrixId: ext.id, jobId: plan.jobId } };
    }
    const duty = plan.brief === undefined ? undefined : ctx.store.duty(plan.brief);
    let resume = (duty?.fields as ResearchBriefFields | undefined)?.resume === true;
    if (!resume) {
      try {
        const detail = await ctx.call<JobDetail>(exec, 'exec.job', { id: plan.jobId });
        const cwd = detail.job.spec.cwd;
        if (typeof cwd === 'string') resume = (await this.#capabilities(ctx, exec, cwd))?.resume === true;
      } catch {
        resume = false;
      }
    }
    if (!resume) return plan;
    // 续跑默认自动（在次数上限内）；交代单明确要求先问（retryInfra: 'ask' 或 allowAutoResume: false）时，审批里并列“续跑”与“从头原样重跑”
    const overrides = this.autonomy.autoRetry() ? { allowAutoResume: true } : undefined;
    if (resumePolicy(duty, overrides) === 'auto') {
      const via = overrides !== undefined ? { id: 'autonomy', label: '自主模式' } : duty !== undefined && (duty.fields as ResearchBriefFields).allowAutoResume === true ? { id: `brief:${duty.id}`, label: '交代单' } : DEFAULT_VIA;
      return { ...plan, mode: 'auto', action: { type: 'resume', exec, jobId: plan.jobId }, via };
    }
    const { via: _via, ...rest } = plan;
    return { ...rest, mode: plan.mode === 'grant' ? 'grant' : 'ask', action: { type: 'retry-or-resume', exec, jobId: plan.jobId, choices: RESUME_CHOICES.map((c) => ({ ...c })) } };
  }

  #approvalTitle(plan: RetryPlan, name: string): string {
    switch (plan.action['type']) {
      case 'retryCells':
        return `补跑 external 矩阵 ${String(plan.action['matrix'])} 未完成的格子（第 ${plan.attempt + 1} 次）`;
      case 'retry-or-resume':
        return `从 checkpoint 续跑或从头原样重跑 ${name}（第 ${plan.attempt + 1} 次）`;
      default:
        return `原样重跑 ${name}（第 ${plan.attempt + 1} 次）`;
    }
  }

  /** external 矩阵的单格补跑：由 exec 运行 `tools/matrix.py <名称> --retry-failed`，矩阵改跟新作业。 */
  async #retryCells(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> {
    const exec = String(action['exec']);
    const request: Record<string, unknown> = { cwd: action['cwd'], matrix: action['matrix'] };
    if (typeof action['jobs'] === 'number') request['jobs'] = action['jobs'];
    if (typeof action['jobId'] === 'string') {
      const j = (await ctx.call<JobDetail>(exec, 'exec.job', { id: action['jobId'] })).job;
      Object.assign(request, { spec: j.spec, name: j.name, owner: j.owner, user: j.user, attempt: j.attempt + 1 });
      if (j.brief !== undefined) request['brief'] = j.brief;
      if (j.matrix !== undefined) request['link'] = j.matrix;
    } else {
      request['owner'] = 'system';
    }
    if (request['link'] === undefined && typeof action['matrixId'] === 'string') request['link'] = { id: action['matrixId'], cell: '*' };
    const job = await ctx.call<{ id: string }>(exec, 'exec.retryCells', request);
    ctx.store.indexJob(job.id, exec);
    if (typeof action['matrixId'] === 'string') this.matrices.setExtJob(action['matrixId'], job.id);
    return job;
  }

  /** 从 checkpoint 续跑（D26）：同一 spec，加 AO_RESUME=1 与 AO_RESUME_FROM_RUN=<上次运行目录>，attempt + 1。 */
  async #resume(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> {
    const exec = String(action['exec']);
    const j = (await ctx.call<JobDetail>(exec, 'exec.job', { id: action['jobId'] })).job;
    const env: Record<string, string> = { ...(j.spec.env ?? {}), AO_RESUME: '1' };
    if (j.runDir !== undefined) env['AO_RESUME_FROM_RUN'] = j.runDir;
    const resumedFrom: { jobId: string; runDir?: string } = { jobId: j.id };
    if (j.runDir !== undefined) resumedFrom.runDir = j.runDir;
    const request: Record<string, unknown> = {
      name: j.name,
      category: j.category,
      spec: { ...j.spec, env, resumedFrom },
      owner: j.owner,
      user: j.user,
      attempt: j.attempt + 1,
    };
    if (j.brief !== undefined) request['brief'] = j.brief;
    if (j.matrix !== undefined) request['matrix'] = j.matrix;
    const job = await ctx.call<{ id: string }>(exec, 'exec.submit', request);
    ctx.store.indexJob(job.id, exec);
    if (j.matrix !== undefined) {
      this.matrices.rebindCell(j.matrix.id, j.matrix.cell, job.id);
      this.matrices.markResumed(j.matrix.id, j.matrix.cell, j.id);
    }
    return job;
  }

  // -------------------------------------------------------------------------
  // 常设授权、审批超时、值守（W2）

  /** 审批动作 → 授权类别。 */
  grantFor(action: Record<string, unknown>): GrantMapping | undefined {
    const jobId = typeof action['jobId'] === 'string' ? action['jobId'] : undefined;
    const matrixOf = (): string | undefined => (typeof action['matrixId'] === 'string' ? action['matrixId'] : jobId === undefined ? undefined : this.matrices.matrixOfJob(jobId)?.id);
    const withMatrix = (m: GrantMapping): GrantMapping => {
      const matrix = matrixOf();
      return matrix === undefined ? m : { ...m, matrix };
    };
    switch (action['type']) {
      case 'submit': {
        const req = (action['request'] ?? {}) as { category?: string; matrix?: { id?: string } };
        const category = req.category ?? 'formal';
        const m: GrantMapping = { action: `submit.${category}`, facts: { category } };
        return typeof req.matrix?.id === 'string' ? { ...m, matrix: req.matrix.id } : m;
      }
      case 'stop':
        return withMatrix({ action: 'stop' });
      case 'retry':
      case 'retryCells':
        return withMatrix({ action: 'retry.infra' });
      case 'resume':
        return withMatrix({ action: 'resume.checkpoint' });
      case 'retry-or-resume':
        return withMatrix({ action: ['resume.checkpoint', 'retry.infra'], choiceFor: { 'resume.checkpoint': 'resume', 'retry.infra': 'restart' } });
      default:
        return undefined;
    }
  }

  /** 审批（pause 策略）超时：暂停相关的矩阵（不再补位新格子），审批继续等待。 */
  onApprovalTimeout(a: Approval): string[] | undefined {
    const m = this.#matrixOfAction(a.action);
    if (m === undefined || m.status !== 'active') return undefined;
    this.matrices.setStatus(m.id, 'paused', `审批 ${a.id} 超时，等你决定`);
    return [`矩阵「${m.name}」已暂停（不再提交新格子）`];
  }

  /** 审批被回答：恢复因它超时而暂停的矩阵。 */
  onApprovalAnswered(a: Approval): void {
    for (const m of this.matrices.matrices('paused')) {
      if (m.pausedReason?.includes(a.id) === true) this.matrices.setStatus(m.id, 'active');
    }
  }

  #matrixOfAction(action: Record<string, unknown>): ReturnType<MatrixScheduler['matrix']> {
    const req = action['request'] as { matrix?: { id?: string } } | undefined;
    const id = typeof action['matrixId'] === 'string' ? action['matrixId'] : req?.matrix?.id;
    if (typeof id === 'string') return this.matrices.matrix(id);
    return typeof action['jobId'] === 'string' ? this.matrices.matrixOfJob(action['jobId']) : undefined;
  }

  /** 值守页：任务名下未结束的矩阵（格子的作业由矩阵代表，内核不再单列）。 */
  async watchItems(owner: string, ctx: PackContext): Promise<{ items: WatchItem[]; jobs: string[] }> {
    const items: WatchItem[] = [];
    const jobs: string[] = [];
    for (const m of this.matrices.matrices().filter((x) => x.owner === owner && x.status !== 'done')) {
      const c = this.matrices.counts(m.id);
      for (const cell of this.matrices.cells(m.id)) if (cell.jobId !== undefined) jobs.push(cell.jobId);
      if (m.extJob !== undefined) jobs.push(m.extJob);
      const queued = m.status === 'paused' && m.pausedReason === 'queued';
      const item: WatchItem = {
        id: m.id,
        kind: 'matrix',
        title: `矩阵「${m.name}」`,
        state: m.status === 'paused' ? (queued ? 'queued' : 'paused') : 'running',
        next: queued ? '排队中，等自主模式或手动启动' : m.status === 'paused' ? `已暂停：${m.pausedReason ?? '手动暂停'}` : `${c.running} 格运行中，${c.pending} 格排队`,
        progress: { done: c.completed + c.failed + c.lost + c.killed, total: c.total },
        ref: { type: 'matrix', id: m.id },
      };
      const trouble = this.#troubleText(owner, m.id, m.brief, ctx);
      if (trouble !== undefined) item.onTrouble = trouble;
      items.push(item);
    }
    return { items, jobs };
  }

  #troubleText(owner: string, matrix: string, brief: string | undefined, ctx: PackContext): string | undefined {
    const grants = (ctx.activeGrants?.(owner) ?? []).filter(
      (g) => (g.action === 'retry.infra' || g.action === 'resume.checkpoint') && (!('matrix' in g.scope) || g.scope.matrix === matrix),
    );
    if (grants.length > 0) return grants.map((g) => grantSummary(g)).join('；');
    const duty = brief === undefined ? undefined : ctx.store.duty(brief);
    const f = (duty?.fields ?? {}) as ResearchBriefFields;
    if (f.retryInfra === 'ask') return '基础设施失败：先问你';
    return f.retryInfra === 'auto' ? '基础设施失败：按交代单自动重跑' : '基础设施失败：自动重跑或续跑（有次数上限）';
  }

  validateDuty(duty: { fields: Record<string, unknown> }): string[] {
    const f = duty.fields as ResearchBriefFields;
    const errors: string[] = [];
    if (f.retryInfra !== undefined && f.retryInfra !== 'ask' && f.retryInfra !== 'auto') errors.push('retryInfra must be ask or auto');
    if (f.allowAutoResume !== undefined && typeof f.allowAutoResume !== 'boolean') errors.push('allowAutoResume must be a boolean');
    if (f.resume !== undefined && typeof f.resume !== 'boolean') errors.push('resume must be a boolean');
    if (f.maxRetriesPerCell !== undefined && (!Number.isInteger(f.maxRetriesPerCell) || f.maxRetriesPerCell < 0 || f.maxRetriesPerCell > 10)) {
      errors.push('maxRetriesPerCell must be an integer in [0, 10]');
    }
    for (const t of f.targets ?? []) {
      if (typeof t.metric !== 'string' || !Number.isFinite(t.value) || !Number.isFinite(t.tolerance)) errors.push('targets need metric, value, tolerance');
    }
    return errors;
  }
}

/** 动作对应的授权类别（时间线用）。 */
function grantCategory(action: Record<string, unknown>): string {
  const t = action['type'];
  if (t === 'resume' || (t === 'retry-or-resume' && action['choice'] === 'resume')) return 'resume.checkpoint';
  return 'retry.infra';
}

/** 自动处理的说明（接在“依据授权 g_3 自动”之后）。 */
function autoText(action: Record<string, unknown>, name: string, attempt: number): string {
  const n = `（第 ${attempt + 1} 次）`;
  switch (action['type']) {
    case 'retryCells':
      return `补跑 external 矩阵 ${String(action['matrix'])} 未完成的格子${n}`;
    case 'resume':
      return `从 checkpoint 续跑「${name}」${n}`;
    case 'retry-or-resume':
      if (action['choice'] === 'resume') return `从 checkpoint 续跑「${name}」${n}`;
      return `原样重跑「${name}」${n}`;
    default:
      return `原样重跑「${name}」${n}`;
  }
}
