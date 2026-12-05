import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventTypes, type AoEvent } from '../src/kernel/domain/event.ts';
import type { JobCategory, JobRecord, JobState, RunSpec } from '../src/packs/research/domain/job.ts';
import type { WatchRule } from '../src/packs/research/domain/watch.ts';
import { createMonitor, estimateRemainingSec, parseBeegfsQuota, parseDf, type MonitorOptions } from '../src/packs/research/exec/monitor.ts';
import { Slurm } from '../src/packs/research/exec/slurm.ts';
import { ExecStore } from '../src/packs/research/exec/store.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

interface Harness {
  store: ExecStore;
  now: number;
  events: AoEvent[];
  squeue: string;
  squeueCalls: string[][];
  commands: string[][];
  df: string;
  files: Map<string, { size: number; mtimeMs: number }>;
  tick(monitor: ReturnType<typeof createMonitor>): Promise<AoEvent[]>;
  monitor(over?: Partial<MonitorOptions>): ReturnType<typeof createMonitor>;
  job(id: string, over: { category?: JobCategory; state?: JobState; watch?: WatchRule[]; launcher?: string; handle?: Record<string, string | number>; startedAt?: number; createdAt?: number }): void;
  metrics(id: string, data: { metrics?: Record<string, unknown>; progress?: unknown }): void;
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'ao-monitor-'));
  const h: Harness = {
    store: new ExecStore(join(dir, 'exec.db'), 'test'),
    now: Date.parse('2026-12-06T10:00:00Z'),
    events: [],
    squeue: '',
    squeueCalls: [],
    commands: [],
    df: '',
    files: new Map(),
    async tick(monitor) {
      const before = h.events.length;
      const slurm = new Slurm(async (file, args) => {
        if (file === 'squeue') {
          h.squeueCalls.push(args);
          return h.squeue;
        }
        throw new Error(`unexpected ${file}`);
      });
      await monitor.onTick({
        store: h.store,
        slurm,
        now: h.now,
        activeJobs: h.store.listJobs({ active: true }),
        emit: (job, type, severity, dedupeKey, payload) => {
          const subject = job === undefined ? {} : { job: job.id };
          const ev = h.store.appendEvent({ type, severity, dedupeKey, subject, payload, owner: job?.owner ?? 'system', user: 'u' });
          if (ev !== undefined) h.events.push(ev);
        },
      });
      return h.events.slice(before);
    },
    monitor(over = {}) {
      return createMonitor({
        runsRoot: dir,
        user: 'alice',
        runCommand: async (file, args) => {
          h.commands.push([file, ...args]);
          if (file === 'df') return h.df;
          throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
        },
        statFile: (p) => h.files.get(p),
        ...over,
      });
    },
    job(id, over) {
      const spec: RunSpec = { command: ['true'], cwd: dir, launcher: over.launcher ?? 'local' };
      if (over.watch !== undefined) spec.watch = over.watch;
      const rec: Omit<JobRecord, 'createdAt'> & { createdAt?: number } = {
        id,
        name: `name-${id}`,
        kind: 'run',
        category: over.category ?? 'check',
        spec,
        state: over.state ?? 'running',
        verdict: undefined,
        failure: undefined,
        failureEvidence: undefined,
        runDir: undefined,
        handle: over.handle ?? { pid: 1 },
        attempt: 1,
        owner: 'sess',
        user: 'u',
        brief: undefined,
        matrix: undefined,
        startedAt: undefined,
        endedAt: undefined,
        exitCode: undefined,
        summary: undefined,
        createdAt: over.createdAt ?? h.now,
      };
      h.store.insertJob(rec);
      if (over.startedAt !== undefined) h.store.patchJob(id, { startedAt: over.startedAt });
    },
    metrics(id, data) {
      // updatedAt 取 Date.now()：保证两次写入的版本号不同
      const prev = h.store.metrics(id)?.updatedAt;
      while (Date.now() === prev) {
        /* spin */
      }
      h.store.saveMetrics(id, data);
    },
  };
  return h;
}

const alerts = (evs: AoEvent[], rule?: string): AoEvent[] => evs.filter((e) => e.type === EventTypes.jobAlert && (rule === undefined || e.payload['rule'] === rule));

test('parsers and ETA', () => {
  assert.deepEqual(parseDf('Filesystem 1024-blocks Used Available Capacity Mounted on\nbeegfs_nodev 100 95 5 95% /mnt/home\n'), {
    filesystem: 'beegfs_nodev',
    usedRatio: 0.95,
    mount: '/mnt/home',
  });
  assert.equal(parseDf('garbage'), undefined);
  assert.deepEqual(parseBeegfsQuota('name,id,size,hard,files,hard\nalice,1000,900,1000,10,unlimited\n'), { space: 0.9, usedBytes: 900, hardBytes: 1000 });
  assert.equal(estimateRemainingSec({ eta: 120 }, 10), 120);
  assert.equal(estimateRemainingSec({ done: 10, total: 100, rate: 2 }, 10), 45);
  assert.equal(estimateRemainingSec({ done: 10, total: 100 }, 100), 900);
  assert.equal(estimateRemainingSec({ done: 0 }, 100), undefined);
});

test('metric watch: one alert per episode, cleared, then re-fires', async () => {
  const h = harness();
  const m = h.monitor();
  h.job('j1', { watch: [{ metric: 'loss', rule: 'above', threshold: 5 }] });
  h.metrics('j1', { metrics: { train: { loss: 1 } } });
  assert.equal(alerts(await h.tick(m)).length, 0);

  h.metrics('j1', { metrics: { train: { loss: 10 } } });
  const first = alerts(await h.tick(m));
  assert.equal(first.length, 1);
  assert.equal(first[0]?.severity, 'warn');
  assert.equal(first[0]?.payload['rule'], 'above');
  assert.equal(first[0]?.payload['metric'], 'train.loss');
  assert.equal(first[0]?.payload['name'], 'name-j1');
  assert.match(String(first[0]?.payload['msg']), /above 5/);

  // 持续成立：不重复
  h.metrics('j1', { metrics: { train: { loss: 11 } } });
  assert.equal(alerts(await h.tick(m)).length, 0);
  assert.equal(alerts(await h.tick(m)).length, 0);

  h.metrics('j1', { metrics: { train: { loss: 1 } } });
  const cleared = alerts(await h.tick(m));
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0]?.severity, 'info');
  assert.equal(cleared[0]?.payload['cleared'], true);

  h.metrics('j1', { metrics: { train: { loss: 12 } } });
  const again = alerts(await h.tick(m));
  assert.equal(again.length, 1);
  assert.equal(again[0]?.severity, 'warn');
  assert.notEqual(again[0]?.dedupeKey, first[0]?.dedupeKey);

  // 重启（新的监控器，同一份数据）：同一情节的去重键不变，不会再发
  const m2 = h.monitor();
  assert.equal(alerts(await h.tick(m2)).length, 0);
});

test('nonfinite: stored NaN (null) triggers', async () => {
  const h = harness();
  const m = h.monitor();
  h.job('j1', { watch: [{ metric: 'kl', rule: 'nonfinite' }] });
  h.metrics('j1', { metrics: { 'actor/kl': Number.NaN } });
  const evs = alerts(await h.tick(m), 'nonfinite');
  assert.equal(evs.length, 1);
  assert.equal(evs[0]?.payload['value'], 'NaN');
});

test('stall: formal job with no log/metric change alerts once and clears on resume', async () => {
  const h = harness();
  const m = h.monitor({ stallMinutes: 30 });
  const log = '/runs/j1/stdout.log';
  h.files.set(log, { size: 10, mtimeMs: h.now });
  h.job('j1', { category: 'formal', startedAt: h.now });
  h.store.setSource('j1', 'stdout', log, 'file');
  h.job('j2', { category: 'check', startedAt: h.now }); // 默认不检查 check 类
  h.job('j3', { category: 'check', startedAt: h.now, watch: [{ rule: 'stalled', minutes: 10 }] });
  h.job('j4', { category: 'formal' }); // 还没开始（排队中）

  assert.equal(alerts(await h.tick(m), 'stalled').length, 0);
  h.now += 11 * MIN;
  const early = alerts(await h.tick(m), 'stalled');
  assert.deepEqual(early.map((e) => e.subject.job), ['j3']);

  h.now += 20 * MIN;
  const evs = alerts(await h.tick(m), 'stalled');
  assert.deepEqual(evs.map((e) => e.subject.job), ['j1']);
  assert.equal(evs[0]?.payload['idleMinutes'], 31);
  h.now += 5 * MIN;
  assert.equal(alerts(await h.tick(m), 'stalled').length, 0);

  h.files.set(log, { size: 20, mtimeMs: h.now });
  const cleared = alerts(await h.tick(m), 'stalled');
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0]?.payload['cleared'], true);
  assert.equal(cleared[0]?.severity, 'info');
});

test('walltime: alerts once when ETA exceeds time left, after 15 min, with batched squeue', async () => {
  const h = harness();
  const m = h.monitor();
  h.job('late', { launcher: 'sbatch', handle: { slurmJobId: '123' }, startedAt: h.now - 20 * MIN });
  h.job('ok', { launcher: 'sbatch', handle: { slurmJobId: '124' }, startedAt: h.now - 20 * MIN });
  h.job('young', { launcher: 'sbatch', handle: { slurmJobId: '125' }, startedAt: h.now - 5 * MIN });
  h.metrics('late', { progress: { done: 10, total: 100, rate: 0.01 } }); // 9000 s
  h.metrics('ok', { progress: { done: 90, total: 100, eta: 600 } });
  h.metrics('young', { progress: { done: 1, total: 100, rate: 0.001 } });
  h.squeue = '123|RUNNING|1:00:00|n1|gpu\n124|RUNNING|1:00:00|n2|gpu\n125|RUNNING|1:00:00|n3|gpu\n';

  const evs = alerts(await h.tick(m), 'walltime');
  assert.equal(evs.length, 1);
  assert.equal(evs[0]?.subject.job, 'late');
  assert.equal(evs[0]?.payload['etaSec'], 9000);
  assert.equal(evs[0]?.payload['timeLeftSec'], 3600);
  assert.equal(evs[0]?.payload['deadlineAt'], h.now + 3600_000);
  assert.equal(h.squeueCalls.length, 1);
  assert.ok(h.squeueCalls[0]?.includes('123,124'));

  h.now += MIN;
  assert.equal(alerts(await h.tick(m), 'walltime').length, 0);
  assert.equal(h.squeueCalls.length, 1); // 5 分钟内不重复查询
  h.now += 5 * MIN;
  assert.equal(alerts(await h.tick(m), 'walltime').length, 0);
  assert.equal(h.squeueCalls.length, 2);
});

test('resource checks: idle allocation, quota, stale admitting; hourly', async () => {
  const h = harness();
  const m = h.monitor();
  // 分配 777：最后一个任务 7 小时前结束；分配 778：有正在运行的任务
  h.job('t1', { launcher: 'rs', state: 'completed', handle: { launcher: 'rs', slurmJobId: '777' }, createdAt: h.now - 9 * HOUR });
  h.store.patchJob('t1', { endedAt: h.now - 7 * HOUR });
  h.job('t2', { launcher: 'rs', handle: { launcher: 'rs', slurmJobId: '778' }, startedAt: h.now - HOUR, createdAt: h.now - 8 * HOUR });
  h.job('t3', { launcher: 'rs', state: 'completed', handle: { launcher: 'rs', slurmJobId: '778' }, createdAt: h.now - 9 * HOUR });
  h.store.patchJob('t3', { endedAt: h.now - 8 * HOUR });
  // 分配 779：只空闲 2 小时
  h.job('t4', { launcher: 'rs', state: 'failed', handle: { launcher: 'rs', slurmJobId: '779' }, createdAt: h.now - 3 * HOUR });
  h.store.patchJob('t4', { endedAt: h.now - 2 * HOUR });
  h.job('adm', { state: 'admitting', createdAt: h.now - 15 * MIN });
  h.squeue = '777|RUNNING|10:00:00|n1|gpu\n';
  h.df = 'Filesystem 1024-blocks Used Available Capacity Mounted on\nbeegfs_nodev 100 95 5 95% /mnt/home\n';

  const evs = (await h.tick(m)).filter((e) => e.type === EventTypes.resourceReminder);
  const byRule = (rule: string) => evs.filter((e) => e.payload['rule'] === rule);
  assert.equal(byRule('idle_allocation').length, 1);
  assert.equal(byRule('idle_allocation')[0]?.payload['allocation'], '777');
  assert.equal(byRule('idle_allocation')[0]?.subject.job, 't1');
  assert.equal(byRule('idle_allocation')[0]?.severity, 'info');
  assert.deepEqual(h.squeueCalls.at(-1)?.slice(-2), ['-j', '777']);
  assert.equal(byRule('quota').length, 1);
  assert.equal(byRule('quota')[0]?.payload['usedPercent'], 95);
  assert.equal(byRule('stale_run').length, 1);
  assert.equal(byRule('stale_run')[0]?.subject.job, 'adm');
  // beegfs-ctl 不存在：之后不再尝试
  assert.equal(h.commands.filter((c) => c[0] === 'beegfs-ctl').length, 1);

  // 一小时内不重复检查
  const calls = h.commands.length;
  h.now += 10 * MIN;
  assert.equal((await h.tick(m)).length, 0);
  assert.equal(h.commands.length, calls);

  // 一小时后再查：同一情节不重复提醒
  h.now += HOUR;
  assert.equal((await h.tick(m)).filter((e) => e.type === EventTypes.resourceReminder).length, 0);
  assert.equal(h.commands.filter((c) => c[0] === 'beegfs-ctl').length, 1);

  // 配额回落后再超过：新的提醒
  h.df = 'Filesystem 1024-blocks Used Available Capacity Mounted on\nbeegfs_nodev 100 50 50 50% /mnt/home\n';
  h.now += HOUR;
  await h.tick(m);
  h.df = 'Filesystem 1024-blocks Used Available Capacity Mounted on\nbeegfs_nodev 100 97 3 97% /mnt/home\n';
  h.now += HOUR;
  const again = (await h.tick(m)).filter((e) => e.payload['rule'] === 'quota');
  assert.equal(again.length, 1);
  assert.equal(again[0]?.payload['usedPercent'], 97);
});
