import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { EventTypes, type AoEvent } from '../src/kernel/domain/event.ts';
import { RpcError, RpcPeer } from '../src/kernel/rpc/peer.ts';
import { isTerminal } from '../src/packs/research/domain/job.ts';
import { ExecService, type ExecConfig } from '../src/packs/research/exec/service.ts';
import { Slurm } from '../src/packs/research/exec/slurm.ts';
import type { StoredJob } from '../src/packs/research/exec/store.ts';
import type { RunExitFile } from '../src/packs/research/run-contract.ts';
import { findModernBash } from './fixtures/tools.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_SHIM = join(ROOT, 'tests', 'fixtures', 'node-tsx');
const AO_EXEC = join(ROOT, 'src', 'runtime', 'ao-exec.ts');
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX only' : false } as const;
const slurmOnly = { skip: process.platform === 'win32' ? 'sbatch / template launchers are POSIX-only (design.md §17)' : false } as const;
const MODERN_BASH = findModernBash();
const needsModernBash = {
  skip: process.platform === 'win32' ? 'POSIX only' : MODERN_BASH === undefined ? 'ao_log.sh needs bash >= 4.2 (macOS: brew install bash)' : false,
} as const;

chmodSync(NODE_SHIM, 0o755);
process.env['PI_AO_TEST_NODE'] = process.execPath;

const tmp = (): string => mkdtempSync(join(tmpdir(), 'ao-exec-svc-'));

function makeService(over: Partial<ExecConfig> = {}): { service: ExecService; cwd: string } {
  const root = tmp();
  const cwd = join(root, 'project');
  const service = new ExecService({
    origin: 'test-exec',
    dbPath: join(root, 'exec.db'),
    runsRoot: join(root, 'runs'),
    aoExec: { node: NODE_SHIM, script: AO_EXEC },
    logLibDir: join(ROOT, 'lib', 'bash'),
    settleMs: 50,
    probeIntervalMs: 0,
    tickMs: 50,
    ...over,
  });
  mkdirSync(cwd, { recursive: true });
  return { service, cwd };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(service: ExecService, id: string, pred: (job: StoredJob) => boolean, ms = 20_000): Promise<StoredJob> {
  const deadline = Date.now() + ms;
  for (;;) {
    await service.tick();
    const job = service.store.getJob(id)!;
    if (pred(job)) return job;
    if (Date.now() > deadline) throw new Error(`timeout; job state ${job.state}`);
    await sleep(40);
  }
}
const terminal = (service: ExecService, id: string): Promise<StoredJob> => until(service, id, (j) => isTerminal(j.state));

function events(service: ExecService, jobId?: string): AoEvent[] {
  return service.store.eventsSince(0, 10_000).filter((e) => jobId === undefined || e.subject.job === jobId);
}

function isRpcError(code: number): (e: unknown) => boolean {
  return (e: unknown) => e instanceof RpcError && e.code === code;
}

// ---------------------------------------------------------------------------
// local launcher with real processes

test('local job exit 0 -> completed/consistent with started + terminal events, deduplicated', posixOnly, async () => {
  const { service, cwd } = makeService();
  try {
    const job = await service.submit({ name: 'hello', category: 'analysis', spec: { command: ['bash', '-c', 'echo hello-out'], cwd, launcher: 'local' }, owner: 's1' });
    assert.equal(job.state, 'running');
    assert.equal(typeof job.handle?.['pid'], 'number');
    const done = await terminal(service, job.id);
    assert.equal(done.state, 'completed');
    assert.equal(done.verdict, 'consistent');
    assert.equal(done.exitCode, 0);
    assert.equal(done.failure, undefined);
    const evs = events(service, job.id);
    assert.deepEqual(
      evs.map((e) => e.type),
      [EventTypes.jobStarted, EventTypes.jobTerminal],
    );
    for (let i = 1; i < evs.length; i++) assert.ok(evs[i]!.seq > evs[i - 1]!.seq);
    const term = evs[1]!;
    assert.equal(term.severity, 'info');
    assert.equal(term.origin, 'test-exec');
    assert.equal(term.owner, 's1');
    assert.equal(term.payload['state'], 'completed');
    assert.equal(term.payload['verdict'], 'consistent');
    // 再 tick 不重复
    await service.tick();
    await service.tick();
    assert.equal(events(service, job.id).length, 2);
    assert.match(String(service.readLog(job.id, undefined, undefined, undefined)['text']), /hello-out/);
  } finally {
    service.close();
  }
});

test('local job exit 3 with traceback -> failed/code with evidence; readLog stderr', posixOnly, async () => {
  const { service, cwd } = makeService();
  try {
    const script = `printf 'Traceback (most recent call last):\\n  File "train.py", line 3, in <module>\\nValueError: boom shape\\n' >&2; exit 3`;
    const job = await service.submit({ name: 'tb', category: 'smoke', spec: { command: script, cwd, launcher: 'local' }, owner: 's1' });
    const done = await terminal(service, job.id);
    assert.equal(done.state, 'failed');
    assert.equal(done.verdict, 'consistent');
    assert.equal(done.exitCode, 3);
    assert.equal(done.failure, 'code');
    assert.equal(done.failureEvidence, 'ValueError: boom shape');
    const term = events(service, job.id).find((e) => e.type === EventTypes.jobTerminal)!;
    assert.equal(term.severity, 'error');
    assert.equal(term.payload['failure'], 'code');
    assert.equal(term.payload['evidence'], 'ValueError: boom shape');
    const log = service.readLog(job.id, 'stderr', undefined, undefined);
    assert.match(String(log['text']), /Traceback \(most recent call last\)/);
    assert.throws(() => service.readLog(job.id, 'nope', undefined, undefined), isRpcError(-32602));
  } finally {
    service.close();
  }
});

test('ao_log.sh result failed with exit 0 -> self_reported_failure / numeric', needsModernBash, async () => {
  const { service, cwd } = makeService();
  try {
    // --shell 用 /bin/sh；ao_log.sh 需要 bash，所以用 argv 形式
    const script = 'source "$PI_AO_LOG_LIB/ao_log.sh"; ao_start nanrun; ao_phase train; ao_metric step=1 loss=0.5; ao_result failed "loss=nan"; exit 0';
    const job = await service.submit({ name: 'nan', category: 'smoke', spec: { command: [MODERN_BASH ?? 'bash', '-c', script], cwd, launcher: 'local' }, owner: 's1' });
    const done = await terminal(service, job.id);
    assert.equal(done.exitCode, 0);
    assert.equal(done.state, 'failed');
    assert.equal(done.verdict, 'self_reported_failure');
    assert.equal(done.failure, 'numeric');
    assert.equal(done.summary, 'loss=nan');
    assert.ok(existsSync(join(done.runDir!, 'events.jsonl')));
    assert.deepEqual((service.store.metrics(job.id)?.metrics as Record<string, number>)['loss'], 0.5);
    assert.deepEqual(service.jobDetail(job.id)['adapters'], []); // tracking 已在终态时清理
  } finally {
    service.close();
  }
});

test('runkit run_meta.json: complete -> completed; failed with exit 0 -> self_reported_failure', posixOnly, async () => {
  const { service, cwd } = makeService();
  try {
    const ok = await service.submit({
      name: 'rk-ok',
      category: 'formal',
      spec: { command: `printf '{"status":"complete"}' > "$PI_AO_RUN_DIR/run_meta.json"`, cwd, launcher: 'local' },
      owner: 's1',
    });
    const bad = await service.submit({
      name: 'rk-bad',
      category: 'formal',
      spec: { command: `printf '{"status":"failed","error":"diverged"}' > "$PI_AO_RUN_DIR/run_meta.json"`, cwd, launcher: 'local' },
      owner: 's1',
    });
    const stale = await service.submit({
      name: 'rk-running',
      category: 'formal',
      spec: { command: `printf '{"status":"running"}' > "$PI_AO_RUN_DIR/run_meta.json"`, cwd, launcher: 'local' },
      owner: 's1',
    });
    const a = await terminal(service, ok.id);
    assert.equal(a.state, 'completed');
    assert.equal(a.verdict, 'consistent');
    const b = await terminal(service, bad.id);
    assert.equal(b.state, 'failed');
    assert.equal(b.verdict, 'self_reported_failure');
    assert.equal(b.summary, 'diverged');
    const c = await terminal(service, stale.id);
    assert.equal(c.state, 'failed');
    assert.equal(c.verdict, 'self_reported_failure');
  } finally {
    service.close();
  }
});

test('stopJob on a local job -> killed/stopped; ao-exec records the termination', posixOnly, async () => {
  const { service, cwd } = makeService();
  try {
    const job = await service.submit({ name: 'sleepy', category: 'analysis', spec: { command: 'sleep 30', cwd, launcher: 'local' }, owner: 's1' });
    await until(service, job.id, (j) => j.startedAt !== undefined);
    const t0 = Date.now();
    await service.stopJob(job.id, false);
    const done = await terminal(service, job.id);
    assert.ok(Date.now() - t0 < 10_000);
    assert.equal(done.state, 'killed');
    assert.equal(done.verdict, 'stopped');
    const exit = JSON.parse(readFileSync(join(done.runDir!, 'exit.json'), 'utf8')) as RunExitFile;
    assert.equal(exit.termination, 'SIGTERM');
    assert.equal(events(service, job.id).find((e) => e.type === EventTypes.jobTerminal)?.severity, 'warn');
    // 终态后再停止是幂等的
    assert.equal((await service.stopJob(job.id, false)).state, 'killed');
  } finally {
    service.close();
  }
});

test('category inference: refuse uninferrable command, infer prep', posixOnly, async () => {
  const { service, cwd } = makeService();
  try {
    await assert.rejects(service.submit({ name: 'x', spec: { command: ['python', 'train.py'], cwd, launcher: 'local' }, owner: 's1' }), isRpcError(-32602));
    assert.equal(service.store.listJobs().length, 0);
    await assert.rejects(service.submit({ name: 'x', category: 'analysis', spec: { command: ['true'], cwd: 'rel', launcher: 'local' }, owner: 's1' }), isRpcError(-32602));
    await assert.rejects(service.submit({ name: 'x', category: 'analysis', spec: { command: ['true'], cwd, launcher: 'nope' }, owner: 's1' }), isRpcError(-32602));
    const job = await service.submit({ name: 'p', spec: { command: ['echo', 'uv sync'], cwd, launcher: 'local' }, owner: 's1' });
    assert.equal(job.category, 'prep');
    assert.equal((await terminal(service, job.id)).state, 'completed');
  } finally {
    service.close();
  }
});

// ---------------------------------------------------------------------------
// sbatch / watch with a fake Slurm (nothing real is executed)

interface FakeSlurm {
  slurm: Slurm;
  calls: string[][];
  /** squeue -j 中仍在队列的作业 → 状态 */
  queue: Map<string, string>;
  /** squeue -u 返回的全部作业行（计数用） */
  userJobs: string[];
  /** sacct 每个作业的行 "State|ExitCode" */
  acct: Map<string, string>;
  nextId: number;
  /** squeue 暂时故障（非 Invalid job id） */
  failQueue: boolean;
}

function fakeSlurm(): FakeSlurm {
  const f: FakeSlurm = { slurm: undefined as unknown as Slurm, calls: [], queue: new Map(), userJobs: [], acct: new Map(), nextId: 12345, failQueue: false };
  f.slurm = new Slurm(async (file, args) => {
    f.calls.push([file, ...args]);
    switch (file) {
      case 'sbatch': {
        const id = String(f.nextId++);
        f.queue.set(id, 'PENDING');
        return `${id}\n`;
      }
      case 'squeue': {
        if (f.failQueue) throw Object.assign(new Error('Command failed: squeue'), { stderr: 'slurm_load_jobs error: Socket timed out on send/recv operation' });
        const j = args.indexOf('-j');
        if (j < 0) return f.userJobs.map((l) => `${l}\n`).join('');
        const ids = (args[j + 1] ?? '').split(',');
        return ids
          .filter((id) => f.queue.has(id))
          .map((id) => `${id}|${f.queue.get(id)}|10:00|gpu01|a100\n`)
          .join('');
      }
      case 'sacct': {
        const j = args.indexOf('-j');
        const ids = (args[j + 1] ?? '').split(',');
        return ids
          .filter((id) => f.acct.has(id))
          .map((id) => `${id}|${f.acct.get(id)}\n`)
          .join('');
      }
      case 'scancel':
        return '';
      default:
        throw new Error(`unexpected command ${file}`);
    }
  });
  return f;
}

test('sbatch: job script content, sbatch args, NODE_FAIL without exit.json -> scheduler_only/infra', slurmOnly, async () => {
  const f = fakeSlurm();
  f.userJobs = ['999|RUNNING|1:00:00|n1|p'];
  const { service, cwd } = makeService({ slurm: f.slurm, maxActiveSchedulerJobs: 8 });
  try {
    const job = await service.submit({
      name: 'train big/model',
      category: 'formal',
      spec: { command: ['uv', 'run', 'python', 'train.py', '--tag', "it's"], cwd, launcher: 'sbatch', env: { FOO: 'a b' }, sbatch: { partition: 'a100', time: '01:00:00', gres: 'gpu:1' } },
      owner: 's1',
    });
    assert.deepEqual(job.handle, { slurmJobId: '12345' });
    assert.equal(job.state, 'running');
    const runDir = job.runDir!;
    const sb = f.calls.find((c) => c[0] === 'sbatch')!;
    assert.deepEqual(sb, ['sbatch', '--parsable', `--chdir=${cwd}`, '--export=ALL', '--partition=a100', '--gres=gpu:1', '--time=01:00:00', join(runDir, 'job.sbatch')]);
    const script = readFileSync(join(runDir, 'job.sbatch'), 'utf8');
    assert.match(script, /^#!\/bin\/bash\n/);
    assert.ok(script.includes(`#SBATCH --output=${join(runDir, 'slurm.out')}\n`));
    assert.ok(script.includes(`#SBATCH --job-name=train-big-model\n`));
    assert.ok(script.includes(`export FOO='a b'\n`));
    assert.ok(script.includes(`export PI_AO_LOG_LIB=${join(ROOT, 'lib', 'bash')}\n`));
    assert.ok(script.includes('export PI_AO_EXEC_ECHO=0\n'));
    const execLine = script.split('\n').find((l) => l.startsWith('exec '))!;
    assert.equal(
      execLine,
      `exec ${NODE_SHIM} ${AO_EXEC} --run ${runDir} --run-id ${runDir.split('/').pop()} -- uv run python train.py --tag 'it'\\''s'`,
    );
    assert.equal(statSync(join(runDir, 'job.sbatch')).mode & 0o777, 0o700);

    // 排队/运行中：等待
    f.queue.set('12345', 'RUNNING');
    await service.tick();
    assert.equal(service.store.getJob(job.id)!.state, 'running');
    // 离开队列，但 sacct 还没落账：继续等
    f.queue.delete('12345');
    await service.tick();
    assert.equal(service.store.getJob(job.id)!.state, 'running');
    // sacct 给出 NODE_FAIL，没有 exit.json
    f.acct.set('12345', 'NODE_FAIL|0:0');
    await service.tick();
    const done = service.store.getJob(job.id)!;
    assert.equal(done.state, 'failed');
    assert.equal(done.verdict, 'scheduler_only');
    assert.equal(done.failure, 'infra');
    assert.match(done.failureEvidence ?? '', /NODE_FAIL/);
    const term = events(service, job.id).find((e) => e.type === EventTypes.jobTerminal)!;
    assert.equal(term.payload['schedulerState'], 'NODE_FAIL');
    assert.equal(term.payload['launcher'], 'sbatch');
    assert.ok(service.store.sources(job.id).some((s) => s.source === 'slurm' && s.path === join(runDir, 'slurm.out')));
  } finally {
    service.close();
  }
});

test('template launcher: transient squeue failure keeps the task; allocation gone -> lost/infra', slurmOnly, async () => {
  const f = fakeSlurm();
  // argv 前缀是 `true`：它忽略后面的 ao-exec 命令，什么也不执行
  const { service, cwd } = makeService({ slurm: f.slurm, launchers: { rs: { argv: ['true', '{jobId}', '--cwd', '{cwd}', '--'], handle: { slurmJobId: '{jobId}' }, stop: null } } });
  try {
    const job = await service.submit({ name: 't', category: 'formal', spec: { command: 'true', cwd, launcher: 'rs', launcherArgs: { jobId: '777' } }, owner: 's1' });
    assert.deepEqual(job.handle, { launcher: 'rs', slurmJobId: '777' });
    f.queue.set('777', 'RUNNING');
    await service.tick();
    assert.equal(service.store.getJob(job.id)!.state, 'running');
    f.failQueue = true;
    await service.tick();
    assert.equal(service.store.getJob(job.id)!.state, 'running');
    f.failQueue = false;
    // 不支持停止的模板：报错且不留下 stopRequested
    await assert.rejects(service.stopJob(job.id, true), /does not support stopping/);
    assert.equal(service.store.getJob(job.id)!.stopRequested, false);
    f.queue.delete('777');
    await service.tick();
    const done = service.store.getJob(job.id)!;
    assert.equal(done.state, 'lost');
    assert.equal(done.verdict, 'allocation_gone_without_exit');
    assert.equal(done.failure, 'infra');
  } finally {
    service.close();
  }
});

test('sbatch: job cap rejects submit with conflict', slurmOnly, async () => {
  const f = fakeSlurm();
  f.userJobs = ['777|RUNNING|1:00:00|n1|p'];
  const { service, cwd } = makeService({ slurm: f.slurm, maxActiveSchedulerJobs: 1 });
  try {
    await assert.rejects(
      service.submit({ name: 'j', category: 'formal', spec: { command: 'true', cwd, launcher: 'sbatch' }, owner: 's1' }),
      (e: unknown) => e instanceof RpcError && e.code === -32009 && /1\/1/.test(e.message),
    );
    assert.ok(!f.calls.some((c) => c[0] === 'sbatch'));
    assert.equal(service.store.listJobs().length, 0);
    // local 不占调度器名额
    const local = await service.submit({ name: 'l', category: 'analysis', spec: { command: ['true'], cwd, launcher: 'local' }, owner: 's1' });
    assert.equal(local.state, 'running');
    await terminal(service, local.id);
  } finally {
    service.close();
  }
});

test('sbatch: stop requires approval, then scancel through the Slurm runner', slurmOnly, async () => {
  const f = fakeSlurm();
  const { service, cwd } = makeService({ slurm: f.slurm });
  try {
    const job = await service.submit({ name: 'j', category: 'formal', spec: { command: 'true', cwd, launcher: 'sbatch' }, owner: 's1' });
    await assert.rejects(service.stopJob(job.id, false), isRpcError(-32003));
    assert.equal(service.store.getJob(job.id)!.stopRequested, false);
    assert.ok(!f.calls.some((c) => c[0] === 'scancel'));
    await service.stopJob(job.id, true);
    assert.deepEqual(f.calls.filter((c) => c[0] === 'scancel'), [['scancel', '12345']]);
    assert.equal(service.store.getJob(job.id)!.stopRequested, true);
    f.queue.delete('12345');
    f.acct.set('12345', 'CANCELLED by 1000|0:15');
    await service.tick();
    const done = service.store.getJob(job.id)!;
    assert.equal(done.state, 'killed');
    assert.equal(done.verdict, 'scheduler_only');
    assert.equal(done.failure, undefined);
  } finally {
    service.close();
  }
});

test('watch: slurm job terminal from sacct; stopping a watch never scancels', async () => {
  const f = fakeSlurm();
  const { service } = makeService({ slurm: f.slurm });
  try {
    assert.throws(() => service.attach({ name: 'w', watch: {}, owner: 's1' }), isRpcError(-32602));
    const w = service.attach({ name: 'w', watch: { slurm: { jobId: '4242' } }, owner: 's1' });
    assert.equal(w.kind, 'watch');
    f.acct.set('4242', 'RUNNING|0:0');
    await service.tick();
    assert.equal(service.store.getJob(w.id)!.state, 'running');
    f.acct.set('4242', 'COMPLETED|0:0');
    await service.tick();
    const done = service.store.getJob(w.id)!;
    assert.equal(done.state, 'completed');
    assert.equal(done.verdict, 'scheduler_only');

    const arr = service.attach({ name: 'arr', watch: { slurm: { jobId: '5000', arrayTaskId: 3 } }, owner: 's1' });
    f.acct.set('5000_3', 'OUT_OF_MEMORY|0:125');
    await service.tick();
    const oom = service.store.getJob(arr.id)!;
    assert.equal(oom.state, 'failed');
    assert.equal(oom.failure, 'resource');

    const w2 = service.attach({ name: 'w2', watch: { slurm: { jobId: '4243' } }, owner: 's1' });
    const stopped = await service.stopJob(w2.id, false);
    assert.equal(stopped.state, 'killed');
    assert.equal(stopped.verdict, 'stopped');
    assert.ok(!f.calls.some((c) => c[0] === 'scancel'));
  } finally {
    service.close();
  }
});

// ---------------------------------------------------------------------------
// events.subscribe over an in-memory RpcPeer pair

function makeDuplex(readFrom: PassThrough, writeTo: PassThrough): Duplex {
  const d = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      writeTo.write(chunk);
      cb();
    },
  });
  readFrom.on('data', (chunk) => d.push(chunk));
  return d;
}

test('events.subscribe pushes the backlog then new events', async () => {
  const f = fakeSlurm();
  const { service } = makeService({ slurm: f.slurm });
  const a = new PassThrough();
  const b = new PassThrough();
  const server = new RpcPeer(makeDuplex(b, a), service.handlers(), 'server');
  const client = new RpcPeer(makeDuplex(a, b), new Map(), 'client');
  try {
    const w1 = service.attach({ name: 'w1', watch: { slurm: { jobId: '1' } }, owner: 's1' });
    await service.stopJob(w1.id, false); // 产生一条历史事件
    const received: AoEvent[] = [];
    let wake: (() => void) | undefined;
    client.onNotification('events.push', (p) => {
      received.push(...(p as AoEvent[]));
      wake?.();
    });
    const waitFor = async (n: number): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (received.length < n) {
        if (Date.now() > deadline) throw new Error(`only ${received.length} events`);
        await new Promise<void>((r) => {
          wake = r;
          setTimeout(r, 50);
        });
      }
    };
    assert.deepEqual(await client.call('events.subscribe', { sinceSeq: 0 }), { ok: true });
    await waitFor(1);
    assert.equal(received[0]!.subject.job, w1.id);
    assert.equal(received[0]!.type, EventTypes.jobTerminal);
    const w2 = service.attach({ name: 'w2', watch: { slurm: { jobId: '2' } }, owner: 's1' });
    await service.stopJob(w2.id, false);
    await waitFor(2);
    assert.equal(received[1]!.subject.job, w2.id);
    assert.ok(received[1]!.seq > received[0]!.seq);
    // events.since 也能拉到
    const since = (await client.call('events.since', { sinceSeq: received[0]!.seq })) as AoEvent[];
    assert.deepEqual(since.map((e) => e.id), [received[1]!.id]);
  } finally {
    client.close();
    server.close();
    service.close();
  }
});
