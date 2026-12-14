// 事件循环卡顿监测（daemon）：每 500 毫秒排一次定时器，实际到点比预期晚超过 1 秒就记一行 `[loop] blocked <ms>ms`。
// 同步的子进程、大文件读写之类会卡住整个 hub（例如飞书按钮回调超过 3 秒就失败），这行日志用来找出这种情况。
// 限频：两行之间至少隔 rateMs；期间被压下的次数写在下一行里。

export interface LoopLagOptions {
  /** 超过这个延迟才记（毫秒），默认 1000。 */
  thresholdMs?: number;
  /** 检查间隔（毫秒），默认 500。 */
  intervalMs?: number;
  /** 两行日志之间的最小间隔（毫秒），默认 30 秒。 */
  rateMs?: number;
  now?: () => number;
}

export function startLoopLagMonitor(log: (line: string) => void, opts: LoopLagOptions = {}): () => void {
  const threshold = opts.thresholdMs ?? 1_000;
  const interval = opts.intervalMs ?? 500;
  const rate = opts.rateMs ?? 30_000;
  const now = opts.now ?? Date.now;
  let expected = now() + interval;
  let lastLog = -Infinity;
  let suppressed = 0;
  let worst = 0;
  const timer = setInterval(() => {
    const t = now();
    const lag = t - expected;
    expected = t + interval;
    if (lag <= threshold) return;
    if (t - lastLog < rate) {
      suppressed += 1;
      worst = Math.max(worst, lag);
      return;
    }
    const extra = suppressed > 0 ? ` (+${suppressed} more since last report, worst ${Math.round(worst)}ms)` : '';
    log(`[loop] blocked ${Math.round(lag)}ms${extra}`);
    lastLog = t;
    suppressed = 0;
    worst = 0;
  }, interval);
  timer.unref();
  return () => clearInterval(timer);
}
