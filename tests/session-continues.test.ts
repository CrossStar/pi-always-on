// 分出来的会话（session.hello 的 continues）：/fork、/clone 或把会话搬到别的目录后，hub 把原会话的任务作为 continuable 提供，不自动绑定。
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HubService } from '../src/kernel/hub/service.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { sessionIdOfFile } from '../src/adapter/pi/extension.ts';

function makePeer(): RpcPeer & { close(): void } {
  const closers: (() => void)[] = [];
  const peer = {
    state: new Map<string, unknown>(),
    notify: () => undefined,
    once: (ev: string, f: () => void) => (ev === 'close' && closers.push(f), peer),
    on: () => peer,
    isClosed: false,
    close: () => closers.forEach((f) => f()),
  };
  return peer as unknown as RpcPeer & { close(): void };
}

function makeHub(): HubService {
  return new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-cont-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [], packs: [], reports: { daily: null, weekly: null } });
}

test('continues: a forked session is offered the original task, not bound to it; the original keeps its binding', async () => {
  const hub = makeHub();
  const h = hub.handlers();
  try {
    const a = makePeer();
    await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w/a' }, { peer: a });
    const t = (await h.get('tasks.create')!({ title: '论文', project: '/w/a' }, { peer: a })) as { id: string };
    a.close(); // pi 换会话时旧会话先断开

    const b = makePeer();
    const r = (await h.get('session.hello')!({ sessionId: 'new', user: 'u', cwd: '/w/a', continues: 'old' }, { peer: b })) as { task?: unknown; continuable?: { id: string }; candidates: { id: string }[] };
    assert.equal(r.task, undefined, 'not bound automatically');
    assert.equal(r.continuable?.id, t.id, 'the original task is offered');
    assert.equal(r.candidates.some((c) => c.id === t.id), false, 'not listed twice');
    assert.equal(hub.store.session('old')?.task, t.id, 'the original session keeps its binding');
    assert.equal(hub.store.task(t.id)?.driver, 'old');

    // 选了“接着原任务”：扩展调 tasks.use（接管）
    const used = (await h.get('tasks.use')!({ task: t.id, takeover: true }, { peer: b })) as { id: string; observer: boolean };
    assert.equal(used.id, t.id);
    assert.equal(hub.store.task(t.id)?.driver, 'new');
    assert.equal(hub.ownerFor('new'), t.id);
    // /resume 回到原会话（新会话已离线）：原会话恢复绑定并重新成为主驾驶
    b.close();
    const a2 = makePeer();
    const ra = (await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w/a' }, { peer: a2 })) as { task?: { id: string; observer: boolean } };
    assert.equal(ra.task?.id, t.id);
    assert.equal(ra.task?.observer, false);
    assert.equal(hub.store.task(t.id)?.driver, 'old');
  } finally {
    hub.close();
  }
});

test('continues: choosing a new task leaves the original task with the original session', async () => {
  const hub = makeHub();
  const h = hub.handlers();
  try {
    const a = makePeer();
    await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w' }, { peer: a });
    const t = (await h.get('tasks.create')!({ title: '甲', project: '/w' }, { peer: a })) as { id: string };
    a.close();
    const b = makePeer();
    await h.get('session.hello')!({ sessionId: 'clone', user: 'u', cwd: '/w', continues: 'old' }, { peer: b });
    const t2 = (await h.get('tasks.create')!({ title: '乙', project: '/w' }, { peer: b })) as { id: string };
    assert.equal(hub.ownerFor('clone'), t2.id);
    assert.equal(hub.store.task(t.id)?.driver, 'old');
    assert.equal(hub.store.session('old')?.task, t.id);
    // 重连（同一会话再 hello）：是它自己的新任务，不再提供原任务
    b.close();
    const b2 = makePeer();
    const r2 = (await h.get('session.hello')!({ sessionId: 'clone', user: 'u', cwd: '/w', continues: 'old' }, { peer: b2 })) as { task?: { id: string }; continuable?: unknown };
    assert.equal(r2.task?.id, t2.id);
    assert.equal(r2.continuable, undefined);
  } finally {
    hub.close();
  }
});

test('continues: nothing offered for another user or a closed task', async () => {
  const hub = makeHub();
  const h = hub.handlers();
  try {
    const a = makePeer();
    await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w' }, { peer: a });
    const t = (await h.get('tasks.create')!({ title: '甲', project: '/w' }, { peer: a })) as { id: string };
    a.close();
    const x = makePeer();
    const rx = (await h.get('session.hello')!({ sessionId: 'other', user: 'v', cwd: '/w', continues: 'old' }, { peer: x })) as { task?: unknown; continuable?: unknown };
    assert.equal(rx.task, undefined);
    assert.equal(rx.continuable, undefined);
    hub.store.setTaskStatus(t.id, 'closed');
    const y = makePeer();
    const ry = (await h.get('session.hello')!({ sessionId: 'y', user: 'u', cwd: '/w', continues: 'old' }, { peer: y })) as { continuable?: unknown };
    assert.equal(ry.continuable, undefined);
  } finally {
    hub.close();
  }
});

test('sessionIdOfFile reads the header id; undefined for missing or non-session files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-hdr-'));
  const f = join(dir, 's.jsonl');
  writeFileSync(f, `${JSON.stringify({ type: 'session', version: 3, id: 'abc', cwd: '/w' })}\n{"type":"message"}\n`);
  assert.equal(sessionIdOfFile(f), 'abc');
  const g = join(dir, 'g.jsonl');
  writeFileSync(g, '{"type":"message"}\n');
  assert.equal(sessionIdOfFile(g), undefined);
  assert.equal(sessionIdOfFile(join(dir, 'none.jsonl')), undefined);
});
