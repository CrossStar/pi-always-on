// W3：工作区 agent 的风险判定（kernel/hub/agent-actions.ts）——不经模型，直接调用 hub.workspace.act：
// 在场 / cite / 授权 / 审批四条路径，停止作业只看授权，提议授权总是审批（研究类），提交作业仍过准入，
// 写文件只进输出目录；还有路径范围、cite 校验、写文件不覆盖、自定义模型服务、docs 模型兜底等纯函数。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { Handler, RpcPeer } from '../src/kernel/rpc/peer.ts';
import { EventTypes } from '../src/kernel/domain/event.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { DocsHubPack } from '../src/packs/docs/hub-pack.ts';
import { writeOutput } from '../src/packs/docs/exec.ts';
import { citeProblem, outputTarget, scopedPath, WorkspaceActions } from '../src/kernel/hub/agent-actions.ts';
import { customProvider } from '../src/agent-host/providers.ts';
import { DOCS_MODEL_PROVIDER, hubAgentHostConfig } from '../src/runtime/agent-role.ts';
import { linkForTest } from './fixtures/tools.ts';

type Rec = Record<string, unknown>;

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

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ao-w3-'));
  const jobs = new Map<string, Rec>();
  const calls: { method: string; params: Rec }[] = [];
  let n = 0;
  const h = (fn: (p: Rec) => unknown): Handler => (p) => fn((p ?? {}) as Rec);
  const exec = new Map<string, Handler>([
    ['events.subscribe', h(() => ({}))],
    [
      'exec.submit',
      h((p) => {
        calls.push({ method: 'exec.submit', params: p });
        const id = `j_${++n}`;
        jobs.set(id, { ...p, id, state: 'running', createdAt: Date.now() });
        return { id };
      }),
    ],
    [
      'exec.stop',
      h((p) => {
        calls.push({ method: 'exec.stop', params: p });
        return { ok: true };
      }),
    ],
    ['exec.job', h((p) => ({ job: jobs.get(String(p['id'])) }))],
    ['exec.jobs', h(() => [...jobs.values()])],
    ['exec.capabilities', h(() => ({}))],
    ['exec.docs.files.write', h((p) => writeOutput(p))],
    [
      'exec.docs.files.list',
      h((p) => {
        const d = String(p['dir']);
        if (!existsSync(d)) throw new Error(`ENOENT: ${d}`);
        return {
          dir: d,
          entries: readdirSync(d).map((name) => {
            const full = join(d, name);
            const st = statSync(full);
            return { name, path: full, isDir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, supported: !st.isDirectory() && /\.(txt|md|docx)$/i.test(name) };
          }),
        };
      }),
    ],
  ]);
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { fake: inProcessOpener(exec, 'fake') },
    defaultExec: 'fake',
    packs: [new ResearchHubPack(), new DocsHubPack({ home: dir, env: {}, saveSecret: () => undefined })],
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
  });
  await hub.start();
  const handlers = hub.handlers();
  const call = async <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
  const pi = fakePeer();
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'u', presence: 'away', cwd: dir });
  const task = (await call<{ id: string }>(pi, 'tasks.create', { title: '工作区', project: dir })).id;
  const card = (type: string): Rec[] => hub.conversation.history(task, undefined, 200).messages.filter((m) => m.card?.['type'] === type).map((m) => m.card!);
  return { dir, hub, call, pi, task, jobs, calls, card };
}

test('spend (timer): away without cite → approval; a fresh user request (cite) → done once; reused / wrong / stale cite → approval; matching grant → done and recorded; present → done', async () => {
  const s = await setup();
  try {
    const ask = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: '看看批改结果', in: '2h' }, undefined);
    assert.equal(ask.status, 'approval');
    const pending = s.hub.store.pendingApprovalsFor(s.task);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.action['type'], 'timer.create');
    assert.equal(pending[0]!.kind, 'ops');
    assert.equal(s.card('approval').length, 1, 'approval card in the conversation');
    assert.equal(s.hub.timers.list().filter((t) => t.owner === s.task).length, 0);

    const msg = s.hub.say(s.task, 'user', '两小时后提醒我看看批改结果');
    const done = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: '看看批改结果', in: '2h' }, { message: msg.id, quote: '提醒我看看批改结果' });
    assert.equal(done.status, 'done');
    assert.equal(done.via, `request:${msg.id}`);
    const timers = s.hub.timers.list().filter((t) => t.owner === s.task);
    assert.equal(timers.length, 1);
    assert.equal(s.hub.store.kvGet('agent-timer', timers[0]!.id), s.task, 'agent timers wake the workspace agent when due');
    const tc = s.card('timer');
    assert.equal(tc.length, 1);
    assert.equal(tc[0]!['timer'], timers[0]!.id);
    assert.equal(typeof tc[0]!['next'], 'number');

    // 同一条消息不能再用来做同一类动作
    const reused = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: '再提醒一次', in: '3h' }, { message: msg.id, quote: '提醒我' });
    assert.equal(reused.status, 'approval');
    assert.match(reused.text, /already used/);
    // 片段不在原文里
    const msg2 = s.hub.say(s.task, 'user', '明天再说');
    const wrong = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: 'x', in: '1h' }, { message: msg2.id, quote: '提醒我' });
    assert.equal(wrong.status, 'approval');
    assert.match(wrong.text, /does not appear/);
    // 过了窗口（默认 30 分钟）
    const later = new WorkspaceActions(s.hub, () => Date.now() + 31 * 60_000);
    const msg3 = s.hub.say(s.task, 'user', '一小时后提醒我');
    const stale = await later.act(s.task, { kind: 'timer.create', text: 'y', in: '1h' }, { message: msg3.id, quote: '提醒我' });
    assert.equal(stale.status, 'approval');
    assert.match(stale.text, /older than 30 minutes/);
    // agent 自己发的话不算用户要求
    const mine = s.hub.say(s.task, 'agent', '要不要我提醒你？');
    assert.equal((await s.hub.workspace.act(s.task, { kind: 'timer.create', text: 'z', in: '1h' }, { message: mine.id, quote: '提醒你' })).status, 'approval');

    // 授权：用掉一次并记 kernel.grant.used
    const g = s.hub.grants.create({ owner: s.task, action: 'timer.create', scope: { task: s.task }, maxUses: 2, createdBy: 'test' });
    const granted = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: '每周一汇总', cron: '0 8 * * 1' }, undefined);
    assert.equal(granted.status, 'done');
    assert.equal(granted.via, `grant:${g.id}`);
    assert.equal(s.hub.grants.get(g.id)!.used, 1);
    const used = s.hub.store.eventsSinceTime(0).filter((e) => e.type === EventTypes.grantUsed && e.owner === s.task);
    assert.equal(used.length, 1);
    assert.equal(s.card('grant').length, 1, 'grant-use card in the conversation');

    // 在场：直接做，不用授权
    await s.call(s.pi, 'session.presence', { presence: 'present' });
    const present = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: '在场时设的', in: '1h' }, undefined);
    assert.equal(present.status, 'done');
    assert.equal(present.via, 'present');
    assert.equal(s.hub.grants.get(g.id)!.used, 1, 'no grant use while present');
  } finally {
    // 事件路由是异步的：等它跑完再关库
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('irreversible (stop): present or cite do not count — approval unless a stop grant; jobs of other workspaces are refused', async () => {
  const s = await setup();
  try {
    await s.call(s.pi, 'session.presence', { presence: 'present' });
    s.jobs.set('j_mine', { id: 'j_mine', name: 'train', owner: s.task, state: 'running', createdAt: Date.now() });
    s.jobs.set('j_other', { id: 'j_other', name: 'other', owner: 't_someone', state: 'running', createdAt: Date.now() });
    s.hub.store.indexJob('j_mine', 'fake');
    s.hub.store.indexJob('j_other', 'fake');
    const msg = s.hub.say(s.task, 'user', '把 train 停掉');
    const r = await s.hub.workspace.act(s.task, { kind: 'job.stop', job: 'j_mine' }, { message: msg.id, quote: '停掉' });
    assert.equal(r.status, 'approval');
    assert.equal(s.calls.filter((c) => c.method === 'exec.stop').length, 0);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'job.stop', job: 'j_other' }, undefined), /does not belong/);
    s.hub.grants.create({ owner: s.task, action: 'stop', scope: { task: s.task }, maxUses: 1, createdBy: 'test' });
    const g = await s.hub.workspace.act(s.task, { kind: 'job.stop', job: 'j_mine' }, undefined);
    assert.equal(g.status, 'done');
    assert.deepEqual(s.calls.filter((c) => c.method === 'exec.stop').map((c) => c.params['id']), ['j_mine']);
    assert.ok(s.card('job').some((c) => c['state'] === 'stopped'));
  } finally {
    // 事件路由是异步的：等它跑完再关库
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('run.submit: present → submitted with a job card; away with a cite → submitted too (formal runs no longer need approval because the user is away)', async () => {
  const s = await setup();
  try {
    await s.call(s.pi, 'session.presence', { presence: 'present' });
    const r = await s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'count', category: 'analysis', command: 'wc -l *.txt' }, undefined);
    assert.equal(r.status, 'done');
    const sub = s.calls.find((c) => c.method === 'exec.submit')!;
    assert.equal(sub.params['owner'], s.task);
    assert.equal((sub.params['spec'] as Rec)['cwd'], s.dir);
    const jc = s.card('job');
    assert.equal(jc.length, 1);
    assert.equal(s.hub.store.execForJob(String(jc[0]!['job'])), 'fake');
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'x', category: 'analysis', command: 'ls', cwd: '/etc' }, undefined), /outside the workspace folder/);

    await s.call(s.pi, 'session.presence', { presence: 'away' });
    const msg = s.hub.say(s.task, 'user', '跑正式训练');
    const formal = await s.hub.workspace.act(s.task, { kind: 'run.submit', name: 'train', category: 'formal', command: 'python train.py' }, { message: msg.id, quote: '跑正式训练' });
    assert.equal(formal.status, 'done', 'no presence-based approval for formal runs');
    assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 2);
  } finally {
    // 事件路由是异步的：等它跑完再关库
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('grant.propose always asks (research kind: phones cannot loosen); approving creates the grant; file.write only into outputs, never overwriting', async () => {
  const s = await setup();
  try {
    await s.call(s.pi, 'session.presence', { presence: 'present' });
    const r = await s.hub.workspace.act(s.task, { kind: 'grant.propose', action: 'docs.redo', maxUses: 3, expiresIn: '3d', reason: '格式错了就重做' }, undefined);
    assert.equal(r.status, 'approval');
    const a = s.hub.store.approval(r.approval!)!;
    assert.equal(a.kind, 'research');
    await assert.rejects(s.hub.answerApproval(a.id, 'approved', 'phone'), /only be answered in pi/);
    await s.hub.answerApproval(a.id, 'approved', 'pi');
    const g = s.hub.grants.list({ task: s.task }).find((x) => x.action === 'docs.redo')!;
    assert.equal(g.maxUses, 3);
    assert.match(g.note ?? '', /格式错了就重做/);
    assert.equal(s.card('grant-created').length, 1);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'grant.propose', action: 'everything', reason: 'x' }, undefined), /action must be one of/);

    // 写文件：hub 先挡输出目录之外的路径
    for (const bad of ['成绩表.csv', '/etc/x.csv', '输出/../x.csv', 'outputs', '输出/x.sh']) {
      await assert.rejects(s.hub.workspace.act(s.task, { kind: 'file.write', path: bad, content: 'a' }, undefined), /only allowed under|must not contain|only \.txt/, bad);
    }
    const w1 = await s.hub.workspace.act(s.task, { kind: 'file.write', path: '输出/成绩表.csv', content: '姓名,分数\n张三,36\n' }, undefined);
    assert.equal(w1.status, 'done');
    assert.equal(readFileSync(join(s.dir, '输出', '成绩表.csv'), 'utf8'), '姓名,分数\n张三,36\n');
    const w2 = await s.hub.workspace.act(s.task, { kind: 'file.write', path: join(s.dir, '输出', '成绩表.csv'), content: 'new' }, undefined);
    assert.equal((w2.result as { path: string }).path, join(s.dir, '输出', '成绩表 (1).csv'), 'existing files are never overwritten');
    assert.equal(readFileSync(join(s.dir, '输出', '成绩表.csv'), 'utf8'), '姓名,分数\n张三,36\n');
    assert.equal(s.card('file').length, 2);
  } finally {
    // 事件路由是异步的：等它跑完再关库
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('agent.post with a workspace-capable agent queues a kernel.agent.post event for the agent; a due agent timer wakes the workspace agent', async () => {
  const s = await setup();
  try {
    s.hub.agent = { workspace: true, status: () => ({}), ask: async () => 'unused' };
    const ui = fakePeer({ clientClass: 'local-ui' });
    const r = await s.call<{ agent: boolean; message: { id: number }; note?: { text: string } }>(ui, 'agent.post', { task: s.task, text: '批改这个文件夹' });
    assert.equal(r.agent, true);
    assert.match(r.note?.text ?? '', /不在线/, 'host offline: the message waits');
    const claim = s.hub.store.claim('agent', 10, 60_000);
    const post = claim.events.find((e) => e.type === EventTypes.agentPost)!;
    assert.equal(post.owner, s.task);
    assert.equal(post.payload['message'], r.message.id);
    assert.equal(s.hub.store.pendingCount(`task:${s.task}`), 0, 'the message does not go to the pi inbox');
    s.hub.store.ack('agent', claim.events.map((e) => e.id));

    const msg = s.hub.say(s.task, 'user', '一会儿提醒我');
    const t = await s.hub.workspace.act(s.task, { kind: 'timer.create', text: '看看结果', at: Date.now() - 1 }, { message: msg.id, quote: '提醒我' });
    assert.equal(t.status, 'done');
    await s.hub.tick();
    await new Promise((res) => setTimeout(res, 50));
    const again = s.hub.store.claim('agent', 10, 60_000).events.filter((e) => e.type === EventTypes.agentPost);
    assert.equal(again.length, 1);
    assert.equal(again[0]!.payload['text'], '看看结果');
  } finally {
    // 事件路由是异步的：等它跑完再关库
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('pure rules: scopedPath, outputTarget, citeProblem; writeOutput refuses symlinks out of the outputs dir', () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-w3-root-'));
  assert.equal(scopedPath(undefined, root, []), root);
  assert.equal(scopedPath('作文/a.txt', root, []), join(root, '作文', 'a.txt'));
  assert.throws(() => scopedPath('../x', root, []), /must not contain/);
  // 用户给过的绝对路径（按 hub 所在系统的写法）
  const given = process.platform === 'win32' ? { file: 'C:\\data\\class3\\a.txt', dir: 'C:\\data\\class3', other: 'C:\\data\\other', top: 'C:\\data' } : { file: '/data/class3/a.txt', dir: '/data/class3', other: '/data/other', top: '/data' };
  assert.throws(() => scopedPath(given.file, root, []), /outside the workspace folder/);
  assert.equal(scopedPath(given.file, root, [`作文在 ${given.dir} 里`]), given.file, 'a path the user gave (or its parent)');
  assert.throws(() => scopedPath(given.other, root, [`看 ${given.top} 下面`]), /outside/, 'single-segment ancestors do not count');
  assert.deepEqual(outputTarget('outputs/r/表.csv', root), { sub: 'outputs', rel: 'r/表.csv' });
  assert.throws(() => outputTarget('输出/a.csv', undefined), /no folder/);
  const m = { id: 1, task: 't_a', role: 'user' as const, text: '批改这个文件夹', at: 1_000 };
  assert.equal(citeProblem(m, 't_a', '批改', 2_000, 60_000), undefined);
  assert.match(citeProblem(m, 't_b', '批改', 2_000, 60_000) ?? '', /not in this conversation/);
  assert.match(citeProblem(m, 't_a', '批', 2_000, 60_000) ?? '', /quote/);
  assert.match(citeProblem(m, 't_a', '批改', 100_000, 60_000) ?? '', /older/);

  const outside = mkdtempSync(join(tmpdir(), 'ao-w3-outside-'));
  mkdirSync(join(root, '输出'));
  linkForTest(outside, join(root, '输出', 'link'));
  assert.throws(() => writeOutput({ project: root, sub: '输出', path: 'link/x.csv', content: 'a' }), /resolves outside/);
  assert.equal(existsSync(join(outside, 'x.csv')), false);
  const root2 = mkdtempSync(join(tmpdir(), 'ao-w3-root2-'));
  linkForTest(outside, join(root2, 'outputs'));
  assert.throws(() => writeOutput({ project: root2, sub: 'outputs', path: 'x.csv', content: 'a' }), /outside the workspace folder/);
  writeFileSync(join(root, '输出', 'keep.md'), 'mine');
  const w = writeOutput({ project: root, sub: '输出', path: 'keep.md', content: 'agent' });
  assert.equal(w.path, join(root, '输出', 'keep (1).md'));
  assert.equal(readFileSync(join(root, '输出', 'keep.md'), 'utf8'), 'mine');
});

test('models: a custom OpenAI-compatible provider; without hub.agent.models the agent borrows the docs model (key stays in the host env)', () => {
  const p = customProvider({ id: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/', keyEnv: 'DASHSCOPE_API_KEY', models: ['qwen-plus', { id: 'qwen-max', contextWindow: 32_000 }] });
  const models = p.getModels();
  assert.deepEqual(models.map((x) => x.id), ['qwen-plus', 'qwen-max']);
  assert.equal(models[0]!.api, 'openai-completions');
  assert.equal(models[0]!.baseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(models[1]!.contextWindow, 32_000);
  assert.throws(() => customProvider({ id: 'Bad Id', baseUrl: 'https://x', keyEnv: 'K', models: ['m'] }), /provider id/);
  assert.throws(() => customProvider({ id: 'x', baseUrl: 'ftp://x', keyEnv: 'K', models: ['m'] }), /baseUrl/);

  assert.equal(hubAgentHostConfig(undefined), undefined);
  const fromDocs = hubAgentHostConfig({ enabled: true, dailyBudgetUsd: 2 }, { provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' })!;
  assert.deepEqual(fromDocs['models'], { default: { model: `${DOCS_MODEL_PROVIDER}/deepseek-chat` } });
  assert.deepEqual(fromDocs['providers'], [{ id: DOCS_MODEL_PROVIDER, name: 'docs 模型（deepseek）', baseUrl: 'https://api.deepseek.com/v1', keyEnv: 'AO_LLM_API_KEY_DEEPSEEK', api: 'chat-completions', vision: false, models: [{ id: 'deepseek-chat', reasoning: false, thinkingFormat: 'deepseek' }] }]);
  assert.equal(fromDocs['tools'], 'pi', 'the pi tool set is the default (D46)');
  // 接口格式与看图跟随选中的厂商（D45）
  const claude = hubAgentHostConfig({}, { provider: 'anthropic', model: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com/v1', api: 'anthropic-messages', vision: true })!;
  const spec = (claude['providers'] as Parameters<typeof customProvider>[0][])[0]!;
  assert.deepEqual([spec.api, spec.vision], ['anthropic-messages', true]);
  const cm = customProvider(spec).getModels()[0]!;
  assert.equal(cm.api, 'anthropic-messages');
  assert.equal(cm.baseUrl, 'https://api.anthropic.com', 'pi-ai adds /v1/messages itself');
  assert.deepEqual(cm.input, ['text', 'image']);
  const resp = customProvider({ id: 'oa', baseUrl: 'https://api.openai.com/v1', keyEnv: 'K', api: 'responses', models: ['gpt-4.1', { id: 'gpt-text', vision: false }], vision: true }).getModels();
  assert.deepEqual(resp.map((m) => [m.api, m.baseUrl, m.input.join('+')]), [['openai-responses', 'https://api.openai.com/v1', 'text+image'], ['openai-responses', 'https://api.openai.com/v1', 'text']]);
  assert.throws(() => customProvider({ id: 'x', baseUrl: 'https://x', keyEnv: 'K', models: ['m'], api: 'grpc' as never }), /unknown model api/);
  assert.equal(fromDocs['dailyBudgetUsd'], 2);
  assert.ok(!JSON.stringify(fromDocs).includes('sk-'), 'no key in the host config');
  const explicit = hubAgentHostConfig({ models: { default: { model: 'deepseek/deepseek-v4-pro' } } }, { provider: 'kimi', model: 'k', baseUrl: 'https://k' })!;
  assert.deepEqual(explicit['models'], { default: { model: 'deepseek/deepseek-v4-pro' } }, 'an explicit agent model wins');
});

test('batch.create checks the inputs first: a wrong relative path is sent back to the agent with what the workspace actually has', async () => {
  const s = await setup();
  try {
    mkdirSync(join(s.dir, '作文'));
    for (const n of ['王晨', '李思雨']) writeFileSync(join(s.dir, '作文', `${n}.txt`), `${n}的作文`);
    const schema = { type: 'object', properties: { score: { type: 'number' } }, required: ['score'] };
    await assert.rejects(
      s.hub.workspace.act(s.task, { kind: 'batch.create', name: '批改', instruction: '打分', schema, files: ['王晨.txt', '李思雨.txt'] }, undefined),
      (e: Error) => /这些文件不存在/.test(e.message) && e.message.includes(join(s.dir, '作文')) && /2 个可处理的文件/.test(e.message),
    );
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'batch.create', name: '批改', instruction: '打分', schema, dir: '没有这个目录' }, undefined), /文件夹不存在/);
    // 正确的路径：通过核对，再按在场 / 授权决定（这里用户不在、没有授权 → 审批）
    const ok = await s.hub.workspace.act(s.task, { kind: 'batch.create', name: '批改', instruction: '打分', schema, files: ['作文/王晨.txt', '作文/李思雨.txt'] }, undefined);
    assert.equal(ok.status, 'approval');
    const okDir = await s.hub.workspace.act(s.task, { kind: 'batch.create', name: '批改', instruction: '打分', schema, dir: '作文' }, undefined);
    assert.equal(okDir.status, 'approval');
  } finally {
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});
