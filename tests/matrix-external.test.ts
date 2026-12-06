// external 矩阵（design.md §9.2、D25）：真实 daemon（hub + exec 同进程），本地 launcher，
// 项目里放一个模仿 research-experiment-code `tools/matrix.py` 的小脚本：写 manifest、job-<id>.log，支持 --retry-failed。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';
import { findPython } from './fixtures/tools.ts';

/** matrix.py 用本机的 Python 3（Windows 上没有 python3 这个名字）。 */
const PY = findPython() ?? ['python3'];
const noPython = findPython() === undefined ? 'no Python 3 interpreter (python3 / python / py -3) found' : false;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let daemon: Daemon;
let ticker: NodeJS.Timeout;
let client: RpcPeer;

// 第一次运行时格子 1 失败；--retry-failed 只重跑未完成的格子
const FAKE_MATRIX = `import json, pathlib, sys, time
args = sys.argv[1:]
name = args[0]
retry = '--retry-failed' in args
out = pathlib.Path('experiments') / name
path = out / 'manifest.json'
def save(m):
    tmp = out / 'manifest.tmp'
    tmp.write_text(json.dumps(m))
    tmp.replace(path)
if retry:
    m = json.loads(path.read_text())
    todo = [j for j in m['jobs'] if j['status'] != 'complete']
    for j in todo:
        j['status'] = 'pending'
        j['attempt'] = j.get('attempt', 1) + 1
else:
    out.mkdir(parents=True)
    m = {'name': name, 'commit': 'abc1234', 'expected': 3, 'completed': 0,
         'jobs': [{'id': str(i), 'config': {'seed': i}, 'status': 'pending', 'attempt': 1} for i in range(3)]}
    todo = m['jobs']
m['status'] = 'running'
save(m)
for j in todo:
    j['status'] = 'running'
    save(m)
    time.sleep(0.3)
    ok = not (j['id'] == '1' and j['attempt'] == 1)
    (out / f"job-{j['id']}.log").write_text(f"cell {j['id']} attempt {j['attempt']} {'ok' if ok else 'boom'}\\n")
    j['status'] = 'complete' if ok else 'failed'
    j['returncode'] = 0 if ok else 1
    m['completed'] = sum(x['status'] == 'complete' for x in m['jobs'])
    save(m)
m['status'] = 'complete' if all(x['status'] == 'complete' for x in m['jobs']) else 'incomplete'
save(m)
sys.exit(0 if m['status'] == 'complete' else 1)
`;

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  const home = mkdtempSync(join(tmpdir(), 'ao-ext-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 50 }, hub: { channels: { console: false } }, extensions: { 'remote-compute': { enabled: true } } }));
  daemon = await startDaemon(home, () => {});
  client = await connectLocal(socketAddress(home, 'hub'));
  await client.call('session.hello', { sessionId: 'x1', user: 'me', cwd: home, presence: 'present' });
  ticker = setInterval(() => void daemon.hub?.tick(), 100);
  ticker.unref();
});

after(async () => {
  client.close();
  clearInterval(ticker);
  await daemon.shutdown('test');
});

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout');
}

function fakeProject(): string {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-ext-proj-'));
  mkdirSync(join(cwd, 'tools'));
  writeFileSync(join(cwd, 'tools', 'matrix.py'), FAKE_MATRIX);
  return cwd;
}

interface MatrixView {
  id: string;
  mode: string;
  status: string;
  extJob?: string;
  counts: Record<string, number>;
  cells: { key: string; state: string; attempts: number }[];
}

test('external matrix mirrors manifest cells, finishes with matrix.done, and retryCells re-runs only failed cells', { skip: noPython }, async () => {
  const cwd = fakeProject();
  const created = (await client.call('research.matrix.create', {
    name: 'grid',
    mode: 'external',
    spec: { command: [...PY, 'tools/matrix.py', 'grid', '--jobs', '2'], cwd, launcher: 'local' },
  })) as { id: string; mode: string; extJob?: string; category: string };
  assert.equal(created.mode, 'external');
  assert.equal(created.category, 'formal');
  assert.ok(created.extJob !== undefined, 'matrix.py job submitted immediately');
  const firstJob = created.extJob!;

  const done = await waitFor(async () => {
    const m = (await client.call('research.matrix.get', { id: created.id })) as MatrixView;
    return m.status === 'done' ? m : undefined;
  });
  assert.deepEqual(
    done.cells.map((c) => [c.key, c.state]),
    [
      ['0', 'completed'],
      ['1', 'failed'],
      ['2', 'completed'],
    ],
  );
  // job-<id>.log 注册为日志来源；自报结果来自 manifest（incomplete → 失败）
  const detail = (await client.call('jobs.get', { id: firstJob })) as { job: { state: string; summary?: string }; sources: { source: string }[]; adapters: string[] };
  assert.equal(detail.job.state, 'failed');
  assert.match(detail.job.summary ?? '', /matrix incomplete: 2\/3/);
  for (const k of ['0', '1', '2']) assert.ok(detail.sources.some((s) => s.source === `job-${k}.log`), `source job-${k}.log`);
  const log = (await client.call('logs.read', { id: firstJob, source: 'job-1.log' })) as { text: string };
  assert.match(log.text, /boom/);

  const events = await waitFor(async () => {
    const c = (await client.call('events.claim', { limit: 200 })) as { events: AoEvent[] };
    await client.call('events.ack', { ids: c.events.map((e) => e.id) });
    return c.events.some((e) => e.type === 'research.matrix.done' && e.subject.matrix === created.id) ? c.events : undefined;
  });
  const progress = events.filter((e) => e.type === 'research.matrix.progress' && e.subject.matrix === created.id);
  assert.ok(progress.length >= 2, `progress events ${progress.length}`);
  assert.ok(progress.every((e) => e.payload['mode'] === 'external'));
  const doneEvent = events.find((e) => e.type === 'research.matrix.done' && e.subject.matrix === created.id)!;
  assert.equal(doneEvent.payload['completed'], 2);
  assert.equal(doneEvent.payload['failed'], 1);

  // 项目能力：matrix.py 支持 --retry-failed
  const caps = (await daemon.exec!.handlers().get('exec.capabilities')!({ cwd }, {} as never)) as { retryCell: boolean; resume: boolean };
  assert.equal(caps.retryCell, true);
  assert.equal(caps.resume, false);

  // 审批通过后执行的动作（这里直接执行）：只补跑失败的格子
  const retried = (await daemon.hub!.executeAction({ type: 'retryCells', exec: 'local', cwd, matrix: 'grid', matrixId: created.id, jobId: firstJob })) as { id: string; spec: { command: string[] }; attempt: number; category: string };
  assert.deepEqual(retried.spec.command, [...PY, 'tools/matrix.py', 'grid', '--jobs', '2', '--retry-failed']);
  assert.equal(retried.attempt, 2);
  assert.equal(retried.category, 'formal');
  const final = await waitFor(async () => {
    const m = (await client.call('research.matrix.get', { id: created.id })) as MatrixView;
    return m.status === 'done' && m.extJob === retried.id ? m : undefined;
  });
  assert.equal(final.counts['completed'], 3);
  assert.deepEqual(
    final.cells.map((c) => c.attempts),
    [1, 2, 1],
  );
});

test('external matrix refuses a smoke command', async () => {
  const cwd = fakeProject();
  await assert.rejects(
    client.call('research.matrix.create', { name: 'grid', mode: 'external', spec: { command: [...PY, 'tools/matrix.py', 'grid', '--smoke'], cwd, launcher: 'local' } }),
    /formal/,
  );
});

test('approval with choices: approved:<choice> passes the choice to the action, unknown choices are rejected', async () => {
  const hub = daemon.hub!;
  const cwd = fakeProject();
  const sub = (await client.call('run.submit', { name: 'noop', category: 'analysis', spec: { command: ['true'], cwd, launcher: 'local' } })) as { job: { id: string } };
  const a = hub.requestApproval({
    kind: 'ops',
    risk: 'spend',
    title: 'choose',
    action: { type: 'stop', exec: 'local', jobId: sub.job.id, choices: [{ value: 'resume', label: '续跑' }, { value: 'restart', label: '重跑' }] },
    evidence: [],
    requestedBy: 'test',
    owner: 'system',
    user: 'me',
  });
  await assert.rejects(hub.answerApproval(a.id, 'approved:bogus', 'pi'), /no choice bogus/);
  const answered = await hub.answerApproval(a.id, 'approved:restart', 'pi');
  assert.equal(answered.status, 'approved');
  assert.equal((answered.result as { choice?: string } | undefined)?.choice, 'restart');
});
