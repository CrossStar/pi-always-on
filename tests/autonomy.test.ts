import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubStore } from '../src/kernel/hub/store.ts';
import type { ApprovalRequest, PackContext } from '../src/kernel/hub/interfaces.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';
import { MatrixScheduler } from '../src/packs/research/matrix.ts';
import { Autonomy, appendOverrides, combinations, profileHash, validateProfile, windowAround, type AutonomyProfile } from '../src/packs/research/autonomy.ts';

interface Call {
  exec: string;
  method: string;
  params: Record<string, unknown>;
}

function setup() {
  const store = new HubStore(join(mkdtempSync(join(tmpdir(), 'ao-auto-')), 'hub.db'));
  const calls: Call[] = [];
  const approvals: ApprovalRequest[] = [];
  const notes: { title: string; severity: string }[] = [];
  let n = 0;
  const jobs = new Map<string, Record<string, unknown>>();
  const ctx: PackContext = {
    store,
    defaultExec: 'moon',
    call: async <T,>(exec: string, method: string, params?: unknown): Promise<T> => {
      calls.push({ exec, method, params: (params ?? {}) as Record<string, unknown> });
      if (method === 'exec.submit') {
        const id = `j_${++n}`;
        jobs.set(id, { ...(params as Record<string, unknown>), id, attempt: (params as { attempt?: number }).attempt ?? 1 });
        return { id } as T;
      }
      if (method === 'exec.job') return { job: jobs.get(String((params as { id: string }).id)) } as T;
      return {} as T;
    },
    requestApproval: (req) => {
      approvals.push(req);
      return { id: `a_${approvals.length}` } as ReturnType<PackContext['requestApproval']>;
    },
    emit: () => undefined,
    notify: (m) => notes.push({ title: m.title, severity: m.severity }),
    presenceOf: () => 'offline',
    log: () => undefined,
  };
  const matrices = new MatrixScheduler();
  matrices.init(ctx);
  const auto = new Autonomy(matrices);
  auto.init(ctx);
  return { store, ctx, calls, approvals, notes, matrices, auto, jobs };
}

const base: AutonomyProfile = {
  level: 'L3',
  window: '23:00-08:30',
  budget: { gpuHours: 10 },
  engineParams: [{ key: 'micro_batch_size', initial: 8, pair: 'grad_accum', pairInitial: 4 }],
  explore: { project: '/p', base: { command: ['python', 'train.py'], cwd: '/p', launcher: 'sbatch', sbatch: { gres: 'gpu:general:2' } }, space: { lr: [1e-5, 3e-5], kl: [0, 0.01] }, maxRuns: 3, stopOwnIfDiverged: true },
};

const ev = (type: string, job: string, payload: Record<string, unknown>): AoEvent => ({ seq: 1, id: `e_${Math.random()}`, origin: 'moon', dedupeKey: 'k', type, severity: 'info', subject: { job }, payload, owner: 't_x', user: 'me', createdAt: 0 });

test('pure helpers', () => {
  assert.equal(combinations({ a: [1, 2], b: ['x', 'y'] }).length, 4);
  assert.deepEqual(appendOverrides(['python', 't.py'], { lr: 1e-5 }), ['python', 't.py', 'lr=0.00001']);
  assert.equal(appendOverrides('python t.py', { a: 1 }), 'python t.py a=1');
  assert.deepEqual(validateProfile({ ...base, level: 'L0' }), ['level must be L1, L2 or L3']);
  const { explore: _drop, ...noExplore } = base;
  void _drop;
  assert.ok(validateProfile(noExplore).some((e) => e.includes('explore')));
  assert.equal(profileHash(base), profileHash(JSON.parse(JSON.stringify(base)) as AutonomyProfile));
  const at = new Date(2026, 11, 6, 1, 0).getTime(); // 凌晨 1 点：落在前一晚开始的窗口里
  const w = windowAround('23:00-08:30', at);
  assert.ok(w.start < at && at < w.end);
  const day = new Date(2026, 11, 6, 15, 0).getTime();
  const w2 = windowAround('23:00-08:30', day);
  assert.ok(w2.start > day);
});

test('L3 night: window starts, queue refill, explore within space, budget, OOM engine params, divergence stop, window end', async () => {
  const { ctx, calls, auto, matrices, notes, jobs } = setup();
  // 一个排队的矩阵
  const m = matrices.create({ name: 'queued', exec: 'moon', owner: 't_x', user: 'me', category: 'formal', base: { command: ['true'], cwd: '/p', launcher: 'local' }, cells: [{ key: 'a' }], concurrency: 1 });
  matrices.setStatus(m.id, 'paused', 'queued');
  const night = new Date(2026, 11, 5, 23, 30).getTime();
  auto.confirm({ ...base, queue: [{ matrix: m.id }] }, 't_x', 'me', night - 3_600_000);
  assert.equal(auto.level(), 'L0', 'not active before the window');
  await auto.tick(ctx, night);
  assert.equal(auto.level(), 'L3');
  assert.equal(matrices.matrix(m.id)?.status, 'active', 'queue item started');
  // 队列项的格子提交（由矩阵调度器负责）
  await matrices.tick(ctx, night);
  const cellJob = calls.find((c) => c.method === 'exec.submit');
  assert.ok(cellJob);
  // 格子结束后队列空 → 探索
  const cellId = 'j_1';
  matrices.onTerminal(ev('research.job.terminal', cellId, { state: 'completed' }), ctx);
  await auto.tick(ctx, night + 60_000);
  const explore = calls.filter((c) => c.method === 'exec.submit' && c.params['category'] === 'explore');
  assert.equal(explore.length, 1);
  const spec = explore[0]!.params['spec'] as { command: string[]; env: Record<string, string> };
  assert.ok(spec.command.includes('kl=0'));
  assert.equal(spec.env['AO_EXPLORE'], '1');
  assert.match(spec.env['AO_OUTPUT_DIR'] ?? '', /outputs\/agent\//);
  const exploreJob = 'j_2';
  // 发散 → 停掉自己创建的探索作业
  await auto.onEvent({ ...ev('research.job.alert', exploreJob, { rule: 'nonfinite', msg: 'loss nan' }), type: 'research.job.alert' }, ctx);
  assert.ok(calls.some((c) => c.method === 'exec.stop' && c.params['id'] === exploreJob && c.params['approved'] === true));
  // 不碰非自主创建的作业
  await auto.onEvent({ ...ev('research.job.alert', 'j_other', { rule: 'nonfinite' }), type: 'research.job.alert' }, ctx);
  assert.ok(!calls.some((c) => c.method === 'exec.stop' && c.params['id'] === 'j_other'));
  // OOM → 引擎参数减半、配对参数加倍后重跑
  jobs.set('j_oom', { id: 'j_oom', name: 'x', category: 'formal', spec: { command: ['python', 'train.py'], cwd: '/p', launcher: 'sbatch' }, attempt: 1, owner: 't_x', user: 'me' });
  await auto.onEvent(ev('research.job.terminal', 'j_oom', { state: 'failed', failure: 'resource', evidence: 'CUDA out of memory' }), ctx);
  const oom = calls.filter((c) => c.method === 'exec.submit').at(-1)!;
  assert.deepEqual((oom.params['spec'] as { command: string[] }).command.slice(-2), ['micro_batch_size=4', 'grad_accum=8']);
  // 预算用尽 → 不再提交，并通知一次
  const before = calls.filter((c) => c.method === 'exec.submit').length;
  await auto.tick(ctx, night + 6 * 3_600_000); // 运行中的探索作业按 2 GPU 记账：6h → 12 GPU 小时 > 10
  await auto.tick(ctx, night + 6 * 3_600_000 + 1_000);
  assert.equal(calls.filter((c) => c.method === 'exec.submit').length, before);
  assert.equal(notes.filter((x) => x.title.includes('预算')).length, 1);
  // 窗口结束 → 回到 L0 并汇报
  await auto.tick(ctx, night + 10 * 3_600_000);
  assert.equal(auto.level(), 'L0');
  assert.ok(notes.some((x) => x.title.includes('自主窗口结束')));
});

test('bedtime reminder offers re-arming the last confirmed profile; rearm only accepts confirmed hashes', async () => {
  const { ctx, approvals, auto } = setup();
  const evening = new Date(2026, 11, 5, 12, 0).getTime();
  const { hash } = auto.confirm(base, 't_x', 'me', evening);
  auto.off('test');
  const before = new Date(2026, 11, 5, 22, 55).getTime();
  await auto.tick(ctx, before);
  await auto.tick(ctx, before + 1_000);
  assert.equal(approvals.length, 1);
  assert.deepEqual(approvals[0]!.action, { type: 'autonomy.rearm', hash });
  assert.throws(() => auto.rearm('deadbeef'), /unknown or unconfirmed/);
  auto.rearm(hash, before);
  await auto.tick(ctx, new Date(2026, 11, 5, 23, 5).getTime());
  assert.equal(auto.level(), 'L3');
});
