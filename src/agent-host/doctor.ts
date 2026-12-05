// agent 宿主体检（design.md §16.4 第 3 步）：Node 版本、存储所在文件系统与剩余空间、模型可用（可选极小调用）、
// 与 hub 的时钟偏差、pi-durable 版本。所有探针可注入，测试不调用真实模型。

import { mkdir, readFile, statfs } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { Models } from '@earendil-works/pi-ai';
import { defaultFsTypeProbe, networkFsName, type FsTypeProbe } from './fs-check.ts';

/** pi-durable 锁定版本（与 package.json 的 optionalDependencies 一致，测试核对）。 */
export const PINNED_DURABLE_VERSION = '1.8.0';
export const MIN_NODE_VERSION = '22.19.0';
export const MAX_CLOCK_SKEW_MS = 5_000;
const MIN_FREE_BYTES = 512 * 1024 * 1024;

export interface DoctorCheck {
  name: 'node' | 'storage' | 'models' | 'clock' | 'pi-durable';
  ok: boolean;
  detail: string;
  skipped?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  host: string;
  /** 体检开始时本机时间（毫秒）。 */
  time: number;
  durationMs: number;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  storageDir: string;
  /** "provider/model" 列表；空时跳过模型检查。 */
  models: string[];
  /** 是否对每个模型做一次极小调用（验证凭据与网络）。 */
  probe?: boolean;
  /** hub 的时间；省略时跳过时钟检查。 */
  hubTime?: number;
  maxSkewMs?: number;
}

export interface DoctorProbes {
  nodeVersion?: string;
  fsType?: FsTypeProbe;
  freeBytes?: (dir: string) => Promise<number>;
  /** pi-ai Models；省略时加载内置 provider。 */
  models?: Models;
  /** 一次极小调用；省略时用 completeSimple(maxTokens 1)。 */
  probeCall?: (models: Models, spec: string) => Promise<void>;
  durableVersion?: () => Promise<string | undefined>;
  now?: () => number;
  host?: string;
}

export function versionAtLeast(version: string, min: string): boolean {
  const parse = (v: string): number[] => v.replace(/^v/, '').split(/[.-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const a = parse(version);
  const b = parse(min);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

function parseModel(spec: string): { provider: string; id: string } | undefined {
  const i = spec.indexOf('/');
  return i <= 0 || i === spec.length - 1 ? undefined : { provider: spec.slice(0, i), id: spec.slice(i + 1) };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function bytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  return `${Math.round(n / 1024 ** 2).toLocaleString('en-US')} MiB`;
}

/** 已安装的 pi-durable 版本（从包入口向上找 package.json）。 */
export async function installedDurableVersion(): Promise<string | undefined> {
  try {
    let dir = dirname(createRequire(import.meta.url).resolve('@earendil-works/pi-durable'));
    for (let i = 0; i < 6; i += 1) {
      try {
        const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
        if (pkg.name === '@earendil-works/pi-durable') return pkg.version;
      } catch {
        // 继续向上
      }
      dir = dirname(dir);
    }
  } catch {
    // 未安装
  }
  return undefined;
}

async function defaultProbeCall(models: Models, spec: string): Promise<void> {
  const ref = parseModel(spec);
  const model = ref === undefined ? undefined : models.getModel(ref.provider, ref.id);
  if (model === undefined) throw new Error('not in catalog');
  const r = await models.completeSimple(model, { messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }] }, { maxTokens: 1 });
  if (r.stopReason === 'error' || r.stopReason === 'aborted') throw new Error(r.errorMessage ?? r.stopReason);
}

export async function runDoctor(opts: DoctorOptions, probes: DoctorProbes = {}): Promise<DoctorReport> {
  const now = probes.now ?? Date.now;
  const t0 = now();
  const checks: DoctorCheck[] = [];

  // Node
  const nodeVersion = probes.nodeVersion ?? process.versions.node;
  checks.push({ name: 'node', ok: versionAtLeast(nodeVersion, MIN_NODE_VERSION), detail: `node ${nodeVersion} (need ≥ ${MIN_NODE_VERSION})` });

  // 时钟（尽早测，减少体检本身的耗时影响）
  if (opts.hubTime === undefined) {
    checks.push({ name: 'clock', ok: true, skipped: true, detail: 'hub time unavailable; skipped' });
  } else {
    const skew = t0 - opts.hubTime;
    const max = opts.maxSkewMs ?? MAX_CLOCK_SKEW_MS;
    checks.push({ name: 'clock', ok: Math.abs(skew) <= max, detail: `skew ${skew >= 0 ? '+' : ''}${skew}ms vs hub (max ±${max}ms)` });
  }

  // 存储
  try {
    await mkdir(opts.storageDir, { recursive: true, mode: 0o700 });
    const type = await (probes.fsType ?? defaultFsTypeProbe)(opts.storageDir);
    const net = networkFsName(type);
    const free = await (probes.freeBytes ?? (async (d: string) => {
      const s = await statfs(d);
      return Number(s.bavail) * Number(s.bsize);
    }))(opts.storageDir);
    if (net !== undefined) checks.push({ name: 'storage', ok: false, detail: `${opts.storageDir} is on a network filesystem (${net}); pi-durable needs a local disk` });
    else checks.push({ name: 'storage', ok: free >= MIN_FREE_BYTES, detail: `${opts.storageDir} local, free ${bytes(free)}${free < MIN_FREE_BYTES ? ` (< ${bytes(MIN_FREE_BYTES)})` : ''}` });
  } catch (error) {
    checks.push({ name: 'storage', ok: false, detail: `${opts.storageDir}: ${errText(error)}` });
  }

  // 模型
  if (opts.models.length === 0) {
    checks.push({ name: 'models', ok: true, skipped: true, detail: 'no models configured here (the hub sends them on attach)' });
  } else {
    try {
      const models = probes.models ?? (await import('@earendil-works/pi-ai/providers/all')).builtinModels();
      const problems: string[] = [];
      const fine: string[] = [];
      for (const spec of opts.models) {
        const ref = parseModel(spec);
        if (ref === undefined || models.getModel(ref.provider, ref.id) === undefined) {
          problems.push(`${spec} not in catalog`);
          continue;
        }
        if (opts.probe === true) {
          try {
            await (probes.probeCall ?? defaultProbeCall)(models, spec);
            fine.push(`${spec} ok`);
          } catch (error) {
            problems.push(`${spec} call failed: ${errText(error).slice(0, 200)}`);
          }
        } else fine.push(`${spec} in catalog`);
      }
      checks.push({ name: 'models', ok: problems.length === 0, detail: [...problems, ...fine].join('; ') + (opts.probe === true ? '' : ' (no probe call)') });
    } catch (error) {
      checks.push({ name: 'models', ok: false, detail: `cannot load pi-ai: ${errText(error)}` });
    }
  }

  // pi-durable
  const durable = await (probes.durableVersion ?? installedDurableVersion)();
  checks.push({
    name: 'pi-durable',
    ok: durable === PINNED_DURABLE_VERSION,
    detail: durable === undefined ? `not installed (need ${PINNED_DURABLE_VERSION})` : `${durable}${durable === PINNED_DURABLE_VERSION ? '' : ` ≠ pinned ${PINNED_DURABLE_VERSION}`}`,
  });

  return { ok: checks.every((c) => c.ok), host: probes.host ?? hostname().split('.')[0] ?? 'local', time: t0, durationMs: now() - t0, checks };
}

function hhmmss(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 8);
}

function duration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const s = Math.round(ms / 1_000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

/** 脚本日志风格的报告（`HH:MM:SS [doctor] …`，结尾 SUCCEEDED / FAILED）。 */
export function formatDoctorReport(r: DoctorReport, opts: { storageDir?: string; hub?: string } = {}): string[] {
  const head = new Date(r.time);
  const tz = -head.getTimezoneOffset();
  const zone = `${tz >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(tz) / 60)).padStart(2, '0')}:${String(Math.abs(tz) % 60).padStart(2, '0')}`;
  const date = `${head.getFullYear()}-${String(head.getMonth() + 1).padStart(2, '0')}-${String(head.getDate()).padStart(2, '0')} ${hhmmss(r.time)} ${zone}`;
  const lines = [`=== agent doctor start ${date} | host=${r.host}${opts.hub === undefined ? '' : ` hub=${opts.hub}`}${opts.storageDir === undefined ? '' : ` storage=${opts.storageDir}`} ===`];
  for (const c of r.checks) lines.push(`${hhmmss(r.time)} [doctor] ${c.name.padEnd(10)} ${c.skipped === true ? 'SKIP' : c.ok ? 'ok  ' : 'FAIL'} ${c.detail}`);
  const passed = r.checks.filter((c) => c.ok).length;
  const failed = r.checks.filter((c) => !c.ok).map((c) => c.name);
  lines.push(`=== agent doctor ${r.ok ? 'SUCCEEDED' : 'FAILED'} | ${passed}/${r.checks.length} checks passed${failed.length > 0 ? `, failed: ${failed.join(', ')}` : ''} | ${duration(r.durationMs)} ===`);
  return lines;
}
