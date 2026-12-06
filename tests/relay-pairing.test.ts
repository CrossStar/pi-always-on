// 中继渠道与手机配对（gateway.md §9，里程碑 G6）：真实 daemon + 进程内假中继（tests/fixtures/fake-relay.ts）+
// 用引擎复制的协议代码模拟的手机。覆盖：配对与确认码、remote-device 白名单、审批信任等级、密封通知与 wake、
// 吊销、hub 重启后恢复会话、重放的信封被拒绝。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import type { GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import { createIdentity, deriveSession, unb64, type CryptoKey, type Identity } from '../src/kernel/relay/protocol/crypto.ts';
import { parseInvite, sealJoin, SecureChannel, type ClientToRelay, type PairInvite, type RelayToClient } from '../src/kernel/relay/protocol/messages.ts';
import { RelayConnection } from '../src/kernel/relay/protocol/connection.ts';
import { openPreview, REMOTE_DEVICE_METHODS } from '../src/kernel/relay/hub-relay.ts';
import { identityPath } from '../src/kernel/relay/identity.ts';
import { FakeRelay } from './fixtures/fake-relay.ts';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | false, what: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** 本机图形客户端（local-ui）。 */
class Ui {
  readonly ws: WebSocket;
  readonly notes: { method: string; params: Record<string, unknown> }[] = [];
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #id = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
      if (m.id !== undefined) {
        const p = this.#pending.get(m.id);
        this.#pending.delete(m.id);
        if (m.error !== undefined) p?.reject(new Error(m.error.message));
        else p?.resolve(m.result);
      } else if (m.method !== undefined) this.notes.push({ method: m.method, params: m.params ?? {} });
    });
  }

  static async open(info: GatewayInfoFile): Promise<Ui> {
    const ws = new WebSocket(info.url);
    await new Promise<void>((r, j) => {
      ws.addEventListener('open', () => r());
      ws.addEventListener('error', () => j(new Error('ws error')));
    });
    const ui = new Ui(ws);
    await ui.call('auth.hello', { token: info.token, client: 'local-ui', name: 'relay-test' });
    return ui;
  }

  call<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    const id = this.#id++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

type RpcReply = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };

/** 模拟手机：与 ao-desk 的 App 一样只用复制的协议代码。 */
class Phone {
  readonly identity: Identity;
  conn: RelayConnection | undefined;
  channel: SecureChannel | undefined;
  key: CryptoKey | undefined;
  invite: PairInvite | undefined;
  code: string | undefined;
  /** 解开的全部消息（按到达顺序）。 */
  readonly inbox: unknown[] = [];
  readonly relayErrors: Extract<RelayToClient, { t: 'error' }>[] = [];
  unrouted = false;
  /** 最近发出的信封（用于重放测试）。 */
  lastSent: Extract<ClientToRelay, { t: 'env' }> | undefined;
  #id = 1;

  constructor(identity: Identity) {
    this.identity = identity;
  }

  async connect(url: string): Promise<void> {
    const conn = RelayConnection.connect(url, 'device', this.identity);
    this.conn = conn;
    conn.on((m) => {
      if (m.t === 'error') this.relayErrors.push(m);
      if (m.t === 'unrouted') this.unrouted = true;
      if (m.t === 'env' && this.channel !== undefined) void this.channel.open(m).then((v) => this.inbox.push(v), () => {});
    });
    await conn.ready;
  }

  /** 扫码：发出密封的 join，算出确认码。 */
  async join(uri: string): Promise<string> {
    const invite = parseInvite(uri);
    this.invite = invite;
    await this.connect(invite.relay);
    const session = await deriveSession(this.identity, invite.hubDhPub, invite.hub, this.identity.id, unb64(invite.secret));
    this.key = session.key;
    this.code = session.confirmCode;
    this.channel = new SecureChannel(session.key, this.identity.id, invite.hub);
    this.conn!.send({
      t: 'pair.join',
      slot: invite.slot,
      body: await sealJoin(invite.secret, invite.slot, { deviceId: this.identity.id, signPub: this.identity.signPub, dhPub: this.identity.dhPub, name: '测试手机', platform: 'android' }),
    });
    return session.confirmCode;
  }

  async send(message: unknown): Promise<void> {
    const env = await this.channel!.seal(message);
    this.lastSent = env;
    this.conn!.send(env);
  }

  async call(method: string, params: unknown = {}, timeoutMs = 8_000): Promise<RpcReply> {
    const id = this.#id++;
    await this.send({ jsonrpc: '2.0', id, method, params });
    return until(() => this.inbox.find((m) => (m as RpcReply).id === id && (m as RpcReply).method === undefined) as RpcReply | undefined, `reply to ${method}`, timeoutMs);
  }

  close(): void {
    this.conn?.close();
  }
}

interface Env {
  relay: FakeRelay;
  home: string;
  daemon: Daemon;
  ui: Ui;
  logs: string[];
}

async function boot(relay: FakeRelay, home?: string, logs: string[] = []): Promise<Env> {
  const h = home ?? mkdtempSync(join(tmpdir(), 'ao-relay-'));
  if (home === undefined) {
    writeFileSync(
      join(h, 'config.json'),
      JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 }, hub: { channels: { console: false } }, gateway: { enabled: true }, relay: { url: relay.url } }),
    );
  }
  const daemon = await startDaemon(h, (line) => logs.push(line));
  const info = JSON.parse(readFileSync(join(h, 'gateway.json'), 'utf8')) as GatewayInfoFile;
  const ui = await Ui.open(info);
  await until(() => daemon.relay?.connected === true || undefined, 'hub connected to the relay');
  return { relay, home: h, daemon, ui, logs };
}

async function pairPhone(env: Env): Promise<Phone> {
  const phone = new Phone((await createIdentity()).identity);
  const p = await env.ui.call<{ uri: string; slot: string; expiresAt: number }>('setup.devices.pair', {});
  assert.match(p.uri, /^aodesk:\/\/pair\?/);
  const code = await phone.join(p.uri);
  const note = await until(() => env.ui.notes.find((n) => n.method === 'devices.pairing' && n.params['slot'] === p.slot), 'devices.pairing');
  assert.equal(note.params['code'], code, 'desktop and phone show the same confirmation code');
  assert.equal(note.params['device'], phone.identity.id);
  assert.equal(note.params['name'], '测试手机');
  const r = await env.ui.call<{ accepted: boolean; device: { id: string } }>('setup.devices.confirm', { slot: p.slot, accept: true });
  assert.equal(r.accepted, true);
  assert.equal(r.device.id, phone.identity.id);
  const welcome = await until(() => phone.inbox[0] as { type?: string; hub?: { id: string; name: string } } | undefined, 'paired message');
  assert.equal(welcome.type, 'paired', 'the first sealed message is the pairing welcome');
  assert.equal(welcome.hub?.id, env.daemon.relay?.hubId);
  return phone;
}

async function shutdown(env: Env): Promise<void> {
  env.ui.close();
  await env.daemon.shutdown('test');
}

test('pairing: QR invite, matching confirmation codes, paired welcome; identity file is 600; a rejected request leaves no device', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    if (process.platform !== 'win32') assert.equal(statSync(identityPath(env.home)).mode & 0o777, 0o600);
    const phone = await pairPhone(env);
    assert.ok(relay.routed(env.daemon.relay!.hubId!, phone.identity.id));
    const list = await env.ui.call<{ relay: { connected: boolean; hub: string }; devices: Record<string, unknown>[] }>('setup.devices.list');
    assert.equal(list.relay.connected, true);
    assert.equal(list.devices.length, 1);
    assert.ok(!JSON.stringify(list).includes('sessionKey') && !JSON.stringify(list).includes('signPub'), 'no secrets in the list');

    // 第二台手机：用户拒绝
    const other = new Phone((await createIdentity()).identity);
    const p2 = await env.ui.call<{ uri: string; slot: string }>('setup.devices.pair', {});
    await other.join(p2.uri);
    await until(() => env.ui.notes.find((n) => n.method === 'devices.pairing' && n.params['slot'] === p2.slot), 'second devices.pairing');
    const rej = await env.ui.call<{ accepted: boolean }>('setup.devices.confirm', { slot: p2.slot, accept: false });
    assert.equal(rej.accepted, false);
    assert.equal((await env.ui.call<{ devices: unknown[] }>('setup.devices.list')).devices.length, 1);
    await assert.rejects(env.ui.call('setup.devices.confirm', { slot: p2.slot, accept: true }), /no pairing request/);
    phone.close();
    other.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});

test('phone RPC: allowlisted queries work, setup.* and other methods are denied (-32003), research approvals denied, ops approvals approved from the phone', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    const phone = await pairPhone(env);
    const info = await phone.call('hub.info');
    assert.equal(info.error, undefined);
    assert.ok(Array.isArray((info.result as { channels: string[] }).channels));
    assert.ok((info.result as { channels: string[] }).channels.includes('relay'));
    assert.ok(Array.isArray((await phone.call('jobs.list', {})).result));
    assert.ok(Array.isArray((await phone.call('approvals.list', { status: 'pending' })).result));
    assert.ok(Array.isArray((await phone.call('tasks.list', {})).result));
    assert.equal((await phone.call('digest.get', {})).error, undefined);
    // 扩展（V4）：手机可以看开关，不能改（extensions.set 在下面的拒绝列表里）
    const exts = (await phone.call('extensions.list', {})).result as { id: string; enabled: boolean }[];
    assert.deepEqual(exts.map((e) => [e.id, e.enabled]), [['remote-compute', false]]);
    const described = (await phone.call('api.describe')).result as { methods: string[] };
    assert.ok(described.methods.includes('jobs.list'));
    assert.ok(!described.methods.some((m) => m.startsWith('setup.')));
    assert.ok(described.methods.every((m) => REMOTE_DEVICE_METHODS.includes(m)));

    for (const method of ['setup.devices.pair', 'setup.devices.list', 'setup.devices.revoke', 'run.submit', 'research.autonomy.confirm', 'daemon.shutdown', 'no.such.method', 'extensions.set']) {
      const r = await phone.call(method, {});
      assert.equal(r.error?.code, -32003, `${method} must be denied`);
      assert.match(r.error?.message ?? '', /not allowed from a phone/);
    }

    const hub = env.daemon.hub!;
    const research = hub.requestApproval({ kind: 'research', risk: 'spend', title: '研究决定', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: 'system', user: 'user' });
    const denied = await phone.call('approvals.answer', { id: research.id, decision: 'approved' });
    assert.equal(denied.error?.code, -32003);
    assert.match(denied.error?.message ?? '', /research decisions are not allowed from a phone/);
    assert.equal(hub.store.approval(research.id)?.status, 'pending');

    const ops = hub.requestApproval({ kind: 'ops', risk: 'reversible', title: '运维审批', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: 'system', user: 'user' });
    const ok = await phone.call('approvals.answer', { id: ops.id, decision: 'approved' });
    assert.equal(ok.error, undefined, JSON.stringify(ok.error));
    assert.equal((ok.result as { status: string }).status, 'approved');
    assert.equal(hub.store.approval(ops.id)?.answerVia, 'phone');

    // 收紧权限可以
    assert.equal((await phone.call('research.autonomy.off', {})).error, undefined);

    // 常设授权（W2）：手机不能新建、不能放宽，可以收紧与撤销；任务对话的新消息密封推到手机
    const task = hub.store.createTask({ title: '手机任务', project: undefined, worktree: false, branch: undefined, user: 'user', driver: 's_x' });
    assert.equal((await phone.call('grants.create', { task: task.id, action: 'retry.infra' })).error?.code, -32003);
    const g = hub.grants.create({ owner: task.id, action: 'retry.infra', scope: { task: task.id }, maxUses: 3, createdBy: 'pi' });
    const wider = await phone.call('grants.update', { id: g.id, maxUses: 5 });
    assert.equal(wider.error?.code, -32003);
    assert.match(wider.error?.message ?? '', /owner-only/);
    assert.equal((await phone.call('grants.update', { id: g.id, maxUses: 1 })).error, undefined);
    const revoked = await phone.call('grants.revoke', { id: g.id });
    assert.equal((revoked.result as { status: string }).status, 'revoked');
    assert.ok(Array.isArray((await phone.call('grants.list', { task: task.id })).result));
    assert.ok(Array.isArray((await phone.call('tasks.watch', { task: task.id })).result));
    const posted = await phone.call('agent.post', { task: task.id, text: '手机留言' });
    assert.equal(posted.error, undefined, JSON.stringify(posted.error));
    await until(() => phone.inbox.find((m) => (m as RpcReply).method === 'agent.message' && (m as RpcReply).params?.['task'] === task.id), 'agent.message on the phone');
    assert.equal(((await phone.call('agent.history', { task: task.id })).result as { messages: unknown[] }).messages.length >= 2, true);
    assert.equal((await phone.call('tasks.away', { task: task.id })).error, undefined);
    // 产出（V3）：手机能列出与查看
    const art = hub.artifacts.create({ task: task.id, type: 'doc', title: '学情分析', payload: { content: '# 学情分析\n' } });
    const arts = (await phone.call('artifacts.list', { task: task.id })).result as { id: string; content?: string }[];
    assert.equal(arts[0]?.id, art.id);
    assert.equal(arts[0]?.content, undefined);
    const got = await phone.call('artifacts.get', { id: art.id });
    assert.equal(got.error, undefined, JSON.stringify(got.error));
    assert.equal((got.result as { content: string }).content, '# 学情分析\n');
    phone.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});

test('notifications reach the phone sealed; the wake carries only a sealed preview; the relay never sees plaintext', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    const phone = await pairPhone(env);
    phone.conn!.send({ t: 'push.register', platform: 'fcm', token: 'tok-test' });
    const title = '中继通知测试-保密标题';
    await env.ui.call('channels.test', { text: title });
    const note = await until(
      () => phone.inbox.find((m) => (m as RpcReply).method === 'notification' && String((m as RpcReply).params?.['title']).includes(title)) as RpcReply | undefined,
      'sealed notification on the phone',
    );
    assert.equal(note.params?.['severity'], 'warn');
    const wake = await until(() => relay.wakes.find((w) => w.to === phone.identity.id), 'wake');
    assert.ok(wake.preview !== undefined);
    const preview = await openPreview(phone.key!, phone.identity.id, env.daemon.relay!.hubId!, wake.preview);
    assert.ok(preview.title.includes(title));
    assert.equal(typeof wake.badge, 'number');
    assert.ok(!relay.frames.some((f) => f.includes('保密标题')), 'plaintext never crosses the relay');
    phone.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});

test('replayed envelope is rejected; revoke stops traffic and drops the route', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    const phone = await pairPhone(env);
    const first = await phone.call('hub.info');
    assert.equal(first.error, undefined);
    // 重放同一信封：hub 拒绝，不会再回复
    const replies = () => phone.inbox.filter((m) => (m as RpcReply).id === first.id && (m as RpcReply).method === undefined).length;
    phone.conn!.send(phone.lastSent!);
    await until(() => env.logs.some((l) => /\[relay\] rejected envelope .*replayed or stale/.test(l)) || undefined, 'replay rejection log');
    await wait(100);
    assert.equal(replies(), 1, 'no second reply to the replayed request');

    const r = await env.ui.call<{ device: { revokedAt: number | null } }>('setup.devices.revoke', { id: phone.identity.id });
    assert.equal(typeof r.device.revokedAt, 'number');
    await until(() => phone.unrouted || undefined, 'unrouted on the phone');
    assert.equal(relay.routed(env.daemon.relay!.hubId!, phone.identity.id), false);
    assert.equal(env.daemon.relay!.store.get(phone.identity.id)?.sessionKey, '', 'session key wiped');
    await phone.send({ jsonrpc: '2.0', id: 999, method: 'hub.info' });
    await until(() => phone.relayErrors.find((e) => e.code === 'no_route'), 'no_route after revoke');
    // 吊销后通知不再发给它
    const before = relay.frames.length;
    await env.ui.call('channels.test', { text: 'after revoke' });
    await wait(600);
    assert.ok(!relay.frames.slice(before).some((f) => f.includes(phone.identity.id)), 'nothing is sent to a revoked device');
    phone.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});

test('hub restart keeps paired devices: session and sequence numbers restored from the hub DB', async () => {
  const relay = await new FakeRelay().start();
  let env = await boot(relay);
  const phone = await pairPhone(env);
  try {
    assert.equal((await phone.call('hub.info')).error, undefined);
    const hubId = env.daemon.relay!.hubId;
    await shutdown(env);
    env = await boot(relay, env.home, env.logs);
    assert.equal(env.daemon.relay!.hubId, hubId, 'same identity after restart');
    assert.ok(env.logs.some((l) => l.includes('[relay] restored 1 paired device(s)')));
    const again = await phone.call('jobs.list', {});
    assert.equal(again.error, undefined, 'the phone keeps talking to the restarted hub without re-pairing');
    const list = await env.ui.call<{ devices: { id: string; lastSeenAt: number | null }[] }>('setup.devices.list');
    assert.equal(typeof list.devices[0]?.lastSeenAt, 'number');
  } finally {
    phone.close();
    await shutdown(env);
    await relay.close();
  }
});

test('relay link reconnects after the connection drops', async () => {
  const relay = await new FakeRelay().start();
  const env = await boot(relay);
  try {
    const phone = await pairPhone(env);
    relay.dropAll();
    await until(() => env.daemon.relay!.connected === false || undefined, 'disconnect noticed');
    await until(() => env.daemon.relay!.connected || undefined, 'reconnected', 10_000);
    await phone.connect(relay.url);
    assert.equal((await phone.call('hub.info')).error, undefined);
    phone.close();
  } finally {
    await shutdown(env);
    await relay.close();
  }
});
