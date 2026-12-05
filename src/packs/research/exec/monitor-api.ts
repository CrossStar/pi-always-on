// exec 监控扩展点（design.md §10）：每个 tick 在对账之后调用，用于指标阈值、停滞、时限预警、资源检查。
// 具体规则在 monitor.ts 中实现；这里只定义接口，避免 service 与规则模块互相依赖。

import type { Severity } from '../../../kernel/domain/event.ts';
import type { Slurm } from './slurm.ts';
import type { ExecStore, StoredJob } from './store.ts';

export type { WatchRule } from '../domain/watch.ts';

export interface MonitorContext {
  store: ExecStore;
  slurm: Slurm;
  now: number;
  activeJobs: StoredJob[];
  /** 发出事件（自动带上作业的 owner、brief、matrix），dedupeKey 需在作业内唯一。 */
  emit(job: StoredJob | undefined, type: string, severity: Severity, dedupeKey: string, payload: Record<string, unknown>): void;
}

export interface ExecMonitor {
  onTick(ctx: MonitorContext): Promise<void>;
}
