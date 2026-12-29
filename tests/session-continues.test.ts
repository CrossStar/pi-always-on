// 接替会话（session.hello 的 continues）：/fork、/clone 或把会话搬到别的目录后，新会话接过原会话的任务绑定。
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

test('continues: a replacement session takes over the task of the session it replaced', async () => {
  const hub = makeHub();
  const h = hub.handlers();
  try {
    const a = makePeer();
    await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w/a' }, { peer: a });
    const t = (await h.get('tasks.create')!({ title: '论文', project: '/w/a' }, { peer: a })) as { id: string };
    a.close(); // pi 换会话时旧会话先断开

    const b = makePeer();
    const r = (await h.get('session.hello')!({ sessionId: 'new', user: 'u', cwd: '/w/b', continues: 'old' }, { peer: b })) as { task?: { id: string; observer: boolean } };
    assert.equal(r.task?.id, t.id);
    assert.equal(r.task?.observer, false, 'new session drives');
    assert.equal(hub.store.task(t.id)?.driver, 'new');
    assert.equal(hub.store.session('new')?.task, t.id);
    assert.equal(hub.store.session('old')?.task, undefined, 'the replaced session no longer resumes the task');
    assert.equal(hub.ownerFor('new'), t.id, 'jobs submitted now belong to the task');
    assert.equal(hub.store.task(t.id)?.project, '/w/a', 'the task folder is unchanged');

    // 重连（同一会话再 hello）：仍是同一绑定
    b.close();
    const b2 = makePeer();
    const r2 = (await h.get('session.hello')!({ sessionId: 'new', user: 'u', cwd: '/w/b', continues: 'old' }, { peer: b2 })) as { task?: { id: string } };
    assert.equal(r2.task?.id, t.id);
  } finally {
    hub.close();
  }
});

test('continues: ignored for another user or a session that already has a task', async () => {
  const hub = makeHub();
  const h = hub.handlers();
  try {
    const a = makePeer();
    await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w' }, { peer: a });
    const t = (await h.get('tasks.create')!({ title: '甲', project: '/w' }, { peer: a })) as { id: string };
    a.close();
    // 别的用户
    const x = makePeer();
    const rx = (await h.get('session.hello')!({ sessionId: 'other', user: 'v', cwd: '/w', continues: 'old' }, { peer: x })) as { task?: unknown };
    assert.equal(rx.task, undefined);
    assert.equal(hub.store.task(t.id)?.driver, 'old');
    // 已有自己的任务：不被覆盖
    const c = makePeer();
    await h.get('session.hello')!({ sessionId: 'own', user: 'u', cwd: '/w2' }, { peer: c });
    const t2 = (await h.get('tasks.create')!({ title: '乙', project: '/w2' }, { peer: c })) as { id: string };
    c.close();
    const c2 = makePeer();
    const rc = (await h.get('session.hello')!({ sessionId: 'own', user: 'u', cwd: '/w2', continues: 'old' }, { peer: c2 })) as { task?: { id: string } };
    assert.equal(rc.task?.id, t2.id);
    assert.equal(hub.store.task(t.id)?.driver, 'old');
  } finally {
    hub.close();
  }
});

test('continues: the replaced session is still online and driving -> the new session observes', async () => {
  const hub = makeHub();
  const h = hub.handlers();
  try {
    const a = makePeer();
    await h.get('session.hello')!({ sessionId: 'old', user: 'u', cwd: '/w' }, { peer: a });
    const t = (await h.get('tasks.create')!({ title: '甲', project: '/w' }, { peer: a })) as { id: string };
    // 另一个 pi 里 /fork 出来的会话（原会话仍在线）：不抢主驾驶
    const b = makePeer();
    const r = (await h.get('session.hello')!({ sessionId: 'fork', user: 'u', cwd: '/w', continues: 'old' }, { peer: b })) as { task?: { id: string; observer: boolean } };
    assert.equal(r.task?.id, t.id);
    assert.equal(r.task?.observer, true);
    assert.equal(hub.store.task(t.id)?.driver, 'old');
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
