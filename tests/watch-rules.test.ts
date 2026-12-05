import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MetricHistory,
  evaluateRules,
  expandWatch,
  flattenMetrics,
  metricNumber,
  parseDuration,
  presetRules,
  resolveMetricKeys,
  type MetricPoint,
  type WatchRule,
} from '../src/packs/research/domain/watch.ts';

const MIN = 60_000;

/** 每 step 分钟一个点，values(i) 给出第 i 个点的值。 */
function series(n: number, stepMin: number, values: (i: number) => Record<string, number>): MetricPoint[] {
  return Array.from({ length: n }, (_, i) => ({ t: i * stepMin * MIN, version: i + 1, values: values(i) }));
}

const only = (rules: WatchRule[], points: MetricPoint[]) => {
  const f = evaluateRules(rules, points);
  assert.equal(f.length, 1, JSON.stringify(f));
  return f[0]!;
};

test('parseDuration and metric values', () => {
  assert.equal(parseDuration('30m'), 30 * MIN);
  assert.equal(parseDuration('2h'), 120 * MIN);
  assert.equal(parseDuration('1h30m'), 90 * MIN);
  assert.equal(parseDuration('90'), 90_000);
  assert.equal(parseDuration('soon'), undefined);
  assert.ok(Number.isNaN(metricNumber(null)));
  assert.ok(Number.isNaN(metricNumber('NaN')));
  assert.equal(metricNumber('-inf'), Number.NEGATIVE_INFINITY);
  assert.equal(metricNumber('Infinity'), Number.POSITIVE_INFINITY);
  assert.equal(metricNumber('1.5'), 1.5);
  assert.equal(metricNumber('abc'), undefined);
  assert.deepEqual(flattenMetrics({ train: { loss: 1, tag: 'x' }, kl: null }), { 'train.loss': 1, kl: Number.NaN });
});

test('MetricHistory is bounded by age and count', () => {
  const h = new MetricHistory(10 * MIN, 5);
  for (let i = 0; i < 20; i += 1) h.push({ t: i * MIN, version: i, values: { x: i } });
  assert.equal(h.points.length, 5);
  assert.equal(h.points[0]?.t, 15 * MIN);
  const h2 = new MetricHistory(3 * MIN, 100);
  for (let i = 0; i < 10; i += 1) h2.push({ t: i * MIN, version: i, values: { x: i } });
  assert.deepEqual(h2.points.map((p) => p.t / MIN), [6, 7, 8, 9]);
});

test('nonfinite fires on NaN/Inf and clears', () => {
  const rule: WatchRule[] = [{ metric: 'loss', rule: 'nonfinite' }];
  const pts = series(3, 1, (i) => ({ 'train/loss': i === 2 ? Number.NaN : 1 }));
  const f = only(rule, pts);
  assert.equal(f.active, true);
  assert.equal(f.metric, 'train/loss');
  assert.equal(f.version, 3);
  assert.equal(only(rule, series(2, 1, () => ({ loss: 0.5 }))).active, false);
  assert.equal(only(rule, series(1, 1, () => ({ loss: Number.POSITIVE_INFINITY }))).active, true);
});

test('plateau needs a full window and fires when the range is tiny', () => {
  const rule: WatchRule[] = [{ metric: 'reward', rule: 'plateau', window: '1h', minDelta: 0.01 }];
  // 只有 30 分钟历史：不判断
  assert.equal(evaluateRules(rule, series(7, 5, () => ({ reward: 1 }))).length, 0);
  const flat = series(20, 5, (i) => ({ reward: i < 5 ? i * 0.1 : 0.5 + (i % 2) * 0.001 }));
  assert.equal(only(rule, flat).active, true);
  const moving = series(20, 5, (i) => ({ reward: i * 0.05 }));
  assert.equal(only(rule, moving).active, false);
});

test('drop compares the latest value with the window mean', () => {
  const rule: WatchRule[] = [{ metric: 'throughput', rule: 'drop', ratio: 0.5, window: '30m' }];
  const pts = series(10, 5, (i) => ({ 'perf/throughput': i === 9 ? 400 : 1000 }));
  const f = only(rule, pts);
  assert.equal(f.active, true);
  assert.equal(f.baseline, 1000);
  assert.equal(only(rule, series(10, 5, (i) => ({ 'perf/throughput': i === 9 ? 900 : 1000 }))).active, false);
  // 基线点不足
  assert.equal(evaluateRules(rule, series(3, 5, () => ({ throughput: 1 }))).length, 0);
});

test('spike compares |latest| with the rolling mean', () => {
  const rule: WatchRule[] = [{ metric: 'kl', rule: 'spike', ratio: 3, window: '30m' }];
  assert.equal(only(rule, series(8, 5, (i) => ({ kl: i === 7 ? 0.5 : 0.01 }))).active, true);
  assert.equal(only(rule, series(8, 5, (i) => ({ kl: i === 7 ? 0.02 : 0.01 }))).active, false);
});

test('below/above: instantaneous and sustained', () => {
  assert.equal(only([{ metric: 'entropy', rule: 'below', threshold: 0.1 }], series(2, 1, () => ({ 'actor/entropy': 0.05 }))).active, true);
  assert.equal(only([{ metric: 'entropy', rule: 'below', threshold: 0.1 }], series(2, 1, () => ({ 'actor/entropy': 0.5 }))).active, false);
  const sustained: WatchRule[] = [{ metric: 'clip', rule: 'above', threshold: 0.3, window: '30m' }];
  // 窗口内一直高于阈值
  assert.equal(only(sustained, series(10, 5, () => ({ clip: 0.5 }))).active, true);
  // 窗口内有一点低于阈值
  assert.equal(only(sustained, series(10, 5, (i) => ({ clip: i === 7 ? 0.1 : 0.5 }))).active, false);
  // 历史不足一个窗口：不判断
  assert.equal(evaluateRules(sustained, series(3, 5, () => ({ clip: 0.5 }))).length, 0);
  // 最新值已恢复：立即不成立
  assert.equal(only(sustained, series(3, 5, (i) => ({ clip: i === 2 ? 0.1 : 0.5 }))).active, false);
});

test('rl-training preset matches realistic metric keys', () => {
  const rules = presetRules('rl-training');
  const keys = [
    'train/reward_mean',
    'kl',
    'actor/kl_coef',
    'actor/entropy',
    'actor/entropy_coeff',
    'response_length/mean',
    'response_length/max',
    'response_length/clip_ratio',
    'actor/pg_clipfrac',
    'perf/throughput',
    'train/loss',
  ];
  const resolved = (signal: string): string[] => resolveMetricKeys(rules.find((r) => r.signal === signal)!, keys);
  assert.deepEqual(resolved('reward'), ['train/reward_mean']);
  assert.deepEqual(resolved('kl'), ['kl']);
  assert.deepEqual(resolved('entropy'), ['actor/entropy']);
  assert.deepEqual(resolved('response_length'), ['response_length/mean']);
  assert.deepEqual(resolved('response_clip'), ['response_length/clip_ratio']);
  assert.deepEqual(resolved('clip_ratio'), ['actor/pg_clipfrac']);
  assert.deepEqual(resolved('throughput'), ['perf/throughput']);

  // verl / OpenRLHF 风格（适配器把嵌套字段拼成 a.b）
  const verl = ['critic.rewards.mean', 'critic.score.mean', 'actor.ppo_kl', 'actor.entropy_loss', 'perf.tokens_per_sec', 'actor.clip_ratio'];
  const r2 = (signal: string): string[] => resolveMetricKeys(rules.find((r) => r.signal === signal)!, verl);
  assert.deepEqual(r2('reward'), ['critic.rewards.mean']);
  assert.deepEqual(r2('kl'), ['actor.ppo_kl']);
  assert.deepEqual(r2('entropy'), ['actor.entropy_loss']);
  assert.deepEqual(r2('throughput'), ['perf.tokens_per_sec']);
  assert.deepEqual(r2('clip_ratio'), ['actor.clip_ratio']);
  assert.deepEqual(r2('response_length'), []);

  // 预设在真实曲线上：entropy 塌缩与 KL 非有限
  const pts = series(12, 1, (i) => ({ 'actor/entropy': i < 1 ? 1 : 0.01, kl: i === 11 ? Number.NaN : 0.01, 'train/reward_mean': i }));
  const active = evaluateRules(rules, pts).filter((f) => f.active).map((f) => f.key).sort();
  assert.deepEqual(active, ['below:actor/entropy', 'nonfinite:kl']);
});

test('expandWatch merges overrides, disables, and appends', () => {
  assert.throws(() => presetRules('nope'), /unknown watch preset/);
  assert.deepEqual(expandWatch(undefined, [{ metric: 'loss', rule: 'nonfinite' }]), [{ metric: 'loss', rule: 'nonfinite' }]);
  const rules = expandWatch('rl-training', [
    { metric: 'entropy', rule: 'below', threshold: 0.2 },
    { signal: 'kl', rule: 'spike', disabled: true },
    { rule: 'stalled', minutes: 60 },
    { metric: 'loss', rule: 'nonfinite' },
  ]);
  const entropy = rules.find((r) => r.signal === 'entropy' && r.rule === 'below')!;
  assert.equal(entropy.threshold, 0.2);
  assert.equal(entropy.metric, undefined); // 信号名，不是精确键
  assert.ok(entropy.match !== undefined && entropy.match.length > 0);
  assert.equal(rules.some((r) => r.signal === 'kl' && r.rule === 'spike'), false);
  assert.equal(rules.filter((r) => r.rule === 'stalled').length, 1);
  assert.equal(rules.find((r) => r.rule === 'stalled')?.minutes, 60);
  assert.ok(rules.some((r) => r.metric === 'loss' && r.rule === 'nonfinite'));
  // 精确键覆盖：作用到指定的键
  const exact = expandWatch('rl-training', [{ signal: 'entropy', metric: 'actor/entropy_coeff', rule: 'below', threshold: 0.5 }]);
  const e2 = exact.find((r) => r.signal === 'entropy' && r.rule === 'below')!;
  assert.deepEqual(resolveMetricKeys(e2, ['actor/entropy', 'actor/entropy_coeff']), ['actor/entropy_coeff']);
});
