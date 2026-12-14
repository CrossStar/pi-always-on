// G3 契约测试（gateway.md §5.2、§10）：经网关驱动一段真实流程，用 src/sdk/protocol.ts（vendor 的 always-on 协议）的 schema
// 校验每个方法的真实返回值和收到的每条通知；另外检查网关的方法表与 schema 一一对应。
// 需要 dist/（ao-exec.mjs 与导出的 schema JSON），测试开始时自动构建。
//
// 没有走成功路径的方法（需要外部设施）只校验错误路径，原因写在对应位置：
// - peers.add：成功路径要 ssh 部署远端 exec；这里校验参数错误。
// - agent.ask：后台 agent 未启用时报错；启用需要模型（pi-durable）。
// - agent.snapshotRead：需要迁移产生的快照。
// docs.* 用测试里的假模型服务（tests/fixtures/fake-llm.ts）走成功路径。
// 调度器（sbatch）作业的 job.stop 审批路径需要 Slurm，这里只走 local 作业。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Value } from 'typebox/value';
import type { TSchema } from 'typebox';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import type { GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import { LogFollower } from '../src/kernel/hub/client-feed.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { METHODS, NOTIFICATIONS, protocolDocument } from '../src/sdk/protocol.ts';
import { docx, ESSAY_SCHEMA, FakeLlm } from './fixtures/fake-llm.ts';
import { FakeRelay } from './fixtures/fake-relay.ts';
import { createIdentity, parseInvite, RelayConnection, sealJoin } from '../src/sdk/relay-protocol.ts';
import { fakeHome as fakeHomeDir } from './fixtures/tools.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let daemon: Daemon;
let home: string;
let info: GatewayInfoFile;
let cwd: string;
let relay: FakeRelay;

type Note = { method: string; params: unknown };
const methodSchemas = METHODS as Record<string, { params: TSchema; result: TSchema }>;
const notificationSchemas = NOTIFICATIONS as Record<string, TSchema>;
/** 方法 → 覆盖方式：ok 为成功结果通过校验，error 为只走了错误路径。 */
const covered = new Map<string, 'ok' | 'error'>();
const notesSeen = new Map<string, number>();
const clients: GwClient[] = [];

function assertSchema(schema: TSchema, value: unknown, what: string): void {
  if (Value.Check(schema, value)) return;
  const errors = [...Value.Errors(schema, value)].slice(0, 5).map((e) => `${e.instancePath || '/'} ${e.message}`);
  assert.fail(`${what} does not match its schema:\n  ${errors.join('\n  ')}\nvalue: ${JSON.stringify(value).slice(0, 1_500)}`);
}

function checkNote(n: Note): void {
  const schema = notificationSchemas[n.method];
  assert.ok(schema !== undefined, `notification ${n.method} has no schema`);
  assertSchema(schema, n.params ?? {}, `notification ${n.method}`);
  notesSeen.set(n.method, (notesSeen.get(n.method) ?? 0) + 1);
}

/** 平台自带的 WebSocket（与 WebView 中的客户端相同）；每个调用的参数、结果和每条通知都按 schema 校验。 */
class GwClient {
  readonly ws: WebSocket;
  readonly notes: Note[] = [];
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #id = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message: string } };
      if (m.id !== undefined && this.#pending.has(m.id)) {
        const p = this.#pending.get(m.id)!;
        this.#pending.delete(m.id);
        if (m.error !== undefined) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      } else if (m.method !== undefined) {
        const n = { method: m.method, params: m.params };
        checkNote(n);
        this.notes.push(n);
      }
    });
  }

  static async open(): Promise<GwClient> {
    const ws = new WebSocket(info.url);
    await new Promise<void>((r, j) => {
      ws.addEventListener('open', () => r());
      ws.addEventListener('error', () => j(new Error('ws error')));
    });
    const c = new GwClient(ws);
    clients.push(c);
    return c;
  }

  #raw(method: string, params?: unknown): Promise<unknown> {
    const id = this.#id++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  /** 调用并校验参数与结果。 */
  async call<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    const schema = methodSchemas[method];
    assert.ok(schema !== undefined, `method ${method} has no schema`);
    if (params !== undefined) assertSchema(schema.params, params, `params of ${method}`);
    const result = await this.#raw(method, params);
    assertSchema(schema.result, result, `result of ${method}`);
    covered.set(method, 'ok');
    return result as T;
  }

  /** 期望报错（错误路径）；参数仍按 schema 校验。 */
  async callError(method: string, params: unknown, re: RegExp): Promise<void> {
    const schema = methodSchemas[method];
    assert.ok(schema !== undefined, `method ${method} has no schema`);
    assertSchema(schema.params, params, `params of ${method}`);
    await assert.rejects(this.#raw(method, params), re);
    if (!covered.has(method)) covered.set(method, 'error');
  }

  async waitNote(pred: (n: Note & { params: Record<string, unknown> }) => boolean, timeoutMs = 20_000): Promise<Note & { params: Record<string, unknown> }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.notes.find((n) => pred(n as Note & { params: Record<string, unknown> }));
      if (hit !== undefined) return hit as Note & { params: Record<string, unknown> };
      if (Date.now() > deadline) throw new Error(`timeout; got ${this.notes.map((n) => n.method).join(',')}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  close(): void {
    this.ws.close();
  }
}

async function uiClient(name: string): Promise<GwClient> {
  const c = await GwClient.open();
  await c.call('auth.hello', { token: info.token, client: 'local-ui', name });
  return c;
}

const node = (script: string): string[] => [process.execPath, '-e', script];

type Ev = { type: string; subject: { job?: string }; payload: Record<string, unknown> };
const isEvent = (n: Note, type: string, job?: string): boolean => {
  if (n.method !== 'event') return false;
  const e = (n.params as { event: Ev }).event;
  return e.type === type && (job === undefined || e.subject.job === job);
};

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  relay = await new FakeRelay().start();
  home = mkdtempSync(join(tmpdir(), 'ao-gw-contract-'));
  cwd = mkdtempSync(join(tmpdir(), 'ao-gw-contract-cwd-'));
  writeFileSync(join(cwd, 'notes.txt'), 'hello contract\n');
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({
      origin: 'local',
      roles: ['hub', 'exec'],
      exec: { tickMs: 100, settleMs: 100 },
      // 闲置 3 秒即视为离开：用来触发 session.presence 通知
      hub: { channels: { console: false }, idleAwayMinutes: 0.05 },
      gateway: { enabled: true },
      relay: { url: relay.url },
    }),
  );
  daemon = await startDaemon(home, () => {});
  info = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile;
});

after(async () => {
  for (const c of clients) c.close();
  await daemon.shutdown('test');
  await relay.close();
  const total = Object.keys(METHODS).length;
  const ok = [...covered.values()].filter((v) => v === 'ok').length;
  const errOnly = [...covered].filter(([, v]) => v === 'error').map(([k]) => k);
  const missing = Object.keys(METHODS).filter((k) => !covered.has(k));
  console.log(`[contract] methods: ${ok}/${total} validated on the success path; error path only: ${errOnly.join(', ') || '-'}; not exercised: ${missing.join(', ') || '-'}`);
  console.log(`[contract] notifications validated: ${[...notesSeen].map(([k, v]) => `${k}×${v}`).join(', ')}`);
});

// ---------------------------------------------------------------------------

test('the gateway handler map and the protocol schemas name exactly the same methods; schemaHash matches the exported JSON', async () => {
  const ui = await uiClient('contract-describe');
  const d = await ui.call<{ api: number; methods: string[]; schemaHash: string }>('api.describe');
  const exposed = new Set(d.methods);
  const schemas = new Set(Object.keys(METHODS));
  const withoutSchema = [...exposed].filter((x) => !schemas.has(x));
  const withoutHandler = [...schemas].filter((x) => !exposed.has(x));
  assert.deepEqual(withoutSchema, [], `handlers without a schema in the protocol (vendor/always-on/protocol, edit in the always-on SDK): ${withoutSchema.join(', ')}`);
  assert.deepEqual(withoutHandler, [], `schemas for methods the gateway does not expose: ${withoutHandler.join(', ')}`);
  const doc = protocolDocument();
  assert.equal(d.schemaHash, doc.schemaHash);
  const exported = JSON.parse(readFileSync(join(root, 'dist/protocol/gateway.v1.schema.json'), 'utf8')) as { api: number; schemaHash: string; methods: Record<string, unknown>; notifications: Record<string, unknown> };
  assert.equal(exported.schemaHash, doc.schemaHash, 'dist/protocol/gateway.v1.schema.json is stale');
  assert.equal(exported.api, 1);
  assert.deepEqual(Object.keys(exported.methods).sort(), [...schemas].sort());
  assert.deepEqual(Object.keys(exported.notifications).sort(), Object.keys(NOTIFICATIONS).sort());
  await ui.callError('auth.hello', { token: info.token }, /already authenticated/);
});

test('hub, daemon, peers and channel info', async () => {
  const ui = await uiClient('contract-info');
  await ui.call('hub.info');
  await ui.call('daemon.info');
  await ui.call('peers.list');
  const ch = await ui.call<{ channels: string[] }>('channels.test', { text: 'contract channel test' });
  assert.ok(ch.channels.includes('desktop'));
  // 渠道测试经发件箱 → 桌面通知
  await ui.waitNote((n) => n.method === 'notification' && String(n.params['title']).includes('contract channel test'));
  // 扩展（V4）：默认关闭；关闭时 research.* 与 peers.add 返回“未启用”，打开后立即可用（后面的矩阵、自主模式测试依赖它）
  const exts = await ui.call<{ id: string; enabled: boolean }[]>('extensions.list', {});
  assert.deepEqual(exts.map((e) => [e.id, e.enabled]), [['remote-compute', false]]);
  await ui.callError('research.matrix.list', {}, /扩展“远程计算”未启用/);
  await ui.callError('peers.add', { name: 'gpu', ssh: 'gpu-box' }, /扩展“远程计算”未启用/);
  await ui.callError('extensions.set', { id: 'nope', enabled: true }, /unknown extension/);
  const on = await ui.call<{ enabled: boolean }>('extensions.set', { id: 'remote-compute', enabled: true });
  assert.equal(on.enabled, true);
  assert.deepEqual((JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { extensions: unknown }).extensions, { 'remote-compute': { enabled: true } });
  // 成功路径需要 ssh 部署远端 exec
  await ui.callError('peers.add', { name: 'bad name!', ssh: 'x' }, /peer name/);
  // 网络代理：读取、设置为直连、测试（直连到本机）、清除
  await ui.call('setup.proxy.get', {});
  await ui.call('setup.proxy.set', { proxy: 'direct' });
  await ui.call('setup.proxy.test', { target: 'http://127.0.0.1:9/' });
  await ui.callError('setup.proxy.set', { proxy: 'ftp://nope:1' }, /unsupported proxy scheme/);
  await ui.call('setup.proxy.set', { proxy: null });
});

let main: GwClient;
let taskId: string;

test('sessions and tasks: hello, presence, takeover (task.observer), duplicate session (session.warning), idle (session.presence)', async () => {
  main = await uiClient('contract-main');
  await main.call('session.hello', { sessionId: 'ui:main', kind: 'ui', presence: 'away', cwd, name: '契约测试' });
  await main.call('session.update', { name: '契约测试客户端' });
  await main.call('session.presence', { presence: 'away' });
  await main.call('sessions.list', { days: 1 });
  await main.call('digest.get', { sinceSeq: 0 });
  const claimed = await main.call<{ events: { id: string }[] }>('events.claim', { limit: 10 });
  await main.call('events.ack', { ids: claimed.events.map((e) => e.id) });
  await main.call('tasks.current');
  const t = await main.call<{ id: string }>('tasks.create', { title: '契约任务', project: cwd });
  taskId = t.id;
  await main.call('tasks.current');
  await main.call('tasks.list', {});
  await main.call('tasks.list', { scope: 'project', status: 'active' });

  // 另一个客户端接管任务：原主驾驶收到 task.observer；随后接回
  const second = await uiClient('contract-second');
  await second.call('session.hello', { sessionId: 'ui:second', kind: 'ui', presence: 'present', cwd });
  await second.callError('tasks.use', { task: taskId }, /driven by another online session/);
  await second.call('tasks.use', { task: taskId, takeover: true });
  await main.waitNote((n) => n.method === 'task.observer' && n.params['task'] === taskId);
  await main.call('tasks.use', { task: taskId, takeover: true });
  await second.waitNote((n) => n.method === 'task.observer');
  await second.call('tasks.leave');
  // second 在场但不再输入：闲置后被置为离开
  await second.waitNote((n) => n.method === 'session.presence' && n.params['presence'] === 'away', 10_000);
  // 同一会话在另一个连接打开：原连接收到 session.warning
  const dup = await uiClient('contract-dup');
  const hello = await dup.call<{ warnings: string[] }>('session.hello', { sessionId: 'ui:second', kind: 'ui', presence: 'away' });
  assert.equal(hello.warnings.length, 1);
  await second.waitNote((n) => n.method === 'session.warning');
  dup.close();
  second.close();
  // 会话绑定任务（恢复的绑定也走 TaskBinding）
  const other = await uiClient('contract-close');
  await other.call('session.hello', { sessionId: 'ui:closer', kind: 'ui', presence: 'away' });
  // 图形客户端不给 project：在工作区所在的机器上建 <home>/ao-desk/<标题>（测试里 home 指向临时目录）
  const fakeHome = mkdtempSync(join(tmpdir(), 'ao-contract-home-'));
  const restoreHome = fakeHomeDir(fakeHome);
  let scratch: { id: string; project?: string };
  try {
    scratch = await other.call<{ id: string; project?: string }>('tasks.create', { title: '临时任务' });
  } finally {
    restoreHome();
  }
  assert.ok(existsSync(join(fakeHome, 'ao-desk', '临时任务')), 'default folder created on the exec');
  await other.call('tasks.close', { task: scratch.id });
  await other.call('tasks.list', { status: 'closed' });
  // 工作区文件：拖放添加与列出
  const filesDir = mkdtempSync(join(tmpdir(), 'ao-contract-files-'));
  const ft = await other.call<{ id: string }>('tasks.create', { title: '文件', project: filesDir });
  await other.call('files.upload', { task: ft.id, dir: '资料', name: 'a.txt', data: Buffer.from('x').toString('base64') });
  await other.call('files.list', { task: ft.id, dir: '资料' });
  // 消息附件：静默上传、读回、随消息发出（不带文字），agent.history 带回附件
  const up = await other.call<{ path: string; size: number }>('files.upload', { task: ft.id, dir: '资料', name: 'b.yaml', data: Buffer.from('k: 1\n').toString('base64'), silent: true });
  await other.call('files.read', { task: ft.id, path: up.path });
  const sent = await other.call<{ message: { attachments?: { path: string }[] } }>('agent.post', { task: ft.id, attachments: [{ path: up.path, name: 'b.yaml', size: up.size }] });
  assert.equal(sent.message.attachments?.[0]?.path, '资料/b.yaml');
  const fh = await other.call<{ messages: { attachments?: unknown[] }[] }>('agent.history', { task: ft.id });
  assert.ok(fh.messages.some((m) => m.attachments !== undefined));
  other.close();
});

let passed: string;
let failed: string;

test('jobs: submit passing and failing local jobs; events, changed, events.available, logs.follow, desktop notification', async () => {
  const sub = await main.call<{ subscription: string }>('events.subscribe', { scope: 'all' });
  const tsub = await main.call<{ subscription: string }>('events.subscribe', { scope: { task: taskId }, sinceSeq: 0 });
  const r = await main.call<{ job: { id: string } }>('run.submit', {
    name: 'contract-pass',
    category: 'analysis',
    spec: { command: node('let i = 0; const t = setInterval(() => { console.log("line " + i); if (++i === 5) clearInterval(t); }, 120);'), cwd, launcher: 'local' },
  });
  passed = r.job.id;
  const follow = await main.call<{ stream: string }>('logs.follow', { job: passed, source: 'stdout', fromOffset: 0 });
  await main.waitNote((n) => n.method === 'logs.chunk' && n.params['stream'] === follow.stream);
  await main.waitNote((n) => isEvent(n, 'research.job.terminal', passed));
  await main.call('logs.unfollow', { stream: follow.stream });
  assert.ok(main.notes.some((n) => n.method === 'changed' && (n.params as { kind: string; id: string }).kind === 'job'));
  // 任务名下的事件进任务队列，主驾驶连接收到 events.available
  await main.waitNote((n) => n.method === 'events.available');

  const f = await main.call<{ job: { id: string } }>('run.submit', { name: 'contract-fail', category: 'analysis', spec: { command: node('process.exit(3)'), cwd, launcher: 'local' } });
  failed = f.job.id;
  const term = await main.waitNote((n) => isEvent(n, 'research.job.terminal', failed));
  assert.equal((term.params['event'] as Ev).payload['state'], 'failed');
  // 没有图形客户端在前台：失败变成桌面通知
  await main.waitNote((n) => n.method === 'notification' && String(n.params['title']).includes('contract-fail'));

  await main.call('jobs.list', {});
  await main.call('jobs.list', { scope: 'task', limit: 10 });
  await main.call('jobs.list', { active: true, exec: 'local' });
  await main.call('jobs.get', { id: passed });
  await main.call('jobs.get', { id: failed });
  const log = await main.call<{ text: string }>('logs.read', { id: passed });
  assert.match(log.text, /line 4/);
  await main.call('events.unsubscribe', { subscription: tsub.subscription });
  await main.call('events.unsubscribe', { subscription: sub.subscription });
  // 已结束的作业可以 forget
  await main.call('job.forget', { id: failed });
  await main.call('digest.get', {});
});

test('job.stop on a running local job and on a watch; run.attach', async () => {
  const long = await main.call<{ job: { id: string } }>('run.submit', { name: 'contract-long', category: 'analysis', spec: { command: node('setTimeout(() => {}, 60000)'), cwd, launcher: 'local' } });
  // 等它真正运行起来再停
  const deadline = Date.now() + 20_000;
  for (;;) {
    const d = await main.call<{ job: { state: string } }>('jobs.get', { id: long.job.id });
    if (d.job.state === 'running') break;
    if (Date.now() > deadline) throw new Error('job did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  await main.call('job.stop', { id: long.job.id });
  const a = await main.call<{ job: { id: string } }>('run.attach', { name: 'contract-watch', category: 'analysis', watch: { files: [join(cwd, 'notes.txt')] } });
  await main.call('job.stop', { id: a.job.id });
});

test('approvals: a formal submission while away goes straight through; approvals raised by the hub are listed, denied, approved', async () => {
  const direct = await main.call<{ pendingApproval?: string; job?: { id: string } }>('run.submit', { name: 'contract-formal-direct', category: 'formal', spec: { command: node('0'), cwd, launcher: 'local' } });
  assert.equal(direct.pendingApproval, undefined, 'no presence-based approval');
  assert.ok(direct.job !== undefined);
  const raise = (name: string): { pendingApproval: string } => ({
    pendingApproval: daemon.hub!.requestApproval({
      kind: 'ops',
      risk: 'spend',
      title: `提交 ${name}`,
      action: { type: 'submit', exec: 'local', request: { name, category: 'formal', spec: { command: node('0'), cwd, launcher: 'local' }, owner: taskId, user: 'me' } },
      evidence: [],
      requestedBy: 'test',
      owner: taskId,
      user: 'me',
      what: `提交作业 ${name}`,
      why: '测试',
      ifDenied: '不提交',
      askOwner: true,
    }).id,
  });
  const ask = raise('contract-formal-deny');
  const ask2 = raise('contract-formal-ok');
  const pending = await main.call<{ id: string }[]>('approvals.list', { status: 'pending' });
  assert.ok(pending.some((a) => a.id === ask.pendingApproval));
  await main.call('approvals.list', { scope: 'task' });
  const denied = await main.call<{ status: string }>('approvals.answer', { id: ask.pendingApproval, decision: 'denied' });
  assert.equal(denied.status, 'denied');
  const approved = await main.call<{ status: string; result?: unknown }>('approvals.answer', { id: ask2.pendingApproval, decision: 'approved' });
  assert.equal(approved.status, 'approved');
  await main.call('approvals.list', {});
  await main.callError('approvals.answer', { id: 'a_missing', decision: 'approved' }, /unknown approval/);
});

test('timers', async () => {
  const t = await main.call<{ id: string }>('timers.create', { in: '2h', text: '契约提醒' });
  await main.call('timers.create', { cron: '0 9 * * *', text: '每天看一眼' });
  await main.call('timers.list', {});
  await main.call('timers.list', { scope: 'task' });
  await main.call('timers.cancel', { id: t.id });
  await main.callError('timers.create', { text: 'no due' }, /in, at or cron/);
});

let dutyId: string;

test('duties, pipeline and matrices (research pack)', async () => {
  const spec = { command: node('0'), cwd, launcher: 'local' };
  const d = await main.call<{ id: string }>('duties.create', { title: '契约交代单', fields: { goal: 'contract', stages: [{ name: 's1', category: 'analysis', spec, cells: [{ key: 'a' }] }] } });
  dutyId = d.id;
  await main.call('duties.list', {});
  await main.call('duties.list', { status: 'active' });
  await main.call('duties.get', { id: dutyId });
  await main.call('duties.update', { id: dutyId, note: '契约测试备注' });
  await main.call('research.pipeline.start', { brief: dutyId });
  await main.call('research.pipeline.status', { brief: dutyId });

  const m = await main.call<{ id: string }>('research.matrix.create', { name: 'contract-matrix', category: 'analysis', spec, cells: [{ key: 'a' }, { key: 'b', env: { X: '1' } }], concurrency: 1 });
  await main.call('research.matrix.list');
  await main.call('research.matrix.get', { id: m.id });
  await main.call('research.matrix.pause', { id: m.id });
  await main.call('research.matrix.resume', { id: m.id });
});

test('autonomy (research pack)', async () => {
  const profile = { level: 'L1' as const, window: '23:00-08:30', budget: { gpuHours: 1 } };
  const draft = await main.call<{ errors: string[] }>('research.autonomy.draft', { profile });
  assert.deepEqual(draft.errors, []);
  await main.call('research.autonomy.confirm', { profile });
  await main.call('research.autonomy.status');
  await main.call('research.autonomy.off');
  await main.call('research.autonomy.status');
});

test('docs pack: model setup, files, batch create/get/list/resume, review (fake OpenAI-compatible server)', async () => {
  const llm = await new FakeLlm().start();
  try {
    await main.call('docs.models.providers');
    await main.call('docs.models.get');
    await main.call('docs.models.set', { provider: 'custom', model: 'fake-model', baseUrl: llm.url, apiKey: 'sk-contract-0000' });
    await main.call('docs.models.test', {});
    // 用户自定义厂商（D45）：保存（id 由名字生成）、列出、选中时不能删、换回后删除
    const saved = await main.call<{ id: string; custom: boolean; api: string; keyPresent: boolean }>('docs.models.providers.save', { name: 'My Gateway', api: 'responses', baseUrl: `${llm.url}/`, vision: true, models: ['gw-1', 'gw-2'], headers: { 'X-Org': 'o1' }, apiKey: 'sk-gateway-0000' });
    assert.deepEqual([saved.id, saved.custom, saved.api, saved.keyPresent], ['my-gateway', true, 'responses', true]);
    await assert.rejects(main.call('docs.models.providers.save', { id: 'openai', name: 'x', api: 'responses', baseUrl: llm.url, models: ['m'] }), /built-in provider/);
    await main.call('docs.models.set', { provider: 'my-gateway', model: 'gw-2' });
    await assert.rejects(main.call('docs.models.providers.remove', { id: 'my-gateway' }), /selected model's provider/);
    await main.call('docs.models.set', { provider: 'custom', model: 'fake-model' });
    await main.call('docs.models.providers.remove', { id: 'my-gateway' });
    // 只设 / 清 key（不动选中的模型）；按厂商测试的结果记在厂商上
    const k = await main.call<{ keyPresent: boolean; keyHint?: string }>('docs.models.providers.key', { id: 'deepseek', apiKey: 'sk-deepseek-1234' });
    assert.deepEqual([k.keyPresent, k.keyHint], [true, '…1234']);
    assert.equal((await main.call<{ provider: string }>('docs.models.get')).provider, 'custom');
    await main.call('docs.models.test', { provider: 'custom' });
    const listed = await main.call<{ id: string; lastTest?: { ok: boolean } }[]>('docs.models.providers');
    assert.equal(listed.find((x) => x.id === 'custom')?.lastTest?.ok, true);
    const cleared = await main.call<{ keyPresent: boolean }>('docs.models.providers.key', { id: 'deepseek', apiKey: null });
    assert.equal(cleared.keyPresent, false);
    // 批量处理跟随 agent：agent 还沿用批量处理的模型时拒绝；agent 单独选好后可以跟随，跟随时 agent 不能改回沿用
    await main.callError('docs.models.set', { inherit: 'agent' }, /choose the agent model first/);
    await main.call('agent.model.set', { provider: 'custom', model: 'fake-model' });
    const inh = await main.call<{ inherit?: string; provider?: string; configured: boolean }>('docs.models.set', { inherit: 'agent' });
    assert.deepEqual([inh.inherit, inh.provider, inh.configured], ['agent', 'custom', true]);
    await main.callError('agent.model.set', { provider: null }, /follows the agent model/);
    await main.call('docs.models.set', { provider: 'custom', model: 'fake-model' });
    await main.call('agent.model.set', { provider: null });
    const dir = mkdtempSync(join(tmpdir(), 'ao-gw-contract-docs-'));
    writeFileSync(join(dir, '甲.txt'), '甲的作文');
    writeFileSync(join(dir, '乙.docx'), docx(['乙的作文']));
    await main.call('docs.files.list', { dir });
    await main.call('docs.files.read', { path: join(dir, '乙.docx') });
    llm.invalidAlways.add('甲');
    const b = await main.call<{ id: string; jobId: string }>('docs.batch.create', { name: '契约批次', dir, instruction: '打分', schema: ESSAY_SCHEMA, concurrency: 2 });
    const waitJob = async (jobId: string): Promise<void> => {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const d = await main.call<{ job: { id: string; state: string } | null }>('docs.batch.get', { id: b.id });
        if (d.job?.id === jobId && ['completed', 'failed', 'killed', 'lost'].includes(d.job.state)) return;
        if (Date.now() > deadline) throw new Error('batch job did not finish');
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    await waitJob(b.jobId);
    await main.call('docs.batch.list');
    llm.invalidAlways.delete('甲');
    const r = await main.call<{ jobId: string; reset: number[] }>('docs.batch.resume', { id: b.id, onlyFailed: true });
    assert.deepEqual(r.reset, [0]);
    await waitJob(r.jobId);
    await main.call('docs.review.set', { batch: b.id, item: 0, status: 'edited', edits: { score: 39 } });
    const d = await main.call<{ counts: { ok: number }; items: { effective?: Record<string, unknown> }[] }>('docs.batch.get', { id: b.id });
    assert.equal(d.counts.ok, 2);
    assert.equal(d.items[0]?.effective?.['score'], 39);
  } finally {
    await llm.close();
  }
});

test('agent: session side and host side (agent.* host RPC), approval answers reach the host', async () => {
  await main.call('agent.status');
  // 后台 agent 未启用：agent.ask 报错（启用需要模型）
  await main.callError('agent.ask', { question: 'hi' }, /not enabled/);
  const mv = await main.call<{ ok: boolean }>('agent.move', { to: 'nowhere' });
  assert.equal(mv.ok, false);
  // 工作区 agent 的模型（D46）：本人级；没有单独选时沿用 docs 模型
  const am = await main.call<{ inherited: boolean; tools: string }>('agent.model.get');
  assert.equal(am.tools, 'pi');
  const set = await main.call<{ thinking: string; thinkingAuto: boolean; applied: boolean }>('agent.model.set', { thinking: 'high' });
  assert.equal(set.thinking, 'high');
  assert.equal(set.thinkingAuto, false);
  await main.callError('agent.model.set', { provider: 'Bad Name!' }, /provider must be a short name/);
  await main.call('agent.model.set', { thinking: null });

  const host = await uiClient('contract-agent-host');
  await host.call('agent.config');
  await host.call('agent.hello', { host: 'contract-host', protocol: 1, version: 'test' });
  const att = await host.call<{ token: number }>('agent.attach', {});
  const token = att.token;
  await host.call('agent.claim', { token, limit: 5 });
  await host.call('agent.ack', { token, ids: [] });
  await host.call('agent.jobsList', { token, owner: taskId });
  await host.call('agent.jobGet', { token, id: passed });
  await host.call('agent.logsRead', { token, id: passed, maxBytes: 1024 });
  await host.call('agent.fileRead', { token, exec: 'local', project: cwd, path: 'notes.txt' });
  await host.call('agent.ledgerAppend', { token, exec: 'local', project: cwd, text: '契约测试记录', model: 'test-model' });
  await host.call('agent.task', { token, id: taskId });
  await host.call('agent.task', { token, id: 't_missing' });
  await host.call('agent.duty', { token, id: dutyId });
  await host.call('agent.dutyNote', { token, id: dutyId, text: 'agent 备注' });
  // 工作区（W3）
  const info = await host.call<{ task: string; outputDirs: string[] }>('agent.wsInfo', { token, task: taskId });
  assert.equal(info.task, taskId);
  await host.call('agent.wsSay', { token, task: taskId, text: '契约回答' });
  await host.call('agent.wsSay', { token, task: taskId, text: '契约系统行', role: 'system' });
  const lines = await host.call<{ role: string }[]>('agent.wsMessages', { token, task: taskId, after: 0, limit: 5 });
  assert.ok(lines.length >= 2);
  await host.call('agent.wsFiles', { token, task: taskId, op: 'list' });
  await host.call('agent.wsFiles', { token, task: taskId, op: 'read', path: 'notes.txt' });
  await host.callError('agent.wsFiles', { token, task: taskId, op: 'read', path: '/etc/passwd' }, /outside the workspace folder/);
  // pi 工具集（D46）：文件、命令、web 都经 hub 的策略
  const st = await host.call<{ ok: boolean; kind: string }>('agent.wsFs', { token, task: taskId, op: 'stat', path: 'notes.txt' });
  assert.equal(st.kind, 'file');
  const rd = await host.call<{ ok: boolean; data: string }>('agent.wsFs', { token, task: taskId, op: 'read', path: 'notes.txt' });
  assert.ok(Buffer.from(rd.data, 'base64').length > 0);
  const escaped = await host.call<{ ok: boolean; code: string }>('agent.wsFs', { token, task: taskId, op: 'read', path: '/etc/passwd' });
  assert.equal(escaped.code, 'permission_denied');
  await host.call('agent.wsFs', { token, task: taskId, op: 'grep', pattern: '文件', literal: true });
  const started = await host.call<{ status: string; id: string }>('agent.wsShell', { token, task: taskId, op: 'start', command: 'echo contract' });
  assert.equal(started.status, 'started');
  let polled: { done: boolean; text: string; exitCode?: number } = { done: false, text: '' };
  let out = '';
  while (!polled.done) {
    polled = await host.call('agent.wsShell', { token, task: taskId, op: 'poll', id: started.id, waitMs: 500 });
    out += polled.text;
  }
  assert.equal(out.trim(), 'contract');
  assert.equal(polled.exitCode, 0);
  const sleeper = await host.call<{ status: string; id: string }>('agent.wsShell', { token, task: taskId, op: 'start', command: 'sleep 30' });
  await host.call('agent.wsShell', { token, task: taskId, op: 'kill', id: sleeper.id });
  const refused = await host.call<{ ok: boolean; message: string }>('agent.wsWeb', { token, task: taskId, op: 'fetch', url: 'http://127.0.0.1:9/' });
  assert.equal(refused.ok, false);
  assert.match(refused.message, /private|loopback/);
  // 群成员的 share_file：只认成员工作区
  await host.callError('agent.wsShare', { token, task: taskId, path: 'notes.txt' }, /only for member workspaces/);
  // 批次结果（V2）：只能读本工作区的批次
  await host.callError('agent.wsBatch', { token, task: taskId, batch: 'b_missing' }, /unknown batch/);
  const wrote = await host.call<{ status: string }>('agent.wsAct', { token, task: taskId, action: { kind: 'file.write', path: '输出/契约.md', content: '# 契约\n' } });
  assert.equal(wrote.status, 'done');
  await host.callError('agent.wsAct', { token, task: taskId, action: { kind: 'file.write', path: 'notes.txt', content: 'x' } }, /only allowed under/);
  // 产出（V3）：工作区工具创建与更新，客户端 artifacts.list / get 读，变化经 changed { kind: 'artifact' } 推送
  const artSub = await main.call<{ subscription: string }>('events.subscribe', { scope: { task: taskId } });
  const chart = { kind: 'line', title: 'loss', x: { label: 'step', values: [1, 2, 3] }, series: [{ name: 'train', values: [1.2, 0.8, 0.5] }], y: { label: 'loss', min: 0 } };
  const made = await host.call<{ status: string; result: { id: string; version: number; path?: string } }>('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.create', type: 'chart', title: '契约曲线', chart, note: '初版' } });
  assert.equal(made.status, 'done');
  assert.equal(made.result.path, '输出/契约曲线.chart.json');
  await main.waitNote((n) => n.method === 'changed' && n.params['kind'] === 'artifact' && n.params['id'] === made.result.id);
  await host.callError('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.create', type: 'chart', title: '坏图', chart: { ...chart, series: [{ name: 'a', values: [1] }] } } }, /has 1 values but chart\.x\.values has 3/);
  await host.call('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.update', id: made.result.id, chart: { ...chart, series: [{ name: 'train', values: [1.1, 0.7, 0.4] }] }, note: '重算' } });
  const listed = await host.call<{ artifacts: { id: string }[] }>('agent.wsArtifacts', { token, task: taskId });
  assert.equal(listed.artifacts[0]?.id, made.result.id);
  await host.call('agent.wsArtifacts', { token, task: taskId, id: made.result.id, version: 1 });
  const arts = await main.call<{ id: string; version: number; chart?: unknown; versions: unknown[] }[]>('artifacts.list', { task: taskId });
  assert.equal(arts[0]?.version, 2);
  assert.equal(arts[0]?.chart, undefined, 'list carries no payload');
  assert.equal(arts[0]?.versions.length, 2);
  const v1 = await main.call<{ chart: { series: { values: number[] }[] } }>('artifacts.get', { id: made.result.id, version: 1 });
  assert.deepEqual(v1.chart.series[0]?.values, [1.2, 0.8, 0.5]);
  await main.call('artifacts.get', { id: made.result.id });
  // 实时片段：agent.wsStream 原样经 agent.stream 推给订阅了该任务的连接；回答带思考文字存下
  await host.call('agent.wsStream', { token, task: taskId, turn: 'c1', parts: [{ i: 0, kind: 'thinking', delta: '先想一想' }, { i: 1, kind: 'tool', title: 'read · notes.txt' }] });
  const streamed = await main.waitNote((n) => n.method === 'agent.stream' && n.params['turn'] === 'c1');
  assert.deepEqual((streamed.params['parts'] as unknown[])[0], { i: 0, kind: 'thinking', delta: '先想一想' });
  await host.call('agent.wsStream', { token, task: taskId, turn: 'c1', parts: [{ i: 2, kind: 'text', delta: '答' }], done: true });
  await main.waitNote((n) => n.method === 'agent.stream' && n.params['done'] === true);
  await host.call('agent.wsSay', { token, task: taskId, text: '带思考的回答', thinking: { text: '先想一想', ms: 1200 } });
  const said = await main.waitNote((n) => n.method === 'agent.message' && (n.params['message'] as { text?: string }).text === '带思考的回答');
  assert.deepEqual((said.params['message'] as { thinking?: unknown }).thinking, { text: '先想一想', ms: 1200 });
  const hist = await main.call<{ messages: { text: string; thinking?: { text: string } }[] }>('agent.history', { task: taskId, limit: 5 });
  assert.equal(hist.messages.find((m) => m.text === '带思考的回答')?.thinking?.text, '先想一想');
  await main.callError('artifacts.get', { id: 'art_missing' }, /unknown artifact/);
  // file 类产出（D43）：生成的 Excel 与文件夹里已有的文件；list 不带 data，get 带
  const xlsx = await host.call<{ status: string; result: { id: string; path?: string; file?: { name: string } } }>('agent.wsAct', {
    token,
    task: taskId,
    action: { kind: 'artifact.create', type: 'xlsx', title: '契约成绩表', table: { columns: [{ key: 'n', label: '姓名' }, { key: 's', label: '分数', kind: 'number' }], rows: [{ n: '王', s: 90 }] } },
  });
  assert.equal(xlsx.status, 'done');
  assert.equal(xlsx.result.path, '输出/契约成绩表.xlsx');
  const shown = await host.call<{ status: string; result: { id: string } }>('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.create', type: 'file', path: '输出/契约.md' } });
  assert.equal(shown.status, 'done');
  await host.callError('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.create', type: 'file', path: '../外面.txt' } }, /outside the workspace folder/);
  const withFiles = await main.call<{ id: string; file?: { data?: string } }[]>('artifacts.list', { task: taskId });
  assert.ok(withFiles.every((a) => a.file === undefined || a.file.data === undefined));
  const gotFile = await main.call<{ file: { name: string; mime: string; data: string } }>('artifacts.get', { id: xlsx.result.id });
  assert.equal(gotFile.file.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.ok(gotFile.file.data.length > 100);
  const gotMd = await main.call<{ file: { mime: string; data: string } }>('artifacts.get', { id: shown.result.id });
  assert.equal(Buffer.from(gotMd.file.data, 'base64').toString('utf8'), '# 契约\n');
  await host.call('agent.wsArtifacts', { token, task: taskId, id: xlsx.result.id });
  await main.call('events.unsubscribe', { subscription: artSub.subscription });
  const proposed = await host.call<{ status: string; approval?: string }>('agent.wsAct', { token, task: taskId, action: { kind: 'grant.propose', action: 'docs.redo', maxUses: 2, reason: '格式错误时自动重做' } });
  assert.equal(proposed.status, 'approval');
  await main.call('approvals.answer', { id: proposed.approval, decision: 'denied' });
  await host.call('agent.notify', { token, owner: taskId, severity: 'info', title: 'agent 通知', body: '契约' });
  const req = await host.call<{ id: string }>('agent.requestApproval', { token, owner: taskId, title: 'agent 想做点事', action: { type: 'noop' }, evidence: ['契约'] });
  await main.call('approvals.answer', { id: req.id, decision: 'denied' });
  await host.waitNote((n) => n.method === 'agent.approvalAnswered' && n.params['id'] === req.id);
  // 快照只在迁移时产生
  await host.callError('agent.snapshotRead', { id: 'snap_missing' }, /./);
  await main.call('agent.status');
  host.close();
});

test('devices (relay channel): pair, devices.pairing, confirm, list, revoke', async () => {
  const ui = await uiClient('contract-devices');
  const deadline = Date.now() + 10_000;
  while (daemon.relay?.connected !== true && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await ui.call('setup.devices.list');
  const p = await ui.call<{ uri: string; slot: string }>('setup.devices.pair');
  const none = await ui.call<{ pending: unknown }>('setup.devices.wait', { slot: p.slot, timeoutMs: 0 });
  assert.equal(none.pending, null);
  const invite = parseInvite(p.uri);
  const phone = (await createIdentity()).identity;
  const conn = RelayConnection.connect(invite.relay, 'device', phone);
  await conn.ready;
  conn.send({ t: 'pair.join', slot: invite.slot, body: await sealJoin(invite.secret, invite.slot, { deviceId: phone.id, signPub: phone.signPub, dhPub: phone.dhPub, name: '契约手机', platform: 'ios' }) });
  await ui.waitNote((n) => n.method === 'devices.pairing' && n.params['slot'] === p.slot);
  await ui.call('setup.devices.wait', { slot: p.slot, timeoutMs: 1_000 });
  await ui.call('setup.devices.confirm', { slot: p.slot, accept: true });
  await ui.call('setup.devices.update', { id: phone.id, role: 'owner' });
  await ui.callError('setup.devices.update', { id: 'missing', role: 'member' }, /unknown device/);
  await ui.call('setup.devices.list');
  // 电脑执行节点的配对码（T3）：参数与结果走同一个方法的 schema
  const ep = await ui.call<{ uri: string; kind: string; name?: string }>('setup.devices.pair', { kind: 'exec', name: 'contract-pc' });
  assert.equal(ep.kind, 'exec');
  assert.match(ep.uri, /&x=exec$/);
  await ui.call('setup.devices.revoke', { id: phone.id });
  await ui.callError('setup.devices.revoke', { id: 'missing' }, /unknown device/);
  conn.close();
});

test('logs.error: a follower whose reads start failing reports logs.error (LogFollower with an injected reader)', async () => {
  // 网关上难以让 exec 的日志读取出错（文件消失时返回空文本），这里直接驱动 LogFollower 的真实代码路径
  let calls = 0;
  const follower = new LogFollower(
    async () => {
      calls += 1;
      if (calls > 1) throw new Error('log source vanished');
      return { text: 'first\n', nextOffset: 6, size: 6, eof: true, source: 'stdout' };
    },
    { intervalMs: 20 },
  );
  const notes: Note[] = [];
  const fakePeer = { notify: (method: string, params?: unknown) => notes.push({ method, params }), once: () => fakePeer, isClosed: false } as unknown as RpcPeer;
  const r = await follower.follow(fakePeer, { job: 'j_x' });
  assertSchema(methodSchemas['logs.follow']!.result, r, 'result of logs.follow');
  const deadline = Date.now() + 5_000;
  while (!notes.some((n) => n.method === 'logs.error') && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
  follower.close();
  for (const n of notes) checkNote(n);
  assert.ok(notes.some((n) => n.method === 'logs.chunk'));
  assert.ok(notes.some((n) => n.method === 'logs.error'));
});

test('workspace (W2): grants, tasks.watch, tasks.away, task conversation with agent.message pushes', async () => {
  await main.call('grants.actions');
  const g = await main.call<{ id: string; status: string }>('grants.create', { task: taskId, action: 'retry.infra', maxUses: 2, expiresIn: '2h', note: '契约授权', condition: { failure: 'infra' } });
  assert.equal(g.status, 'active');
  await main.call('grants.list', {});
  await main.call('grants.list', { task: taskId });
  await main.call('grants.update', { id: g.id, maxUses: 1 });
  await main.callError('grants.create', { task: taskId, action: 'no.such.action' }, /action must be one of/);
  const watch = await main.call<{ kind: string }[]>('tasks.watch', { task: taskId });
  assert.ok(Array.isArray(watch));
  await main.call('tasks.away', { task: taskId, since: 0 });
  await main.call('tasks.away', { task: taskId });
  const sub = await main.call<{ subscription: string }>('events.subscribe', { scope: { task: taskId } });
  const posted = await main.call<{ agent: boolean }>('agent.post', { task: taskId, text: '契约留言' });
  assert.equal(posted.agent, false);
  await main.waitNote((n) => n.method === 'agent.message' && n.params['task'] === taskId);
  const h = await main.call<{ messages: unknown[] }>('agent.history', { task: taskId, limit: 10 });
  assert.ok(h.messages.length >= 2);
  await main.call('grants.revoke', { id: g.id });
  await main.call('events.unsubscribe', { subscription: sub.subscription });
});

test('plugins (D44): list, install, get, enable, agent.wsInfo / wsSkill / wsAct plugin.tool, disable, remove', async () => {
  const fixture = join(root, 'tests', 'fixtures', 'plugins', 'hello-calc');
  await main.call('plugins.list');
  // 平台能力（core-docs）默认不列出，includeHidden 时带 platform: true
  const hidden = await main.call<{ id: string; platform?: boolean }[]>('plugins.list', { includeHidden: true });
  assert.ok(hidden.some((p) => p.id === 'core-docs' && p.platform === true));
  assert.ok(!(await main.call<{ id: string }[]>('plugins.list')).some((p) => p.id === 'core-docs'));
  const sub = await main.call<{ subscription: string }>('events.subscribe', { scope: { task: taskId } });
  const v = await main.call<{ id: string; builtin: boolean }>('plugins.install', { source: fixture });
  assert.equal(v.builtin, false);
  await main.waitNote((n) => n.method === 'changed' && n.params['kind'] === 'plugin' && n.params['id'] === 'hello-calc');
  await main.call('plugins.get', { id: 'hello-calc' });
  await main.callError('plugins.get', { id: 'nope' }, /没有插件 nope/);
  const en = await main.call<{ settings: Record<string, unknown> }>('plugins.enable', { task: taskId, id: 'hello-calc', settings: { digits: 1 } });
  assert.equal(en.settings['digits'], 1);
  const host = await uiClient('contract-plugin-host');
  await host.call('agent.hello', { host: 'contract-plugin-host', protocol: 1, version: 'test' });
  const { token } = await host.call<{ token: number }>('agent.attach', {});
  const info = await host.call<{ plugins?: { id: string; tools: { name: string }[] }[]; pluginPrompt?: string }>('agent.wsInfo', { token, task: taskId });
  assert.equal(info.plugins?.find((p) => p.id === 'hello-calc')?.tools[0]?.name, 'hello_calc__compound');
  // core-docs 是基础能力：每个工作区默认启用（D45）
  assert.ok(info.plugins?.some((p) => p.id === 'core-docs'), 'core-docs is enabled by default');
  assert.match(info.pluginPrompt ?? '', /HELLO-CALC-ALWAYS-MARKER/);
  const skill = await host.call<{ text: string }>('agent.wsSkill', { token, task: taskId, plugin: 'hello-calc', file: 'skills/进阶.md' });
  assert.match(skill.text, /HELLO-CALC-ON-DEMAND-MARKER/);
  const ran = await host.call<{ status: string; result: { output: { sum: number } } }>('agent.wsAct', { token, task: taskId, action: { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'stats', input: { values: [1, 2] } } });
  assert.equal(ran.status, 'done');
  assert.equal(ran.result.output.sum, 3);
  host.close();
  const off = await main.call<{ wasEnabled: boolean }>('plugins.disable', { task: taskId, id: 'hello-calc' });
  assert.equal(off.wasEnabled, true);
  await main.call('plugins.remove', { id: 'hello-calc' });
  await main.call('events.unsubscribe', { subscription: sub.subscription });
});

test('P3 (D47): artifacts.deliver through gates, rules.* (proposal answered, update, create, remove), triggers.* with changed { kind: rule | trigger }', async () => {
  const fixture = join(root, 'tests', 'fixtures', 'plugins', 'gate-demo');
  const sub = await main.call<{ subscription: string }>('events.subscribe', { scope: { task: taskId } });
  await main.call('plugins.install', { source: fixture });
  await main.call('plugins.enable', { task: taskId, id: 'gate-demo' });
  const host = await uiClient('contract-p3-host');
  await host.call('agent.hello', { host: 'contract-p3-host', protocol: 1, version: 'test' });
  const { token } = await host.call<{ token: number }>('agent.attach', {});
  const table = { columns: [{ key: 'item', label: '项目' }], rows: [{ item: '送出' }] };
  const made = await host.call<{ status: string; result: { id: string } }>('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.create', type: 'table', title: '契约估算', table } });
  const refused = await host.call<{ status: string; approval?: string }>('agent.wsAct', { token, task: taskId, action: { kind: 'artifact.deliver', id: made.result.id } });
  assert.equal(refused.status, 'failed');
  const d = await main.call<{ delivered: boolean; gates: unknown[] }>('artifacts.deliver', { id: made.result.id });
  assert.equal(d.delivered, false);
  const o = await main.call<{ delivered: boolean; overridden?: boolean }>('artifacts.deliver', { id: made.result.id, override: true });
  assert.equal(o.overridden, true);
  const got = await main.call<{ status: string; gates?: unknown[] }>('artifacts.get', { id: made.result.id });
  assert.equal(got.status, 'delivered');
  await main.call('artifacts.list', { task: taskId });
  // 规则
  const proposed = await host.call<{ status: string; result: { id: string } }>('agent.wsAct', { token, task: taskId, action: { kind: 'rule.propose', text: '金额保留两位小数', reason: '用户纠正', scope: '表格' } });
  assert.equal(proposed.status, 'done');
  await main.call('rules.list', { task: taskId });
  const accepted = await main.call<{ status: string }>('rules.answer', { id: proposed.result.id, accept: true });
  assert.equal(accepted.status, 'active');
  await main.waitNote((n) => n.method === 'changed' && n.params['kind'] === 'rule' && n.params['id'] === proposed.result.id);
  const info = await host.call<{ rulesPrompt?: string }>('agent.wsInfo', { token, task: taskId });
  assert.match(info.rulesPrompt ?? '', /金额保留两位小数/);
  await host.call('agent.wsAct', { token, task: taskId, action: { kind: 'rule.list' } });
  await main.call('rules.update', { id: proposed.result.id, status: 'disabled' });
  const manual = await main.call<{ id: string }>('rules.create', { text: '报告用宋体', task: null });
  await main.call('rules.list', {});
  await main.call('rules.remove', { id: manual.id });
  await main.callError('rules.answer', { id: manual.id, accept: true }, /unknown rule/);
  // 触发器
  const trg = await main.call<{ id: string; kind: string }>('triggers.create', { task: taskId, title: '契约触发', watch: { glob: '输入/*.txt' }, say: '处理新文件' });
  assert.equal(trg.kind, 'glob');
  await main.waitNote((n) => n.method === 'changed' && n.params['kind'] === 'trigger' && n.params['id'] === trg.id);
  const all = await main.call<{ id: string; plugin?: string }[]>('triggers.list', { task: taskId });
  assert.ok(all.some((t) => t.plugin === 'gate-demo'), 'plugin-declared triggers are listed');
  await main.call('triggers.list', {});
  await main.call('triggers.pause', { id: trg.id });
  await main.call('triggers.resume', { id: trg.id });
  await host.call('agent.wsAct', { token, task: taskId, action: { kind: 'trigger.list' } });
  await main.call('triggers.remove', { id: trg.id });
  await main.callError('triggers.create', { task: taskId, title: 'x', watch: { url: 'ftp://x' }, say: 'y' }, /http\(s\)/);
  host.close();
  await main.call('plugins.disable', { task: taskId, id: 'gate-demo' });
  await main.call('plugins.remove', { id: 'gate-demo' });
  await main.call('events.unsubscribe', { subscription: sub.subscription });
});

test('P4 (D48): datasets.* (plugin-declared with seed, list / get / create / import / export / remove) and ws dataset actions, changed { kind: dataset }', async () => {
  const fixture = join(root, 'tests', 'fixtures', 'plugins', 'dataset-demo');
  const sub = await main.call<{ subscription: string }>('events.subscribe', { scope: 'all' });
  await main.call('plugins.install', { source: fixture });
  const all = await main.call<{ id: string; rows: number; plugin?: string }[]>('datasets.list', {});
  const fa = all.find((d) => d.id === 'final-accounts');
  assert.equal(fa?.rows, 6, 'seed rows imported on install');
  assert.equal(fa?.plugin, 'dataset-demo');
  const page = await main.call<{ rows: { project: string }[]; total: number }>('datasets.get', { id: 'final-accounts', where: { province: '江苏' }, orderBy: '-unit_cost', limit: 2 });
  assert.equal(page.total, 3);
  assert.deepEqual(page.rows.map((r) => r.project), ['己风电,二期', '甲风电']);
  await main.call('datasets.create', { id: 'contract-prices', title: '契约价格', schema: { columns: [{ key: 'item', label: '设备', type: 'text' }, { key: 'price', label: '价格', type: 'number', unit: '元/W' }], key: ['item'] } });
  await main.waitNote((n) => n.method === 'changed' && n.params['kind'] === 'dataset' && n.params['id'] === 'contract-prices');
  const imp = await main.call<{ inserted: number; updated: number; rows: number }>('datasets.import', { id: 'contract-prices', csv: '设备,价格\n组件,0.9\n逆变器,0.12\n', mode: 'append' });
  assert.deepEqual([imp.inserted, imp.rows], [2, 2]);
  const exp = await main.call<{ csv: string; rows: number }>('datasets.export', { id: 'contract-prices' });
  assert.match(exp.csv, /^设备,价格\r\n组件,0.9\r\n/);
  await main.callError('datasets.import', { id: 'contract-prices', csv: '设备,价格\n组件,很贵\n' }, /不是合法的数字/);
  await main.callError('datasets.remove', { id: 'final-accounts' }, /declared by plugin dataset-demo/);
  // agent 的数据集动作（只读直接做）
  const host = await uiClient('contract-p4-host');
  await host.call('agent.hello', { host: 'contract-p4-host', protocol: 1, version: 'test' });
  const { token } = await host.call<{ token: number }>('agent.attach', {});
  const st = await host.call<{ status: string; result: { median: number } }>('agent.wsAct', { token, task: taskId, action: { kind: 'dataset', op: 'stats', id: 'final-accounts', column: 'unit_cost', where: { year: { op: '>=', value: 2022 } } } });
  assert.equal(st.status, 'done');
  assert.equal(st.result.median, 5100);
  const w = await host.call<{ status: string }>('agent.wsAct', { token, task: taskId, action: { kind: 'dataset', op: 'upsert', id: 'price-cache', rows: [{ item: '组件', price: 0.88 }] } });
  assert.equal(w.status, 'done', 'agentWritable plugin datasets are written directly');
  host.close();
  await main.call('datasets.remove', { id: 'contract-prices' });
  await main.call('plugins.remove', { id: 'dataset-demo' });
  await main.call('datasets.remove', { id: 'final-accounts' });
  await main.call('datasets.remove', { id: 'price-cache' });
  await main.call('events.unsubscribe', { subscription: sub.subscription });
});

test('questions: an agent question opened by a session, answered on a channel, delivered back as question.answer', async () => {
  const ui = await uiClient('questions');
  await ui.call('session.hello', { sessionId: 'ui:questions', kind: 'ui', presence: 'away', name: '提问测试' });
  const q = (await ui.call('questions.open', { toolCallId: 'call_x', questions: [{ question: '继续吗？', header: '继续', options: [{ label: '是' }, { label: '否' }] }] })) as { id: string };
  assert.equal(await daemon.hub!.answerQuestion(q.id, { answers: [{ questionIndex: 0, optionIndexes: [0] }] }, 'feishu'), 'question:sent');
  const note = await ui.waitNote((x) => x.method === 'question.answer');
  assert.equal(note.params['toolCallId'], 'call_x');
  assert.deepEqual(await ui.call('questions.result', { toolCallId: 'call_x', requestId: note.params['requestId'], ok: true }), { ok: true });
  assert.deepEqual(await ui.call('questions.closed', { toolCallId: 'call_x' }), { ok: false });
  assert.deepEqual(await ui.call('session.reply', { text: '回复' }), { ok: true });
  assert.deepEqual(await ui.call('session.progress', { text: '运行 ls', messages: ['om_unknown'] }), { ok: false });
  // 子 agent 状态：会话没有任务时不显示
  assert.deepEqual(await ui.call('session.subagent', { id: 'sa_1', state: 'running', description: '测试' }), { ok: false });
  await ui.callError('media.read', { id: 'md_unknown' }, /unknown media/);
  const shared = (await ui.call('session.share', { name: 'a.md', data: Buffer.from('# a').toString('base64') })) as { ok: boolean; place: string };
  assert.equal(shared.ok, true);
  await ui.callError('session.share', { name: '', data: '' }, /name and data are required/);
  // 群成员审计（/ao member log）与成员协作（/ao members）：会话没有绑定任务时报错
  await ui.callError('members.log', {}, /not on a task/);
  await ui.callError('members.list', {}, /not bound to a task/);
  await ui.callError('members.digest', {}, /not bound to a task/);
  await ui.callError('members.review', { name: 'alice' }, /not bound to a task/);
  await ui.callError('members.assign', { name: 'alice', text: '补测试' }, /not bound to a task/);
  await ui.callError('members.done', { no: 1 }, /not bound to a task/);
  ui.close();
});

test('tasks.update: rename and relocate a task; the folder must exist on that machine', async () => {
  const ui = await uiClient('task-set');
  await ui.call('session.hello', { sessionId: 'ui:task-set', kind: 'ui', presence: 'present', name: '改任务' });
  const dirA = mkdtempSync(join(tmpdir(), 'ao-task-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'ao-task-b-'));
  const t = (await ui.call('tasks.create', { title: '旧名字', project: dirA })) as { id: string };
  const moved = (await ui.call('tasks.update', { title: '新名字', project: dirB, exec: 'local' })) as { id: string; title: string; project: string };
  assert.equal(moved.id, t.id);
  assert.equal(moved.title, '新名字');
  assert.equal(moved.project, dirB);
  await ui.callError('tasks.update', { task: t.id, project: join(dirB, 'nope') }, /没有文件夹/);
  await ui.callError('tasks.update', { task: t.id, exec: 'mars' }, /unknown exec/);
  await ui.callError('tasks.update', { task: t.id }, /nothing to change/);
  await ui.call('tasks.close', { task: t.id });
  ui.close();
});

test('settings: notify level, when-present and idle minutes round-trip and persist', async () => {
  const ui = await uiClient('settings');
  const before = (await ui.call('settings.get', {})) as { notifyLevel: string; idleAwayMinutes: number };
  assert.equal(before.notifyLevel, 'important');
  const after = (await ui.call('settings.set', { notifyLevel: 'all', notifyWhenPresent: true, idleAwayMinutes: 45 })) as { notifyLevel: string; notifyWhenPresent: boolean; idleAwayMinutes: number };
  assert.deepEqual(after, { notifyLevel: 'all', notifyWhenPresent: true, idleAwayMinutes: 45 });
  await ui.callError('settings.set', { notifyLevel: 'loud' }, /notifyLevel must be/);
  await ui.call('settings.set', { notifyLevel: 'important', notifyWhenPresent: false, idleAwayMinutes: before.idleAwayMinutes });
  ui.close();
});

test('coverage: every gateway method is exercised, and every pushed notification kind (except agent.available / agent.revoked) was validated', async () => {
  // daemon.shutdown 放在最后：成功路径会关闭 daemon
  const last = await uiClient('contract-shutdown');
  await last.call('daemon.shutdown');
  await new Promise((r) => setTimeout(r, 300));
  const missing = Object.keys(METHODS).filter((k) => !covered.has(k));
  assert.deepEqual(missing, [], `methods not exercised: ${missing.join(', ')}`);
  const expectedNotes = Object.keys(NOTIFICATIONS).filter((k) => k !== 'agent.available' && k !== 'agent.revoked');
  const unseen = expectedNotes.filter((k) => !notesSeen.has(k));
  assert.deepEqual(unseen, [], `notifications never received: ${unseen.join(', ')}`);
});
