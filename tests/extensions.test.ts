// V4 扩展开关：默认关闭；迁移（配置里有 ssh 执行端 / launcher，或 hub 里已有矩阵、自主模式档案 → 打开）；
// extensions.set 写 config.json 并立即生效（推 changed）；关闭时 research.*、ws_run 的远程执行端与调度器 launcher、
// peers.add 返回 -32004“扩展“远程计算”未启用”，已有的工作不受影响；手机不能调用 extensions.set（见 relay-pairing.test.ts）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, resolveExtensions } from '../src/kernel/common/config.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { KNOWN_EXTENSIONS } from '../src/kernel/hub/extensions.ts';
import { RpcError, type Handler, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { renderWorkspaceInput } from '../src/agent-host/format.ts';
import { startDaemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;
const IDS = KNOWN_EXTENSIONS.map((e) => e.id);
const NOT_ENABLED = /扩展“远程计算”未启用/;

function homeWith(config: Rec): string {
  const home = mkdtempSync(join(tmpdir(), 'ao-ext-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify(config));
  return home;
}

function fakePeer(): { peer: RpcPeer; notes: { method: string; params: Rec }[] } {
  const notes: { method: string; params: Rec }[] = [];
  const peer = {
    state: new Map<string, unknown>(),
    notify: (method: string, params?: unknown) => notes.push({ method, params: (params ?? {}) as Rec }),
    once: () => peer,
    on: () => peer,
    isClosed: false,
  } as unknown as RpcPeer;
  return { peer, notes };
}

function fakeExec(name: string, calls: { exec: string; params: Rec }[]): Map<string, Handler> {
  let n = 0;
  return new Map<string, Handler>([
    ['events.subscribe', () => ({})],
    ['exec.capabilities', () => ({})],
    ['exec.jobs', () => []],
    [
      'exec.submit',
      (p) => {
        calls.push({ exec: name, params: (p ?? {}) as Rec });
        return { id: `${name}_${++n}` };
      },
    ],
  ]);
}

test('config: remote-compute is off by default; explicit value wins; migration turns it on for ssh exec peers, a non-local default exec or launchers, not for agent-only peers', () => {
  const plain = loadConfig(homeWith({ origin: 'here' }));
  assert.deepEqual(plain.extensions, {});
  assert.deepEqual(resolveExtensions(plain, IDS), { 'remote-compute': undefined }, 'undecided: the hub then checks pack state, else off');

  // 用户自己的配置形状：hub.peers 里有一台 ssh 机器
  const ssh = loadConfig(homeWith({ origin: 'here', hub: { peers: { moon: { ssh: 'moon', node: 'auto' } } } }));
  assert.deepEqual(resolveExtensions(ssh, IDS), { 'remote-compute': true });
  const def = loadConfig(homeWith({ origin: 'here', hub: { defaultExec: 'gpu' } }));
  assert.equal(resolveExtensions(def, IDS)['remote-compute'], true);
  const slurm = loadConfig(homeWith({ origin: 'here', exec: { launchers: { rs: { argv: ['srun', '{command}'] } } } }));
  assert.equal(resolveExtensions(slurm, IDS)['remote-compute'], true);
  const agentOnly = loadConfig(homeWith({ origin: 'here', hub: { peers: { box: { ssh: 'box', roles: ['agent'] } } } }));
  assert.equal(resolveExtensions(agentOnly, IDS)['remote-compute'], undefined);

  const explicitOff = loadConfig(homeWith({ origin: 'here', hub: { peers: { moon: { ssh: 'moon' } } }, extensions: { 'remote-compute': { enabled: false } } }));
  assert.deepEqual(resolveExtensions(explicitOff, IDS), { 'remote-compute': false });
  assert.throws(() => loadConfig(homeWith({ extensions: { 'remote-compute': { enabled: 'yes' } } })), /enabled must be true or false/);
});

test('hub: undecided extension is enabled when the pack already has state (matrices / autonomy), otherwise off', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-ext-hub-'));
  const dbPath = join(dir, 'hub.db');
  const mk = (): HubService =>
    new HubService({ dbPath, execs: {}, defaultExec: 'here', packs: [new ResearchHubPack()], extensions: { 'remote-compute': undefined }, reports: { daily: null, weekly: null }, tickMs: 1_000_000 });
  const fresh = mk();
  await fresh.start();
  assert.equal(fresh.extensionEnabled('remote-compute'), false);
  // 留下一份自主模式档案（研究包的状态）
  fresh.store.db.prepare('INSERT INTO research_autonomy_profiles(hash, profile, owner, user, confirmed_at) VALUES(?,?,?,?,?)').run('h1', '{}', 'system', 'u', Date.now());
  await fresh.close();
  const again = mk();
  await again.start();
  assert.equal(again.extensionEnabled('remote-compute'), true);
  assert.deepEqual(again.extensions.snapshot(), { 'remote-compute': { enabled: true } });
  await again.close();
});

async function hubSetup(enabled: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'ao-ext-ws-'));
  const calls: { exec: string; params: Rec }[] = [];
  const persisted: Rec[] = [];
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { here: inProcessOpener(fakeExec('here', calls), 'here'), moon: inProcessOpener(fakeExec('moon', calls), 'moon') },
    defaultExec: 'here',
    localExec: 'here',
    packs: [new ResearchHubPack()],
    extensions: { 'remote-compute': enabled },
    persistExtensions: (s) => void persisted.push(s),
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
  });
  await hub.start();
  const handlers = hub.handlers();
  const call = async <T = Rec>(peer: RpcPeer, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer })) as T;
  const ui = fakePeer();
  await call(ui.peer, 'session.hello', { sessionId: 's_ui', user: 'u', presence: 'present', cwd: dir });
  const task = (await call<{ id: string }>(ui.peer, 'tasks.create', { title: '工作区', project: dir })).id;
  return { dir, hub, call, ui, task, calls, persisted };
}

test('gating while off: research.* → -32004 (autonomy.off stays available); ws_run only runs on the local exec; wsInfo has no machines; existing links stay', async () => {
  const s = await hubSetup(false);
  try {
    const err = await s.call(s.ui.peer, 'research.matrix.list', {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(err instanceof RpcError);
    assert.equal(err.code, -32004);
    assert.equal(err.message, '扩展“远程计算”未启用');
    await s.call(s.ui.peer, 'research.autonomy.off', {});

    const local = await s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'count', category: 'analysis', command: 'ls' }, undefined);
    assert.equal(local.status, 'done');
    const alias = await s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'count2', category: 'analysis', command: 'ls', exec: 'local' }, undefined);
    assert.equal(alias.status, 'done');
    assert.deepEqual(s.calls.map((c) => c.exec), ['here', 'here']);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'r', category: 'analysis', command: 'ls', exec: 'moon' }, undefined), NOT_ENABLED);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'r', category: 'analysis', command: 'ls', launcher: 'sbatch' }, undefined), NOT_ENABLED);
    assert.equal(s.calls.length, 2);

    const info = s.hub.workspace.info(s.task);
    assert.equal(info.machines, undefined);
    assert.ok(!renderWorkspaceInput({ view: info, lines: [], posts: [] }).includes('machines'), 'the agent is not told about remote machines');
    assert.ok(s.hub.links.has('moon'), 'configured execs stay connected (existing jobs keep being monitored)');
  } finally {
    await s.hub.close();
  }
});

test('extensions.list / extensions.set: set persists first, applies live, pushes changed; turning on unlocks research.* and remote ws_run', async () => {
  const s = await hubSetup(false);
  try {
    const list = await s.call<Rec[]>(s.ui.peer, 'extensions.list', {});
    assert.deepEqual(list, [{ id: 'remote-compute', name: '远程计算', description: 'SSH 机器、Slurm 集群、实验矩阵与作业监控', enabled: false, restartRequired: false }]);
    await s.call(s.ui.peer, 'events.subscribe', { scope: 'all' });
    await assert.rejects(s.call(s.ui.peer, 'extensions.set', { id: 'nope', enabled: true }), /unknown extension/);
    await assert.rejects(s.call(s.ui.peer, 'extensions.set', { id: 'remote-compute' }), /needs/);

    const on = await s.call<Rec>(s.ui.peer, 'extensions.set', { id: 'remote-compute', enabled: true });
    assert.equal(on['enabled'], true);
    assert.deepEqual(s.persisted, [{ 'remote-compute': { enabled: true } }]);
    assert.ok(s.ui.notes.some((n) => n.method === 'changed' && n.params['kind'] === 'extension' && n.params['id'] === 'remote-compute'));
    assert.ok(Array.isArray(await s.call(s.ui.peer, 'research.matrix.list', {})));

    const info = s.hub.workspace.info(s.task);
    assert.deepEqual(info.machines, ['moon']);
    assert.match(renderWorkspaceInput({ view: info, lines: [], posts: [] }), /<machines [^>]*>moon<\/machines>/);
    const remote = await s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'remote', category: 'analysis', command: 'ls', exec: 'moon' }, undefined);
    assert.equal(remote.status, 'done');
    assert.equal(s.calls.at(-1)?.exec, 'moon');
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'r', category: 'analysis', command: 'ls', exec: 'mars' }, undefined), /unknown machine mars/);

    // 持久化失败则不改
    const failing = new HubService({ dbPath: join(s.dir, 'other.db'), execs: {}, defaultExec: 'x', extensions: { 'remote-compute': false }, persistExtensions: () => { throw new Error('disk full'); }, reports: { daily: null, weekly: null }, tickMs: 1_000_000 });
    await failing.start();
    assert.throws(() => failing.setExtension('remote-compute', true), /disk full/);
    assert.equal(failing.extensionEnabled('remote-compute'), false);
    await failing.close();
  } finally {
    await s.hub.close();
  }
});

test('daemon: default off; extensions.set writes config.json atomically; peers.add refused while off; a migrated value is written on the next config write', async () => {
  const home = homeWith({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 50 }, hub: { channels: { console: false } } });
  const daemon = await startDaemon(home, () => {});
  try {
    const pi = await connectLocal(socketAddress(home, 'hub'));
    await pi.call('session.hello', { sessionId: 'p', user: 'me' });
    assert.deepEqual(((await pi.call('extensions.list', {})) as { enabled: boolean }[]).map((e) => e.enabled), [false]);
    await assert.rejects(pi.call('research.matrix.list', {}), NOT_ENABLED);
    await assert.rejects(pi.call('peers.add', { name: 'gpu', ssh: 'gpu-box' }), NOT_ENABLED);
    // 其他写配置的操作顺带写入当前开关
    await pi.call('setup.proxy.set', { proxy: 'direct' });
    assert.deepEqual((JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Rec)['extensions'], { 'remote-compute': { enabled: false } });
    await pi.call('extensions.set', { id: 'remote-compute', enabled: true });
    const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Rec;
    assert.deepEqual(cfg['extensions'], { 'remote-compute': { enabled: true } });
    assert.equal(cfg['proxy'], 'direct', 'other fields kept');
    assert.ok(Array.isArray(await pi.call('research.matrix.list', {})));
    pi.close();
  } finally {
    await daemon.shutdown('test');
    delete process.env['AO_PROXY'];
  }

  // 迁移：配置里没写 extensions、但有 launcher → 打开；下一次写配置时落盘
  const home2 = homeWith({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 50, launchers: { rs: { argv: ['bash', '-c', '{command}'] } } }, hub: { channels: { console: false } } });
  const d2 = await startDaemon(home2, () => {});
  try {
    const pi = await connectLocal(socketAddress(home2, 'hub'));
    await pi.call('session.hello', { sessionId: 'p2', user: 'me' });
    assert.deepEqual(((await pi.call('extensions.list', {})) as { enabled: boolean }[]).map((e) => e.enabled), [true]);
    assert.equal((JSON.parse(readFileSync(join(home2, 'config.json'), 'utf8')) as Rec)['extensions'], undefined, 'not written at startup');
    await pi.call('setup.proxy.set', { proxy: null });
    assert.deepEqual((JSON.parse(readFileSync(join(home2, 'config.json'), 'utf8')) as Rec)['extensions'], { 'remote-compute': { enabled: true } });
    pi.close();
  } finally {
    await d2.shutdown('test');
    delete process.env['AO_PROXY'];
  }
});
