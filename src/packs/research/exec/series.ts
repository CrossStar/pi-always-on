// 训练曲线：作业结束时从运行记录里读出逐步的指标（ao.log.v1 的 events.jsonl 里的 metric 事件、runkit 的 records.jsonl），
// 降采样后放进 research.job.terminal 事件，供通知卡片与早报画折线图。只读，不写。

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { downsample, roundSig } from '../../../kernel/common/series.ts';

export interface MetricSeries {
  name: string;
  /** x 为 step（没有 step 时为 epoch，再没有为序号）。 */
  x: string;
  points: [number, number][];
}

/** 每个文件最多读末尾这么多字节。 */
const MAX_READ = 8 * 1024 * 1024;
/** 最多几条曲线、每条最多几个点（事件体积）。 */
export const MAX_SERIES = 3;
export const MAX_POINTS = 200;

const X_KEYS = ['step', 'global_step', 'iteration', 'iter', 'epoch'];
const SKIP = /^(step|global_step|iteration|iter|epoch|time|timestamp|ts|seq|t|elapsed|wall|lr_step)$|(^|[._])(time|timestamp)$/i;
const PREFER = /loss|reward|return|acc|score|f1|bleu|rouge|ppl|perplexity|auc|kl/i;

function tail(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, MAX_READ);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1); // 去掉被截断的第一行
    return text;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function flat(data: unknown, prefix = '', out: Record<string, number> = {}): Record<string, number> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    const key = prefix === '' ? k : `${prefix}.${k}`;
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    else if (v !== null && typeof v === 'object' && !Array.isArray(v)) flat(v, key, out);
  }
  return out;
}

/** 一行记录 → (x, 各指标)。 */
type Row = { x: number | undefined; xKey: string | undefined; values: Record<string, number> };

function rowsOf(dir: string): Row[] {
  const rows: Row[] = [];
  const take = (values: Record<string, number>, extra?: Record<string, unknown>): void => {
    let x: number | undefined;
    let xKey: string | undefined;
    for (const k of X_KEYS) {
      const v = values[k] ?? (typeof extra?.[k] === 'number' ? (extra[k] as number) : undefined);
      if (v !== undefined && Number.isFinite(v)) {
        x = v;
        xKey = k;
        break;
      }
    }
    const ys: Record<string, number> = {};
    for (const [k, v] of Object.entries(values)) if (!SKIP.test(k)) ys[k] = v;
    if (Object.keys(ys).length > 0) rows.push({ x, xKey, values: ys });
  };
  const events = tail(join(dir, 'events.jsonl'));
  for (const line of events?.split('\n') ?? []) {
    if (!line.includes('"metric"')) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; data?: unknown; step?: unknown };
      if (ev.type === 'metric') take(flat(ev.data), ev as Record<string, unknown>);
    } catch {
      // 不完整的行
    }
  }
  const records = tail(join(dir, 'records.jsonl'));
  for (const line of records?.split('\n') ?? []) {
    if (line.trim().length === 0) continue;
    try {
      take(flat(JSON.parse(line)));
    } catch {
      // 不完整的行
    }
  }
  return rows;
}

/**
 * 读出逐步的指标曲线：最多 MAX_SERIES 条（优先 loss / reward / acc 一类，其次 prefer 里列出的，再按出现次数），
 * 每条至少 3 个点、降到 MAX_POINTS 个点以内。没有逐步记录时返回空数组。
 */
export function readMetricSeries(dirs: readonly string[], prefer: readonly string[] = []): MetricSeries[] {
  const rows = dirs.flatMap((d) => rowsOf(d));
  if (rows.length < 3) return [];
  const byName = new Map<string, { xKey: string | undefined; points: [number, number][] }>();
  const counters = new Map<string, number>();
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.values)) {
      let s = byName.get(k);
      if (s === undefined) byName.set(k, (s = { xKey: r.xKey, points: [] }));
      const n = (counters.get(k) ?? 0) + 1;
      counters.set(k, n);
      s.points.push([r.x ?? n, v]);
    }
  }
  const want = new Set(prefer);
  const names = [...byName.keys()]
    .filter((k) => byName.get(k)!.points.length >= 3)
    .sort((a, b) => Number(want.has(b)) - Number(want.has(a)) || Number(PREFER.test(b)) - Number(PREFER.test(a)) || byName.get(b)!.points.length - byName.get(a)!.points.length || a.localeCompare(b));
  return names.slice(0, MAX_SERIES).map((name) => {
    const s = byName.get(name)!;
    return { name, x: s.xKey ?? 'index', points: downsample(s.points, MAX_POINTS).map(([x, y]) => [roundSig(x, 8), roundSig(y)] as [number, number]) };
  });
}
