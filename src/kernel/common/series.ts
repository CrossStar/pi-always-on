// 折线数据的降采样：保留首尾，按等间隔取点；每段里额外保留最大、最小值，尖峰（例如 loss 突增）不会被抹掉。纯函数。

/** 把点列降到最多 max 个点（max ≥ 2）；点数不超过 max 时原样返回副本。 */
export function downsample(points: readonly (readonly [number, number])[], max = 200): [number, number][] {
  const n = points.length;
  if (n <= max) return points.map(([x, y]) => [x, y]);
  if (max < 4) return [[points[0]![0], points[0]![1]], [points[n - 1]![0], points[n - 1]![1]]];
  // 每段取最小、最大两个点（按原顺序），首尾各占一个
  const buckets = Math.floor((max - 2) / 2);
  const out: [number, number][] = [[points[0]![0], points[0]![1]]];
  const span = (n - 2) / buckets;
  for (let b = 0; b < buckets; b++) {
    const from = 1 + Math.floor(b * span);
    const to = Math.min(n - 1, 1 + Math.floor((b + 1) * span));
    if (to <= from) continue;
    let lo = from;
    let hi = from;
    for (let i = from; i < to; i++) {
      if (points[i]![1] < points[lo]![1]) lo = i;
      if (points[i]![1] > points[hi]![1]) hi = i;
    }
    for (const i of lo === hi ? [lo] : lo < hi ? [lo, hi] : [hi, lo]) out.push([points[i]![0], points[i]![1]]);
  }
  out.push([points[n - 1]![0], points[n - 1]![1]]);
  return out;
}

/** 数值保留 4 位有效数字（缩小卡片与事件的体积）。 */
export function roundSig(v: number, digits = 4): number {
  if (!Number.isFinite(v) || v === 0) return v;
  return Number(v.toPrecision(digits));
}
