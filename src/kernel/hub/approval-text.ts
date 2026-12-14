// 审批的白话说明（docs/approvals.md）：飞书卡片与 pi 的 /ao approvals 都只显示四行——要做什么、为什么要你批、代价、不批会怎样。
// 命令、证据留在审批记录里（pi 里可看），不上卡片。这里都是纯函数。

import type { Approval } from './store.ts';

export type ApprovalText = Pick<Approval, 'what' | 'why' | 'cost' | 'ifDenied'>;

/** pi 发起审批（ao_request_approval）时各字段的长度上限。 */
export const APPROVAL_TITLE_MAX = 30;
export const APPROVAL_FIELD_MAX = 200;

const RISK_WHY: Record<string, string> = {
  spend: '会占用计算资源或花钱',
  irreversible: '做了以后撤不回来',
  external: '会把东西发到外面',
  reversible: '会改变之后的做法',
  notify: '会通知别人',
  read: '需要你知道这件事',
};

/** 卡片上的四行（代价没有时省略）。旧审批没有白话说明时，用标题和风险等级补一句。 */
export function approvalLines(a: Pick<Approval, 'title' | 'risk' | 'kind'> & ApprovalText): string[] {
  const what = a.what ?? a.title;
  const why = a.why ?? (a.kind === 'research' ? '这是研究上的决定，要你拿主意' : (RISK_WHY[a.risk] ?? '这件事比较重要'));
  const ifDenied = a.ifDenied ?? '不会执行，事情停在这里';
  return [`要做什么：${what}`, `为什么要你批：${why}`, ...(a.cost === undefined ? [] : [`代价：${a.cost}`]), `不批会怎样：${ifDenied}`];
}

/**
 * 作业的资源说明（只用于显示，从不当作门槛）：从 sbatch 选项或命令里找 --gres=gpu[:型号]:N 与 --time=D-HH:MM:SS | HH:MM:SS | MM。
 * 例如“2 张 GPU，最长约 12 小时”；什么都找不到时 undefined。
 */
export function jobCostText(request: Record<string, unknown> | undefined): string | undefined {
  if (request === undefined) return undefined;
  const spec = (request['spec'] ?? {}) as { command?: unknown; sbatch?: { gres?: unknown; time?: unknown; extra?: unknown }; launcherArgs?: Record<string, unknown> };
  const parts: string[] = [];
  const cmd = Array.isArray(spec.command) ? spec.command.map(String).join(' ') : typeof spec.command === 'string' ? spec.command : '';
  const extra = Array.isArray(spec.sbatch?.extra) ? spec.sbatch.extra.map(String).join(' ') : '';
  const args = Object.entries(spec.launcherArgs ?? {})
    .map(([k, v]) => `--${k}=${String(v)}`)
    .join(' ');
  const text = `${cmd} ${extra} ${args}`;
  const gres = typeof spec.sbatch?.gres === 'string' ? spec.sbatch.gres : /--gres[=\s]+(\S+)/.exec(text)?.[1];
  const gpus = gpuCount(gres) ?? gpuCount(/--gpus(?:-per-node)?[=\s]+(\S+)/.exec(text)?.[1], true);
  if (gpus !== undefined) parts.push(`${gpus} 张 GPU`);
  const time = typeof spec.sbatch?.time === 'string' ? spec.sbatch.time : (/--time[=\s]+(\S+)/.exec(text)?.[1] ?? /(?:^|\s)-t\s+(\S+)/.exec(text)?.[1]);
  const hours = slurmHours(time);
  if (hours !== undefined) parts.push(`最长约 ${hours < 1 ? `${Math.max(1, Math.round(hours * 60))} 分钟` : `${Math.round(hours * 10) / 10} 小时`}`);
  return parts.length === 0 ? undefined : parts.join('，');
}

function gpuCount(gres: string | undefined, plain = false): number | undefined {
  if (gres === undefined) return undefined;
  if (plain) {
    const m = /^(?:[A-Za-z0-9_-]+:)?(\d+)$/.exec(gres.replace(/['"]/g, ''));
    return m === null ? undefined : Number(m[1]);
  }
  const m = /(?:^|,)gpu(?::[A-Za-z0-9_.-]+)?:(\d+)/.exec(gres.replace(/['"]/g, ''));
  if (m !== null) return Number(m[1]);
  return /(?:^|,)gpu(?:$|,)/.test(gres) ? 1 : undefined;
}

/** Slurm 的时间格式 → 小时：MM、MM:SS、HH:MM:SS、D-HH、D-HH:MM、D-HH:MM:SS。 */
export function slurmHours(time: string | undefined): number | undefined {
  if (time === undefined) return undefined;
  const t = time.replace(/['"]/g, '').trim();
  const d = /^(\d+)-(\d+)(?::(\d+))?(?::(\d+))?$/.exec(t);
  if (d !== null) return Number(d[1]) * 24 + Number(d[2]) + Number(d[3] ?? 0) / 60 + Number(d[4] ?? 0) / 3600;
  const h = /^(\d+):(\d+):(\d+)$/.exec(t);
  if (h !== null) return Number(h[1]) + Number(h[2]) / 60 + Number(h[3]) / 3600;
  const ms = /^(\d+):(\d+)$/.exec(t);
  if (ms !== null) return Number(ms[1]) / 60 + Number(ms[2]) / 3600;
  const m = /^(\d+)$/.exec(t);
  if (m !== null) return Number(m[1]) / 60;
  return undefined;
}

/** 批准后的执行情况（卡片上一行）：执行中、已执行、执行失败；没有执行或已拒绝时 undefined。 */
export function outcomeText(a: Pick<Approval, 'status' | 'result' | 'action'>, executing: boolean): string | undefined {
  if (a.status !== 'approved') return undefined;
  if (executing && a.action['type'] !== 'decision') return '正在执行…';
  if (a.result === undefined) return undefined;
  const r = (a.result ?? {}) as Record<string, unknown>;
  const inner = (typeof r['result'] === 'object' && r['result'] !== null ? r['result'] : r) as Record<string, unknown>;
  if (typeof inner['error'] === 'string') return `执行失败：${clip(inner['error'], 80)}`;
  if (inner['deferred'] === true) return '已排队：目标电脑上线后执行';
  const type = a.action['type'];
  if (type === 'decision') return undefined;
  if (type === 'stop') return '已执行：作业已停止';
  if (typeof inner['id'] === 'string' && (type === 'submit' || type === 'retry' || type === 'resume' || type === 'retry-or-resume' || type === 'retryCells')) return `已执行：作业 ${inner['id']} 已提交`;
  return '已执行';
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

/**
 * pi 发起审批（ao_request_approval）的检查：标题、要做什么、为什么、不批会怎样必须有；标题 ≤ 30 字，其他每项 ≤ 200 字。
 * 不合格时返回给 pi 的说明（英文，模型读），否则 undefined。
 */
export function approvalTextProblem(p: { title?: unknown; what?: unknown; why?: unknown; ifDenied?: unknown; cost?: unknown }): string | undefined {
  const missing = (['title', 'what', 'why', 'ifDenied'] as const).filter((k) => typeof p[k] !== 'string' || (p[k] as string).trim().length === 0);
  const rewrite = 'Rewrite it in short, plain Chinese for the user: say what will be done, why it needs their approval and what happens if they say no — no commands, paths, flags or formulas.';
  if (missing.length > 0) return `missing ${missing.join(', ')}. ${rewrite}`;
  if (p.cost !== undefined && typeof p.cost !== 'string') return `cost must be text. ${rewrite}`;
  if (String(p.title).trim().length > APPROVAL_TITLE_MAX) return `title is longer than ${APPROVAL_TITLE_MAX} characters. ${rewrite}`;
  const long = (['what', 'why', 'ifDenied', 'cost'] as const).filter((k) => typeof p[k] === 'string' && (p[k] as string).trim().length > APPROVAL_FIELD_MAX);
  if (long.length > 0) return `${long.join(', ')} longer than ${APPROVAL_FIELD_MAX} characters. ${rewrite}`;
  return undefined;
}
