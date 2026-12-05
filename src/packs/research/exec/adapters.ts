// 项目适配器：读取运行记录，转换成统一的指标、进度、自报结果和事件（design.md §6.1、§6.2）。
// 适配器只读不写。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { LineReader } from '../../../runtime/log-sources.ts';
import type { SelfReport } from '../domain/job.ts';
import { isFormalMatrixCommand, matrixNameFromCommand } from './projects.ts';

export interface AdapterLogEvent {
  key: string; // 去重键的后缀
  level: 'warn' | 'error';
  phase?: string;
  msg: string;
}

export interface MatrixCellSnapshot {
  key: string;
  /** manifest 中的状态：pending / running / complete / failed。 */
  status: string;
  attempt: number;
  returncode?: number;
}

/** external 矩阵（matrix.py 驱动）的 manifest 快照（design.md §9.2）。 */
export interface MatrixSnapshot {
  name: string;
  manifest: string;
  /** manifest 整体状态：running / complete / incomplete。 */
  status: string;
  commit: string | undefined;
  expected: number;
  completed: number;
  failed: number;
  running: number;
  pending: number;
  cells: MatrixCellSnapshot[];
}

export interface AdapterPoll {
  metrics?: Record<string, number>;
  progress?: { done: number; total?: number; rate?: number; eta?: number };
  phase?: string;
  selfReport?: SelfReport;
  nonfinite?: boolean;
  /** manifest 有变化时的最新快照；exec 转成 research.matrix.progress 事件。 */
  matrix?: MatrixSnapshot;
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
  if (from.matrix !== undefined) into.matrix = from.matrix;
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

/**
 * research-experiment-code 的 `tools/matrix.py <名称>`（正式）：读 `<cwd>/experiments/<名称>/manifest.json`，
 * 把每格状态、`job-<id>.log` 日志与整体结果报给 exec（design.md §9.2）。
 */
export class MatrixManifestAdapter {
  readonly name: string;
  readonly dir: string;
  #key = '';
  readonly #sources = new Set<string>();

  constructor(cwd: string, name: string) {
    this.name = name;
    this.dir = join(cwd, 'experiments', name);
  }

  /** 只对正式的 matrix.py 命令生效（冒烟写到 outputs/ 下的随机目录，不跟踪）。 */
  static forCommand(cwd: string, command: string[] | string | undefined): MatrixManifestAdapter | undefined {
    if (command === undefined || !isFormalMatrixCommand(command)) return undefined;
    const name = matrixNameFromCommand(command);
    if (name === undefined || !/^[A-Za-z0-9_-]+$/.test(name)) return undefined;
    return new MatrixManifestAdapter(cwd, name);
  }

  poll(): AdapterPoll {
    const out = emptyPoll();
    const path = join(this.dir, 'manifest.json');
    let manifest: { status?: string; commit?: string; expected?: number; completed?: number; jobs?: { id?: string; status?: string; attempt?: number; returncode?: number }[] };
    try {
      const st = statSync(path);
      const key = `${st.mtimeMs}:${st.size}`;
      if (key === this.#key) return out;
      manifest = JSON.parse(readFileSync(path, 'utf8')) as typeof manifest;
      this.#key = key;
    } catch {
      return out; // 尚未写出（manifest 是原子替换的，解析失败只可能是不存在）
    }
    const cells: MatrixCellSnapshot[] = (manifest.jobs ?? []).map((j, i) => {
      const c: MatrixCellSnapshot = { key: String(j.id ?? i), status: String(j.status ?? 'pending'), attempt: Number(j.attempt ?? 1) };
      if (typeof j.returncode === 'number') c.returncode = j.returncode;
      return c;
    });
    const count = (s: string): number => cells.filter((c) => c.status === s).length;
    const snap: MatrixSnapshot = {
      name: this.name,
      manifest: path,
      status: String(manifest.status ?? 'running'),
      commit: manifest.commit,
      expected: Number(manifest.expected ?? cells.length),
      completed: count('complete'),
      failed: count('failed'),
      running: count('running'),
      pending: count('pending'),
      cells,
    };
    out.matrix = snap;
    out.progress = { done: snap.completed + snap.failed, total: snap.expected };
    for (const c of cells) {
      if (this.#sources.has(c.key)) continue;
      this.#sources.add(c.key);
      out.declaredSources.push({ name: `job-${c.key}.log`, path: join(this.dir, `job-${c.key}.log`) });
    }
    if (snap.status === 'complete') out.selfReport = { status: 'succeeded', summary: `${snap.completed}/${snap.expected} cells complete` };
    else if (snap.status === 'incomplete') out.selfReport = { status: 'failed', summary: `matrix incomplete: ${snap.completed}/${snap.expected} complete, ${snap.failed} failed` };
    else out.selfReport = { status: 'running', summary: `matrix status ${snap.status}` };
    return out;
  }
}

/** 一个作业的全部适配器：运行目录本身，加上程序声明或 spec 登记的目录；正式 matrix.py 命令另读 manifest。 */
export class JobAdapters {
  readonly #byDir = new Map<string, { aoLog?: AoLogAdapter; runkit?: RunkitAdapter }>();
  readonly #cwd: string;
  readonly #manifest: MatrixManifestAdapter | undefined;

  constructor(cwd: string, command?: string[] | string) {
    this.#cwd = cwd;
    this.#manifest = MatrixManifestAdapter.forCommand(cwd, command);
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
    // manifest 最后合并：矩阵的整体结果优先于运行目录里可能出现的其他自报
    if (this.#manifest !== undefined) merge(out, this.#manifest.poll());
    return out;
  }

  kinds(): string[] {
    const kinds = new Set<string>();
    if (this.#manifest !== undefined) kinds.add('matrix-manifest');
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
