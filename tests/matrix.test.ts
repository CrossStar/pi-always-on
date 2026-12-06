// 矩阵补位与阶段推进（design.md §9）：真实 daemon（hub + exec 同进程），本地 launcher。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let daemon: Daemon;
let ticker: NodeJS.Timeout;
let client: RpcPeer;

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  const home = mkdtempSync(join(tmpdir(), 'ao-matrix-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 50 }, hub: { channels: { console: false } }, extensions: { 'remote-compute': { enabled: true } } }));
  daemon = await startDaemon(home, () => {});
  client = await connectLocal(socketAddress(home, 'hub'));
  await client.call('session.hello', { sessionId: 'm1', user: 'me', cwd: home });
  // hub 的周期任务默认 2 秒；测试里加快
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

test('matrix respects concurrency and completes all cells', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-matrix-cwd-'));
  const created = (await client.call('research.matrix.create', {
    name: 'sweep',
    category: 'analysis',
    spec: { command: [process.execPath, '-e', 'setTimeout(() => console.log("cell=" + process.env.AO_CELL), 400)'], cwd, launcher: 'local' },
    cells: ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key })),
    concurrency: 2,
  })) as { id: string };
  let maxRunning = 0;
  const final = await waitFor(async () => {
    const m = (await client.call('research.matrix.get', { id: created.id })) as { status: string; counts: Record<string, number> };
    maxRunning = Math.max(maxRunning, m.counts['running'] ?? 0);
    return m.status === 'done' ? m : undefined;
  });
  if (final.counts['completed'] !== 5) {
    const detail = (await client.call('research.matrix.get', { id: created.id })) as { cells: { key: string; state: string; jobId?: string }[] };
    for (const c of detail.cells.filter((x) => x.state !== 'completed')) {
      const j = c.jobId === undefined ? undefined : await client.call('jobs.get', { id: c.jobId });
      console.log('NONCOMPLETED', JSON.stringify(c), JSON.stringify((j as { job?: unknown } | undefined)?.job));
    }
  }
  assert.equal(final.counts['completed'], 5);
  assert.ok(maxRunning <= 2, `max running ${maxRunning}`);
  // matrix.done 事件到达会话
  const claimed = await waitFor(async () => {
    const c = (await client.call('events.claim', { limit: 100 })) as { events: AoEvent[] };
    await client.call('events.ack', { ids: c.events.map((e) => e.id) });
    return c.events.find((e) => e.type === 'research.matrix.done' && e.subject.matrix === created.id);
  });
  assert.equal(claimed.payload['completed'], 5);
});

test('pipeline: eval stage starts only after train stage completes', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-pipe-cwd-'));
  const marker = join(cwd, 'order.txt');
  const brief = (await client.call('duties.create', {
    title: 'pipeline',
    fields: {
      stages: [
        { name: 'train', category: 'analysis', spec: { command: [process.execPath, '-e', `setTimeout(() => require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'train-' + process.env.AO_CELL + '\\n'), 300)`], cwd, launcher: 'local' }, cells: [{ key: 's0' }, { key: 's1' }] },
        { name: 'eval', after: ['train'], category: 'analysis', spec: { command: [process.execPath, '-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'eval\\n')`], cwd, launcher: 'local' } },
      ],
    },
  })) as { id: string };
  await client.call('research.pipeline.start', { brief: brief.id });
  const stages = await waitFor(async () => {
    const s = (await client.call('research.pipeline.status', { brief: brief.id })) as { name: string; state: string }[];
    return s.every((x) => x.state === 'done') ? s : undefined;
  });
  assert.deepEqual(stages.map((s) => s.name), ['train', 'eval']);
  const { readFileSync } = await import('node:fs');
  const lines = readFileSync(marker, 'utf8').trim().split('\n');
  assert.equal(lines[lines.length - 1], 'eval');
  assert.equal(lines.filter((l) => l.startsWith('train-')).length, 2);
});

test('failed stage blocks dependents and reports', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-pipe-fail-'));
  const brief = (await client.call('duties.create', {
    title: 'pipeline-fail',
    fields: {
      stages: [
        { name: 'train', category: 'analysis', spec: { command: [process.execPath, '-e', 'process.exit(2)'], cwd, launcher: 'local' } },
        { name: 'eval', after: ['train'], category: 'analysis', spec: { command: [process.execPath, '-e', ''], cwd, launcher: 'local' } },
      ],
    },
  })) as { id: string };
  await client.call('research.pipeline.start', { brief: brief.id });
  const stages = await waitFor(async () => {
    const s = (await client.call('research.pipeline.status', { brief: brief.id })) as { name: string; state: string }[];
    return s.find((x) => x.name === 'train')?.state === 'failed' ? s : undefined;
  });
  await new Promise((r) => setTimeout(r, 500));
  const again = (await client.call('research.pipeline.status', { brief: brief.id })) as { name: string; state: string }[];
  assert.equal(again.find((x) => x.name === 'eval')?.state, 'waiting');
  void stages;
});
