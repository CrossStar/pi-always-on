// 运行中监控规则（design.md §10.1）。纯逻辑。规则求值与预设在此模块实现。

/** 单条监控规则（由 hub 从交代单的 watchPreset / watch 展开后放进 RunSpec.watch）。 */
export interface WatchRule {
  metric?: string;
  rule: 'nonfinite' | 'plateau' | 'drop' | 'spike' | 'below' | 'above' | 'stalled' | 'walltime';
  /** 时间窗口，如 "30m"、"2h"。 */
  window?: string;
  minDelta?: number;
  ratio?: number;
  threshold?: number;
  /** stalled：多久没有日志/指标更新；walltime：安全余量比例。 */
  minutes?: number;
  margin?: number;
}

