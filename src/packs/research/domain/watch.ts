// 运行中监控规则（design.md §10.1）。纯逻辑：规则类型、时长解析、指标历史、规则求值、监控预设。
//
// 指标名称匹配：
// - 规则写了 `metric` 时按精确名匹配；指标键里有层级（适配器把嵌套字段拼成 `a.b`，项目自己也常用 `a/b`）时，
//   以 `.metric` 或 `/metric` 结尾的键也算匹配，例如 metric "entropy" 匹配 `actor/entropy`、`actor.entropy`。
// - 预设规则写的是 `match`（正则源码列表，不区分大小写，按顺序尝试），因为各项目的指标名不同。
//   取第一个有匹配的正则，在它匹配到的键里选最短的一个（避免同时作用到 `entropy_coeff` 之类的派生键）；
//   `exclude` 里的正则命中的键不参与（只作用于 match，不作用于精确的 metric）。
// - 存储里的 NaN/Inf 经 JSON 序列化后变成 null，所以 null 与 "nan"/"inf" 字符串都视为非有限值。

export type WatchRuleKind = 'nonfinite' | 'plateau' | 'drop' | 'spike' | 'below' | 'above' | 'stalled' | 'walltime';

/** 单条监控规则（由 hub 从交代单的 watchPreset / watch 展开后放进 RunSpec.watch）。 */
export interface WatchRule {
  /** 精确指标名（或层级键的最后一段）。 */
  metric?: string;
  /** 候选指标名正则（源码，不区分大小写），按顺序尝试。metric 存在时优先用 metric。 */
  match?: string[];
  /** 排除的指标名正则。 */
  exclude?: string[];
  /** 预设中的信号名（reward、kl、entropy…），用于 watch 覆盖预设中的同一条规则。 */
  signal?: string;
  rule: WatchRuleKind;
  /** 时间窗口，如 "30m"、"2h"、"90s"、"1h30m"；纯数字按秒。 */
  window?: string;
  /** plateau：窗口内最大值与最小值之差小于它视为平台。 */
  minDelta?: number;
  /** drop：最新值 ≤ 窗口均值 × ratio；spike：|最新值| ≥ |窗口均值| × ratio。 */
  ratio?: number;
  /** below/above 的阈值。 */
  threshold?: number;
  /** stalled：多久没有日志/指标更新（分钟）。 */
  minutes?: number;
  /** walltime：安全余量比例（默认 0.1）。 */
  margin?: number;
  /** 覆盖时用来关掉预设中的某条规则。 */
  disabled?: boolean;
}

// ---------------------------------------------------------------------------
// 时长

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** 解析 "30m"、"2h"、"1h30m"、"90s"、"1d"；纯数字按秒。无法解析时返回 undefined。 */
export function parseDuration(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const s = text.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1_000;
  if (!/^(\d+(\.\d+)?(ms|s|m|h|d))+$/.test(s)) return undefined;
  let total = 0;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) total += Number(m[1]) * (UNIT_MS[m[2] ?? 's'] ?? 0);
  return total;
}

// ---------------------------------------------------------------------------
// 指标值与历史

/** 把一个指标值转成数字；非有限值（null、NaN、Inf、"nan"、"inf"）转成 NaN/±Infinity；不是指标的值返回 undefined。 */
export function metricNumber(value: unknown): number | undefined {
  if (value === null) return Number.NaN;
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'nan' || s === '-nan') return Number.NaN;
    if (/^\+?inf(inity)?$/.test(s)) return Number.POSITIVE_INFINITY;
    if (/^-inf(inity)?$/.test(s)) return Number.NEGATIVE_INFINITY;
    if (s.length > 0 && Number.isFinite(Number(s))) return Number(s);
  }
  return undefined;
}

/** 把指标对象展平成 `a.b` 键到数字的映射（数组忽略）。 */
export function flattenMetrics(raw: unknown, prefix = '', out: Record<string, number> = {}): Record<string, number> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = prefix === '' ? k : `${prefix}.${k}`;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      flattenMetrics(v, key, out);
      continue;
    }
    const n = metricNumber(v);
    if (n !== undefined) out[key] = n;
  }
  return out;
}

export interface MetricPoint {
  /** 观测时间（毫秒）。 */
  t: number;
  /** 数据来源的版本号（存储的 updatedAt），用于生成重启后稳定的去重键。 */
  version: number;
  values: Readonly<Record<string, number>>;
}

/** 有界的指标历史（按时间和点数裁剪）。 */
export class MetricHistory {
  readonly #points: MetricPoint[] = [];
  readonly maxAgeMs: number;
  readonly maxPoints: number;

  constructor(maxAgeMs = 4 * 3_600_000, maxPoints = 2_000) {
    this.maxAgeMs = maxAgeMs;
    this.maxPoints = maxPoints;
  }

  push(point: MetricPoint): void {
    this.#points.push(point);
    const cutoff = point.t - this.maxAgeMs;
    let drop = 0;
    while (drop < this.#points.length - 1 && (this.#points[drop]?.t ?? 0) < cutoff) drop += 1;
    drop = Math.max(drop, this.#points.length - this.maxPoints);
    if (drop > 0) this.#points.splice(0, drop);
  }

  get points(): readonly MetricPoint[] {
    return this.#points;
  }

  keys(): string[] {
    const keys = new Set<string>();
    for (const p of this.#points) for (const k of Object.keys(p.values)) keys.add(k);
    return [...keys];
  }
}

// ---------------------------------------------------------------------------
// 指标名匹配

function regex(source: string): RegExp | undefined {
  try {
    return new RegExp(source, 'i');
  } catch {
    return undefined;
  }
}

/** 规则作用到哪些指标键（见文件头说明）。 */
export function resolveMetricKeys(rule: WatchRule, keys: readonly string[]): string[] {
  if (rule.metric !== undefined) {
    const m = rule.metric;
    if (keys.includes(m)) return [m];
    return keys.filter((k) => k.endsWith(`.${m}`) || k.endsWith(`/${m}`)).sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 1);
  }
  const excludes = (rule.exclude ?? []).map(regex).filter((r): r is RegExp => r !== undefined);
  const candidates = keys.filter((k) => !excludes.some((r) => r.test(k)));
  for (const source of rule.match ?? []) {
    const r = regex(source);
    if (r === undefined) continue;
    const hits = candidates.filter((k) => r.test(k)).sort((a, b) => a.length - b.length || a.localeCompare(b));
    if (hits.length > 0) return hits.slice(0, 1);
  }
  return [];
}

// ---------------------------------------------------------------------------
// 求值

export const METRIC_RULES: ReadonlySet<WatchRuleKind> = new Set(['nonfinite', 'plateau', 'drop', 'spike', 'below', 'above']);

export const RULE_DEFAULTS = {
  plateauWindowMs: 2 * 3_600_000,
  plateauMinDelta: 1e-3,
  dropWindowMs: 30 * 60_000,
  dropRatio: 0.5,
  spikeWindowMs: 30 * 60_000,
  spikeRatio: 3,
  /** drop/spike 的基线至少要有几个点。 */
  minBaselinePoints: 3,
} as const;

export interface WatchFinding {
  /** 规则与指标的组合键，例如 "plateau:train.reward_mean"。 */
  key: string;
  rule: WatchRuleKind;
  signal?: string;
  metric: string;
  /** 条件是否成立。 */
  active: boolean;
  value: number;
  baseline?: number;
  threshold?: number;
  windowMs?: number;
  /** 最新点的数据版本（用于去重键）。 */
  version: number;
  msg: string;
}

interface Sample {
  t: number;
  v: number;
  version: number;
}

function seriesOf(points: readonly MetricPoint[], key: string): Sample[] {
  const out: Sample[] = [];
  for (const p of points) {
    const v = p.values[key];
    if (v !== undefined) out.push({ t: p.t, v, version: p.version });
  }
  return out;
}

const fmt = (n: number): string => (Number.isFinite(n) ? (Math.abs(n) >= 1e4 || (Math.abs(n) < 1e-3 && n !== 0) ? n.toExponential(3) : String(Number(n.toPrecision(4)))) : String(n));
const fmtWindow = (ms: number): string => (ms % 3_600_000 === 0 ? `${ms / 3_600_000}h` : ms % 60_000 === 0 ? `${ms / 60_000}m` : `${Math.round(ms / 1000)}s`);
const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** 对一条规则在一个指标序列上求值；数据不足以判断时返回 undefined（不改变已有状态）。 */
function evaluateOne(rule: WatchRule, metric: string, all: readonly Sample[]): WatchFinding | undefined {
  const last = all[all.length - 1];
  if (last === undefined) return undefined;
  const base = { key: `${rule.rule}:${metric}`, rule: rule.rule, metric, value: last.v, version: last.version };
  const withSignal = <T extends object>(f: T): T => (rule.signal === undefined ? f : { ...f, signal: rule.signal });
  if (rule.rule === 'nonfinite') {
    const active = !Number.isFinite(last.v);
    return withSignal({ ...base, active, msg: active ? `${metric} is non-finite (${fmt(last.v)})` : `${metric} is finite again (${fmt(last.v)})` });
  }
  const series = all.filter((s) => Number.isFinite(s.v));
  const latest = series[series.length - 1];
  if (latest === undefined || latest !== last) return undefined; // 最新值非有限时交给 nonfinite 规则
  const first = series[0] as Sample;
  switch (rule.rule) {
    case 'plateau': {
      const windowMs = parseDuration(rule.window) ?? RULE_DEFAULTS.plateauWindowMs;
      const minDelta = rule.minDelta ?? RULE_DEFAULTS.plateauMinDelta;
      if (first.t > latest.t - windowMs) return undefined; // 历史还不够一个窗口
      const inWindow = series.filter((s) => s.t >= latest.t - windowMs).map((s) => s.v);
      if (inWindow.length < 3) return undefined;
      const range = Math.max(...inWindow) - Math.min(...inWindow);
      const active = range < minDelta;
      return withSignal({
        ...base,
        active,
        baseline: range,
        threshold: minDelta,
        windowMs,
        msg: active
          ? `${metric} plateaued: range ${fmt(range)} < ${fmt(minDelta)} over ${fmtWindow(windowMs)} (now ${fmt(latest.v)})`
          : `${metric} is moving again (range ${fmt(range)} over ${fmtWindow(windowMs)})`,
      });
    }
    case 'drop':
    case 'spike': {
      const isDrop = rule.rule === 'drop';
      const windowMs = parseDuration(rule.window) ?? (isDrop ? RULE_DEFAULTS.dropWindowMs : RULE_DEFAULTS.spikeWindowMs);
      const ratio = rule.ratio ?? (isDrop ? RULE_DEFAULTS.dropRatio : RULE_DEFAULTS.spikeRatio);
      const baseline = series.slice(0, -1).filter((s) => s.t >= latest.t - windowMs).map((s) => s.v);
      if (baseline.length < RULE_DEFAULTS.minBaselinePoints) return undefined;
      const m = mean(baseline);
      if (isDrop) {
        if (!(m > 0)) return undefined;
        const active = latest.v <= m * ratio;
        return withSignal({
          ...base,
          active,
          baseline: m,
          threshold: ratio,
          windowMs,
          msg: active
            ? `${metric} dropped to ${fmt(latest.v)} (≤ ${fmt(ratio)} × ${fmtWindow(windowMs)} mean ${fmt(m)})`
            : `${metric} recovered to ${fmt(latest.v)} (${fmtWindow(windowMs)} mean ${fmt(m)})`,
        });
      }
      if (Math.abs(m) < 1e-12) return undefined;
      const active = Math.abs(latest.v) >= Math.abs(m) * ratio;
      return withSignal({
        ...base,
        active,
        baseline: m,
        threshold: ratio,
        windowMs,
        msg: active
          ? `${metric} spiked to ${fmt(latest.v)} (≥ ${fmt(ratio)} × ${fmtWindow(windowMs)} mean ${fmt(m)})`
          : `${metric} back to ${fmt(latest.v)} (${fmtWindow(windowMs)} mean ${fmt(m)})`,
      });
    }
    case 'below':
    case 'above': {
      const threshold = rule.threshold;
      if (threshold === undefined) return undefined;
      const hit = (v: number): boolean => (rule.rule === 'below' ? v < threshold : v > threshold);
      const windowMs = parseDuration(rule.window);
      const word = rule.rule === 'below' ? 'below' : 'above';
      if (windowMs === undefined || windowMs === 0) {
        const active = hit(latest.v);
        return withSignal({
          ...base,
          active,
          threshold,
          msg: active ? `${metric} = ${fmt(latest.v)} is ${word} ${fmt(threshold)}` : `${metric} = ${fmt(latest.v)} is no longer ${word} ${fmt(threshold)}`,
        });
      }
      // 持续条件：窗口内的所有点都满足
      if (!hit(latest.v)) return withSignal({ ...base, active: false, threshold, windowMs, msg: `${metric} = ${fmt(latest.v)} is no longer ${word} ${fmt(threshold)}` });
      if (first.t > latest.t - windowMs) return undefined;
      const active = series.filter((s) => s.t >= latest.t - windowMs).every((s) => hit(s.v));
      return withSignal({
        ...base,
        active,
        threshold,
        windowMs,
        msg: active ? `${metric} has stayed ${word} ${fmt(threshold)} for ${fmtWindow(windowMs)} (now ${fmt(latest.v)})` : `${metric} = ${fmt(latest.v)}`,
      });
    }
    default:
      return undefined;
  }
}

/** 对一组规则求值（只处理指标规则；stalled/walltime 由监控器处理）。 */
export function evaluateRules(rules: readonly WatchRule[], points: readonly MetricPoint[]): WatchFinding[] {
  const keys = new Set<string>();
  for (const p of points) for (const k of Object.keys(p.values)) keys.add(k);
  const keyList = [...keys];
  const out: WatchFinding[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (rule.disabled === true || !METRIC_RULES.has(rule.rule)) continue;
    for (const metric of resolveMetricKeys(rule, keyList)) {
      const finding = evaluateOne(rule, metric, seriesOf(points, metric));
      if (finding === undefined || seen.has(finding.key)) continue;
      seen.add(finding.key);
      out.push(finding);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 预设（§10.1）

/** 各信号的候选指标名（覆盖 verl/OpenRLHF/TRL 等常见命名；按顺序尝试）。 */
export const SIGNAL_PATTERNS: Readonly<Record<string, { match: string[]; exclude?: string[] }>> = {
  reward: { match: ['rewards?[._/]mean$', 'reward(_mean)?$', 'score[._/]mean$'] },
  kl: { match: ['(^|[._/])kl$', '\\bkl\\b', 'ppo_kl', 'kl_div', 'kl_loss', 'kl'], exclude: ['coef', 'coeff', 'beta', 'ctl'] },
  entropy: { match: ['entropy(_mean)?$', 'entropy'], exclude: ['coef', 'coeff'] },
  response_length: { match: ['resp(onse)?_len(gth)?[._/]mean$', 'resp(onse)?_len(gth)?$', 'completion_len(gth)?([._/]mean)?$'] },
  response_clip: { match: ['resp(onse)?_len(gth)?[._/]clip_?(ratio|frac)$', 'completions?[._/]clipped_ratio$'] },
  clip_ratio: { match: ['pg_clip_?(frac|ratio)', 'clip_?(frac|ratio)'], exclude: ['resp', 'len', 'completion', 'grad'] },
  throughput: { match: ['throughput', 'tokens?_per_s(ec)?', 'samples?_per_s(ec)?', 'tok/s'] },
};

const signal = (name: string, rule: Omit<WatchRule, 'signal' | 'match' | 'exclude'>): WatchRule => {
  const p = SIGNAL_PATTERNS[name];
  if (p === undefined) throw new Error(`unknown signal ${name}`);
  const out: WatchRule = { signal: name, match: [...p.match], ...rule };
  if (p.exclude !== undefined) out.exclude = [...p.exclude];
  return out;
};

const PRESETS: Readonly<Record<string, () => WatchRule[]>> = {
  /** GRPO 类 RL 训练（design.md §10.1 表格）。阈值是起点，可用 watch 覆盖。 */
  'rl-training': () => [
    signal('reward', { rule: 'nonfinite' }),
    signal('reward', { rule: 'plateau', window: '2h', minDelta: 1e-3 }),
    signal('kl', { rule: 'nonfinite' }),
    signal('kl', { rule: 'spike', ratio: 5, window: '30m' }),
    signal('entropy', { rule: 'below', threshold: 0.05, window: '10m' }),
    signal('response_length', { rule: 'drop', ratio: 0.3, window: '30m' }),
    signal('response_clip', { rule: 'above', threshold: 0.3, window: '30m' }),
    signal('clip_ratio', { rule: 'above', threshold: 0.3, window: '1h' }),
    signal('throughput', { rule: 'drop', ratio: 0.5, window: '30m' }),
    // 生成阶段挂起由停滞检测（§10.2）覆盖
    { rule: 'stalled', minutes: 30 },
  ],
};

export const PRESET_NAMES: readonly string[] = Object.keys(PRESETS);

/** 预设展开为规则（每次返回新副本）。未知预设抛错。 */
export function presetRules(name: string): WatchRule[] {
  const make = PRESETS[name];
  if (make === undefined) throw new Error(`unknown watch preset "${name}" (known: ${PRESET_NAMES.join(', ')})`);
  return make();
}

const identity = (r: WatchRule): string | undefined => r.signal ?? r.metric;

/**
 * 展开 watchPreset 并用 watch 局部覆盖：覆盖规则与预设规则的 rule 相同、且 signal（或 metric 写成信号名）相同时合并字段，
 * `disabled: true` 删除该条；其余覆盖规则追加。
 */
export function expandWatch(preset?: string, overrides: readonly WatchRule[] = []): WatchRule[] {
  const rules = preset === undefined || preset === '' ? [] : presetRules(preset);
  for (const o of overrides) {
    const id = identity(o);
    const idx = rules.findIndex((r) => r.rule === o.rule && identity(r) === id);
    const base = idx >= 0 ? rules[idx] : undefined;
    if (base === undefined) {
      rules.push({ ...o });
      continue;
    }
    const merged: WatchRule = { ...base, ...o };
    // { metric: "kl" } 指的是信号名而不是精确键：保留预设的候选名
    if (o.signal === undefined && base.signal !== undefined && o.metric === base.signal) delete merged.metric;
    rules[idx] = merged;
  }
  return rules.filter((r) => r.disabled !== true);
}
