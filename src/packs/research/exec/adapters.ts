// 项目适配器：读取运行记录，转换成统一的指标、进度、自报结果和事件（design.md §6.1、§6.2）。
// 适配器只读不写。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { LineReader } from '../../../runtime/log-sources.ts';
import type { SelfReport } from '../domain/job.ts';

export interface AdapterLogEvent {
  key: string; // 去重键的后缀
  level: 'warn' | 'error';
  phase?: string;
  msg: string;
}

export interface AdapterPoll {
  metrics?: Record<string, number>;
  progress?: { done: number; total?: number; rate?: number; eta?: number };
  phase?: string;
  selfReport?: SelfReport;
  nonfinite?: boolean;
  logEvents: AdapterLogEvent[];
  declaredSources: { name: string; path: string }[];
}

const emptyPoll = (): AdapterPoll => ({ logEvents: [], declaredSources: [] });

function merge(into: AdapterPoll, from: AdapterPoll): void {
  if (from.metrics !== undefined) into.metrics = { ...(into.metrics ?? {}), ...from.metrics };
  if (from.progress !== undefined) into.progress = from.progress;
  if (from.phase !== undefined) into.phase = from.phase;
  if (from.selfReport !== undefined) into.selfReport = from.selfReport;
  if (from.nonfinite === true) into.nonfinite = true;
  into.logEvents.push(...from.logEvents);
  into.declaredSources.push(...from.declaredSources);
}

function numericFields(data: unknown, prefix = '', out: Record<string, number> = {}, nonfinite: { hit: boolean } = { hit: false }): Record<string, number> {
  if (data === null || typeof data !== 'object') return out;
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    const key = prefix === '' ? k : `${prefix}.${k}`;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) nonfinite.hit = true;
      out[key] = v;
    } else if (typeof v === 'string' && /^(nan|-?inf(inity)?)$/i.test(v)) {
      nonfinite.hit = true;
    } else if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      numericFields(v, key, out, nonfinite);
    }
  }
  return out;
}

/** ao.log.v1：读 events.jsonl。 */
export class AoLogAdapter {
  readonly #reader = new LineReader();
  readonly #file: string;

  constructor(dir: string) {
    this.#file = join(dir, 'events.jsonl');
  }

  static detect(dir: string): boolean {
    return existsSync(join(dir, 'events.jsonl'));
  }

  poll(): AdapterPoll {
    const out = emptyPoll();
    for (const line of this.#reader.readLines(this.#file).lines) {
      let ev: { seq?: number; type?: string; phase?: string; level?: string; msg?: string; data?: Record<string, unknown> };
      try {
        ev = JSON.parse(line) as typeof ev;
      } catch {
        continue;
      }
      const data = ev.data ?? {};
      switch (ev.type) {
        case 'progress': {
          const p: AdapterPoll['progress'] = { done: Number(data['done'] ?? 0) };
          if (typeof data['total'] === 'number') p.total = data['total'];
          if (typeof data['rate'] === 'number') p.rate = data['rate'];
          if (typeof data['eta'] === 'number') p.eta = data['eta'];
          out.progress = p;
          break;
        }
        case 'metric': {
          const nf = { hit: false };
          out.metrics = { ...(out.metrics ?? {}), ...numericFields(data, '', {}, nf) };
          if (nf.hit) out.nonfinite = true;
          break;
        }
        case 'phase.start':
          if (ev.phase !== undefined) out.phase = ev.phase;
          break;
        case 'source':
          if (typeof data['name'] === 'string' && typeof data['path'] === 'string') out.declaredSources.push({ name: data['name'], path: data['path'] });
          break;
        case 'result': {
          const status = data['status'] === 'succeeded' ? 'succeeded' : 'failed';
          const report: SelfReport = { status };
          if (typeof data['summary'] === 'string') report.summary = data['summary'];
          out.selfReport = report;
          break;
        }
        case 'log':
          if (ev.level === 'error' || ev.level === 'warn') {
            const e: AdapterLogEvent = { key: `log:${ev.seq ?? line.length}`, level: ev.level, msg: String(ev.msg ?? '').slice(0, 500) };
            if (ev.phase !== undefined) e.phase = ev.phase;
            out.logEvents.push(e);
          }
          break;
        default:
          break;
      }
    }
    return out;
  }
}

/** research-experiment-code 模板的 runkit：run_meta.json + records.jsonl。 */
export class RunkitAdapter {
  readonly #dir: string;
  readonly #records = new LineReader();
  #metaKey = '';

  constructor(dir: string) {
    this.#dir = dir;
  }

  static detect(dir: string): boolean {
    return existsSync(join(dir, 'run_meta.json'));
  }

  poll(): AdapterPoll {
    const out = emptyPoll();
    const metaPath = join(this.#dir, 'run_meta.json');
    try {
      const st = statSync(metaPath);
      // mtime 粒度可能较粗（running → complete 可能在同一个 mtime 内改写），所以连同大小一起比较
      const key = `${st.mtimeMs}:${st.size}`;
      if (key !== this.#metaKey) {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { status?: string; dirty?: boolean; commit?: string; error?: string };
        this.#metaKey = key;
        if (meta.status === 'complete') out.selfReport = { status: 'succeeded' };
        else if (meta.status === 'failed' || meta.status === 'interrupted') {
          out.selfReport = { status: 'failed', summary: meta.error ?? `runkit status ${meta.status}` };
        } else if (typeof meta.status === 'string') {
          // §7.5：退出码为 0 但 runkit 状态不是 complete 也算自报失败
          out.selfReport = { status: 'running', summary: `runkit status ${meta.status}` };
        }
      }
    } catch {
      // 不存在或正在写入
    }
    for (const line of this.#records.readLines(join(this.#dir, 'records.jsonl')).lines) {
      try {
        const nf = { hit: false };
        const fields = numericFields(JSON.parse(line), '', {}, nf);
        out.metrics = { ...(out.metrics ?? {}), ...fields };
        if (nf.hit) out.nonfinite = true;
      } catch {
        // 不完整的行
      }
    }
    return out;
  }
}

/** 一个作业的全部适配器：运行目录本身，加上程序声明或 spec 登记的目录。 */
export class JobAdapters {
  readonly #byDir = new Map<string, { aoLog?: AoLogAdapter; runkit?: RunkitAdapter }>();
  readonly #cwd: string;

  constructor(cwd: string) {
    this.#cwd = cwd;
  }

  #dirs(runDir: string | undefined, extra: readonly string[]): string[] {
    const dirs = new Set<string>();
    if (runDir !== undefined) dirs.add(runDir);
    for (const p of extra) {
      const abs = isAbsolute(p) ? p : resolve(this.#cwd, p);
      try {
        if (statSync(abs).isDirectory()) dirs.add(abs);
      } catch {
        // 尚不存在
      }
    }
    return [...dirs];
  }

  poll(runDir: string | undefined, extraDirs: readonly string[]): AdapterPoll {
    const out = emptyPoll();
    for (const dir of this.#dirs(runDir, extraDirs)) {
      let entry = this.#byDir.get(dir);
      if (entry === undefined) {
        entry = {};
        this.#byDir.set(dir, entry);
      }
      if (entry.aoLog === undefined && AoLogAdapter.detect(dir)) entry.aoLog = new AoLogAdapter(dir);
      if (entry.runkit === undefined && RunkitAdapter.detect(dir)) entry.runkit = new RunkitAdapter(dir);
      if (entry.aoLog !== undefined) merge(out, entry.aoLog.poll());
      if (entry.runkit !== undefined) merge(out, entry.runkit.poll());
    }
    return out;
  }

  kinds(): string[] {
    const kinds = new Set<string>();
    for (const e of this.#byDir.values()) {
      if (e.aoLog !== undefined) kinds.add('ao-log');
      if (e.runkit !== undefined) kinds.add('runkit');
    }
    return [...kinds];
  }
}

/** 按命令推断作业类别（design.md §4.9）；推断不出返回 undefined。 */
export function inferCategory(command: string[] | string): import('../domain/job.ts').JobCategory | undefined {
  const text = typeof command === 'string' ? command : command.join(' ');
  if (/tools\/matrix\.py/.test(text)) return /--smoke\b/.test(text) ? 'smoke' : 'formal';
  if (/tools\/review\.py|\bpytest\b|nbconvert|--sabotage/.test(text)) return 'check';
  if (/\b(uv (sync|add|pip install)|pip install|hf download|huggingface-cli download|wget|curl|git clone|rsync)\b/.test(text)) return 'prep';
  return undefined;
}
