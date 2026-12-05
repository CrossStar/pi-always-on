// 科研包在 hub 上的钩子（design.md §8.2、§13.1）：准入、infra 失败重跑策略、审批后动作。

import { EventTypes, type AoEvent } from '../../kernel/domain/event.ts';
import type { AdmissionDecision, AdmissionRequest, HubPack, PackContext } from '../../kernel/hub/interfaces.ts';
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
    const p = event.payload;
    if (p['state'] !== 'failed' && p['state'] !== 'lost') return;
    const failure = p['failure'] as FailureClass | undefined;
    if (failure === undefined || !autoRetryAllowed(failure)) return;
    const jobId = event.subject.job;
    if (jobId === undefined) return;
    const brief = event.subject.brief === undefined ? undefined : ctx.store.duty(event.subject.brief);
    if (brief === undefined) return; // 没有交代单的作业不做自动处理，只通知
    const fields = brief.fields as ResearchBriefFields;
    const attempt = Number(p['attempt'] ?? 1);
    const max = fields.maxRetriesPerCell ?? DEFAULT_MAX_RETRIES;
    if (attempt > max) {
      ctx.log(`[research] ${jobId} infra failure but retry limit ${max} reached`);
      return;
    }
    const action = { type: 'retry', exec: event.origin, jobId };
    if (fields.retryInfra === 'auto') {
      ctx.log(`[research] auto retry ${jobId} (attempt ${attempt + 1})`);
      await this.#retry(action, ctx);
      return;
    }
    ctx.requestApproval({
      kind: 'ops',
      risk: 'spend',
      title: `原样重跑 ${String(p['name'] ?? jobId)}（第 ${attempt + 1} 次）`,
      action,
      evidence: [String(p['evidence'] ?? ''), `exec ${event.origin}`].filter((x) => x.length > 0),
      requestedBy: 'rule:research.retry',
      owner: event.owner,
      user: event.user,
      duty: brief.id,
    });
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
    return ctx.call(exec, 'exec.submit', request);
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
