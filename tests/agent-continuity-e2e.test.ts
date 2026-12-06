// V2 agent 连续性（ao-desk design/plan-v2.md §4.2 第 1、6 项）端到端：
// - 用户说“把作文批改一下，做成成绩表”就离开 → agent 开始批量处理 → 批次结束时 hub 叫醒它（系统通知）→
//   它用 ws_batch get 读结果、ws_write 写成绩表 → 文件在输出目录，对话里有它最后的回答；
// - 不空转：agent 每次被叫醒都重做，连续自动叫醒到上限后不再叫醒，改为在对话里说明（用户发消息后清零）；
// - agent 发起的审批被拒绝 → 叫醒它；值班对话不为同一件事另开一轮；
// - agent 的模型请求经配置的代理（HTTP CONNECT）发出。
// exec（含 docs 方法与真实的 ao-batch 作业）、hub、agent 宿主都是真实实现；agent 的模型是 faux，批量处理的模型是假的 OpenAI 兼容服务。
// 需要 dist/（ao-exec.mjs、ao-batch.mjs），测试开始时自动构建。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { DocsExec } from '../src/packs/docs/exec.ts';
import { DocsHubPack } from '../src/packs/docs/hub-pack.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { EventTypes } from '../src/kernel/domain/event.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { createAgentHost, type AgentHost } from '../src/agent-host/host.ts';
import type { AgentHubApi } from '../src/agent-host/api.ts';
import { renderBatchResult } from '../src/agent-host/format.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import { FakeLlm } from './fixtures/fake-llm.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const toolUse = { stopReason: 'toolUse' as const };
const cleanups: (() => Promise<void> | void)[] = [];
const CAP = 2;

function fakePeer(state: Record<string, string> = {}): { peer: RpcPeer } {
  const peer = {
    state: new Map<string, unknown>(Object.entries(state)),
    notify: () => undefined,
    once: () => peer,
    on: () => peer,
    isClosed: false,
  } as unknown as RpcPeer;
  return { peer };
}

async function until(cond: () => boolean, what: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

let hub: HubService;
let docs: DocsHubPack;
let host: AgentHost;
let faux: ReturnType<typeof fauxProvider>;
let call: <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown) => Promise<T>;
let pi: ReturnType<typeof fakePeer>;
let project: string;

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  const llm = await new FakeLlm().start();
  cleanups.push(() => llm.close());
  const home = mkdtempSync(join(tmpdir(), 'ao-v2-e2e-'));
  project = mkdtempSync(join(tmpdir(), 'ao-v2-proj-'));
  mkdirSync(join(project, '作文'));
  for (const name of ['学生01', '学生02', '学生03']) writeFileSync(join(project, '作文', `${name}.txt`), `${name}的作文。${'春天来了。'.repeat(5)}`);

  process.env['AO_LLM_API_KEY_CUSTOM'] = 'sk-v2-e2e-1234';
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
  const docsExec = new DocsExec({ home, node: process.execPath, script: join(root, 'dist/runtime/ao-batch.mjs'), env: process.env });
  docs = new DocsHubPack({ home, env: process.env, saveSecret: () => undefined });
  hub = new HubService({
    dbPath: join(home, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...docsExec.handlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
    packs: [new ResearchHubPack(), docs],
    agentEnabled: true,
    agentAutoWakeCap: CAP,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
  });
  await hub.start();
  cleanups.push(async () => {
    await new Promise((r) => setTimeout(r, 100));
    await hub.close();
  });
  docs.setModel({ provider: 'custom', model: 'fake-model', baseUrl: llm.url });

  faux = fauxProvider({ models: [{ id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  host = createAgentHost({ storageDir: join(home, 'agent'), models: { default: { model: 'faux/chat-1' } }, tools: 'classic' }, inProcessAgentHubApi(hub), { models, storage: 'memory', retry: { maxRetries: 0 } });
  await host.start();
  cleanups.push(() => host.close());
  hub.agent = hub.agentDuty.port();

  const handlers = hub.handlers();
  call = async <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
  pi = fakePeer();
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'teacher', presence: 'away', cwd: project });
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function newTask(title: string): Promise<string> {
  return (await call<{ id: string }>(pi, 'tasks.create', { title, project })).id;
}

function history(task: string): { id: number; role: string; text: string; card?: Rec }[] {
  return hub.conversation.history(task, undefined, 200).messages;
}

function lastUserId(task: string): number {
  return history(task).filter((m) => m.role === 'user').at(-1)!.id;
}

function batchOf(task: string): { id: string; jobIds: string[] } {
  const b = docs.batches().find((x) => x.owner === task);
  assert.ok(b !== undefined, 'batch exists');
  return b;
}

function finishedCards(task: string): number {
  return history(task).filter((m) => m.card?.['type'] === 'batch' && m.card['state'] === 'completed').length;
}

async function settle(): Promise<void> {
  await until(() => hub.store.pendingCount('agent') === 0, 'agent queue drained');
  await host.whenSettled();
}

const FIELDS = [
  { name: 'score', type: 'integer', description: '0–40 分' },
  { name: 'level', type: 'string', enum: ['优', '良', '中', '差'] },
  { name: 'comment', type: 'string' },
];

test('作文批改 → 成绩表: the finished batch wakes the agent, it reads the results with ws_batch get and writes the grade table', async () => {
  const task = await newTask('作文批改');
  const ui = fakePeer({ clientClass: 'local-ui' });
  let woken = '';
  let got = '';
  faux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('ws_batch', { op: 'start', name: '作文批改', instruction: '按评分标准打分，满分 40。', fields: FIELDS, dir: '作文', cite: { message: lastUserId(task), quote: '把作文文件夹里的作文批改一下' } }), toolUse),
    fauxAssistantMessage('已开始批改，共 3 份；批完我把成绩表做好。'),
    // 批次结束：被叫醒，先读结果
    (context) => {
      woken = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('ws_batch', { op: 'get', batch: batchOf(task).id }), toolUse);
    },
    // 读到结果：写成绩表
    (context) => {
      got = JSON.stringify(context);
      const rows = ['学生01', '学生02', '学生03'].map((n) => `${n},${/"score\\":(\d+)/.exec(got.slice(got.indexOf(n)))?.[1] ?? '?'}`);
      return fauxAssistantMessage(fauxToolCall('ws_write', { path: '输出/成绩表.csv', content: `姓名,分数\n${rows.join('\n')}\n` }), toolUse);
    },
    fauxAssistantMessage('成绩表做好了：输出/成绩表.csv（3 人）。'),
  ]);
  await call(ui, 'agent.post', { task, text: '把作文文件夹里的作文批改一下，按 40 分制打分，做成成绩表' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.startsWith('已开始批改')), 'first reply');
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.startsWith('成绩表做好了')), 'final reply after the batch finished', 45_000);

  const b = batchOf(task);
  assert.match(woken, /ao-system-notice/, 'woken with a system notice');
  assert.match(woken, /批量处理「作文批改」完成：3\/3 份成功/);
  assert.ok(woken.includes(b.id), 'the notice names the batch');
  assert.match(woken, /把作文文件夹里的作文批改一下/, 'the original request is in the context');
  // V3：叫醒之前，批次结果已经做成表格产出（列来自 schema，第一列为文件），通知里给出它的 ID
  const arts = hub.artifacts.list(task);
  assert.equal(arts.length, 1);
  const art = hub.artifacts.get(arts[0]!.id)!;
  assert.equal(art.type, 'table');
  assert.equal(art.batch, b.id);
  assert.equal(art.title, '作文批改 结果表');
  assert.deepEqual(art.table!.columns.map((c) => [c.key, c.label, c.kind]), [['file', '文件', 'text'], ['score', 'score', 'number'], ['level', 'level', 'text'], ['comment', 'comment', 'text']]);
  assert.deepEqual(art.table!.rows.map((r) => r['file']), ['学生01', '学生02', '学生03']);
  assert.equal(typeof art.table!.rows[0]!['score'], 'number');
  assert.equal(art.path, '输出/作文批改 结果表.csv');
  assert.match(readFileSync(join(project, art.path), 'utf8'), /^\uFEFF文件,score,level,comment\r\n学生01,\d+,/);
  assert.ok(woken.includes(art.id), 'the wake notice names the table artifact');
  assert.match(woken, /不要再做一份同样的表格/);
  const artCard = history(task).find((m) => m.card?.['type'] === 'artifact');
  assert.deepEqual(artCard?.card, { type: 'artifact', artifact: art.id, version: 1, title: '作文批改 结果表', artifactType: 'table' });
  assert.match(got, /学生01/, 'ws_batch get returned per-item outputs');
  assert.match(got, /评语 学生02/);
  const csv = readFileSync(join(project, '输出', '成绩表.csv'), 'utf8');
  assert.match(csv, /^姓名,分数\n学生01,\d+\n学生02,\d+\n学生03,\d+\n$/);
  const h = history(task);
  assert.ok(h.some((m) => m.card?.['type'] === 'file' && String(m.card['path']).endsWith('成绩表.csv')), 'file card');
  assert.equal(h.filter((m) => m.role === 'agent' && m.card === undefined).at(-1)!.text, '成绩表做好了：输出/成绩表.csv（3 人）。', 'the last reply is the agent’s final answer');
  await settle();
  // 同一件事值班对话不另开一轮（批次作业的结束由批次通知代表）
  const status = host.status() as { conversations: Record<string, unknown> };
  assert.equal(status.conversations[task], undefined, 'no duty conversation for the workspace task');
  assert.equal(hub.agentWake.autoWakes(task), 1);
});

test('no wake loop: an agent that redoes on every wake is woken at most CAP times without a user message; a user message resets it', async () => {
  const task = await newTask('循环');
  hub.grants.create({ owner: task, action: 'docs.redo', scope: { task }, maxUses: 20, createdBy: 'test' });
  const redo = (): ReturnType<typeof fauxAssistantMessage> => fauxAssistantMessage(fauxToolCall('ws_batch', { op: 'redo', batch: batchOf(task).id }), toolUse);
  faux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('ws_batch', { op: 'start', name: '循环', instruction: '打分', fields: FIELDS, dir: '作文', cite: { message: lastUserId(task), quote: '批改作文' } }), toolUse),
    fauxAssistantMessage('开始了。'),
    redo,
    fauxAssistantMessage('再做一遍。'),
    redo,
    fauxAssistantMessage('再做一遍。'),
    // 到上限后不应再用到
    redo,
    fauxAssistantMessage('不该出现。'),
  ]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '批改作文' });
  // 首次 + CAP 次重做 = CAP + 1 次结束；最后一次结束不再叫醒
  await until(() => finishedCards(task) === CAP + 1, 'all batch runs finished', 60_000);
  await until(() => history(task).some((m) => m.card?.['type'] === 'agent-paused'), 'cap message');
  await settle();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(faux.getPendingResponseCount(), 2, 'the agent was not woken after the cap');
  assert.equal(batchOf(task).jobIds.length, CAP + 1);
  assert.equal(history(task).filter((m) => m.text === '再做一遍。').length, CAP);
  assert.ok(!history(task).some((m) => m.text === '不该出现。'));
  assert.equal(history(task).filter((m) => m.card?.['type'] === 'agent-paused').length, 1, 'said once');
  const posts = hub.store.eventsSinceTime(0).filter((e) => e.type === EventTypes.agentPost && e.owner === task && typeof e.payload['notice'] === 'string');
  assert.equal(posts.length, CAP);
  assert.equal(hub.agentWake.autoWakes(task), CAP + 1);
  // 每次结束都更新同一个表格产出（新版本），到上限不叫醒时也照样更新
  const arts = hub.artifacts.list(task);
  assert.equal(arts.length, 1);
  assert.equal(arts[0]!.version, CAP + 1);
  assert.equal(arts[0]!.batch, batchOf(task).id);
  // 用户发一条消息：清零
  faux.setResponses([fauxAssistantMessage('好的。')]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '先这样' });
  assert.equal(hub.agentWake.autoWakes(task), 0);
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '好的。'), 'reply');
  await settle();
});

test('an approval the agent raised is answered → the agent is woken and continues (denied: it explains); the duty conversation is not woken', async () => {
  const task = await newTask('审批唤醒');
  let woken = '';
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ws_timer', { op: 'create', text: '明早看看作文', in: '12h' }), toolUse),
    fauxAssistantMessage('设提醒需要你批准。'),
    (context) => {
      woken = JSON.stringify(context);
      return fauxAssistantMessage('明白，不设提醒了；需要时再叫我。');
    },
  ]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '作文的事你看着办' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '设提醒需要你批准。'), 'agent reply');
  const pending = hub.store.pendingApprovalsFor(task);
  assert.equal(pending.length, 1);
  await call(pi, 'approvals.answer', { id: pending[0]!.id, decision: 'denied' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.startsWith('明白，不设提醒了')), 'agent woken by the denial');
  assert.match(woken, /用户拒绝了「设定时：明早看看作文/);
  await settle();
  const status = host.status() as { conversations: Record<string, unknown> };
  assert.equal(status.conversations[task], undefined, 'the approval events did not wake the duty conversation');
});

test('jobs and batches the user started himself do not wake the agent', async () => {
  const task = await newTask('自己开的批次');
  const before = faux.state.callCount;
  // 用户（pi 会话、绑定任务）自己开批次：不是 agent 发起的
  await call(pi, 'tasks.use', { task });
  const b = await call<{ id: string }>(pi, 'docs.batch.create', { name: '自己开的', dir: join(project, '作文'), instruction: '打分', schema: { type: 'object', required: ['score'], properties: { score: { type: 'integer' } } } });
  await until(() => finishedCards(task) === 1, 'batch finished', 45_000);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(hub.agentWake.ownerOf(b.id), undefined);
  assert.equal(hub.store.eventsSinceTime(0).filter((e) => e.type === EventTypes.agentPost && e.owner === task).length, 0);
  assert.equal(faux.state.callCount, before, 'no model call');
  assert.equal(hub.artifacts.list(task).length, 0, 'no automatic artifact for a batch the user started');
  await call(pi, 'tasks.leave', {});
});

test('ws_artifact through the model: a chart is created directly, a bad one is sent back with the reason, list shows it', async () => {
  const task = await newTask('图表');
  let afterBad = '';
  let listed = '';
  const chart = { kind: 'line', title: 'loss', x: { label: 'step', values: [1, 2, 3] }, series: [{ name: 'train', values: [1.0, 0.6, 0.4] }] };
  faux.setResponses([
    () => fauxAssistantMessage(fauxToolCall('ws_artifact', { op: 'create', type: 'chart', title: 'loss 曲线', chart: { ...chart, series: [{ name: 'train', values: [1.0] }] } }), toolUse),
    (context) => {
      afterBad = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('ws_artifact', { op: 'create', type: 'chart', title: 'loss 曲线', chart, note: '初版' }), toolUse);
    },
    () => fauxAssistantMessage(fauxToolCall('ws_artifact', { op: 'list' }), toolUse),
    (context) => {
      listed = JSON.stringify(context);
      return fauxAssistantMessage('曲线做好了，在“产出”里。');
    },
  ]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '画一下 loss 曲线' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.startsWith('曲线做好了')), 'final reply');
  assert.match(afterBad, /has 1 values but chart\.x\.values has 3/);
  const arts = hub.artifacts.list(task);
  assert.equal(arts.length, 1);
  assert.equal(arts[0]!.type, 'chart');
  assert.equal(arts[0]!.path, '输出/loss 曲线.chart.json');
  assert.ok(listed.includes(arts[0]!.id));
  assert.ok(history(task).some((m) => m.card?.['type'] === 'artifact' && m.card['artifact'] === arts[0]!.id));
  assert.equal(hub.store.pendingApprovalsFor(task).length, 0);
  await settle();
});

test('renderBatchResult: counts, fields, one line per item, failures and omitted items', () => {
  const text = renderBatchResult({
    id: 'b_1',
    name: '三班',
    dir: '/x/作文',
    counts: { total: 3, ok: 1, failed: 1, pending: 1 },
    job: { id: 'j1', state: 'completed' },
    fields: ['score', 'comment'],
    items: [
      { index: 0, file: '甲.txt', status: 'ok', output: { score: 30, comment: '好' } },
      { index: 1, file: '乙.txt', status: 'failed', errorKind: 'format', error: 'not json' },
    ],
    omitted: 1,
  });
  assert.match(text, /共 3 份，成功 1，失败 1，未处理 1/);
  assert.match(text, /\[0\] 甲\.txt ok \{"score":30,"comment":"好"\}/);
  assert.match(text, /\[1\] 乙\.txt failed（format）：not json/);
  assert.match(text, /还有 1 份/);
});

// ---------------------------------------------------------------------------------------------
// 代理：agent 的模型请求经配置的代理发出

const servers: Server[] = [];
after(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
}

/** 最小 HTTP CONNECT 代理：记下目标，任何主机名都连到 127.0.0.1（模拟只有代理能解析的外网地址）。 */
async function connectProxy(): Promise<{ port: number; targets: string[] }> {
  const targets: string[] = [];
  const server = createServer((client: Socket) => {
    let head = Buffer.alloc(0);
    const onData = (c: Buffer): void => {
      head = Buffer.concat([head, c]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const m = /^CONNECT (\S+):(\d+) HTTP/.exec(head.subarray(0, end).toString());
      if (m === null) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      targets.push(`${m[1]}:${m[2]}`);
      const upstream = connect(Number(m[2]), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        const rest = head.subarray(end + 4);
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
    client.on('error', () => {});
  });
  return { port: await listen(server), targets };
}

/** OpenAI 兼容的流式（SSE）回答。 */
async function sseModel(): Promise<{ port: number; seen: { host: string; auth: string }[] }> {
  const seen: { host: string; auth: string }[] = [];
  const server = createHttpServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ host: req.headers.host ?? '', auth: String(req.headers.authorization ?? '') });
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const chunk = (delta: Rec, finish: string | null, extra: Rec = {}): string =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm1', choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
      res.write(chunk({ role: 'assistant', content: '经代理' }, null));
      setTimeout(() => {
        res.write(chunk({ content: '回答' }, null));
        res.write(chunk({}, 'stop', { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
        res.end('data: [DONE]\n\n');
      }, 20);
    });
  });
  return { port: await listen(server as unknown as Server), seen };
}

test('agent model calls go through the configured proxy (HTTP CONNECT), streamed', async () => {
  const proxy = await connectProxy();
  const model = await sseModel();
  process.env['AO_V2_PROXY_TEST_KEY'] = 'sk-proxy-test-0000';
  const stub = new Proxy({}, { get: (_t, k) => (k === 'claim' ? async () => ({ batchId: 'b', events: [] }) : k === 'onAvailable' || k === 'onApprovalAnswered' ? () => undefined : async () => undefined) }) as AgentHubApi;
  const h = createAgentHost(
    {
      storageDir: mkdtempSync(join(tmpdir(), 'ao-v2-proxy-')),
      models: { default: { model: 'remote/m1' } },
      providers: [{ id: 'remote', baseUrl: `http://llm.example.test:${model.port}/v1`, keyEnv: 'AO_V2_PROXY_TEST_KEY', models: ['m1'] }],
    },
    stub,
    { storage: 'memory', retry: { maxRetries: 0 }, proxy: () => `http://127.0.0.1:${proxy.port}` },
  );
  await h.start();
  try {
    const answer = await h.ask('t_proxy', '你好');
    assert.equal(answer, '经代理回答');
    assert.deepEqual(proxy.targets, [`llm.example.test:${model.port}`], 'the request went through the proxy');
    assert.equal(model.seen.length, 1);
    assert.equal(model.seen[0]!.host, `llm.example.test:${model.port}`);
    assert.equal(model.seen[0]!.auth, 'Bearer sk-proxy-test-0000');
  } finally {
    await h.close();
  }
  // 'direct'：不走代理（这个主机名解析不了，请求失败，代理没有新连接）
  const h2 = createAgentHost(
    {
      storageDir: mkdtempSync(join(tmpdir(), 'ao-v2-proxy-')),
      models: { default: { model: 'remote/m1' } },
      providers: [{ id: 'remote', baseUrl: `http://llm.example.test:${model.port}/v1`, keyEnv: 'AO_V2_PROXY_TEST_KEY', models: ['m1'] }],
    },
    stub,
    { storage: 'memory', retry: { maxRetries: 0 }, proxy: () => 'direct' },
  );
  await h2.start();
  try {
    const answer = await h2.ask('t_proxy', '你好');
    assert.match(answer, /未回答/);
    assert.equal(proxy.targets.length, 1);
  } finally {
    await h2.close();
  }
});
