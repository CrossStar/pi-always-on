// 端到端：daemon（hub + exec 同进程）→ 会话提交 → ao-exec 运行 → 判定 → 事件合并投递 → ack。
// 需要先构建 dist/（ao-exec.mjs），测试开始时自动构建。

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
let client: RpcPeer;
let home: string;

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  home = mkdtempSync(join(tmpdir(), 'ao-e2e-'));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 }, hub: { channels: { console: false } } }),
  );
  daemon = await startDaemon(home, () => {});
  client = await connectLocal(socketAddress(home, 'hub'));
});

after(async () => {
  client.close();
  await daemon.shutdown('test');
});

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timeout');
}

test('submit → terminal events delivered to the session as one batch, then acked', async () => {
  const hello = (await client.call('session.hello', { sessionId: 's1', user: 'me', presence: 'present' })) as { pending: number };
  assert.equal(hello.pending, 0);
  const notified = new Promise((resolve) => client.onNotification('events.available', resolve));
  const cwd = mkdtempSync(join(tmpdir(), 'ao-e2e-cwd-'));
  const a = (await client.call('run.submit', { name: 'ok', category: 'analysis', spec: { command: [process.execPath, '-e', 'console.log("hello")'], cwd, launcher: 'local' } })) as { job: { id: string } };
  const b = (await client.call('run.submit', { name: 'bad', category: 'analysis', spec: { command: [process.execPath, '-e', 'console.error("boom"); process.exit(3)'], cwd, launcher: 'local' } })) as { job: { id: string } };
  await notified;
  const terminal = await waitFor(async () => {
    const list = (await client.call('jobs.list', { limit: 10 })) as { jobs: { id: string; state: string }[] }[];
    const jobs = list.flatMap((x) => x.jobs);
    const done = jobs.filter((j) => [a.job.id, b.job.id].includes(j.id) && ['completed', 'failed'].includes(j.state));
    return done.length === 2 ? jobs : undefined;
  });
  assert.equal(terminal.find((j) => j.id === a.job.id)?.state, 'completed');
  assert.equal(terminal.find((j) => j.id === b.job.id)?.state, 'failed');
  // 等事件到达 hub
  const claimed = await waitFor(async () => {
    const c = (await client.call('events.claim', { limit: 50 })) as { batchId: string; events: AoEvent[] };
    const t = c.events.filter((e) => e.type === 'research.job.terminal');
    if (t.length < 2) {
      await client.call('events.ack', { ids: [] });
      return undefined;
    }
    return c;
  });
  const types = claimed.events.map((e) => e.type);
  assert.ok(types.includes('research.job.started'));
  const bad = claimed.events.find((e) => e.type === 'research.job.terminal' && e.subject.job === b.job.id);
  assert.equal(bad?.severity, 'error');
  assert.equal(bad?.payload['exitCode'], 3);
  const acked = (await client.call('events.ack', { ids: claimed.events.map((e) => e.id) })) as { acked: number };
  assert.equal(acked.acked, claimed.events.length);
  const again = (await client.call('events.claim', {})) as { events: AoEvent[] };
  assert.equal(again.events.length, 0);
  const log = (await client.call('logs.read', { id: a.job.id, source: 'stdout' })) as { text: string };
  assert.match(log.text, /hello/);
});

test('away session: formal submission needs approval; approving submits it', async () => {
  await client.call('session.presence', { presence: 'away' });
  const cwd = mkdtempSync(join(tmpdir(), 'ao-e2e-cwd-'));
  const r = (await client.call('run.submit', { name: 'formal-run', category: 'formal', spec: { command: ['true'], cwd, launcher: 'local' } })) as { pendingApproval?: string };
  assert.ok(r.pendingApproval);
  const pending = (await client.call('approvals.list', { status: 'pending' })) as { id: string }[];
  assert.ok(pending.some((p) => p.id === r.pendingApproval));
  const answered = (await client.call('approvals.answer', { id: r.pendingApproval, decision: 'approved' })) as { status: string; result: { id?: string } };
  assert.equal(answered.status, 'approved');
  assert.ok(answered.result.id?.startsWith('j_'));
  await client.call('session.presence', { presence: 'present' });
});

test('hub reconnect: a second hello on the same session replaces the first connection', async () => {
  const other = await connectLocal(socketAddress(home, 'hub'));
  const r = (await other.call('session.hello', { sessionId: 's1', user: 'me' })) as { digest: unknown };
  assert.ok(r.digest);
  other.close();
});

test('tasks: bind, conflict, takeover, task-routed delivery and scoped listing (D35)', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-e2e-task-'));
  const a = await connectLocal(socketAddress(home, 'hub'));
  const b = await connectLocal(socketAddress(home, 'hub'));
  await a.call('session.hello', { sessionId: 'sa', user: 'me', cwd, name: 'A' });
  const helloB = (await b.call('session.hello', { sessionId: 'sb', user: 'me', cwd, name: 'B' })) as { candidates: unknown[] };
  assert.equal(helloB.candidates.length, 0);
  const task = (await a.call('tasks.create', { title: '复现 GRPO' })) as { id: string; observer: boolean };
  assert.match(task.id, /^t_/);
  // B 看到同目录的候选任务；未接管时绑定被拒
  await assert.rejects(b.call('tasks.use', { task: task.id }), /driven by another online session/);
  // A 在任务下提交作业
  const sub = (await a.call('run.submit', { name: 'in-task', category: 'analysis', spec: { command: ['true'], cwd, launcher: 'local' } })) as { job: { id: string; owner: string } };
  assert.equal(sub.job.owner, task.id);
  // B 接管：A 收到 observer 通知
  const observed = new Promise((resolve) => a.onNotification('task.observer', resolve));
  const tb = (await b.call('tasks.use', { task: task.id, takeover: true })) as { observer: boolean; warnings: string[] };
  assert.equal(tb.observer, false);
  await observed;
  // 作业终态事件投递给 B（当前主驾驶），A 收不到
  const claimed = await waitFor(async () => {
    const c = (await b.call('events.claim', { limit: 50 })) as { events: AoEvent[] };
    const t = c.events.find((e) => e.type === 'research.job.terminal' && e.subject.job === sub.job.id);
    return t === undefined ? undefined : c;
  });
  await b.call('events.ack', { ids: claimed.events.map((e) => e.id) });
  const forA = (await a.call('events.claim', { limit: 50 })) as { events: AoEvent[] };
  assert.ok(!forA.events.some((e) => e.subject.job === sub.job.id));
  // 范围过滤：本任务只含任务的作业
  const scoped = (await b.call('jobs.list', { scope: 'task' })) as { jobs: { id: string }[] }[];
  const ids = scoped.flatMap((g) => g.jobs.map((j) => j.id));
  assert.deepEqual(ids, [sub.job.id]);
  const sessions = (await b.call('sessions.list', {})) as { id: string; task?: { title: string; driver: boolean } }[];
  assert.equal(sessions.find((x) => x.id === 'sb')?.task?.driver, true);
  assert.equal(sessions.find((x) => x.id === 'sa')?.task?.driver, false);
  // 第二个任务在同一目录：绑定时提醒共用工作树
  const other = (await a.call('tasks.create', { title: '实现 idea X' })) as { warnings: string[] };
  assert.ok(other.warnings.some((w) => w.includes('worktree')));
  a.close();
  b.close();
});
