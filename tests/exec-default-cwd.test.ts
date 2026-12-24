// 没给 cwd 的提交（run.submit、ao_request_approval 的 submit、矩阵、command 定时器）：
// 本机 exec 用 pi 会话的目录；远端 exec 用 hub.peers.<名字>.cwd，没配置就报错——
// pi 会话的目录在 hub 这台机器上，拿去远端会指向错误的位置（以前的默认值就是这样错的）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/kernel/common/config.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { Handler, RpcPeer } from '../src/kernel/rpc/peer.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { writeFileSync } from 'node:fs';

type Rec = Record<string, unknown>;

function fakePeer(): RpcPeer {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return peer;
}

function fakeExec(name: string, calls: { exec: string; params: Rec }[]): Map<string, Handler> {
  let n = 0;
  return new Map<string, Handler>([
    ['events.subscribe', () => ({})],
    ['exec.capabilities', () => ({})],
    ['exec.jobs', () => []],
    ['exec.info', () => ({})],
    ['exec.submit', (p) => { calls.push({ exec: name, params: (p ?? {}) as Rec }); return { id: `${name}_${++n}` }; }],
  ]);
}

async function setup(execCwds?: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'ao-cwd-'));
  const calls: { exec: string; params: Rec }[] = [];
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { here: inProcessOpener(fakeExec('here', calls), 'here'), moon: inProcessOpener(fakeExec('moon', calls), 'moon'), mars: inProcessOpener(fakeExec('mars', calls), 'mars') },
    ...(execCwds === undefined ? {} : { execCwds }),
    defaultExec: 'here',
    localExec: 'here',
    packs: [new ResearchHubPack()],
    extensions: { 'remote-compute': true },
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
  });
  await hub.start();
  const handlers = hub.handlers();
  const peer = fakePeer();
  const call = async <T = Rec>(method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer })) as T;
  await call('session.hello', { sessionId: 's1', user: 'u', presence: 'present', cwd: '/home/me/project' });
  return { hub, call, calls };
}

const job = (exec?: string, cwd?: string): Rec => ({ name: 'j', category: 'analysis', ...(exec === undefined ? {} : { exec }), spec: { command: ['true'], launcher: 'local', ...(cwd === undefined ? {} : { cwd }) } });
const cwdOf = (p: Rec): unknown => (p['spec'] as Rec)['cwd'];

test('run.submit without cwd: local exec gets the session folder; a remote exec gets its configured cwd', async () => {
  const s = await setup({ moon: '/mnt/home/me/work' });
  try {
    await s.call('run.submit', job());
    await s.call('run.submit', job('local'));
    await s.call('run.submit', job('moon'));
    assert.deepEqual(s.calls.map((c) => [c.exec, cwdOf(c.params)]), [['here', '/home/me/project'], ['here', '/home/me/project'], ['moon', '/mnt/home/me/work']]);
  } finally {
    await s.hub.close();
  }
});

test('run.submit without cwd on a remote exec with no configured cwd is refused with a fix, and nothing is submitted', async () => {
  const s = await setup({ moon: '/mnt/home/me/work' });
  try {
    await assert.rejects(s.call('run.submit', job('mars')), /cwd is required for exec "mars".*hub\.peers\.mars\.cwd/);
    assert.equal(s.calls.length, 0);
  } finally {
    await s.hub.close();
  }
});

test('an explicit cwd always wins, local or remote', async () => {
  const s = await setup({ moon: '/mnt/home/me/work' });
  try {
    await s.call('run.submit', job('moon', '/mnt/other'));
    await s.call('run.submit', job('mars', '/srv/x'));
    await s.call('run.submit', job(undefined, '/tmp/y'));
    assert.deepEqual(s.calls.map((c) => cwdOf(c.params)), ['/mnt/other', '/srv/x', '/tmp/y']);
  } finally {
    await s.hub.close();
  }
});

test('matrices and command timers use the same default; a remote exec without one is refused', async () => {
  const s = await setup({ moon: '/mnt/home/me/work' });
  try {
    const m = await s.call<{ base: Rec }>('research.matrix.create', { name: 'm', exec: 'moon', spec: { command: ['true'], launcher: 'local' }, cells: [{ key: 'a' }], queued: true });
    assert.equal(m.base['cwd'], '/mnt/home/me/work');
    await assert.rejects(s.call('research.matrix.create', { name: 'm2', exec: 'mars', spec: { command: ['true'], launcher: 'local' }, cells: [{ key: 'a' }], queued: true }), /cwd is required for exec "mars"/);
    const t = await s.call<{ id: string }>('timers.create', { text: 'sync', in: '1h', command: { command: 'true', exec: 'moon' } });
    const timer = s.hub.timers.list().find((x) => x.id === t.id);
    assert.equal(timer?.command?.cwd, '/mnt/home/me/work');
    await assert.rejects(s.call('timers.create', { text: 'x', in: '1h', command: { command: 'true', exec: 'mars' } }), /cwd is required for exec "mars"/);
  } finally {
    await s.hub.close();
  }
});

test('config: hub.peers.<name>.cwd is read as-is', () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-cwd-cfg-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'here', hub: { peers: { moon: { ssh: 'moon', cwd: '/mnt/home/me/work' } } } }));
  assert.equal(loadConfig(home).hub.peers['moon']?.cwd, '/mnt/home/me/work');
});
