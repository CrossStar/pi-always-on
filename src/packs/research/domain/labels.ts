// 作业状态、类别、判定、失败类别的中文用语（/ao 面板、飞书通知、早报共用，保证同一件事处处同一个说法）。

export const STATE_VIEW: Record<string, { icon: string; label: string; color: string }> = {
  running: { icon: '●', label: '运行中', color: 'accent' },
  admitting: { icon: '◌', label: '提交中', color: 'muted' },
  pending: { icon: '◌', label: '排队中', color: 'muted' },
  completed: { icon: '✓', label: '完成', color: 'success' },
  failed: { icon: '✗', label: '失败', color: 'error' },
  lost: { icon: '?', label: '失联', color: 'error' },
  killed: { icon: '■', label: '已停止', color: 'warning' },
};

export const CATEGORY_LABEL: Record<string, string> = { prep: '准备', check: '检查', smoke: '冒烟', formal: '正式', analysis: '分析', explore: '探索' };

/** 判定的中文说明；consistent（三方一致）不显示。 */
export const VERDICT_LABEL: Record<string, string> = {
  stopped: '手动停止',
  scheduler_only: '仅有调度器记录',
  self_reported_failure: '程序自报失败',
  exit_contradicts_result: '退出码与结果矛盾',
  allocation_gone_without_exit: '分配结束但无退出记录',
  exec_vanished: '执行进程消失',
  launch_failed: '启动失败',
};

export const FAILURE_LABEL: Record<string, string> = { code: '代码错误', resource: '资源不足（OOM/时限）', infra: '节点或集群故障', numeric: '数值异常（NaN/Inf）', unknown: '原因未知' };

/** 失败后的建议（规则版；后台 agent 启用时它会给出更具体的分析）。 */
export const FAILURE_ADVICE: Record<string, string> = {
  infra: '节点或集群出了问题，与代码无关，可以原样重跑。',
  resource: '显存、内存或时限不够：调小 batch / 开梯度累积，或申请更多资源、延长时限后重跑。',
  numeric: '训练数值发散：检查学习率、loss scale 和数据，必要时从较早的 checkpoint 续跑。',
  code: '程序报错退出：先看下方日志里的报错，修复后再跑。',
  unknown: '原因未能自动判断：先看下方日志。',
};

export function stateText(state: string): string {
  const v = STATE_VIEW[state];
  return v === undefined ? state : `${v.icon} ${v.label}`;
}

/** 失败类别或非常规判定的一句话说明；正常情况返回空串。 */
export function jobNote(j: { failure?: string | undefined; verdict?: string | undefined }): string {
  if (j.failure !== undefined) return FAILURE_LABEL[j.failure] ?? j.failure;
  if (j.verdict !== undefined && j.verdict !== 'consistent') return VERDICT_LABEL[j.verdict] ?? j.verdict;
  return '';
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 > 0 ? `${s % 60}s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 > 0 ? `${m % 60}m` : ''}`;
  return `${Math.floor(h / 24)}d${h % 24 > 0 ? `${h % 24}h` : ''}`;
}

export function formatMetric(v: number): string {
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  const a = Math.abs(v);
  return a !== 0 && (a < 1e-3 || a >= 1e5) ? v.toExponential(2) : String(Number(v.toPrecision(4)));
}
