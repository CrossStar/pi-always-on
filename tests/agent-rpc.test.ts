// M6：agent 宿主经 RPC 连 hub（模式 A / B）、值班令牌、离线提醒、迁移（快照）。
// hub 与 exec 都是真实实现，经 listen() 的本机 socket 连接；模型是 faux，不调用真实 LLM。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { Card, Channel } from '../src/kernel/hub/interfaces.ts';
import { EventTypes } from '../src/kernel/domain/event.ts';
import { connectLocal, listen, socketAddress, RpcErrorCode, type Handler, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { RpcHubApi } from '../src/agent-host/rpc-hub-api.ts';
import { createAgentRunner, type AgentRunner } from '../src/agent-host/runner.ts';
import type { DutyHubApi } from '../src/agent-host/api.ts';
import { agentRpcHandlers } from '../src/runtime/agent-rpc.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import { agentPeerLink } from '../src/runtime/agent-role.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) {
    try {
      await c();
    } catch {
      // 清理失败不影响结果
    }
  }
});

async function until(cond: () => boolean, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

class CaptureChannel implements Channel {
  readonly name = 'cap';
  cards: Card[] = [];
  async send(card: Card): Promise<string | undefined> {
    this.cards.push(card);
    return undefined;
  }
}

function fauxModels(): { faux: ReturnType<typeof fauxProvider>; models: ReturnType<typeof createModels> } {
  const faux = fauxProvider({ models: [{ id: 'triage-1' }, { id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

async function makeHub(opts: { offlineReminderMs?: number } = {}): Promise<{ hub: HubService; home: string; handlers: Map<string, Handler>; channel: CaptureChannel }> {
  const home = mkdtempSync(join(tmpdir(), 'ao-agent-rpc-'));
  const exec = new ExecService({
    origin: 'local',
    dbPath: join(home, 'exec.db'),
    runsRoot: join(home, 'runs'),
    aoExec: { node: process.execPath, script: join(root, 'dist/runtime/ao-exec.mjs') },
    logLibDir: join(root, 'lib'),
    tickMs: 100,
    settleMs: 50,
  });
  exec.start();
  cleanups.push(() => exec.close());
  const channel = new CaptureChannel();
  const hub = new HubService({
    // 这些测试检查系统通知的内容；会话在场时默认不推送，这里打开“在场时也推送”
    notify: { whenPresent: true },
    dbPath: join(home, 'hub.db'),
    execs: { local: inProcessOpener(exec.handlers(), 'local') },
    defaultExec: 'local',
    channels: [channel],
    agentEnabled: true,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
    agentSnapshotDir: join(home, 'agent-snapshots'),
    agentHostConfig: { models: { default: { model: 'faux/triage-1' }, roles: { chat: { model: 'faux/chat-1' } } } },
    ...(opts.offlineReminderMs === undefined ? {} : { agentOfflineReminderMs: opts.offlineReminderMs }),
  });
  await hub.start();
  hub.agent = hub.agentDuty.port();
  cleanups.push(() => hub.close());
  const handlers = new Map([...hub.handlers(), ...agentRpcHandlers(hub)]);
  const server = await listen(socketAddress(home, 'hub'), handlers);
  cleanups.push(() => server.close());
  return { hub, home, handlers, channel };
}

function rpcHost(home: string, host: string): RpcHubApi {
  return new RpcHubApi({ host, open: (handlers) => connectLocal(socketAddress(home, 'hub'), handlers, 'hub'), minBackoffMs: 50, maxBackoffMs: 200 });
}

function failEvent(hub: HubService, key: string, owner = 's-offline'): void {
  hub.emit({ type: EventTypes.jobTerminal, severity: 'error', dedupeKey: key, subject: { job: `j-${key}`, brief: 'd-none' }, payload: { name: `train-${key}`, state: 'failed' }, owner, user: 'me' });
}

async function rawAgent(home: string, host: string): Promise<RpcPeer> {
  const p = await connectLocal(socketAddress(home, 'hub'));
  await p.call('agent.hello', { host, protocol: 1 });
  return p;
}

async function rejects(p: Promise<unknown>, re: RegExp): Promise<void> {
  await assert.rejects(p, (e: Error & { code?: number }) => {
    assert.equal(e.code, RpcErrorCode.conflict);
    assert.match(e.message, re);
    return true;
  });
}

const cards = (ch: CaptureChannel, title: RegExp): Card[] => ch.cards.filter((c) => title.test(c.title));

test('mode B: agent host over RPC handles events; stale tokens rejected; offline reminder routes to digests', async () => {
  const { hub, home, channel } = await makeHub({ offlineReminderMs: 60_000 });
  const { faux, models } = fauxModels();
  const storageDir = mkdtempSync(join(tmpdir(), 'ao-agent-rpc-store-'));
  const toolUse = { stopReason: 'toolUse' as const };
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ao_notify', { severity: 'warn', title: '诊断：train-e1', body: '显存不足' }), toolUse),
    fauxAssistantMessage('已处理'),
  ]);

  const start = async (): Promise<{ api: RpcHubApi; runner: AgentRunner }> => {
    const api = rpcHost(home, 'laptop');
    const runner = createAgentRunner({ api, storageDir, deps: { models, storage: 'memory' }, version: 'test' });
    await runner.start();
    api.start();
    return { api, runner };
  };
  let { api, runner } = await start();
  cleanups.push(() => runner.close());
  cleanups.push(() => api.close());
  await until(() => runner.state === 'running', 'host running');
  assert.equal(runner.token, 1);
  assert.equal(hub.agentDuty.info()['online'], true);
  assert.equal(hub.agentDuty.info()['host'], 'laptop');

  // 事件经 RPC 交给宿主，宿主的工具调用经 hub 策略落到发件箱
  failEvent(hub, 'e1');
  await until(() => cards(channel, /诊断：train-e1/).length === 1, 'agent notification via RPC');
  await until(() => hub.store.pendingCount('agent') === 0, 'agent queue drained');

  // 会话侧：状态与提问都经 hub 转到宿主
  const session = await connectLocal(socketAddress(home, 'hub'));
  cleanups.push(() => session.close());
  await session.call('session.hello', { sessionId: 's-me', user: 'me', cwd: home });
  const st = (await session.call('agent.status')) as { enabled: boolean; runner?: string; duty: { host: string; token: number; online: boolean } };
  assert.equal(st.enabled, true);
  assert.equal(st.duty.host, 'laptop');
  assert.equal(st.duty.token, 1);
  assert.equal(st.duty.online, true);
  assert.equal(st.runner, 'running');
  faux.setResponses([fauxAssistantMessage('train-e1 因显存不足失败。')]);
  const ans = (await session.call('agent.ask', { question: 'train-e1 为什么失败？' }, { timeoutMs: 30_000 })) as { answer: string };
  assert.match(ans.answer, /显存不足/);

  // 令牌：不带令牌、过期令牌、别的宿主抢占都被拒绝
  const rogue = await rawAgent(home, 'rogue');
  cleanups.push(() => rogue.close());
  await rejects(rogue.call('agent.claim', { limit: 5 }), /token missing/);
  await rejects(rogue.call('agent.claim', { limit: 5, token: 1 }), /stale agent duty token 1/);
  await rejects(rogue.call('agent.attach', {}), /held by laptop/);
  await rejects(rogue.call('agent.attach', { token: 0 }), /stale/);
  await assert.rejects(session.call('agent.hello', { host: 'x', protocol: 99 }), /protocol 99/);
  await assert.rejects(rogue.call('agent.move', { to: 'rogue' }), /cannot move/);

  // 宿主离线：事件仍进 agent 队列；超过阈值且有积压时提醒一次，之后的事件改进摘要
  api.close();
  await runner.close();
  await until(() => hub.agentDuty.info()['online'] === false, 'host offline');
  failEvent(hub, 'e2');
  assert.equal(hub.store.pendingCount('agent'), 1);
  // 直接驱动值班的 tick（hub 的周期 tick 在后台也在跑，手动 hub.tick 可能因不可重入被跳过）
  const remind = async (now: number): Promise<void> => {
    hub.agentDuty.tick(now);
    await hub.tick(now);
  };
  await remind(Date.now() + 30_000);
  assert.equal(cards(channel, /后台 agent 离线/).length, 0, 'no reminder before the threshold');
  hub.agentDuty.tick(Date.now() + 61_000);
  await until(() => cards(channel, /后台 agent 离线/).length === 1, 'offline reminder sent');
  assert.equal(hub.agentDuty.digestMode, true);
  failEvent(hub, 'e3');
  assert.equal(hub.store.pendingCount('agent'), 1, 'new agent-bound events go to the digest');
  assert.equal(hub.store.pendingCount('digest:s-offline'), 1);
  await remind(Date.now() + 120_000);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(cards(channel, /后台 agent 离线/).length, 1, 'reminded only once');

  // 宿主恢复：用保存的令牌重新接任，补拉积压事件
  faux.setResponses([fauxAssistantMessage('补处理完毕'), fauxAssistantMessage('e4 已处理')]);
  ({ api, runner } = await start());
  cleanups.push(() => runner.close());
  cleanups.push(() => api.close());
  await until(() => runner.state === 'running', 'host running again');
  assert.equal(runner.token, 1, 're-attached with the saved token');
  assert.equal(hub.agentDuty.digestMode, false);
  await until(() => hub.store.pendingCount('agent') === 0, 'backlog pulled after return');
  failEvent(hub, 'e4');
  await until(() => hub.store.pendingCount('digest:s-offline') === 1 && hub.store.pendingCount('agent') === 0, 'routing to agent resumed');
});

test('mode A: the hub dials the agent socket and binds; the host attaches over that connection', async () => {
  const { hub, handlers } = await makeHub();
  const { models } = fauxModels();
  const agentHome = mkdtempSync(join(tmpdir(), 'ao-agent-a-'));
  const api = new RpcHubApi({ host: 'labbox' });
  const runner = createAgentRunner({ api, storageDir: join(agentHome, 'agent'), deps: { models, storage: 'memory' }, version: 'test' });
  await runner.start();
  const server = await listen(socketAddress(agentHome, 'agent'), api.handlers);
  cleanups.push(() => server.close());
  cleanups.push(() => runner.close());
  // 无关的连接（例如 bridge 探测）不会被当作 hub
  (await connectLocal(socketAddress(agentHome, 'agent'))).close();
  const link = agentPeerLink('labbox', () => connectLocal(socketAddress(agentHome, 'agent'), handlers, 'labbox'), () => {}, { min: 50, max: 200 });
  cleanups.push(() => link.close());
  await until(() => runner.state === 'running', 'mode A host running');
  assert.equal(hub.agentDuty.info()['host'], 'labbox');
  assert.equal(hub.agentDuty.info()['online'], true);
  // hub 断开后重新拨号，宿主沿用令牌
  link.close();
  await until(() => hub.agentDuty.info()['online'] === false, 'link down');
  const link2 = agentPeerLink('labbox', () => connectLocal(socketAddress(agentHome, 'agent'), handlers, 'labbox'), () => {}, { min: 50, max: 200 });
  cleanups.push(() => link2.close());
  await until(() => hub.agentDuty.info()['online'] === true, 'link up again');
  assert.equal(hub.agentDuty.row().token, 1);
});

test('move: checkpoint, VACUUM INTO snapshot, token increment, conversation history preserved; rollback and --fresh', async () => {
  const { hub, home, channel } = await makeHub();
  const { faux, models } = fauxModels();
  const alphaDir = mkdtempSync(join(tmpdir(), 'ao-agent-alpha-'));
  const betaDir = mkdtempSync(join(tmpdir(), 'ao-agent-beta-'));
  let alphaDurable = '1.8.0';
  const doctorProbes = (version: () => string) => ({
    models,
    probeCall: async () => {},
    durableVersion: async () => version(),
    freeBytes: async () => 10 * 1024 ** 3,
  });

  // alpha：同进程宿主（与 hub 同一 daemon）；beta：经 RPC 的宿主。都用 SQLite 存储。
  const alphaApi: DutyHubApi = inProcessAgentHubApi(hub, { host: 'alpha' });
  const alpha = createAgentRunner({ api: alphaApi, storageDir: alphaDir, deps: { models }, doctor: doctorProbes(() => alphaDurable), version: 'test' });
  await alpha.start();
  cleanups.push(() => alpha.close());
  await until(() => alpha.state === 'running', 'alpha running');

  const betaApi = rpcHost(home, 'beta');
  const beta = createAgentRunner({ api: betaApi, storageDir: betaDir, deps: { models }, doctor: doctorProbes(() => '1.8.0'), version: 'test' });
  await beta.start();
  betaApi.start();
  cleanups.push(() => beta.close());
  cleanups.push(() => betaApi.close());
  await until(() => (hub.agentDuty.info()['candidates'] as string[]).includes('beta') && beta.state === 'standby', 'beta standing by');
  assert.equal(beta.host, undefined, 'only one host runs at a time');

  // alpha 处理一个事件 → 建立 s-move 的值班对话
  faux.setResponses([fauxAssistantMessage('已记录')]);
  failEvent(hub, 'm1', 's-move');
  await until(() => hub.store.pendingCount('agent') === 0, 'alpha handled m1');
  await alpha.host!.whenSettled();
  const alphaConv = (alpha.host!.status()['conversations'] as Record<string, { conversation: number }>)['s-move'];
  assert.ok(alphaConv !== undefined, 'alpha has a conversation for s-move');

  const session = await connectLocal(socketAddress(home, 'hub'));
  cleanups.push(() => session.close());
  await session.call('session.hello', { sessionId: 's-me', user: 'me', cwd: home });

  // 目标不在线：预检失败，什么都不变
  const bad = (await session.call('agent.move', { to: 'gamma' })) as { ok: boolean; stage: string };
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'precheck');

  // 迁移到 beta：沿用原对话
  const moved = (await session.call('agent.move', { to: 'beta' }, { timeoutMs: 60_000 })) as {
    ok: boolean;
    token: number;
    takenOver: boolean;
    snapshot: { id: string; sha256: string; size: number };
    doctor: { ok: boolean };
  };
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.doctor.ok, true);
  assert.equal(moved.token, 2);
  assert.equal(moved.takenOver, true);
  assert.ok(moved.snapshot.size > 0);
  assert.ok(existsSync(join(home, 'agent-snapshots', `${moved.snapshot.id}.sqlite`)));
  await until(() => beta.state === 'running' && alpha.state === 'standby', 'beta took over, alpha stood down');
  assert.equal(beta.token, 2);
  assert.equal(alpha.token, undefined);
  assert.equal(alpha.host, undefined);
  const betaConv = (beta.host!.status()['conversations'] as Record<string, { conversation: number }>)['s-move'];
  assert.deepEqual(betaConv?.conversation, alphaConv.conversation, 'owner → conversation map survived the move');
  assert.equal(hub.agentDuty.info()['host'], 'beta');

  // 旧令牌被拒（用另一个名字登记，免得顶掉 alpha 的候选连接）
  const oldAlpha = await rawAgent(home, 'alpha-old');
  cleanups.push(() => oldAlpha.close());
  await rejects(oldAlpha.call('agent.claim', { limit: 5, token: 1 }), /stale agent duty token 1 \(current 2 held by beta\)/);

  // beta 继续处理同一会话的事件，进入同一个对话
  faux.setResponses([fauxAssistantMessage('beta 已处理')]);
  failEvent(hub, 'm2', 's-move');
  await until(() => hub.store.pendingCount('agent') === 0, 'beta handled m2');
  await beta.host!.whenSettled();
  assert.equal((beta.host!.status()['conversations'] as Record<string, { conversation: number }>)['s-move']?.conversation, alphaConv.conversation);

  // 体检不通过（alpha 的 pi-durable 版本不符）：不迁移，beta 继续值班
  alphaDurable = '1.7.0';
  const failed = (await session.call('agent.move', { to: 'alpha' }, { timeoutMs: 60_000 })) as { ok: boolean; stage: string; error: string };
  assert.equal(failed.ok, false);
  assert.equal(failed.stage, 'doctor');
  assert.match(failed.error, /pi-durable/);
  assert.equal(hub.agentDuty.row().token, 2);
  assert.equal(beta.state, 'running');

  // --fresh：alpha 接任，旧库移到备份，开新对话
  alphaDurable = '1.8.0';
  const fresh = (await session.call('agent.move', { to: 'alpha', fresh: true }, { timeoutMs: 60_000 })) as { ok: boolean; token: number; takenOver: boolean; snapshot?: unknown };
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.token, 3);
  assert.equal(fresh.snapshot, undefined);
  await until(() => alpha.state === 'running' && beta.state === 'standby', 'alpha back on duty');
  assert.deepEqual(alpha.host!.status()['conversations'], {}, 'fresh conversation store');
  assert.equal(cards(channel, /离线/).length, 0);
});

test('move rollback: a failed snapshot after checkpoint resumes the old host with the same token', async () => {
  const { hub, home } = await makeHub();
  const { models } = fauxModels();
  const probes = { models, probeCall: async () => {}, durableVersion: async () => '1.8.0', freeBytes: async () => 10 * 1024 ** 3 };
  const memApi = rpcHost(home, 'mem');
  // 内存存储不能导出快照：第 3 步失败
  const mem = createAgentRunner({ api: memApi, storageDir: mkdtempSync(join(tmpdir(), 'ao-agent-mem-')), deps: { models, storage: 'memory' }, doctor: probes, version: 'test' });
  await mem.start();
  memApi.start();
  cleanups.push(() => mem.close());
  cleanups.push(() => memApi.close());
  await until(() => mem.state === 'running', 'mem running');
  const diskApi = rpcHost(home, 'disk');
  const disk = createAgentRunner({ api: diskApi, storageDir: mkdtempSync(join(tmpdir(), 'ao-agent-disk-')), deps: { models, storage: 'memory' }, doctor: probes, version: 'test' });
  await disk.start();
  diskApi.start();
  cleanups.push(() => disk.close());
  cleanups.push(() => diskApi.close());
  await until(() => (hub.agentDuty.info()['candidates'] as string[]).includes('disk'), 'disk connected');

  const r = await hub.agentDuty.move('disk');
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'snapshot');
  assert.equal(r.rolledBack, true);
  assert.match(r.error ?? '', /memory storage/);
  await until(() => mem.state === 'running', 'mem resumed');
  assert.equal(hub.agentDuty.row().token, 1);
  assert.equal(hub.agentDuty.row().host, 'mem');
  assert.equal(hub.agentDuty.row().state, 'active');
  assert.equal(disk.state, 'standby');
  // 恢复后仍能正常调用 agent.*
  await memApi.claim(1);
});
