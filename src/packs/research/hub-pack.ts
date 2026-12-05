// 科研包在 hub 上的钩子（design.md §8.2、§13.1）：准入、infra 失败重跑策略、审批后动作。

import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import type { AdmissionDecision, AdmissionRequest, CallerInfo, HubPack, PackContext, PackHandler } from '../../kernel/hub/interfaces.ts';
import { MatrixScheduler, type CellDef, type StageDef } from './matrix.ts';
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
}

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
  };
}

export class ResearchHubPack implements HubPack {
  readonly name = 'research';
  readonly matrices = new MatrixScheduler();

  init(ctx: PackContext): void {
    this.matrices.init(ctx);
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
    this.matrices.advance(ctx);
    await this.matrices.tick(ctx, now);
  }

  handlers(ctx: PackContext): Map<string, PackHandler> {
    const h = new Map<string, PackHandler>();
    h.set('research.matrix.create', (p, caller: CallerInfo) => {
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
      return { ...m, counts: this.matrices.counts(m.id) };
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
    if (event.type !== EventTypes.jobTerminal || event.origin === 'hub') return;
    const plan = this.#retryPlan(event, ctx);
    if (plan?.mode === 'auto') {
      // 自动重跑：这一格不结束，直接指向新作业
      ctx.log(`[research] auto retry ${plan.jobId} (attempt ${plan.attempt + 1})`);
      try {
        await this.#retry(plan.action, ctx);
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
        title: `原样重跑 ${String(event.payload['name'] ?? plan.jobId)}（第 ${plan.attempt + 1} 次）`,
        action: plan.action,
        evidence: [String(event.payload['evidence'] ?? ''), `exec ${event.origin}`].filter((x) => x.length > 0),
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
    return { mode: fields.retryInfra === 'auto' ? 'auto' : 'ask', action: { type: 'retry', exec: event.origin, jobId }, jobId, attempt, brief: brief.id };
  }

  executeAction(action: Record<string, unknown>, ctx: PackContext): Promise<unknown> | undefined {
    switch (action['type']) {
      case 'submit':
        return ctx.call(String(action['exec']), 'exec.submit', action['request']);
      case 'stop':
        return ctx.call(String(action['exec']), 'exec.stop', { id: action['jobId'], approved: true });
      case 'retry':
        return this.#retry(action, ctx);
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
    if (j.matrix !== undefined) this.matrices.rebindCell(j.matrix.id, j.matrix.cell, job.id);
    return job;
  }

  validateDuty(duty: { fields: Record<string, unknown> }): string[] {
    const f = duty.fields as ResearchBriefFields;
    const errors: string[] = [];
    if (f.retryInfra !== undefined && f.retryInfra !== 'ask' && f.retryInfra !== 'auto') errors.push('retryInfra must be ask or auto');
    if (f.maxRetriesPerCell !== undefined && (!Number.isInteger(f.maxRetriesPerCell) || f.maxRetriesPerCell < 0 || f.maxRetriesPerCell > 10)) {
      errors.push('maxRetriesPerCell must be an integer in [0, 10]');
    }
    for (const t of f.targets ?? []) {
      if (typeof t.metric !== 'string' || !Number.isFinite(t.value) || !Number.isFinite(t.tolerance)) errors.push('targets need metric, value, tolerance');
    }
    return errors;
  }
}
