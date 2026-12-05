// 科研包在 hub 上的钩子（design.md §8.2、§13.1）：准入、infra 失败重跑策略、审批后动作。

import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import type { AdmissionDecision, AdmissionRequest, CallerInfo, HubPack, PackContext, PackHandler } from '../../kernel/hub/interfaces.ts';
import { MatrixScheduler, type CellDef, type StageDef } from './matrix.ts';
import { Autonomy, type AutonomyProfile } from './autonomy.ts';
import { expandWatch, type WatchRule } from './domain/watch.ts';
import { autoRetryAllowed, type FailureClass, type JobCategory, type RunSpec } from './domain/job.ts';
import { inferCategory } from './exec/adapters.ts';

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
export function resumePolicy(brief: { fields: Record<string, unknown> } | undefined, overrides?: { allowAutoResume?: boolean }): 'auto' | 'ask' {
  const allowed = overrides?.allowAutoResume ?? (brief?.fields as ResearchBriefFields | undefined)?.allowAutoResume;
  return allowed === true ? 'auto' : 'ask';
}

/** 续跑/重跑二选一审批的选项（飞书卡片上各一个按钮，decision = approved:<value>）。 */
export const RESUME_CHOICES = [
  { value: 'resume', label: '从 checkpoint 续跑' },
  { value: 'restart', label: '从头原样重跑' },
] as const;

const DEFAULT_MAX_RETRIES = 2;

/** 无人值守（away 或离线）时哪些类别需要审批（design.md §13.1）。 */
function unattendedNeedsApproval(category: JobCategory): boolean {
  return category === 'formal' || category === 'smoke' || category === 'explore';
}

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

type RetryPlan = { mode: 'auto' | 'ask'; action: Record<string, unknown>; jobId: string; attempt: number; brief: string };

export class ResearchHubPack implements HubPack {
  readonly name = 'research';
  readonly matrices = new MatrixScheduler();
  readonly autonomy = new Autonomy(this.matrices);

  init(ctx: PackContext): void {
    this.matrices.init(ctx);
    this.autonomy.init(ctx);
    this.matrices.prepareSpec = (spec, brief) => this.#withWatch(spec, brief, ctx);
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

  admit(req: AdmissionRequest): AdmissionDecision | undefined {
    if (req.method !== 'run.submit') return undefined;
    const spec = req.params['spec'] as RunSpec | undefined;
    const category = (req.params['category'] as JobCategory | undefined) ?? (spec === undefined ? undefined : inferCategory(spec.command));
    if (req.presence === 'present' || category === undefined) return { decision: 'allow' };
    if (!unattendedNeedsApproval(category)) return { decision: 'allow' };
    const name = String(req.params['name'] ?? 'job');
    return {
      decision: 'ask',
      approval: {
        kind: 'ops',
        risk: category === 'formal' || category === 'explore' ? 'spend' : 'reversible',
        title: `无人值守提交 ${name}（${category}）`,
        evidence: [typeof spec?.command === 'string' ? spec.command : (spec?.command ?? []).join(' ')],
        ...(typeof req.params['brief'] === 'string' ? { duty: req.params['brief'] } : {}),
      },
    };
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
    const plan = await this.#refinePlan(this.#retryPlan(event, ctx), event, ctx);
    if (plan?.mode === 'auto') {
      // 自动重跑：这一格不结束，直接指向新作业
      ctx.log(`[research] auto ${String(plan.action['type'])} ${plan.jobId} (attempt ${plan.attempt + 1})`);
      try {
        await this.executeAction(plan.action, ctx);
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
      ctx.requestApproval({
        kind: 'ops',
        risk: 'spend',
        title: this.#approvalTitle(plan, String(event.payload['name'] ?? plan.jobId)),
        action: plan.action,
        evidence: [
          String(event.payload['evidence'] ?? ''),
          `exec ${event.origin}`,
          typeof event.payload['durationMs'] === 'number' ? `已消耗 ${Math.round(Number(event.payload['durationMs']) / 60_000)} 分钟` : '',
        ].filter((x) => x.length > 0),
        requestedBy: 'rule:research.retry',
        owner: event.owner,
        user: event.user,
        duty: plan.brief,
      });
    }
  }

  /** infra 失败的重跑策略（D20）：返回 auto / ask，或不处理。 */
  #retryPlan(event: AoEvent, ctx: PackContext): { mode: 'auto' | 'ask'; action: Record<string, unknown>; jobId: string; attempt: number; brief: string } | undefined {
    const p = event.payload;
    if (p['state'] !== 'failed' && p['state'] !== 'lost') return undefined;
    const failure = p['failure'] as FailureClass | undefined;
    if (failure === undefined || !autoRetryAllowed(failure)) return undefined;
    const jobId = event.subject.job;
    if (jobId === undefined) return undefined;
    const brief = event.subject.brief === undefined ? undefined : ctx.store.duty(event.subject.brief);
    if (brief === undefined) return undefined; // 没有交代单的作业不做自动处理，只通知
    const fields = brief.fields as ResearchBriefFields;
    const attempt = Number(p['attempt'] ?? 1);
    const max = fields.maxRetriesPerCell ?? DEFAULT_MAX_RETRIES;
    if (attempt > max) {
      ctx.log(`[research] ${jobId} infra failure but retry limit ${max} reached`);
      return undefined;
    }
    // 自主窗口内（L1 起）infra 失败自动原样重跑，仍受每格次数上限约束
    const auto = fields.retryInfra === 'auto' || this.autonomy.autoRetry();
    return { mode: auto ? 'auto' : 'ask', action: { type: 'retry', exec: event.origin, jobId }, jobId, attempt, brief: brief.id };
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
    const duty = ctx.store.duty(plan.brief);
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
    // D26：续跑默认审批（即使 retryInfra = auto），审批里并列“续跑”与“从头原样重跑”
    // 自主窗口内（L1 起）允许自动续跑（D28）；否则按交代单（D26，默认审批）
    const overrides = this.autonomy.autoRetry() ? { allowAutoResume: true } : undefined;
    if (resumePolicy(duty, overrides) === 'auto') return { ...plan, mode: 'auto', action: { type: 'resume', exec, jobId: plan.jobId } };
    return { ...plan, mode: 'ask', action: { type: 'retry-or-resume', exec, jobId: plan.jobId, choices: RESUME_CHOICES.map((c) => ({ ...c })) } };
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
