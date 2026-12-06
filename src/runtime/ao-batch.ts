// ao-batch：对一组文件逐个按指令调用模型，产出结构化结果（framework.md §2，docs 包）。
// 用法：node ao-batch.mjs <batchDir>
// 输入 <batchDir>/batch.json；结果写 <batchDir>/items/<序号>.json；已有结果的条目跳过（重跑即续跑）。
// 进度、失败条目与最终结论写进 $PI_AO_RUN_DIR/events.jsonl（ao.log.v1），由 exec 的监控读取。
// 退出码：0 全部成功；2 有条目失败；1 致命错误（清单无效、key 缺失或无效）。key 从环境变量读，从不打印或写盘。

import { fetchVia } from '../kernel/net/proxy.ts';
import { appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fmtMs, readManifest, runBatch } from '../packs/docs/batch.ts';
import { runtimePaths } from './paths.ts';

const hhmmss = (d = new Date()): string => d.toTimeString().slice(0, 8);
const say = (stage: string, msg: string): void => {
  process.stdout.write(`${hhmmss()} [${stage}] ${msg}\n`);
};

let seq = 0;
const t0 = Date.now();
const runDir = process.env['PI_AO_RUN_DIR'];
const emit = (type: string, level: 'info' | 'warn' | 'error', msg: string | undefined, data?: Record<string, unknown>): void => {
  if (runDir === undefined || runDir.length === 0) return;
  seq += 1;
  const ev: Record<string, unknown> = { v: 1, seq, ts: new Date().toISOString(), elapsed: (Date.now() - t0) / 1_000, type, phase: 'batch', level };
  if (msg !== undefined) ev['msg'] = msg;
  if (data !== undefined) ev['data'] = data;
  try {
    appendFileSync(join(runDir, 'events.jsonl'), `${JSON.stringify(ev)}\n`);
  } catch (error) {
    say('batch', `WARNING cannot write events.jsonl: ${error instanceof Error ? error.message : String(error)}`);
  }
};

async function main(): Promise<number> {
  const arg = process.argv[2];
  if (arg === undefined || arg === '--help' || arg === '-h') {
    process.stdout.write('usage: node ao-batch.mjs <batchDir>\n');
    return arg === undefined ? 1 : 0;
  }
  const dir = resolve(arg);
  process.stdout.write(`=== ao-batch start ${new Date().toString().slice(0, 33)} | dir=${dir} | node ${process.version} pid=${process.pid} ===\n`);
  let name = dir;
  try {
    const m = readManifest(dir);
    name = m.name;
    say('batch', `batch=${m.id} name=${m.name} files=${m.files.length} maxInputChars=${m.maxInputChars} keyEnv=${m.model.keyEnv} baseUrl=${m.model.baseUrl}`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    say('batch', `FAILED: ${msg}`);
    emit('log', 'error', msg);
    emit('result', 'error', msg, { status: 'failed', summary: msg });
    process.stdout.write(`=== ao-batch FAILED | ${msg} | total ${fmtMs(Date.now() - t0)} ===\n`);
    return 1;
  }
  emit('phase.start', 'info', undefined, { name: 'batch' });
  // 代理：daemon 把设置放在 AO_PROXY（未设置时看 HTTPS_PROXY / ALL_PROXY）
  const out = await runBatch(dir, { env: process.env, say, emit, fetchImpl: fetchVia(() => process.env['AO_PROXY']), pluginsDir: process.env['AO_PLUGINS_DIR'] ?? runtimePaths().pluginsDir, aoHome: dirname(dirname(dir)) });
  if (out.fatal !== undefined) say('batch', `FATAL ${out.fatal}`);
  say('batch', `ran=${out.ran} skipped=${out.skipped} ok=${out.ok} failed=${out.failed} pending=${out.pending}`);
  process.stdout.write(`=== ao-batch ${out.exitCode === 0 ? 'SUCCEEDED' : 'FAILED'} | ${name}: ${out.summary} | total ${fmtMs(Date.now() - t0)} ===\n`);
  return out.exitCode;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const msg = error instanceof Error ? error.message : String(error);
    say('batch', `FAILED: ${msg}`);
    if (error instanceof Error && error.stack !== undefined) process.stderr.write(`${error.stack}\n`);
    emit('result', 'error', msg, { status: 'failed', summary: msg });
    process.stdout.write(`=== ao-batch FAILED | ${msg} | total ${fmtMs(Date.now() - t0)} ===\n`);
    process.exitCode = 1;
  },
);
