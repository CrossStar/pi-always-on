// 设备角色（T1，gateway.md §9.4）：主设备（owner）经中继拿到与本机图形客户端相同的方法与通知，
// 普通设备（member）保持白名单；角色持久化与迁移；只有本人级调用方能发起主设备配对；
// 设备重新 auth.hello 或闲置超时时清理旧会话的订阅；约 2 MB 的回复经中继往返；CLI 配对流程。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import type { GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import { DeviceStore } from '../src/kernel/relay/devices.ts';
import { RelayHub, ownerLocalOnly } from '../src/kernel/relay/hub-relay.ts';
import { connectLocal, socketAddress, type Handler } from '../src/kernel/rpc/peer.ts';
import { devicesCommand, sameCode } from '../src/runtime/devices-cli.ts';
import { FakeRelay } from './fixtures/fake-relay.ts';
import { Device, Ui, until, wait } from './fixtures/relay-clients.ts';

interface Env {
  relay: FakeRelay;
  home: string;
  daemon: Daemon;
  ui: Ui;
  logs: string[];
}

async function boot(relay: FakeRelay): Promise<Env> {
  const home = mkdtempSync(join(tmpdir(), 'ao-owner-'));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 }, hub: { channels: { console: false } }, gateway: { enabled: true }, relay: { url: relay.url } }),
  );
  const logs: string[] = [];
  const daemon = await startDaemon(home, (line) => logs.push(line));
  const info = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile;
  const ui = await Ui.open(info);
  await until(() => daemon.relay?.connected === true || undefined, 'hub connected to the relay');
  return { relay, home, daemon, ui, logs };
}

/** 由本机图形客户端发起配对（role 默认 member）。 */
async function pairVia(env: Env, device: Device, role?: 'owner' | 'member'): Promise<void> {
  const p = await env.ui.call<{ uri: string; slot: string; role: string }>('setup.devices.pair', role === undefined ? {} : { role });
  assert.equal(p.role, role ?? 'member');
  const code = await device.join(p.uri);
  const note = await until(() => env.ui.notes.find((n) => n.method === 'devices.pairing' && n.params['slot'] === p.slot), 'devices.pairing');
  assert.equal(note.params['code'], code);
  assert.equal(note.params['role'], role ?? 'member');
  const r = await env.ui.call<{ accepted: boolean; device: { role: string } }>('setup.devices.confirm', { slot: p.slot, accept: true });
  assert.equal(r.accepted, true);
  assert.equal(r.device.role, role ?? 'member');
  await until(() => device.inbox.find((m) => (m as { type?: string }).type === 'paired'), 'paired welcome');
}

async function shutdown(env: Env): Promise<void> {
  env.ui.close();
  await env.daemon.shutdown('test');
}

const node = (script: string): string[] => [process.execPath, '-e', script];

test('device store: role column migrates existing devices to member; setRole persists', () => {
  const db = new DatabaseSync(':memory:');
  // T1 之前的表结构
  db.exec(`CREATE TABLE relay_devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
      sign_pub TEXT NOT NULL, dh_pub TEXT NOT NULL, session_key TEXT NOT NULL, send_seq INTEGER NOT NULL, recv_seq INTEGER NOT NULL,
      paired_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, unrouted INTEGER NOT NULL DEFAULT 0)`);
  db.prepare("INSERT INTO relay_devices VALUES ('d1', '老手机', 'ios', 'sp', 'dp', 'k', 1, 0, 1, NULL, NULL, 0)").run();
  const store = new DeviceStore(db);
  assert.equal(store.get('d1')?.role, 'member');
  store.setRole('d1', 'owner');
  assert.equal(new DeviceStore(db).get('d1')?.role, 'owner', 'reopening keeps the role (no second migration)');
  const added = store.add({ id: 'd2', name: '电脑', platform: 'linux', role: 'owner', signPub: 'sp2', dhPub: 'dp2', sessionKey: 'k2', sendSeq: 1, recvSeq: 0, pairedAt: 2 });
  assert.equal(added.role, 'owner');
  assert.deepEqual(store.list().map((d) => [d.id, d.role]), [['d1', 'owner'], ['d2', 'owner']]);
});

test('owner-local-only methods: daemon.shutdown and the agent host protocol; UI agent methods stay available', () => {
  for (const m of ['daemon.shutdown', 'agent.hello', 'agent.claim', 'agent.config', 'agent.fileRead', 'agent.snapshotRead', 'agent.wsAct']) assert.equal(ownerLocalOnly(m), true, m);
  for (const m of ['agent.post', 'agent.history', 'agent.ask', 'agent.status', 'agent.move', 'setup.devices.pair', 'extensions.set', 'peers.add', 'grants.create', 'logs.follow']) assert.equal(ownerLocalOnly(m), false, m);
});

test('owner device over the relay: auth.hello, full methods, session.hello/presence, events.subscribe with replay, changed, agent.message once, logs.follow, notifications, research approvals, grants; reconnect drops old subscriptions', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    const hub = env.daemon.hub!;
    const desk = await Device.create('工作电脑', 'linux');
    await pairVia(env, desk, 'owner');
    const list = await env.ui.call<{ devices: { id: string; role: string }[] }>('setup.devices.list');
    assert.equal(list.devices.find((d) => d.id === desk.identity.id)?.role, 'owner');

    // 与本机网关相同的 auth.hello：令牌忽略
    const hello = await desk.call('auth.hello', { token: 'ignored', client: 'local-ui', name: 'ao-desk' });
    assert.equal(hello.error, undefined, JSON.stringify(hello.error));
    const hr = hello.result as { api: number; client: string; hub: { version?: string; host?: string } };
    assert.equal(hr.api, 1);
    assert.equal(hr.client, 'remote-owner');
    assert.equal(typeof hr.hub.version, 'string');

    const described = (await desk.call('api.describe')).result as { methods: string[]; schemaHash: string };
    for (const m of ['setup.devices.pair', 'setup.devices.update', 'extensions.set', 'events.subscribe', 'logs.follow', 'grants.create', 'docs.models.set', 'setup.proxy.set', 'auth.hello']) assert.ok(described.methods.includes(m), m);
    assert.ok(!described.methods.includes('daemon.shutdown'));
    assert.ok(!described.methods.includes('agent.claim'));
    const ui = await env.ui.call<{ schemaHash: string }>('api.describe');
    assert.equal(described.schemaHash, ui.schemaHash, 'same protocol hash as the local gateway');

    for (const m of ['daemon.shutdown', 'agent.claim']) {
      const r = await desk.call(m, {});
      assert.equal(r.error?.code, -32003, m);
      assert.match(r.error?.message ?? '', /only available on the hub machine/);
    }
    assert.equal((await desk.call('no.such.method', {})).error?.code, -32601);

    // 客户端自己的会话
    const sh = await desk.call('session.hello', { sessionId: `ui:desktop-${desk.identity.id}`, kind: 'ui', name: '工作电脑', presence: 'present' });
    assert.equal(sh.error, undefined, JSON.stringify(sh.error));
    assert.equal((await desk.call('session.presence', { presence: 'away' })).error, undefined);
    assert.equal((await desk.call('session.presence', { presence: 'present' })).error, undefined);

    // 不给 project：在 hub 的本机 exec 上建 <home>/ao-desk/<标题>（测试里 home 指向临时目录）
    const realHome = process.env['HOME'];
    process.env['HOME'] = mkdtempSync(join(tmpdir(), 'ao-relay-owner-home-'));
    const created = await desk.call('tasks.create', { title: '电脑任务' });
    process.env['HOME'] = realHome;
    assert.equal(created.error, undefined, JSON.stringify(created.error));
    const task = created.result as { id: string };
    assert.equal(typeof task.id, 'string');
    // 先留一条消息（无 agent：事件进收件箱），然后订阅 sinceSeq 0 应补发
    assert.equal((await desk.call('agent.post', { task: task.id, text: '订阅前的留言' })).error, undefined);
    const sub = (await desk.call('events.subscribe', { scope: 'all', sinceSeq: 0 })).result as { subscription: string; seq: number };
    await until(() => desk.notes('event').find((n) => n.params?.['subscription'] === sub.subscription), 'replayed event');

    // agent.message 只到一次（订阅），中继广播跳过已订阅的设备会话
    const before = desk.notes('agent.message').length;
    await desk.call('agent.post', { task: task.id, text: '电脑留言' });
    await until(() => desk.notes('agent.message').length > before || undefined, 'agent.message');
    await wait(300);
    const msgs = desk.notes('agent.message').filter((n) => ((n.params?.['message'] as { text?: string } | undefined)?.text ?? '') === '电脑留言');
    assert.equal(msgs.length, 1, 'agent.message delivered once');

    // 本人级：扩展开关、授权、研究类审批
    const ext = await desk.call('extensions.set', { id: 'remote-compute', enabled: true });
    assert.equal(ext.error, undefined, JSON.stringify(ext.error));
    await until(() => desk.notes('changed').find((n) => n.params?.['kind'] === 'extension'), 'changed extension');
    const g = await desk.call('grants.create', { task: task.id, action: 'retry.infra', maxUses: 2 });
    assert.equal(g.error, undefined, JSON.stringify(g.error));
    assert.equal((g.result as { createdBy?: string }).createdBy ?? desk.identity.id, desk.identity.id);
    assert.equal((await desk.call('grants.update', { id: (g.result as { id: string }).id, maxUses: 5 })).error, undefined, 'owner may widen');
    const research = hub.requestApproval({ kind: 'research', risk: 'spend', title: '研究决定', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: 'system', user: 'user' });
    const ans = await desk.call('approvals.answer', { id: research.id, decision: 'approved' });
    assert.equal(ans.error, undefined, JSON.stringify(ans.error));
    assert.equal(hub.store.approval(research.id)?.answerVia, 'desk');

    // 日志跟随
    const job = (await desk.call('run.submit', {
      name: 'owner-follow',
      category: 'analysis',
      task: task.id,
      spec: { command: node('let i = 0; const t = setInterval(() => { console.log("line " + i); if (++i === 5) clearInterval(t); }, 120);'), cwd: env.home, launcher: 'local' },
    }));
    assert.equal(job.error, undefined, JSON.stringify(job.error));
    const jobId = (job.result as { job: { id: string } }).job.id;
    const follow = (await desk.call('logs.follow', { job: jobId, source: 'stdout', fromOffset: 0 })).result as { stream: string };
    await until(() => desk.notes('logs.chunk').find((n) => n.params?.['stream'] === follow.stream), 'logs.chunk over the relay');
    await until(() => desk.notes('changed').find((n) => n.params?.['kind'] === 'job' && n.params['id'] === jobId), 'changed job');

    // 通知渠道：主设备收到 notification（与本机图形客户端同一结构）
    await env.ui.call('channels.test', { text: '主设备通知' });
    await until(() => desk.notes('notification').find((n) => String(n.params?.['title']).includes('主设备通知')), 'notification');

    // 重新 auth.hello = 新连接：旧订阅与日志跟随清理
    const feedBefore = hub.feed.size;
    assert.ok(feedBefore >= 1);
    await desk.call('auth.hello', { client: 'local-ui', name: 'ao-desk' });
    await until(() => hub.feed.size < feedBefore || undefined, 'old subscriptions dropped');
    // 新会话需要重新 session.hello
    const noSession = await desk.call('tasks.current', {});
    assert.ok(noSession.error !== undefined, 'the new device session has no session yet');
    desk.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});

test('member stays restricted; only owner-level callers create owner pairings; an owner device can pair another device; role update applies live', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    const phone = await Device.create('测试手机', 'android');
    await pairVia(env, phone);
    const h = await phone.call('auth.hello', { token: 'x' });
    assert.equal((h.result as { client: string }).client, 'remote-device', 'auth.hello is a harmless no-op for members');
    for (const [m, p] of [['setup.devices.pair', { role: 'owner' }], ['setup.devices.pair', {}], ['setup.devices.update', { id: phone.identity.id, role: 'owner' }], ['events.subscribe', {}], ['logs.follow', { job: 'x' }], ['extensions.set', { id: 'remote-compute', enabled: true }], ['grants.create', {}]] as const) {
      const r = await phone.call(m, p);
      assert.equal(r.error?.code, -32003, m);
    }
    const research = env.daemon.hub!.requestApproval({ kind: 'research', risk: 'spend', title: '研究', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: 'system', user: 'user' });
    assert.equal((await phone.call('approvals.answer', { id: research.id, decision: 'approved' })).error?.code, -32003);
    // 手机也照旧收到 agent.message 广播（没有订阅）
    const task = env.daemon.hub!.store.createTask({ title: '手机任务', project: undefined, worktree: false, branch: undefined, user: 'user', driver: 's_x' });
    await phone.call('agent.post', { task: task.id, text: '手机留言' });
    await until(() => phone.notes('agent.message').find((n) => n.params?.['task'] === task.id), 'agent.message broadcast to the phone');

    // 主设备（电脑）发起一台主设备配对
    const desk = await Device.create('电脑', 'darwin');
    await pairVia(env, desk, 'owner');
    const p = await desk.call('setup.devices.pair', { role: 'owner' });
    assert.equal(p.error, undefined, JSON.stringify(p.error));
    const tablet = await Device.create('平板', 'ios');
    const code = await tablet.join((p.result as { uri: string }).uri);
    const slot = (p.result as { slot: string }).slot;
    const note = await until(() => desk.notes('devices.pairing').find((n) => n.params?.['slot'] === slot), 'devices.pairing on the owner device');
    assert.equal(note.params?.['code'], code);
    const c = await desk.call('setup.devices.confirm', { slot, accept: true });
    assert.equal((c.result as { device: { role: string } }).device.role, 'owner');

    // 改角色：手机升为主设备后立即能用 setup.*；再降回普通设备
    const up = await desk.call('setup.devices.update', { id: phone.identity.id, role: 'owner' });
    assert.equal((up.result as { device: { role: string } }).device.role, 'owner');
    await wait(200);
    assert.equal((await phone.call('setup.devices.list', {})).error, undefined, 'promoted phone can use setup.*');
    await env.ui.call('setup.devices.update', { id: phone.identity.id, role: 'member' });
    await wait(200);
    assert.equal((await phone.call('setup.devices.list', {})).error?.code, -32003);
    phone.close();
    desk.close();
    tablet.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});

/** 不经 daemon 的 RelayHub（构造注入 handler 表），用于大消息与闲置超时。 */
async function bareHub(relay: FakeRelay, handlers: Map<string, Handler>, ownerIdleMs?: number): Promise<{ hub: RelayHub; logs: string[] }> {
  const logs: string[] = [];
  const hub = new RelayHub({
    home: mkdtempSync(join(tmpdir(), 'ao-bare-')),
    db: new DatabaseSync(':memory:'),
    url: relay.url,
    hubName: 'bare',
    handlers: () => handlers,
    approvals: { lookup: () => undefined, answer: async () => ({}) },
    hubInfo: () => ({ version: 'test' }),
    ...(ownerIdleMs === undefined ? {} : { ownerIdleMs }),
    log: (l) => logs.push(l),
  });
  await hub.start();
  await until(() => hub.connected || undefined, 'bare hub connected');
  return { hub, logs };
}

async function pairBare(hub: RelayHub, device: Device, role: 'owner' | 'member'): Promise<void> {
  const p = await hub.pair(role);
  await device.join(p.uri);
  const w = await hub.wait(p.slot, 5_000);
  assert.equal(w.pending?.code, device.code);
  assert.equal(w.pending?.role, role);
  await hub.confirm(p.slot, true);
  await until(() => device.inbox.find((m) => (m as { type?: string }).type === 'paired'), 'paired');
}

test('large messages: a ~2 MB reply and a ~2 MB request cross the relay sealed', async () => {
  const relay = await new FakeRelay().start();
  const big = 'x'.repeat(2 * 1024 * 1024);
  const handlers = new Map<string, Handler>([
    ['big.get', () => ({ text: big })],
    ['big.echo', (p) => ({ length: String((p as { text?: unknown }).text ?? '').length })],
  ]);
  const { hub } = await bareHub(relay, handlers);
  try {
    const desk = await Device.create('电脑', 'linux');
    await pairBare(hub, desk, 'owner');
    const r = await desk.call('big.get', {}, 20_000);
    assert.equal(r.error, undefined);
    assert.equal((r.result as { text: string }).text.length, big.length);
    const e = await desk.call('big.echo', { text: big }, 20_000);
    assert.equal((e.result as { length: number }).length, big.length);
    desk.close();
  } finally {
    await hub.close();
    await relay.close();
  }
});

test('owner idle timeout closes the device session (subscriptions are cleaned up); the next message opens a fresh one', async () => {
  const relay = await new FakeRelay().start();
  let closed = 0;
  const handlers = new Map<string, Handler>([
    ['watch', (_p, { peer }) => {
      peer.once('close', () => (closed += 1));
      return { ok: true };
    }],
  ]);
  const { hub, logs } = await bareHub(relay, handlers, 300);
  try {
    const desk = await Device.create('电脑', 'linux');
    await pairBare(hub, desk, 'owner');
    assert.equal((await desk.call('watch')).error, undefined);
    await until(() => closed === 1 || undefined, 'idle session closed', 5_000);
    assert.ok(logs.some((l) => /owner device .* idle/.test(l)));
    assert.equal((await desk.call('watch')).error, undefined, 'still reachable after the idle reset');
    desk.close();
  } finally {
    await hub.close();
    await relay.close();
  }
});

test('auto-accept pairing codes (hosted provisioning): pi caller only; first device is paired without confirmation; other open codes stay valid; CLI --auto --json', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  const pi = await connectLocal(socketAddress(env.home, 'hub'));
  try {
    // 本机图形客户端不能开免确认的配对码
    await assert.rejects(env.ui.call('setup.devices.pair', { role: 'owner', autoAccept: true }), /autoAccept pairing codes can only be opened on the hub machine/);
    const a = await pi.call<{ uri: string; slot: string; role: string; autoAccept?: boolean }>('setup.devices.pair', { role: 'owner', autoAccept: true });
    assert.equal(a.autoAccept, true);
    const b = await pi.call<{ uri: string; slot: string }>('setup.devices.pair', { role: 'member', autoAccept: true });
    const desk = await Device.create('电脑', 'linux');
    await desk.join(a.uri);
    await until(() => desk.inbox.find((m) => (m as { type?: string }).type === 'paired'), 'owner paired without confirmation');
    assert.equal(env.ui.notes.some((n) => n.method === 'devices.pairing' && n.params['slot'] === a.slot), false, 'no confirmation prompt for an auto-accept code');
    // 第二个码在第一个设备配对后仍然有效（route.add 只删用掉的槽）
    assert.ok(relay.slots.has(b.slot));
    const phone = await Device.create('手机', 'android');
    await phone.join(b.uri);
    await until(() => phone.inbox.find((m) => (m as { type?: string }).type === 'paired'), 'member paired without confirmation');
    const list = await env.ui.call<{ devices: { id: string; role: string }[] }>('setup.devices.list');
    assert.equal(list.devices.find((d) => d.id === desk.identity.id)?.role, 'owner');
    assert.equal(list.devices.find((d) => d.id === phone.identity.id)?.role, 'member');
    assert.equal((await desk.call('auth.hello', { client: 'local-ui', name: 'ao-desk' })).error, undefined);
    // 用过的码不能再用
    const late = await Device.create('晚到的设备', 'linux');
    await late.join(a.uri);
    await until(() => late.relayErrors.find((e) => e.code === 'no_slot'), 'used slot is gone');
    desk.close();
    phone.close();
    late.close();

    // CLI：--auto --json 打印一行 JSON 后立即退出；--json 不带 --auto 报用法错误
    const out: string[] = [];
    const call = <T>(method: string, params?: unknown): Promise<T> => pi.call<T>(method, params);
    assert.equal(await devicesCommand('pair', [], { owner: 'true', auto: 'true', json: 'true' }, { call, out: (l) => out.push(l), ask: async () => undefined }), 0);
    const printed = JSON.parse(out.at(-1) ?? '') as { uri: string; role: string; autoAccept: boolean };
    assert.match(printed.uri, /^aodesk:\/\/pair\?/);
    assert.equal(printed.role, 'owner');
    assert.equal(printed.autoAccept, true);
    assert.equal(await devicesCommand('pair', [], { exec: 'pc', auto: 'true', json: 'true', default: 'true' }, { call, out: (l) => out.push(l), ask: async () => undefined }), 0);
    assert.match((JSON.parse(out.at(-1) ?? '') as { uri: string }).uri, /&x=exec/);
    assert.equal(await devicesCommand('pair', [], { owner: 'true', json: 'true' }, { call, out: (l) => out.push(l), ask: async () => undefined }), 2);
  } finally {
    pi.close();
    await shutdown(env);
    await relay.close();
  }
});

test('CLI devices pair --owner: prints the link, waits, shows the code, confirms with --yes-code or y/N; list and revoke', async () => {
  const calls: { method: string; params: unknown }[] = [];
  let waits = 0;
  const fake = (confirmAccepted: boolean) => async <T>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params });
    switch (method) {
      case 'setup.devices.pair':
        return { uri: 'aodesk://pair?r=x', slot: 's1', expiresAt: Date.now() + 600_000, relay: 'wss://relay', hub: 'h', role: 'owner' } as T;
      case 'setup.devices.wait':
        waits += 1;
        return (waits < 2 ? { pending: null, expired: false } : { pending: { slot: 's1', device: 'dev123456789abc', name: '电脑', platform: 'linux', code: '123456', role: 'owner' }, expired: false }) as T;
      case 'setup.devices.confirm':
        return (confirmAccepted ? { ok: true, accepted: true, device: { id: 'dev123456789abc', name: '电脑', role: 'owner' } } : { ok: true, accepted: false }) as T;
      case 'setup.devices.list':
        return { relay: { url: 'wss://relay', connected: true, hub: 'h' }, devices: [{ id: 'dev123456789abc', name: '电脑', platform: 'linux', role: 'owner', pairedAt: 1, lastSeenAt: null, revokedAt: null }] } as T;
      case 'setup.devices.revoke':
        return { ok: true, device: { id: 'dev123456789abc', name: '电脑', role: 'owner' } } as T;
      default:
        throw new Error(`unexpected ${method}`);
    }
  };
  const out: string[] = [];
  // --yes-code 匹配（容忍空格）
  let code = await devicesCommand('pair', [], { owner: 'true', 'yes-code': '123 456' }, { call: fake(true), out: (l) => out.push(l), ask: async () => undefined });
  assert.equal(code, 0);
  assert.deepEqual(calls[0], { method: 'setup.devices.pair', params: { role: 'owner' } });
  assert.ok(out.includes('aodesk://pair?r=x'));
  assert.ok(out.some((l) => l.includes('confirmation code: 123456')));
  assert.deepEqual(calls.find((c) => c.method === 'setup.devices.confirm')?.params, { slot: 's1', accept: true });

  // --yes-code 不匹配 → 拒绝
  calls.length = 0;
  waits = 1;
  code = await devicesCommand('pair', [], { owner: 'true', 'yes-code': '000000' }, { call: fake(false), out: () => {}, ask: async () => 'y' });
  assert.equal(code, 1);
  assert.deepEqual(calls.find((c) => c.method === 'setup.devices.confirm')?.params, { slot: 's1', accept: false });

  // 终端 y/N
  calls.length = 0;
  waits = 1;
  const asked: string[] = [];
  code = await devicesCommand('pair', [], {}, { call: fake(true), out: () => {}, ask: async (q) => (asked.push(q), 'y') });
  assert.equal(code, 0);
  assert.equal(asked.length, 1);
  assert.deepEqual(calls[0]?.params, { role: 'member' });
  calls.length = 0;
  waits = 1;
  code = await devicesCommand('pair', [], { owner: 'true' }, { call: fake(false), out: () => {}, ask: async () => '' });
  assert.equal(code, 1, 'empty answer means no');

  // list / revoke（前缀）
  const lines: string[] = [];
  assert.equal(await devicesCommand('list', [], {}, { call: fake(true), out: (l) => lines.push(l), ask: async () => undefined }), 0);
  assert.ok(lines.some((l) => l.includes('owner') && l.includes('电脑')));
  calls.length = 0;
  assert.equal(await devicesCommand('revoke', ['dev123'], {}, { call: fake(true), out: () => {}, ask: async () => undefined }), 0);
  assert.deepEqual(calls.find((c) => c.method === 'setup.devices.revoke')?.params, { id: 'dev123456789abc' });
  assert.equal(await devicesCommand('revoke', ['zzz'], {}, { call: fake(true), out: () => {}, ask: async () => undefined }), 1);
  assert.equal(sameCode('12-34 56', '123456'), true);
  assert.equal(sameCode('', ''), false);
});

