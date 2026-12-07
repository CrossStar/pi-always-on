// W3 端到端：用户在工作区对话里说一句话就离开 → hub 把消息交给后台 agent → agent（faux 模型）用工作区工具做事。
// exec（含 docs 方法与真实的 ao-batch 作业）、hub、agent 宿主都是真实实现；agent 的模型是 faux，批量处理的模型是假的 OpenAI 兼容服务。
// 覆盖：“批改这个文件夹”→ ws_batch（引用用户原话）→ 批次卡片、作业在跑、回答进 agent.history 并推 agent.message；
// 用户不在又没有授权 → 发审批卡、不动手（批准后由 hub 执行）；有匹配授权 → 直接做并记一次授权使用；ws_write 只写输出目录。
// 需要 dist/（ao-exec.mjs、ao-batch.mjs），测试开始时自动构建。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { DocsExec } from '../src/packs/docs/exec.ts';
import { DocsHubPack } from '../src/packs/docs/hub-pack.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { EventTypes } from '../src/kernel/domain/event.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { createAgentHost, type AgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import { FakeLlm } from './fixtures/fake-llm.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'sk-w3-e2e-1234';
const toolUse = { stopReason: 'toolUse' as const };
const cleanups: (() => Promise<void> | void)[] = [];

function fakePeer(state: Record<string, string> = {}): { peer: RpcPeer; notes: { method: string; params: Rec }[] } {
  const notes: { method: string; params: Rec }[] = [];
  const peer = {
    state: new Map<string, unknown>(Object.entries(state)),
    notify: (method: string, params?: unknown) => notes.push({ method, params: (params ?? {}) as Rec }),
    once: () => peer,
    on: () => peer,
    isClosed: false,
  } as unknown as RpcPeer;
  return { peer, notes };
}

async function until(cond: () => boolean, what: string, ms = 30_000): Promise<void> {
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
const phone: Rec[] = [];

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  const llm = await new FakeLlm().start();
  cleanups.push(() => llm.close());
  const home = mkdtempSync(join(tmpdir(), 'ao-w3-e2e-'));
  project = mkdtempSync(join(tmpdir(), 'ao-w3-proj-'));
  mkdirSync(join(project, '作文'));
  for (const name of ['学生01', '学生02', '学生03']) writeFileSync(join(project, '作文', `${name}.txt`), `${name}的作文。${'春天来了。'.repeat(5)}`);
  writeFileSync(join(project, 'notes.txt'), '用户自己的文件');

  process.env['AO_LLM_API_KEY_CUSTOM'] = KEY;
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
  hub.signals.on('agent.message', (m: Rec) => phone.push(m));

  faux = fauxProvider({ models: [{ id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  host = createAgentHost({ storageDir: join(home, 'agent'), models: { default: { model: 'faux/chat-1' } }, tools: 'classic' }, inProcessAgentHubApi(hub), { models, storage: 'memory', retry: { maxRetries: 0 } });
  await host.start();
  cleanups.push(() => host.close());
  hub.agent = hub.agentDuty.port();

  const handlers = hub.handlers();
  call = async <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
  // 本人用 pi 建好工作区，然后离开（离开后 agent 做事要靠 cite 或授权）
  pi = fakePeer();
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'teacher', presence: 'away', cwd: project });
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function newTask(title: string): Promise<string> {
  return (await call<{ id: string }>(pi, 'tasks.create', { title, project })).id;
}

function history(task: string): { id: number; role: string; text: string; card?: Rec; thinking?: { text: string; ms?: number } }[] {
  return hub.conversation.history(task, undefined, 200).messages;
}

/** 等 agent 队列清空、所有运行结束（批次结束会叫醒 agent，V2）。 */
async function settle(): Promise<void> {
  await until(() => hub.store.pendingCount('agent') === 0, 'agent queue drained');
  await host.whenSettled();
}

/** 被后台结果叫醒时的回答：按输入里的通知内容回答（几条通知可能合在一次输入里）。 */
function onNotice(reply: (input: string) => string): (context: unknown) => ReturnType<typeof fauxAssistantMessage> {
  return (context) => fauxAssistantMessage(reply(JSON.stringify(context)));
}

function lastUserId(task: string): number {
  return history(task).filter((m) => m.role === 'user').at(-1)!.id;
}

const ESSAY_FIELDS = [
  { name: 'score', type: 'integer', description: '0–40 分' },
  { name: 'level', type: 'string', enum: ['优', '良', '中', '差'] },
  { name: 'comment', type: 'string' },
];

test('“批改这个文件夹” → ws_batch citing the user → batch card, job running, reply in agent.history and pushed as agent.message', async () => {
  const task = await newTask('三班作文');
  const ui = fakePeer({ clientClass: 'local-ui' });
  await call(ui, 'events.subscribe', { scope: { task } });
  let input = '';
  faux.setResponses([
    (context) => {
      input = JSON.stringify(context);
      return fauxAssistantMessage(
        fauxToolCall('ws_batch', { op: 'start', name: '三班作文', instruction: '按评分标准打分，满分 40。', fields: ESSAY_FIELDS, dir: '作文', cite: { message: lastUserId(task), quote: '批改这个文件夹' } }),
        toolUse,
      );
    },
    fauxAssistantMessage('已开始批改「三班作文」，共 3 份；完成后结果会出现在这里。'),
    // 批次结束后被叫醒（V2）
    onNotice((ctx) => (/ao-system-notice[^]*三班作文[^]*3\/3/.test(ctx) ? '「三班作文」批改完成：3/3 份。' : `unexpected: ${ctx.slice(-200)}`)),
  ]);
  const posted = await call<{ agent: boolean; note?: unknown }>(ui, 'agent.post', { task, text: '按我的标准批改这个文件夹里的作文（作文/ 下面）' });
  assert.equal(posted.agent, true);
  assert.equal(posted.note, undefined, 'the host is online');
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.startsWith('已开始批改')), 'agent reply');

  assert.match(input, /批改这个文件夹/, 'the user message is in the agent input');
  assert.match(input, /user=\\"away\\"/, 'the agent is told the user is away');
  const batches = docs.batches().filter((b) => b.owner === task);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]!.total, 3);
  assert.equal(batches[0]!.jobIds.length, 1);
  const job = (await hub.callExec<{ job: { state: string; owner: string } }>('local', 'exec.job', { id: batches[0]!.jobIds[0] })).job;
  assert.equal(job.owner, task);
  const roles = history(task)
    .filter((m) => m.card?.['type'] !== 'presence')
    .map((m) => `${m.role}:${String(m.card?.['type'] ?? '')}`);
  assert.deepEqual(roles.slice(0, 3), ['user:', 'agent:batch', 'agent:'], 'user → batch card → reply');
  const batchCard = history(task).find((m) => m.card?.['type'] === 'batch')!.card!;
  assert.equal(batchCard['state'], 'started');
  assert.equal(batchCard['batch'], batches[0]!.id);
  assert.equal(hub.store.pendingApprovalsFor(task).length, 0, 'the user asked for it: no approval');
  // 界面订阅与手机（中继）都收到了
  assert.ok(ui.notes.some((n) => n.method === 'agent.message' && (n.params['message'] as Rec)['text'] === '已开始批改「三班作文」，共 3 份；完成后结果会出现在这里。'));
  assert.ok(phone.some((m) => m['task'] === task && (m['message'] as Rec)['role'] === 'agent'));
  // 批次真的跑完，结束卡片也进对话
  await until(() => history(task).some((m) => m.card?.['type'] === 'batch' && m.card['state'] === 'completed'), 'batch finished card');
  const done = history(task).find((m) => m.card?.['state'] === 'completed')!;
  assert.equal(done.card!['ok'], 3);
  // 批次是 agent 发起的：结束时叫醒它，它接着回答（V2）
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '「三班作文」批改完成：3/3 份。'), 'agent woken by the finished batch');
  await settle();
});

test('away without a grant and without a request: the spend tool raises an approval card instead of acting; approving runs it', async () => {
  const task = await newTask('四班作文');
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ws_batch', { op: 'start', name: '四班作文', instruction: '打分', fields: ESSAY_FIELDS, dir: '作文' }), toolUse),
    fauxAssistantMessage('要开始批量处理需要你点一下批准。'),
    // 审批通过、批次结束都会叫醒 agent（V2；两条通知可能合在一次输入里）
    onNotice((ctx) => (ctx.includes('完成：3/3') ? '四班批改完成。' : ctx.includes('用户批准了') ? '已按你的批准开始。' : 'unexpected')),
    onNotice((ctx) => (ctx.includes('完成：3/3') ? '四班批改完成。' : 'unexpected')),
  ]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '这些作文大概要多久能改完？' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.includes('批准')), 'agent reply');
  assert.equal(docs.batches().filter((b) => b.owner === task).length, 0, 'nothing started');
  const pending = hub.store.pendingApprovalsFor(task);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.action['type'], 'docs.batch.create');
  assert.equal(pending[0]!.requestedBy, 'agent');
  assert.ok(history(task).some((m) => m.card?.['type'] === 'approval' && m.card['approval'] === pending[0]!.id), 'approval card in the conversation');

  await call(pi, 'approvals.answer', { id: pending[0]!.id, decision: 'approved' });
  await until(() => docs.batches().some((b) => b.owner === task), 'batch started after approval');
  await until(() => history(task).some((m) => m.card?.['type'] === 'batch' && m.card['state'] === 'started'), 'batch card after approval');
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '四班批改完成。'), 'agent woken by the finished batch');
  await settle();
});

test('with a matching grant the agent acts while the user is away, and the grant use is recorded', async () => {
  const task = await newTask('五班作文');
  const g = hub.grants.create({ owner: task, action: 'docs.batch', scope: { task }, maxUses: 2, createdBy: 'test' });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ws_batch', { op: 'start', name: '五班作文', instruction: '打分', fields: ESSAY_FIELDS, dir: '作文' }), toolUse),
    fauxAssistantMessage('已依据授权开始处理。'),
    onNotice((ctx) => (ctx.includes('完成：3/3') ? '五班批改完成。' : 'unexpected')),
  ]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '作文都交齐了' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '已依据授权开始处理。'), 'agent reply');
  assert.equal(docs.batches().filter((b) => b.owner === task).length, 1);
  assert.equal(hub.grants.get(g.id)!.used, 1);
  const used = hub.store.eventsSinceTime(0).filter((e) => e.type === EventTypes.grantUsed && e.owner === task);
  assert.equal(used.length, 1);
  assert.equal(used[0]!.payload['grant'], g.id);
  assert.ok(history(task).some((m) => m.card?.['type'] === 'grant' && m.card['grant'] === g.id), 'grant-use card in the conversation');
  const a = hub.store.approvals().filter((x) => x.owner === task);
  assert.equal(a.length, 1);
  assert.equal(a[0]!.answerVia, `grant:${g.id}`);
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '五班批改完成。'), 'agent woken by the finished batch');
  await settle();
});

test('ws_write refuses paths outside 输出/ or outputs/ and writes a new file inside', async () => {
  const task = await newTask('导出成绩');
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('ws_write', { path: 'notes.txt', content: '覆盖用户文件' }), toolUse),
    fauxAssistantMessage(fauxToolCall('ws_write', { path: '输出/成绩表.csv', content: '姓名,分数\n学生01,35\n' }), toolUse),
    fauxAssistantMessage('成绩表在 输出/成绩表.csv。'),
  ]);
  await call(fakePeer({ clientClass: 'local-ui' }), 'agent.post', { task, text: '把成绩导出成表' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text.startsWith('成绩表在')), 'agent reply');
  assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), '用户自己的文件', 'user file untouched');
  assert.equal(readFileSync(join(project, '输出', '成绩表.csv'), 'utf8'), '姓名,分数\n学生01,35\n');
  assert.ok(history(task).some((m) => m.card?.['type'] === 'file' && m.card['path'] === join(project, '输出', '成绩表.csv')));
  assert.ok(!existsSync(join(project, '输出', 'notes.txt')));
  assert.equal(hub.store.pendingCount('agent'), 0, 'agent queue drained');
});

test('agent.stream: thinking, a tool step and the answer stream live in order; the reply keeps the whole turn\'s thinking', async () => {
  const task = await newTask('思考流');
  const ui = fakePeer({ clientClass: 'local-ui' });
  await call(ui, 'events.subscribe', { scope: { task } });
  faux.setResponses([
    fauxAssistantMessage([fauxThinking('先看看文件夹里有什么。'), fauxToolCall('ws_files', { op: 'list' })], toolUse),
    fauxAssistantMessage([fauxThinking('有作文和笔记。'), fauxText('文件夹里有作文和一份笔记。')]),
  ]);
  await call(ui, 'agent.post', { task, text: '文件夹里有什么？' });
  await until(() => history(task).some((m) => m.role === 'agent' && m.text === '文件夹里有作文和一份笔记。'), 'agent reply');
  const reply = history(task).find((m) => m.role === 'agent' && m.text === '文件夹里有作文和一份笔记。')!;
  assert.match(reply.thinking?.text ?? '', /先看看文件夹里有什么。[^]*有作文和笔记。/, 'thinking of both generations');
  assert.equal(typeof reply.thinking?.ms, 'number');
  await until(() => ui.notes.some((n) => n.method === 'agent.stream' && n.params['done'] === true), 'stream done');
  // 按客户端的方式拼起来：同一轮、按序号追加
  const notes = ui.notes.filter((n) => n.method === 'agent.stream');
  const turns = new Set(notes.map((n) => n.params['turn']));
  assert.equal(turns.size, 1, 'one turn');
  const parts: { kind: string; text: string; title?: string }[] = [];
  for (const n of notes) {
    for (const p of n.params['parts'] as { i: number; kind: string; delta?: string; title?: string; reset?: boolean }[]) {
      if (p.reset === true) parts.length = Math.min(parts.length, p.i);
      const cur = parts[p.i] ?? { kind: p.kind, text: '' };
      cur.text += p.delta ?? '';
      if (p.title !== undefined) cur.title = p.title;
      parts[p.i] = cur;
    }
  }
  assert.deepEqual(
    parts.map((p) => (p.kind === 'tool' ? `tool:${p.title}` : `${p.kind}:${p.text}`)),
    ['thinking:先看看文件夹里有什么。', 'tool:ws_files', 'thinking:有作文和笔记。', 'text:文件夹里有作文和一份笔记。'],
  );
  await settle();
});
