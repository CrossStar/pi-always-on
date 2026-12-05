import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXEC_VANISHED_AFTER_MS,
  autoRetryAllowed,
  classifyFailure,
  decideVerdict,
  type ClassifyInput,
  type ExitEvidence,
  type VerdictInput,
} from '../src/packs/research/domain/job.ts';
import { jobOutcome, parseAccounting, parseQueue, parseSlurmDuration, Slurm } from '../src/packs/research/exec/slurm.ts';
import { AoLogAdapter, JobAdapters, RunkitAdapter, inferCategory } from '../src/packs/research/exec/adapters.ts';

const exit = (exitCode: number | null, extra: Partial<ExitEvidence> = {}): ExitEvidence => ({
  exitCode,
  signal: null,
  termination: null,
  childAlive: false,
  ...extra,
});

const input = (over: Partial<VerdictInput>): VerdictInput => ({
  exit: undefined,
  self: undefined,
  scheduler: { alive: true },
  aliveAgeMs: 1_000,
  stopRequested: false,
  schedulerHasAccounting: false,
  sinceStartMs: 10_000,
  ...over,
});

// ---------------------------------------------------------------------------
// §7.5

test('verdict: A present, B missing or agreeing -> consistent', () => {
  assert.deepEqual(decideVerdict(input({ exit: exit(0) })), { state: 'completed', verdict: 'consistent', exitCode: 0 });
  assert.deepEqual(decideVerdict(input({ exit: exit(0), self: { status: 'succeeded' } })), { state: 'completed', verdict: 'consistent', exitCode: 0 });
  assert.deepEqual(decideVerdict(input({ exit: exit(2) })), { state: 'failed', verdict: 'consistent', exitCode: 2 });
  assert.deepEqual(decideVerdict(input({ exit: exit(2), self: { status: 'failed' } })), { state: 'failed', verdict: 'consistent', exitCode: 2 });
  // C 已结束不矛盾
  assert.equal(decideVerdict(input({ exit: exit(0), scheduler: { alive: false, finalState: 'COMPLETED', finalExitCode: 0 }, schedulerHasAccounting: true })).verdict, 'consistent');
});

test('verdict: exit 0 but program reports failure or runkit not complete -> self_reported_failure', () => {
  const r = decideVerdict(input({ exit: exit(0), self: { status: 'failed', summary: 'loss=nan' } }));
  assert.equal(r.state, 'failed');
  assert.equal(r.verdict, 'self_reported_failure');
  assert.equal(r.reason, 'loss=nan');
  const running = decideVerdict(input({ exit: exit(0), self: { status: 'running', summary: 'runkit status running' } }));
  assert.equal(running.state, 'failed');
  assert.equal(running.verdict, 'self_reported_failure');
});

test('verdict: non-zero exit but program reports success -> exit_contradicts_result', () => {
  const r = decideVerdict(input({ exit: exit(1), self: { status: 'succeeded' } }));
  assert.equal(r.state, 'failed');
  assert.equal(r.verdict, 'exit_contradicts_result');
  assert.equal(r.exitCode, 1);
});

test('verdict: signal death without termination -> failed consistent', () => {
  const r = decideVerdict(input({ exit: exit(null, { signal: 'SIGKILL' }) }));
  assert.equal(r.state, 'failed');
  assert.equal(r.verdict, 'consistent');
  assert.match(r.reason ?? '', /SIGKILL/);
});

test('verdict: stop request or ao-exec termination -> killed/stopped', () => {
  assert.deepEqual(decideVerdict(input({ exit: exit(143, { termination: 'SIGTERM' }) })), {
    state: 'killed',
    verdict: 'stopped',
    reason: 'terminated by SIGTERM',
  });
  assert.equal(decideVerdict(input({ exit: exit(null, { termination: 'SIGTERM', childAlive: true }) })).state, 'killed');
  assert.equal(decideVerdict(input({ exit: exit(0), stopRequested: true })).verdict, 'stopped');
  // 停止后执行环境消失、没有 exit.json（local / 模板）：仍记为 stopped，而不是 lost
  const gone = decideVerdict(input({ scheduler: { alive: false }, stopRequested: true }));
  assert.equal(gone.state, 'killed');
  assert.equal(gone.verdict, 'stopped');
  // sbatch 被取消：按 sacct
  const cancelled = decideVerdict(input({ scheduler: { alive: false, finalState: 'CANCELLED', finalExitCode: 0 }, schedulerHasAccounting: true, stopRequested: true }));
  assert.equal(cancelled.state, 'killed');
  assert.equal(cancelled.verdict, 'scheduler_only');
});

test('verdict: A missing, sacct finished -> scheduler_only by C', () => {
  const nodeFail = decideVerdict(input({ scheduler: { alive: false, finalState: 'NODE_FAIL', finalExitCode: 0 }, schedulerHasAccounting: true }));
  assert.equal(nodeFail.state, 'failed');
  assert.equal(nodeFail.verdict, 'scheduler_only');
  assert.match(nodeFail.reason ?? '', /NODE_FAIL/);
  const ok = decideVerdict(input({ scheduler: { alive: false, finalState: 'COMPLETED', finalExitCode: 0 }, schedulerHasAccounting: true }));
  assert.equal(ok.state, 'completed');
  assert.equal(ok.verdict, 'scheduler_only');
  const completedNonZero = decideVerdict(input({ scheduler: { alive: false, finalState: 'COMPLETED', finalExitCode: 3 }, schedulerHasAccounting: true }));
  assert.equal(completedNonZero.state, 'failed');
  assert.equal(completedNonZero.exitCode, 3);
  for (const s of ['TIMEOUT', 'OUT_OF_MEMORY', 'FAILED', 'PREEMPTED']) {
    assert.equal(decideVerdict(input({ scheduler: { alive: false, finalState: s }, schedulerHasAccounting: true })).state, 'failed', s);
  }
  assert.equal(decideVerdict(input({ scheduler: { alive: false, finalState: 'CANCELLED' }, schedulerHasAccounting: true })).state, 'killed');
  // sacct 尚未落账：继续等
  assert.deepEqual(decideVerdict(input({ scheduler: { alive: false }, schedulerHasAccounting: true })), { state: 'waiting' });
});

test('verdict: A missing, allocation gone (template/local) -> lost allocation_gone_without_exit', () => {
  const r = decideVerdict(input({ scheduler: { alive: false } }));
  assert.equal(r.state, 'lost');
  assert.equal(r.verdict, 'allocation_gone_without_exit');
});

test('verdict: A missing, C alive, stale heartbeat -> lost exec_vanished', () => {
  const r = decideVerdict(input({ aliveAgeMs: EXEC_VANISHED_AFTER_MS + 1 }));
  assert.equal(r.state, 'lost');
  assert.equal(r.verdict, 'exec_vanished');
  // sbatch 同样适用
  assert.equal(decideVerdict(input({ aliveAgeMs: EXEC_VANISHED_AFTER_MS + 1, schedulerHasAccounting: true })).verdict, 'exec_vanished');
  // 没有心跳文件、启动早已超时（非 sbatch）
  assert.equal(decideVerdict(input({ aliveAgeMs: undefined, sinceStartMs: EXEC_VANISHED_AFTER_MS + 1 })).verdict, 'exec_vanished');
});

test('verdict: A missing, C alive, heartbeat fresh -> waiting', () => {
  assert.deepEqual(decideVerdict(input({ aliveAgeMs: 5_000 })), { state: 'waiting' });
  assert.deepEqual(decideVerdict(input({ aliveAgeMs: EXEC_VANISHED_AFTER_MS })), { state: 'waiting' });
  // 刚启动、还没有心跳
  assert.deepEqual(decideVerdict(input({ aliveAgeMs: undefined, sinceStartMs: 1_000 })), { state: 'waiting' });
  // sbatch 排队中，没有心跳文件：不判 vanished
  assert.deepEqual(decideVerdict(input({ aliveAgeMs: undefined, sinceStartMs: EXEC_VANISHED_AFTER_MS * 10, schedulerHasAccounting: true })), { state: 'waiting' });
});

// ---------------------------------------------------------------------------
// §8.1

const cls = (over: Partial<ClassifyInput>): ClassifyInput => ({
  verdict: 'consistent',
  schedulerState: undefined,
  logTail: [],
  nonfiniteMetric: false,
  selfSummary: undefined,
  exitCode: 1,
  ...over,
});

const TRACEBACK = [
  'Traceback (most recent call last):',
  '  File "/home/u/train.py", line 12, in <module>',
  '    main()',
  'ValueError: bad shape (3, 4)',
];
const CUDA_OOM = 'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB (GPU 0; 79.15 GiB total capacity)';

test('classify: infra from sacct state wins over everything', () => {
  for (const s of ['NODE_FAIL', 'PREEMPTED', 'BOOT_FAIL']) {
    const r = classifyFailure(cls({ schedulerState: s, logTail: [...TRACEBACK, CUDA_OOM, 'step 10 loss=nan'], nonfiniteMetric: true }));
    assert.equal(r.failure, 'infra', s);
    assert.match(r.evidence, new RegExp(s));
  }
  assert.equal(classifyFailure(cls({ verdict: 'allocation_gone_without_exit', logTail: TRACEBACK })).failure, 'infra');
  // 项目扩展的 infra 文本特征
  const nccl = classifyFailure(cls({ logTail: ['NCCL error: unhandled system error', ...TRACEBACK], extraPatterns: { infra: ['NCCL error'] } }));
  assert.equal(nccl.failure, 'infra');
  assert.match(nccl.evidence, /NCCL/);
});

test('classify: resource before numeric and code', () => {
  for (const s of ['OUT_OF_MEMORY', 'TIMEOUT']) {
    assert.equal(classifyFailure(cls({ schedulerState: s, logTail: TRACEBACK })).failure, 'resource', s);
  }
  const oom = classifyFailure(cls({ logTail: [...TRACEBACK.slice(0, 3), CUDA_OOM, 'step 3 loss=nan'], nonfiniteMetric: true }));
  assert.equal(oom.failure, 'resource');
  assert.match(oom.evidence, /CUDA out of memory/);
  const disk = classifyFailure(cls({ logTail: ["OSError: [Errno 28] No space left on device: '/tmp/ckpt'"] }));
  assert.equal(disk.failure, 'resource');
  const slurmTime = classifyFailure(cls({ logTail: ['slurmstepd: error: *** JOB 123 ON gpu01 CANCELLED AT 2026-01-01T00:00:00 DUE TO TIME LIMIT ***'] }));
  assert.equal(slurmTime.failure, 'resource');
});

test('classify: numeric before code', () => {
  assert.equal(classifyFailure(cls({ nonfiniteMetric: true, logTail: TRACEBACK })).failure, 'numeric');
  const text = classifyFailure(cls({ logTail: ['12:00:01 [train] step 120 loss=nan lr=1e-4', ...TRACEBACK] }));
  assert.equal(text.failure, 'numeric');
  assert.match(text.evidence, /loss=nan/);
  const summary = classifyFailure(cls({ verdict: 'self_reported_failure', exitCode: 0, selfSummary: 'loss=nan at step 120' }));
  assert.equal(summary.failure, 'numeric');
});

test('classify: code needs non-zero exit (or self-reported failure) plus traceback/bash error', () => {
  const r = classifyFailure(cls({ logTail: ['loading data', ...TRACEBACK] }));
  assert.equal(r.failure, 'code');
  assert.equal(r.evidence, 'ValueError: bad shape (3, 4)');
  assert.equal(classifyFailure(cls({ logTail: ['run.sh: line 7: foo: command not found'] })).failure, 'code');
  assert.equal(classifyFailure(cls({ logTail: ['Traceback (most recent call last):'] })).failure, 'code');
  // 退出 0 且不是自报失败：traceback 不算 code
  assert.equal(classifyFailure(cls({ exitCode: 0, logTail: TRACEBACK })).failure, 'unknown');
  assert.equal(classifyFailure(cls({ exitCode: 0, verdict: 'self_reported_failure', logTail: TRACEBACK })).failure, 'code');
});

test('classify: unknown otherwise, with best available evidence', () => {
  assert.deepEqual(classifyFailure(cls({ exitCode: 4, logTail: ['all good', 'done'] })), { failure: 'unknown', evidence: 'exit 4' });
  assert.deepEqual(classifyFailure(cls({ exitCode: undefined, selfSummary: 'accuracy below target' })), { failure: 'unknown', evidence: 'accuracy below target' });
  assert.deepEqual(classifyFailure(cls({ exitCode: undefined })), { failure: 'unknown', evidence: 'no evidence' });
});

test('autoRetryAllowed only for infra', () => {
  assert.equal(autoRetryAllowed('infra'), true);
  for (const f of ['resource', 'numeric', 'code', 'unknown'] as const) assert.equal(autoRetryAllowed(f), false);
});

// ---------------------------------------------------------------------------
// slurm parsing

test('parseAccounting handles states, arrays and malformed rows', () => {
  const recs = parseAccounting(
    ['12345|COMPLETED|0:0', '12346|CANCELLED by 1001|0:15', '12347|OUT_OF_ME+|0:125', '12348_[1-3]|PENDING|0:0', '12348_0|FAILED|1:0', '', 'garbage line', '12349|RUNNING'].join('\n'),
  );
  assert.deepEqual(recs, [
    { id: '12345', state: 'COMPLETED', exitCode: '0:0' },
    { id: '12346', state: 'CANCELLED', exitCode: '0:15' },
    { id: '12347', state: 'OUT_OF_ME', exitCode: '0:125' },
    { id: '12348_[1-3]', state: 'PENDING', exitCode: '0:0' },
    { id: '12348_0', state: 'FAILED', exitCode: '1:0' },
    { id: '12349', state: 'UNKNOWN', exitCode: '0:0' },
  ]);
});

test('jobOutcome picks the main record and ignores malformed placeholders', () => {
  const recs = parseAccounting('12345.batch|NODE_FAIL|0:0\n12345|NODE_FAIL|0:0\n');
  assert.deepEqual(jobOutcome(recs, '12345'), { terminal: true, state: 'NODE_FAIL', exitCode: 0, signal: 0 });
  assert.deepEqual(jobOutcome(parseAccounting('777|FAILED|2:0'), '777'), { terminal: true, state: 'FAILED', exitCode: 2, signal: 0 });
  assert.equal(jobOutcome(parseAccounting('777|RUNNING|0:0'), '777').terminal, false);
  assert.equal(jobOutcome(parseAccounting('777|OUT_OF_ME+|0:125'), '777').terminal, true);
  assert.deepEqual(jobOutcome([], '777'), { terminal: false, state: undefined, exitCode: undefined, signal: undefined });
  assert.equal(jobOutcome(parseAccounting('777|weird'), '777').state, 'UNKNOWN');
});

test('parseQueue and parseSlurmDuration', () => {
  assert.deepEqual(parseQueue('101|RUNNING|1-02:03:04|gpu01|a100\n\n102_[0-3]|PENDING|UNLIMITED||a100\n'), [
    { id: '101', state: 'RUNNING', timeLeftSec: 93_784, nodes: 'gpu01', partition: 'a100' },
    { id: '102_[0-3]', state: 'PENDING', timeLeftSec: undefined, nodes: '', partition: 'a100' },
  ]);
  assert.equal(parseSlurmDuration('05:30'), 330);
  assert.equal(parseSlurmDuration('01:00:00'), 3_600);
  assert.equal(parseSlurmDuration('2-00:00:00'), 172_800);
  assert.equal(parseSlurmDuration('1-12:30'), 86_400 + 12 * 3_600 + 30 * 60);
  assert.equal(parseSlurmDuration('INVALID'), undefined);
  assert.equal(parseSlurmDuration('UNLIMITED'), undefined);
  assert.equal(parseSlurmDuration(''), undefined);
});

test('Slurm wrapper: queue errors, job counting, cancel', async () => {
  const calls: string[][] = [];
  let mode: 'invalid' | 'down' | 'ok' = 'ok';
  const slurm = new Slurm(async (file, args) => {
    calls.push([file, ...args]);
    if (file === 'squeue') {
      if (mode === 'invalid') throw Object.assign(new Error('Command failed'), { stderr: 'slurm_load_jobs error: Invalid job id specified' });
      if (mode === 'down') throw Object.assign(new Error('Command failed'), { stderr: 'slurm_load_jobs error: Socket timed out on send/recv operation' });
      return '1|RUNNING|10:00|n1|p\n2_[1-4]|PENDING|10:00||p\n2_0|RUNNING|10:00|n2|p\n';
    }
    return '';
  });
  assert.equal(await slurm.activeJobCount(), 2);
  mode = 'invalid';
  assert.deepEqual(await slurm.queue(['5']), []);
  mode = 'down';
  // 暂时性故障不能当作"作业已不在"
  await assert.rejects(slurm.queue(['5']), /Command failed/);
  await assert.rejects(slurm.queue(), /Command failed/);
  assert.deepEqual(await slurm.queue(['not-an-id']), []);
  await slurm.cancel('42');
  assert.deepEqual(calls.at(-1), ['scancel', '42']);
  await assert.rejects(slurm.cancel('42; rm -rf /'), /invalid/);
});

// ---------------------------------------------------------------------------
// adapters

test('inferCategory', () => {
  assert.equal(inferCategory('uv run python tools/matrix.py main'), 'formal');
  assert.equal(inferCategory(['uv', 'run', 'python', 'tools/matrix.py', 'main', '--smoke']), 'smoke');
  assert.equal(inferCategory('uv run python tools/review.py'), 'check');
  assert.equal(inferCategory('uv run pytest -q'), 'check');
  assert.equal(inferCategory('jupyter nbconvert --execute nb.ipynb'), 'check');
  assert.equal(inferCategory('uv sync'), 'prep');
  assert.equal(inferCategory(['hf', 'download', 'Qwen/Qwen3-8B']), 'prep');
  assert.equal(inferCategory('git clone https://x/y'), 'prep');
  assert.equal(inferCategory('python train.py --lr 1e-4'), undefined);
  assert.equal(inferCategory(['sleep', '10']), undefined);
});

const tmp = (): string => mkdtempSync(join(tmpdir(), 'ao-domain-'));

test('AoLogAdapter reads ao.log.v1 events incrementally', () => {
  const dir = tmp();
  const file = join(dir, 'events.jsonl');
  const ev = (o: Record<string, unknown>): string => JSON.stringify({ v: 1, ts: '2026-01-01T00:00:00.000+08:00', elapsed: 1, level: 'info', ...o }) + '\n';
  writeFileSync(
    file,
    ev({ seq: 1, type: 'run.start', msg: 'x start', data: { name: 'x' } }) +
      ev({ seq: 2, type: 'phase.start', phase: 'train', msg: 'start' }) +
      ev({ seq: 3, type: 'metric', phase: 'train', data: { step: 1, loss: 0.5, eval: { acc: 0.9 } } }) +
      ev({ seq: 4, type: 'progress', data: { done: 3, total: 10, rate: 1.5, eta: 4.7 } }) +
      ev({ seq: 5, type: 'log', level: 'warn', phase: 'train', msg: 'slow' }) +
      ev({ seq: 6, type: 'log', level: 'info', msg: 'ignored' }) +
      ev({ seq: 7, type: 'source', data: { name: 'trainer', path: 'logs/trainer.log' } }) +
      '{"broken json\n',
  );
  assert.ok(AoLogAdapter.detect(dir));
  const a = new AoLogAdapter(dir);
  const p = a.poll();
  assert.deepEqual(p.metrics, { step: 1, loss: 0.5, 'eval.acc': 0.9 });
  assert.deepEqual(p.progress, { done: 3, total: 10, rate: 1.5, eta: 4.7 });
  assert.equal(p.phase, 'train');
  assert.deepEqual(p.logEvents, [{ key: 'log:5', level: 'warn', phase: 'train', msg: 'slow' }]);
  assert.deepEqual(p.declaredSources, [{ name: 'trainer', path: 'logs/trainer.log' }]);
  assert.equal(p.selfReport, undefined);
  // 增量：只读新行；NaN 指标（ao_log 写成字符串 "NaN"）与自报结果
  appendFileSync(file, ev({ seq: 8, type: 'metric', data: { step: 2, loss: 'NaN' } }) + ev({ seq: 9, type: 'result', level: 'error', data: { status: 'failed', summary: 'loss=nan' } }));
  const q = a.poll();
  assert.equal(q.nonfinite, true);
  assert.deepEqual(q.selfReport, { status: 'failed', summary: 'loss=nan' });
  assert.deepEqual(q.logEvents, []);
  assert.deepEqual(a.poll().logEvents, []);
});

test('RunkitAdapter maps run_meta status and records', () => {
  const dir = tmp();
  const meta = join(dir, 'run_meta.json');
  writeFileSync(meta, JSON.stringify({ status: 'running' }));
  assert.ok(RunkitAdapter.detect(dir));
  const a = new RunkitAdapter(dir);
  assert.deepEqual(a.poll().selfReport, { status: 'running', summary: 'runkit status running' });
  assert.equal(a.poll().selfReport, undefined); // 未变化不重复报告
  // 同一 mtime 内改写（粗粒度时间戳的文件系统）也要读到
  writeFileSync(meta, JSON.stringify({ status: 'complete', commit: 'abc' }));
  const t = new Date(1_700_000_000_000);
  utimesSync(meta, t, t);
  assert.deepEqual(a.poll().selfReport, { status: 'succeeded' });
  writeFileSync(meta, JSON.stringify({ status: 'interrupted' }));
  assert.deepEqual(a.poll().selfReport, { status: 'failed', summary: 'runkit status interrupted' });
  writeFileSync(meta, JSON.stringify({ status: 'failed', error: 'ValueError: x' }));
  assert.deepEqual(a.poll().selfReport, { status: 'failed', summary: 'ValueError: x' });
  writeFileSync(join(dir, 'records.jsonl'), '{"step":1,"loss":0.3}\n{"step":2,"loss":0.2}\n{"step":3,');
  assert.deepEqual(a.poll().metrics, { step: 2, loss: 0.2 });
});

test('JobAdapters merges run dir and declared dirs', () => {
  const cwd = tmp();
  const runDir = join(cwd, 'run');
  const out = join(cwd, 'outputs', 'r1');
  mkdirSync(runDir);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(runDir, 'events.jsonl'), JSON.stringify({ v: 1, seq: 1, type: 'metric', data: { step: 5 } }) + '\n');
  writeFileSync(join(out, 'run_meta.json'), JSON.stringify({ status: 'complete' }));
  const ja = new JobAdapters(cwd);
  const p = ja.poll(runDir, ['outputs/r1', 'missing/dir']);
  assert.deepEqual(p.metrics, { step: 5 });
  assert.deepEqual(p.selfReport, { status: 'succeeded' });
  assert.deepEqual(ja.kinds().sort(), ['ao-log', 'runkit']);
});
