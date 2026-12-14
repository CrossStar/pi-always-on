// 失败后的恢复动作（D20、D25、D26）：external 矩阵的 retryCells、从 checkpoint 续跑、续跑/重跑二选一审批。
// 假的 PackContext：exec 调用只记录并返回预设结果。另含 manifest 适配器与命令改写的单元测试。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubStore } from '../src/kernel/hub/store.ts';
import type { ApprovalRequest, PackContext } from '../src/kernel/hub/interfaces.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';
import { ResearchHubPack, resumePolicy } from '../src/packs/research/hub-pack.ts';
import { JobAdapters, MatrixManifestAdapter } from '../src/packs/research/exec/adapters.ts';
import { matrixNameFromCommand, projectCapabilities, retryCellsCommand } from '../src/packs/research/exec/projects.ts';

interface Call {
  exec: string;
  method: string;
  params: Record<string, unknown>;
}

function setup(caps: { retryCell?: boolean; resume?: boolean } = {}) {
  const store = new HubStore(join(mkdtempSync(join(tmpdir(), 'ao-recover-')), 'hub.db'));
  const calls: Call[] = [];
  const approvals: ApprovalRequest[] = [];
  const notes: { title: string; severity: string }[] = [];
  const emitted: { type: string; payload: Record<string, unknown> }[] = [];
  let n = 0;
  const jobs = new Map<string, Record<string, unknown>>();
  const ctx: PackContext = {
    store,
    defaultExec: 'moon',
    call: async <T,>(exec: string, method: string, params?: unknown): Promise<T> => {
      const p = (params ?? {}) as Record<string, unknown>;
      calls.push({ exec, method, params: p });
      if (method === 'exec.submit' || method === 'exec.retryCells') {
        const id = `j_${++n}`;
        jobs.set(id, { ...p, id, attempt: (p['attempt'] as number | undefined) ?? 1, runDir: `/runs/${id}` });
        return { id } as T;
      }
      if (method === 'exec.job') return { job: jobs.get(String(p['id'])) } as T;
      if (method === 'exec.capabilities') return { retryCell: caps.retryCell === true, resume: caps.resume === true } as T;
      return {} as T;
    },
    requestApproval: (req) => {
      approvals.push(req);
      return { id: `a_${approvals.length}` } as ReturnType<PackContext['requestApproval']>;
    },
    emit: (e) => {
      emitted.push({ type: e.type, payload: e.payload });
      return undefined;
    },
    notify: (m) => notes.push({ title: m.title, severity: m.severity }),
    presenceOf: () => 'offline',
    log: () => undefined,
  };
  const pack = new ResearchHubPack();
  pack.init(ctx);
  /** 一个已结束的作业（exec 侧的记录）。 */
  const seedJob = (id: string, extra: Record<string, unknown> = {}): void => {
    jobs.set(id, {
      id,
      name: 'train',
      category: 'formal',
      spec: { command: ['python', 'train.py'], cwd: '/proj', launcher: 'sbatch', env: { A: '1' } },
      attempt: 1,
      owner: 'o',
      user: 'u',
      runDir: `/runs/${id}`,
      ...extra,
    });
  };
  return { store, ctx, pack, calls, approvals, notes, emitted, jobs, seedJob };
}

function infraTerminal(jobId: string, subject: Partial<AoEvent['subject']> = {}, payload: Record<string, unknown> = {}): AoEvent {
  return {
    seq: 1,
    id: `e_${jobId}`,
    origin: 'moon',
    type: 'research.job.terminal',
    severity: 'error',
    dedupeKey: `job:${jobId}:terminal`,
    subject: { job: jobId, ...subject },
    payload: { name: 'train', state: 'failed', failure: 'infra', evidence: 'sacct State=NODE_FAIL', attempt: 1, durationMs: 600_000, ...payload },
    owner: 'o',
    user: 'u',
    createdAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 续跑（D26）

test('resumePolicy: auto by default; ask only when the brief says retryInfra ask or allowAutoResume false; overrides win', () => {
  assert.equal(resumePolicy(undefined), 'auto');
  assert.equal(resumePolicy({ fields: { retryInfra: 'auto' } }), 'auto');
  assert.equal(resumePolicy({ fields: { retryInfra: 'ask' } }), 'ask');
  assert.equal(resumePolicy({ fields: { allowAutoResume: false } }), 'ask');
  assert.equal(resumePolicy({ fields: { allowAutoResume: true } }), 'auto');
  assert.equal(resumePolicy({ fields: { retryInfra: 'ask' } }, { allowAutoResume: true }), 'auto');
});

test('resume-capable project: infra failure resumes from the checkpoint automatically (no approval); retryInfra ask asks retry-or-resume in plain words', async () => {
  const s = setup({ resume: true });
  const brief = s.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: {} });
  s.seedJob('j_old', { brief: brief.id });
  await s.pack.onEvent(infraTerminal('j_old', { brief: brief.id }), s.ctx);
  assert.equal(s.approvals.length, 0);
  const submit = s.calls.find((c) => c.method === 'exec.submit');
  assert.equal((submit?.params['spec'] as { env: Record<string, string> }).env['AO_RESUME'], '1');

  const s2 = setup({ resume: true });
  const ask = s2.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { retryInfra: 'ask' } });
  s2.seedJob('j_old', { brief: ask.id });
  await s2.pack.onEvent(infraTerminal('j_old', { brief: ask.id }), s2.ctx);
  assert.equal(s2.calls.filter((c) => c.method === 'exec.submit').length, 0, 'no automatic resubmission');
  assert.equal(s2.approvals.length, 1);
  const a = s2.approvals[0]!;
  assert.equal(a.action['type'], 'retry-or-resume');
  assert.deepEqual((a.action['choices'] as { value: string }[]).map((c) => c.value), ['resume', 'restart']);
  assert.ok(a.cost?.includes('10 分钟'), 'elapsed time in the cost line');
  assert.match(a.what ?? '', /接着跑，或者从头重跑/);
  assert.match(a.why ?? '', /交代单要求/);
  assert.ok(a.ifDenied !== undefined);
  assert.equal(a.kind, 'ops');
});

test('brief field resume: true declares the capability without a project file', async () => {
  const s = setup({ resume: false });
  const brief = s.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { resume: true, retryInfra: 'ask' } });
  s.seedJob('j_old', { brief: brief.id });
  await s.pack.onEvent(infraTerminal('j_old', { brief: brief.id }), s.ctx);
  assert.equal(s.approvals[0]?.action['type'], 'retry-or-resume');
});

test('allowAutoResume: resubmits with AO_RESUME env, resumedFrom and attempt + 1; the cell is marked', async () => {
  const s = setup({ resume: true });
  const brief = s.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { allowAutoResume: true } });
  const m = s.pack.matrices.create({ name: 'm', exec: 'moon', owner: 'o', user: 'u', brief: brief.id, category: 'formal', base: { command: ['python', 'train.py'], cwd: '/proj', launcher: 'sbatch' }, cells: [{ key: 'c0' }], concurrency: 1 });
  s.pack.matrices.rebindCell(m.id, 'c0', 'j_old');
  s.seedJob('j_old', { brief: brief.id, matrix: { id: m.id, cell: 'c0' } });
  await s.pack.onEvent(infraTerminal('j_old', { brief: brief.id, matrix: m.id }), s.ctx);
  assert.equal(s.approvals.length, 0);
  const submit = s.calls.find((c) => c.method === 'exec.submit');
  assert.ok(submit !== undefined);
  const spec = submit.params['spec'] as { env: Record<string, string>; resumedFrom: { jobId: string; runDir: string } };
  assert.equal(spec.env['AO_RESUME'], '1');
  assert.equal(spec.env['AO_RESUME_FROM_RUN'], '/runs/j_old');
  assert.equal(spec.env['A'], '1', 'original env kept');
  assert.deepEqual(spec.resumedFrom, { jobId: 'j_old', runDir: '/runs/j_old' });
  assert.equal(submit.params['attempt'], 2);
  const cell = s.pack.matrices.cells(m.id)[0]!;
  assert.equal(cell.resumedFrom, 'j_old');
  assert.equal(cell.state, 'running');
  assert.notEqual(cell.jobId, 'j_old');
});

test('retry-or-resume action: choice restart re-runs unchanged and clears resumedFrom; bad choice rejected', async () => {
  const s = setup();
  const m = s.pack.matrices.create({ name: 'm', exec: 'moon', owner: 'o', user: 'u', category: 'formal', base: { command: ['x'], cwd: '/proj', launcher: 'local' }, cells: [{ key: 'c0' }], concurrency: 1 });
  s.pack.matrices.rebindCell(m.id, 'c0', 'j_old');
  s.pack.matrices.markResumed(m.id, 'c0', 'j_older');
  s.seedJob('j_old', { matrix: { id: m.id, cell: 'c0' } });
  await s.pack.executeAction({ type: 'retry-or-resume', exec: 'moon', jobId: 'j_old', choice: 'restart' }, s.ctx);
  const submit = s.calls.find((c) => c.method === 'exec.submit')!;
  const spec = submit.params['spec'] as { env?: Record<string, string>; resumedFrom?: unknown };
  assert.equal(spec.env?.['AO_RESUME'], undefined);
  assert.equal(spec.resumedFrom, undefined);
  assert.equal(s.pack.matrices.cells(m.id)[0]!.resumedFrom, undefined);
  await assert.rejects(s.pack.executeAction({ type: 'retry-or-resume', exec: 'moon', jobId: 'j_old', choice: 'nope' }, s.ctx) as Promise<unknown>, /unknown choice/);
});

test('project without resume support keeps the plain D20 retry: automatic by default (with or without a brief), asks with retryInfra ask', async () => {
  const s = setup({ resume: false });
  const brief = s.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: {} });
  s.seedJob('j_old', { brief: brief.id });
  await s.pack.onEvent(infraTerminal('j_old', { brief: brief.id }), s.ctx);
  assert.equal(s.approvals.length, 0);
  assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 1);
  // 没有交代单：同样自动重跑
  const s1 = setup({ resume: false });
  s1.seedJob('j_old');
  await s1.pack.onEvent(infraTerminal('j_old'), s1.ctx);
  assert.equal(s1.approvals.length, 0);
  assert.equal(s1.calls.filter((c) => c.method === 'exec.submit').length, 1);
  // 超过次数上限：不再重跑
  const s3 = setup({ resume: false });
  s3.seedJob('j_old', { attempt: 3 });
  await s3.pack.onEvent(infraTerminal('j_old', {}, { attempt: 3 }), s3.ctx);
  assert.equal(s3.calls.filter((c) => c.method === 'exec.submit').length, 0);
  const s2 = setup({ resume: false });
  const ask = s2.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { retryInfra: 'ask' } });
  s2.seedJob('j_old', { brief: ask.id });
  await s2.pack.onEvent(infraTerminal('j_old', { brief: ask.id }), s2.ctx);
  assert.equal(s2.approvals[0]?.action['type'], 'retry');
});

// ---------------------------------------------------------------------------
// external 矩阵（§9.2、D25）

function externalMatrix(s: ReturnType<typeof setup>, brief: string | undefined) {
  const m = s.pack.matrices.createExternal({ name: 'grid', exec: 'moon', owner: 'o', user: 'u', brief, category: 'formal', base: { command: ['uv', 'run', 'python', 'tools/matrix.py', 'grid', '--jobs', '3'], cwd: '/proj', launcher: 'sbatch' }, concurrency: 3 });
  s.pack.matrices.setExtJob(m.id, 'j_mx');
  s.seedJob('j_mx', { name: 'grid (matrix.py)', spec: m.base, brief, matrix: { id: m.id, cell: '*' } });
  return m;
}

function progress(matrix: string, job: string, cells: { key: string; status: string; attempt?: number }[]): AoEvent {
  return {
    seq: 2,
    id: `p_${job}_${cells.map((c) => c.status).join('')}`,
    origin: 'moon',
    type: 'research.matrix.progress',
    severity: 'info',
    dedupeKey: `x`,
    subject: { job, matrix },
    payload: { mode: 'external', cells: cells.map((c) => ({ attempt: 1, ...c })) },
    owner: 'o',
    user: 'u',
    createdAt: Date.now(),
  };
}

test('external: progress events mirror manifest cells; stale jobs are ignored; tick never submits cells', async () => {
  const s = setup();
  const m = externalMatrix(s, undefined);
  await s.pack.onEvent(progress(m.id, 'j_mx', [{ key: '0', status: 'complete' }, { key: '1', status: 'running' }, { key: '2', status: 'pending' }]), s.ctx);
  assert.deepEqual(s.pack.matrices.cells(m.id).map((c) => [c.key, c.state]), [['0', 'completed'], ['1', 'running'], ['2', 'pending']]);
  await s.pack.onEvent(progress(m.id, 'j_other', [{ key: '0', status: 'failed' }]), s.ctx);
  assert.equal(s.pack.matrices.cells(m.id)[0]!.state, 'completed');
  await s.pack.matrices.tick(s.ctx, Date.now());
  assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 0);
});

test('external: infra failure with retryCell capability asks for retryCells (retryInfra ask) and runs it (auto)', async () => {
  const s = setup({ retryCell: true });
  const brief = s.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { retryInfra: 'ask' } });
  const m = externalMatrix(s, brief.id);
  await s.pack.onEvent(progress(m.id, 'j_mx', [{ key: '0', status: 'complete' }, { key: '1', status: 'failed' }]), s.ctx);
  await s.pack.onEvent(infraTerminal('j_mx', { brief: brief.id, matrix: m.id }), s.ctx);
  assert.equal(s.approvals.length, 1);
  const action = s.approvals[0]!.action;
  assert.deepEqual({ type: action['type'], matrix: action['matrix'], cwd: action['cwd'], matrixId: action['matrixId'] }, { type: 'retryCells', matrix: 'grid', cwd: '/proj', matrixId: m.id });
  assert.match(s.approvals[0]!.title, /补跑 external 矩阵 grid/);
  assert.equal(s.pack.matrices.matrix(m.id)!.status, 'done', 'matrix ends while waiting for approval');
  assert.ok(s.emitted.some((e) => e.type === 'research.matrix.done'));

  // 审批通过后的执行：exec.retryCells 带上原 spec 与关联，矩阵改跟新作业并重新激活
  await s.pack.executeAction(action, s.ctx);
  const rc = s.calls.find((c) => c.method === 'exec.retryCells')!;
  assert.equal(rc.params['matrix'], 'grid');
  assert.equal(rc.params['attempt'], 2);
  assert.deepEqual(rc.params['link'], { id: m.id, cell: '*' });
  const after = s.pack.matrices.matrix(m.id)!;
  assert.equal(after.status, 'active');
  assert.equal(after.extJob, 'j_1');

  // auto：直接补跑，矩阵不结束
  const s2 = setup({ retryCell: true });
  const b2 = s2.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { retryInfra: 'auto' } });
  const m2 = externalMatrix(s2, b2.id);
  await s2.pack.onEvent(infraTerminal('j_mx', { brief: b2.id, matrix: m2.id }), s2.ctx);
  assert.equal(s2.approvals.length, 0);
  assert.equal(s2.calls.filter((c) => c.method === 'exec.retryCells').length, 1);
  assert.equal(s2.pack.matrices.matrix(m2.id)!.status, 'active');
});

test('external: without retryCell capability the failure is only reported', async () => {
  const s = setup({ retryCell: false });
  const brief = s.store.createDuty({ pack: 'research', title: 'b', owner: 'o', user: 'u', fields: { retryInfra: 'auto' } });
  const m = externalMatrix(s, brief.id);
  await s.pack.onEvent(infraTerminal('j_mx', { brief: brief.id, matrix: m.id }), s.ctx);
  assert.equal(s.approvals.length, 0);
  assert.equal(s.calls.filter((c) => c.method === 'exec.retryCells' || c.method === 'exec.submit').length, 0);
  assert.ok(s.notes.some((n) => /retryCell|infra/.test(n.title)));
  // 没有读到 manifest 的格子：占位格记为失败，阶段不会误判为全部完成
  const counts = s.pack.matrices.counts(m.id);
  assert.equal(counts.failed, 1);
  assert.equal(counts.completed, 0);
});

// ---------------------------------------------------------------------------
// exec 侧：manifest 适配器、项目能力、命令改写

test('MatrixManifestAdapter reads manifest cells, registers job logs and maps status to a self report', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-manifest-'));
  const dir = join(cwd, 'experiments', 'grid');
  mkdirSync(dir, { recursive: true });
  const manifest = (status: string, jobs: { id: string; status: string; attempt?: number }[]) => writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name: 'grid', commit: 'abc', status, expected: jobs.length, completed: jobs.filter((j) => j.status === 'complete').length, jobs }));
  assert.equal(MatrixManifestAdapter.forCommand(cwd, ['uv', 'run', 'python', 'tools/matrix.py', 'grid', '--smoke']), undefined);
  const adapters = new JobAdapters(cwd, ['uv', 'run', 'python', 'tools/matrix.py', 'grid', '--jobs', '2']);
  assert.deepEqual(adapters.kinds(), ['matrix-manifest']);
  assert.equal(adapters.poll(undefined, []).matrix, undefined, 'no manifest yet');
  manifest('running', [{ id: '0', status: 'running' }, { id: '1', status: 'pending' }]);
  const p1 = adapters.poll(undefined, []);
  assert.equal(p1.matrix?.running, 1);
  assert.equal(p1.selfReport?.status, 'running');
  assert.deepEqual(p1.declaredSources.map((x) => x.name), ['job-0.log', 'job-1.log']);
  assert.equal(adapters.poll(undefined, []).matrix, undefined, 'unchanged manifest is not re-reported');
  manifest('incomplete', [{ id: '0', status: 'complete' }, { id: '1', status: 'failed', attempt: 2 }]);
  const p2 = adapters.poll(undefined, []);
  assert.equal(p2.matrix?.failed, 1);
  assert.equal(p2.matrix?.cells[1]?.attempt, 2);
  assert.equal(p2.selfReport?.status, 'failed');
  assert.equal(p2.declaredSources.length, 0, 'sources registered once');
  manifest('complete', [{ id: '0', status: 'complete' }, { id: '1', status: 'complete' }, { id: '2', status: 'complete' }]);
  const p3 = adapters.poll(undefined, []);
  assert.equal(p3.selfReport?.status, 'succeeded');
  assert.deepEqual(p3.progress, { done: 3, total: 3 });
});

test('matrixNameFromCommand / retryCellsCommand / projectCapabilities', () => {
  assert.equal(matrixNameFromCommand(['uv', 'run', 'python', 'tools/matrix.py', '--jobs', '3', 'grid']), 'grid');
  assert.equal(matrixNameFromCommand(['sh', '-c', 'cd /p && uv run python tools/matrix.py grid --jobs 2']), 'grid');
  assert.equal(matrixNameFromCommand('python train.py'), undefined);
  assert.deepEqual(retryCellsCommand('grid', undefined, ['uv', 'run', 'python', 'tools/matrix.py', 'grid', '--jobs', '3']), ['uv', 'run', 'python', 'tools/matrix.py', 'grid', '--jobs', '3', '--retry-failed']);
  assert.deepEqual(retryCellsCommand('grid', 2, ['python', 'tools/matrix.py', 'grid', '--jobs', '3']), ['python', 'tools/matrix.py', 'grid', '--jobs', '2', '--retry-failed']);
  assert.deepEqual(retryCellsCommand('grid', 2, ['sh', '-c', 'uv run python tools/matrix.py grid']), ['sh', '-c', 'uv run python tools/matrix.py grid --jobs 2 --retry-failed']);
  assert.equal(retryCellsCommand('grid', undefined, 'uv run python tools/matrix.py grid --jobs 4'), 'uv run python tools/matrix.py grid --jobs 4 --retry-failed');
  assert.deepEqual(retryCellsCommand('grid', 2), ['uv', 'run', 'python', 'tools/matrix.py', 'grid', '--jobs', '2', '--retry-failed']);
  const root = mkdtempSync(join(tmpdir(), 'ao-caps-'));
  assert.deepEqual(projectCapabilities(root), { template: false, gate: false, retryCell: false, resume: false, categorize: true });
  mkdirSync(join(root, 'tools'));
  writeFileSync(join(root, 'tools', 'matrix.py'), 'parser.add_argument("--retry-failed")\n');
  mkdirSync(join(root, '.ao'));
  writeFileSync(join(root, '.ao', 'resume'), '');
  const caps = projectCapabilities(root);
  assert.equal(caps.retryCell, true);
  assert.equal(caps.resume, true);
});
