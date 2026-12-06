// P3（ao-desk design/plugins.md §3 C6–C8，D47）：交付前检查关卡、规则记忆、监测与触发。
// - 关卡：工具关卡通过 / 不通过 / 拦截 / 经审批“仍然交付”、客户端 artifacts.deliver（本人级，override）、模型清单关卡（faux 模型）、
//   报告存在产出版本上、旧产出视为已交付；
// - 规则：agent 经 faux 模型提议 → 手机接受 → 进系统提示（看 faux 模型收到的请求）→ 手机停用后消失；手机不能新建 / 改文字；
//   拒绝提议 → rejected；
// - 触发：文件通配（本机 exec）变化 → agent 被叫醒一次并带上摘要；只 touch 不算；插件工具的阈值触发；网址（本机 HTTP 服务，
//   allowPrivate）带 ETag、SSRF 拒绝；同一变化不重复、未处理的叫醒期间不再检查（假的 hub）；连续自动叫醒上限。
// 中继执行节点上的文件触发在 exec-relay.test.ts。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { RpcError, RpcErrorCode, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { loadManifest } from '../src/kernel/plugins/manifest.ts';
import { PluginRuntime } from '../src/kernel/plugins/runtime.ts';
import { agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { REMOTE_DEVICE_METHODS } from '../src/kernel/relay/hub-relay.ts';
import { TriggerEngine, type TriggersHub } from '../src/kernel/hub/triggers.ts';
import { HubStore } from '../src/kernel/hub/store.ts';
import { firstJsonObject, parseGateOutput } from '../src/kernel/hub/gates.ts';
import { createAgentHost, type AgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import type { Artifact } from '../src/kernel/hub/artifacts.ts';
import type { Rule } from '../src/kernel/hub/rules.ts';
import type { Trigger } from '../src/kernel/hub/triggers.ts';
import type { DeliverResult } from '../src/kernel/hub/gates.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(root, 'tests', 'fixtures', 'plugins', 'gate-demo');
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

async function rejectsCode(p: Promise<unknown>, code: number, re: RegExp): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(err instanceof RpcError, `expected an RpcError, got ${String(err)}`);
  assert.equal(err.code, code, err.message);
  assert.match(err.message, re);
}

let hub: HubService;
let host: AgentHost;
let faux: ReturnType<typeof fauxProvider>;
let hubHome: string;
let call: <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown) => Promise<T>;
let web: Server;
let webUrl: string;
let page = '<html><head><title>电价政策</title></head><body><p>第一条：机制电价 0.35 元。</p></body></html>';
let pageEtag = '"v1"';
let pageHits = 0;
let notModified = 0;
const toolsCfg: { web: { allowPrivate: boolean } } = { web: { allowPrivate: true } };
const pi = fakePeer();
const phone = fakePeer({ clientClass: 'remote-device', deviceId: 'd_phone' });
const ui = fakePeer({ clientClass: 'local-ui' });

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  hubHome = mkdtempSync(join(tmpdir(), 'ao-p3-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-p3-exec-'));
  const exec = new ExecService({
    origin: 'local',
    dbPath: join(execHome, 'exec.db'),
    runsRoot: join(execHome, 'runs'),
    aoExec: { node: process.execPath, script: join(root, 'dist/runtime/ao-exec.mjs') },
    logLibDir: join(root, 'lib'),
    tickMs: 100,
    settleMs: 50,
  });
  exec.start();
  cleanups.push(() => exec.close());
  const runtime = new PluginRuntime({ home: execHome });
  web = createServer((req, res) => {
    pageHits += 1;
    if (req.headers['if-none-match'] === pageEtag) {
      notModified += 1;
      res.writeHead(304, { etag: pageEtag });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag: pageEtag });
    res.end(page);
  });
  await new Promise<void>((r) => web.listen(0, '127.0.0.1', () => r()));
  webUrl = `http://127.0.0.1:${(web.address() as AddressInfo).port}/policy`;
  cleanups.push(() => new Promise<void>((r) => web.close(() => r())));
  hub = new HubService({
    dbPath: join(hubHome, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...runtime.handlers(), ...agentToolHandlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
    agentEnabled: true,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
    agentTools: () => toolsCfg,
    // 测试里由 check() 驱动：tick 只做第一次（基线）检查
    triggers: { pollMs: 3_600_000, minUrlEveryMs: 3_600_000 },
  });
  await hub.start();
  cleanups.push(async () => {
    await new Promise((r) => setTimeout(r, 100));
    await hub.close();
  });
  faux = fauxProvider({ models: [{ id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  host = createAgentHost({ storageDir: join(hubHome, 'agent'), models: { default: { model: 'faux/chat-1' } } }, inProcessAgentHubApi(hub), { models, storage: 'memory', retry: { maxRetries: 0 } });
  await host.start();
  cleanups.push(() => host.close());
  hub.agent = hub.agentDuty.port();
  const handlers = hub.handlers();
  call = async <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'owner', presence: 'away', cwd: hubHome });
  await call(ui, 'events.subscribe', { scope: 'all' });
  await call(pi, 'plugins.install', { source: FIXTURE });
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function newTask(title: string, plugin = true): Promise<{ task: string; project: string }> {
  const project = mkdtempSync(join(tmpdir(), 'ao-p3-proj-'));
  const task = (await call<{ id: string }>(pi, 'tasks.create', { title, project })).id;
  if (plugin) await call(pi, 'plugins.enable', { task, id: 'gate-demo' });
  return { task, project };
}

function cards(task: string, type: string): Rec[] {
  return hub.conversation
    .history(task, undefined, 200)
    .messages.map((m) => m.card)
    .filter((c): c is Rec => c !== undefined && c['type'] === type);
}

/** 检查到不是 pending 为止（上一次的叫醒要等宿主确认）。 */
async function checkSettled(id: string): Promise<Awaited<ReturnType<HubService['triggers']['check']>>> {
  const end = Date.now() + 20_000;
  for (;;) {
    const r = await hub.triggers.check(id);
    if (r.status !== 'pending' || Date.now() > end) return r;
    await new Promise((res) => setTimeout(res, 100));
  }
}

/** agent 回了多少条这句话。 */
function said(task: string, text: string): number {
  return hub.conversation.history(task, undefined, 200).messages.filter((m) => m.role === 'agent' && m.text === text).length;
}

/** faux 请求里系统提示的“工作规则”段（没有时 undefined）。 */
function rulesSection(ctx: string): string | undefined {
  const c = JSON.parse(ctx) as { messages: { role: string; sections?: Record<string, string> }[] };
  const sys = c.messages.filter((m) => m.role === 'system').at(-1);
  const text = Object.values(sys?.sections ?? {}).join('\n');
  const i = text.indexOf('## 工作规则（用户确认过，必须遵守）');
  return i < 0 ? undefined : text.slice(i);
}

function ack(n: number): void {
  faux.setResponses(Array.from({ length: n }, () => () => fauxAssistantMessage('知道了。')));
}

function estimate(items: string[]): Rec {
  return { columns: [{ key: 'item', label: '项目' }, { key: 'cost', label: '金额（万元）', kind: 'number' }], rows: items.map((item, i) => ({ item, cost: 100 * (i + 1) })) };
}

// ---------------------------------------------------------------------------

test('manifest: gates and triggers are validated (tool in the plugin, deliver:<key>, checklist file, watch shape)', () => {
  const m = loadManifest(FIXTURE);
  assert.deepEqual(m.gates?.map((g) => [g.id, g.on, g.block]), [
    ['omissions', ['deliver:table', 'deliver:estimate'], true],
    ['report', ['deliver:doc'], true],
    ['advice', ['deliver:estimate'], false],
  ]);
  assert.deepEqual(m.triggers?.map((t) => t.watch), [{ tool: 'price_watch', every: '1h' }, { glob: '评审意见/*.docx' }]);
  const dir = mkdtempSync(join(tmpdir(), 'ao-p3-bad-'));
  cpSync(FIXTURE, dir, { recursive: true });
  const bad = JSON.parse(JSON.stringify(m)) as Rec;
  (bad['gates'] as Rec[])[0]!['check'] = { tool: 'missing_tool' };
  (bad['gates'] as Rec[])[1]!['on'] = 'publish';
  (bad['gates'] as Rec[])[2]!['check'] = { llm: 'skills/没有.md' };
  (bad['triggers'] as Rec[])[0]!['watch'] = { glob: '../x', url: 'https://a' };
  (bad['triggers'] as Rec[])[1]!['watch'] = { glob: '/etc/*.conf' };
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(bad));
  assert.throws(
    () => loadManifest(dir),
    (e: Error) =>
      /gates\[0\]\.check\.tool missing_tool 不是本插件的工具/.test(e.message) &&
      /gates\[1\]\.on\[0\] 必须是 "deliver"/.test(e.message) &&
      /gates\[2\]\.check\.llm skills\/没有\.md：文件不存在/.test(e.message) &&
      /triggers\[0\]\.watch 必须恰好有/.test(e.message) &&
      /triggers\[1\]\.watch glob 必须是相对工作区文件夹的通配/.test(e.message),
  );
  // 模型回答的解析：代码块里的 JSON；有一项不通过就不算通过
  assert.deepEqual(firstJsonObject('好的：\n```json\n{"passed": true, "items": []}\n```'), { passed: true, items: [] });
  assert.equal(parseGateOutput({ passed: true, items: [{ id: 'a', title: 'A', passed: false }] }).passed, false);
  assert.throws(() => parseGateOutput({ passed: true }), /缺少 items/);
});

test('tool gate: a draft table missing an item is blocked (report on the version, gate card, override approval); approving delivers it as overridden', async () => {
  const { task } = await newTask('估算交付');
  const made = await hub.workspace.act(task, { kind: 'artifact.create', type: 'table', title: '投资估算', table: estimate(['设备', '送出工程', '建安']) }, undefined);
  assert.equal(made.status, 'done', made.text);
  const id = (made.result as { id: string }).id;
  assert.equal((await call<Artifact>(phone, 'artifacts.get', { id })).status, 'draft');

  const r = await hub.workspace.act(task, { kind: 'artifact.deliver', id }, undefined);
  assert.equal(r.status, 'failed', r.text);
  assert.match(r.text, /没有交付「投资估算」：交付前检查不通过（估算漏项 拦截）/);
  assert.match(r.text, /✗ 含储能费用：估算表里没有“储能”一项/);
  assert.match(r.text, /✗ 含征地费用/);
  const d = r.result as DeliverResult;
  assert.equal(d.delivered, false);
  assert.deepEqual(d.blocking, ['估算漏项']);
  assert.ok(d.approval !== undefined);
  // 报告存在这个版本上；列表里有徽标摘要
  const got = await call<Artifact>(ui, 'artifacts.get', { id });
  assert.equal(got.status, 'draft');
  assert.equal(got.gates?.length, 1);
  assert.deepEqual(got.gates?.[0]?.items.map((i) => [i.id, i.passed]), [['送出', true], ['储能', false], ['征地', false]]);
  const listed = (await call<Artifact[]>(ui, 'artifacts.list', { task })).find((a) => a.id === id)!;
  assert.deepEqual({ ...listed.gate, at: 0 }, { passed: false, failed: 1, blocked: 1, at: 0 });
  assert.equal(listed.gates, undefined, 'the full report is only in artifacts.get');
  const card = cards(task, 'gate').at(-1)!;
  assert.equal(card['artifact'], id);
  assert.equal(card['passed'], false);
  assert.equal(card['failed'], 1);
  assert.equal(card['delivered'], false);
  assert.equal(card['approval'], d.approval);
  // 同一版本再交付：不重复发审批
  const again = await hub.workspace.act(task, { kind: 'artifact.deliver', id }, undefined);
  assert.equal((again.result as DeliverResult).approval, d.approval);
  assert.equal(hub.store.pendingApprovalsFor(task).filter((a) => a.action['type'] === 'artifact.deliver').length, 1);
  const ap = hub.store.approval(d.approval!)!;
  assert.equal(ap.title, '仍然交付「投资估算」？');
  assert.ok(ap.evidence.some((e) => e.includes('含储能费用')));

  // 手机点“仍然交付”（agent 被告知结果）
  ack(2);
  await hub.answerApproval(d.approval!, 'approved', 'phone');
  await until(() => said(task, '知道了。') === 1, 'agent told about the override');
  const after = await call<Artifact>(ui, 'artifacts.get', { id });
  assert.equal(after.status, 'delivered');
  assert.equal(after.delivery?.overridden, true);
  assert.equal(after.delivery?.by, 'approval');
  assert.equal(cards(task, 'gate').at(-1)!['overridden'], true);

  // 新版本又是草稿；改正后 deliver: true 一步交付
  const fixed = await hub.workspace.act(task, { kind: 'artifact.update', id, table: estimate(['设备', '送出工程', '储能', '征地']), deliver: true }, undefined);
  assert.equal(fixed.status, 'done', fixed.text);
  assert.match(fixed.text, /已交付「投资估算」：1 道关卡全部通过/);
  const v2 = await call<Artifact>(ui, 'artifacts.get', { id });
  assert.equal(v2.version, 2);
  assert.equal(v2.status, 'delivered');
  assert.equal(v2.delivery?.overridden, undefined);
  assert.equal((await call<Artifact>(ui, 'artifacts.get', { id, version: 1 })).delivery?.overridden, true, 'v1 keeps its record');
  // 已交付的再交付：不重跑
  assert.match((await hub.workspace.act(task, { kind: 'artifact.deliver', id }, undefined)).text, /已经是交付状态/);

  // 审批放行前出了新版本：旧审批不能把新版本交付
  const other = await hub.workspace.act(task, { kind: 'artifact.create', type: 'table', title: '估算二', table: estimate(['设备']) }, undefined);
  const oid = (other.result as { id: string }).id;
  const blocked = (await hub.workspace.act(task, { kind: 'artifact.deliver', id: oid }, undefined)).result as DeliverResult;
  await hub.workspace.act(task, { kind: 'artifact.update', id: oid, table: estimate(['设备', '储能']) }, undefined);
  ack(2);
  const late = await hub.answerApproval(blocked.approval!, 'approved', 'phone');
  assert.match(JSON.stringify(late.result), /已经有新版本 v2/);
  assert.equal((await call<Artifact>(ui, 'artifacts.get', { id: oid })).status, 'draft');
  await until(() => said(task, '知道了。') === 2, 'agent told about the failed override');
  await host.whenSettled();
});

test('artifacts.deliver (client button): owner-only; blocked without override (no approval), override records it; tags select gates; old artifacts count as delivered', async () => {
  const { task } = await newTask('按钮交付');
  const made = await hub.workspace.act(task, { kind: 'artifact.create', type: 'table', title: '估算表', table: estimate(['送出', '储能']) }, undefined);
  const id = (made.result as { id: string }).id;
  assert.ok(!REMOTE_DEVICE_METHODS.includes('artifacts.deliver'));
  await rejectsCode(call(phone, 'artifacts.deliver', { id }), RpcErrorCode.denied, /owner-only/);
  const r = await call<DeliverResult>(ui, 'artifacts.deliver', { id, tags: ['estimate'] });
  assert.equal(r.delivered, false);
  assert.equal(r.approval, undefined, 'the user is right there: no approval');
  assert.deepEqual(r.gates.map((g) => [g.gateId, g.block, g.passed]), [['omissions', true, false], ['advice', false, false]], 'deliver:estimate adds the advisory gate');
  const o = await call<DeliverResult>(ui, 'artifacts.deliver', { id, override: true });
  assert.equal(o.delivered, true);
  assert.equal(o.overridden, true);
  const got = await call<Artifact>(ui, 'artifacts.get', { id });
  assert.equal(got.delivery?.by, 'local-ui');
  assert.ok(ui.notes.some((n) => n.method === 'changed' && n.params['kind'] === 'artifact' && n.params['id'] === id));

  // 没有关卡的类型：直接交付，卡片照记
  const code = await hub.workspace.act(task, { kind: 'artifact.create', type: 'code', title: '脚本', content: 'print(1)', language: 'python', deliver: true }, undefined);
  assert.match(code.text, /已交付「脚本」（v1，没有适用的关卡）/);
  // 关卡之前的产出（status 为 NULL）：视为已交付
  hub.store.db.prepare('UPDATE artifacts SET status = NULL WHERE id = ?').run((code.result as { id: string }).id);
  hub.store.db.prepare("UPDATE artifacts SET status = NULL, gates = NULL, delivery = NULL WHERE title = '估算表'").run();
  assert.equal((await call<Artifact>(ui, 'artifacts.get', { id })).status, 'delivered');
});

test('llm gate: the checklist and the document go to the agent model (faux); a failing item blocks, a passing answer delivers', async () => {
  const { task } = await newTask('报告交付');
  const made = await hub.workspace.act(task, { kind: 'artifact.create', type: 'doc', title: '可研报告', content: '# 结论\n项目容量 100 MW，可行。' }, undefined);
  const id = (made.result as { id: string }).id;
  let seen = '';
  faux.setResponses([
    (context) => {
      seen = JSON.stringify(context);
      return fauxAssistantMessage('检查结果：\n```json\n{"passed": false, "items": [{"id": "1", "title": "写明容量", "passed": true, "evidence": "100 MW"}, {"id": "2", "title": "写明资本金 IRR", "passed": false, "detail": "报告里没有资本金内部收益率"}, {"id": "3", "title": "结论", "passed": true}]}\n```');
    },
  ]);
  const r = await hub.workspace.act(task, { kind: 'artifact.deliver', id }, undefined);
  assert.equal(r.status, 'failed', r.text);
  assert.match(seen, /GATE-DEMO-CHECKLIST/, 'the checklist reaches the model');
  assert.match(seen, /项目容量 100 MW/, 'the document reaches the model');
  assert.match(r.text, /✗ 写明资本金 IRR：报告里没有资本金内部收益率/);
  const g = (await call<Artifact>(ui, 'artifacts.get', { id })).gates![0]!;
  assert.equal(g.gateId, 'report');
  assert.equal(g.items.length, 3);

  await hub.workspace.act(task, { kind: 'artifact.update', id, content: '# 结论\n项目容量 100 MW，资本金 IRR 8.1%，可行。' }, undefined);
  faux.setResponses([() => fauxAssistantMessage('{"passed": true, "items": [{"id": "1", "title": "写明容量", "passed": true}, {"id": "2", "title": "写明资本金 IRR", "passed": true}, {"id": "3", "title": "结论", "passed": null}]}')]);
  const ok = await call<DeliverResult>(ui, 'artifacts.deliver', { id });
  assert.equal(ok.delivered, true);
  assert.equal(ok.passed, true, 'a null item (cannot tell) does not fail the gate');

  // 模型不可用：按不通过（带 error）
  const saved = hub.agent;
  hub.agent = undefined;
  try {
    await hub.workspace.act(task, { kind: 'artifact.update', id, content: '# 结论\n不可行。' }, undefined);
    const no = await call<DeliverResult>(ui, 'artifacts.deliver', { id });
    assert.equal(no.delivered, false);
    assert.match(no.gates[0]!.error ?? '', /没有可用的模型/);
  } finally {
    hub.agent = saved;
  }
});

test('rules: the agent proposes after a correction → card + approval → the phone accepts (with an edit) → the rule is in the system prompt; disabling removes it; phone permissions', async () => {
  const { task } = await newTask('规则记忆');
  let firstTurn = '';
  faux.setResponses([
    (context) => {
      firstTurn = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('ws_rule', { op: 'propose', text: '估算里送出工程按业主自建计', scope: '投资估算', reason: '用户说“送出工程按业主自建算”' }), toolUse);
    },
    () => fauxAssistantMessage('好的，已提议成规则，等你确认。'),
  ]);
  await call(ui, 'agent.post', { task, text: '不对，送出工程按业主自建算' });
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.role === 'agent' && m.text === '好的，已提议成规则，等你确认。'), 'agent reply');
  assert.match(firstTurn, /ws_rule/);
  assert.match(firstTurn, /用 ws_rule propose 把它整理成一条/, 'the prompt tells the agent to propose rules after corrections');
  assert.equal(rulesSection(firstTurn), undefined, 'no rules yet');
  const card = cards(task, 'rule').at(-1)!;
  assert.equal(card['status'], 'proposed');
  assert.equal(card['text'], '估算里送出工程按业主自建计');
  const rule = String(card['rule']);
  const listed = await call<Rule[]>(phone, 'rules.list', { task });
  assert.deepEqual(listed.map((r) => [r.id, r.status, r.scope]), [[rule, 'proposed', '投资估算']]);
  assert.equal(hub.store.approval(String(card['approval']))?.action['type'], 'rule.accept');

  // 手机：可以接受（改写文字）；不能新建、不能改文字、不能删除
  for (const m of ['rules.list', 'rules.answer', 'rules.update']) assert.ok(REMOTE_DEVICE_METHODS.includes(m), m);
  for (const m of ['rules.create', 'rules.remove']) assert.ok(!REMOTE_DEVICE_METHODS.includes(m), m);
  const accepted = await call<Rule>(phone, 'rules.answer', { id: rule, accept: true, text: '估算里送出工程一律按业主自建计列' });
  assert.equal(accepted.status, 'active');
  assert.equal(accepted.text, '估算里送出工程一律按业主自建计列');
  assert.equal(hub.store.approval(String(card['approval']))?.status, 'approved', 'the approval card is answered too');
  assert.ok(ui.notes.some((n) => n.method === 'changed' && n.params['kind'] === 'rule' && n.params['id'] === rule));
  assert.equal(cards(task, 'rule').at(-1)!['status'], 'active');
  await rejectsCode(call(phone, 'rules.create', { task, text: '手机新建' }), RpcErrorCode.denied, /owner-only/);
  await rejectsCode(call(phone, 'rules.update', { id: rule, text: '手机改文字' }), RpcErrorCode.denied, /owner-only/);

  // 进系统提示
  let withRule = '';
  faux.setResponses([
    (context) => {
      withRule = JSON.stringify(context);
      return fauxAssistantMessage('收到。');
    },
  ]);
  await call(ui, 'agent.post', { task, text: '重新做一下估算' });
  await until(() => withRule !== '' && hub.conversation.history(task, undefined, 50).messages.some((m) => m.text === '收到。'), 'second reply');
  assert.match(rulesSection(withRule) ?? '', new RegExp(`\\[${rule}\\]（投资估算） 估算里送出工程一律按业主自建计列`));

  // 手机停用 → 下一轮不再有
  const off = await call<Rule>(phone, 'rules.update', { id: rule, status: 'disabled' });
  assert.equal(off.status, 'disabled');
  await rejectsCode(call(phone, 'rules.update', { id: rule, status: 'active' }), RpcErrorCode.denied, /owner-only/);
  let without = '';
  faux.setResponses([
    (context) => {
      without = JSON.stringify(context);
      return fauxAssistantMessage('好。');
    },
  ]);
  await call(ui, 'agent.post', { task, text: '再看一下' });
  await until(() => without !== '' && hub.conversation.history(task, undefined, 50).messages.some((m) => m.text === '好。'), 'third reply');
  assert.equal(rulesSection(without), undefined, 'a disabled rule leaves the prompt');

  // 本人：新建全局规则、重新启用、删除；拒绝一条提议 → rejected
  const global = await call<Rule>(pi, 'rules.create', { text: '金额保留两位小数', scope: '所有表格' });
  assert.equal(global.task, null);
  assert.ok((await call<Rule[]>(pi, 'rules.list', { task })).some((r) => r.id === global.id), 'global rules apply to every workspace');
  assert.match(hub.workspace.info(task).rulesPrompt ?? '', /金额保留两位小数/);
  await call(pi, 'rules.update', { id: rule, status: 'active' });
  const p2 = await hub.workspace.act(task, { kind: 'rule.propose', text: '表头一律用英文', reason: '试试' }, undefined);
  const r2 = String((p2.result as { id: string }).id);
  await hub.answerApproval((p2.result as { approval: string }).approval, 'denied', 'phone');
  assert.equal(hub.rules.get(r2)?.status, 'rejected');
  assert.equal(cards(task, 'rule').at(-1)!['status'], 'rejected');
  const removed = await call<Rec>(pi, 'rules.remove', { id: global.id });
  assert.deepEqual(removed, { ok: true, id: global.id });
  await host.whenSettled();
});

test('file trigger (local exec): a new file wakes the agent once with what changed; a touch is not a change; triggers.* and phone permissions', async () => {
  const { task, project } = await newTask('评审意见', false);
  for (const m of ['triggers.list', 'triggers.pause', 'triggers.resume']) assert.ok(REMOTE_DEVICE_METHODS.includes(m), m);
  await rejectsCode(call(phone, 'triggers.create', { task, title: 'x', watch: { glob: '*.txt' }, say: 'y' }), RpcErrorCode.denied, /owner-only/);
  await rejectsCode(call(pi, 'triggers.create', { task, title: 'x', watch: { glob: '../*.txt' }, say: 'y' }), RpcErrorCode.invalidParams, /相对工作区文件夹的通配/);
  const t = await call<Trigger>(pi, 'triggers.create', { task, title: '评审意见放入', watch: { glob: '评审意见/*.docx' }, say: '逐条按评审意见修改报告' });
  assert.equal(t.kind, 'glob');
  assert.equal(t.everyMs, 3_600_000);
  await hub.triggers.check(t.id); // 基线（tick 可能已经做过）
  let woke = '';
  faux.setResponses([
    (context) => {
      woke = JSON.stringify(context);
      return fauxAssistantMessage('已按评审意见处理。');
    },
  ]);
  mkdirSync(join(project, '评审意见'));
  writeFileSync(join(project, '评审意见', '专家A.docx'), 'opinion-1');
  writeFileSync(join(project, '评审意见', 'readme.txt'), 'not watched');
  const r = await hub.triggers.check(t.id);
  assert.equal(r.status, 'fired', JSON.stringify(r));
  assert.equal((r as { summary: string }).summary, '新增 评审意见/专家A.docx');
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.text === '已按评审意见处理。'), 'agent woken by the trigger');
  assert.match(woke, /\[触发\] 评审意见放入：新增 评审意见\/专家A\.docx/);
  assert.match(woke, /逐条按评审意见修改报告/);
  const card = cards(task, 'trigger').at(-1)!;
  assert.deepEqual([card['trigger'], card['title'], card['summary'], card['kind']], [t.id, '评审意见放入', '新增 评审意见/专家A.docx', 'glob']);
  // 只 touch、内容不变：不算
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(project, '评审意见', '专家A.docx'), future, future);
  assert.equal((await checkSettled(t.id)).status, 'unchanged');
  assert.equal(said(task, '已按评审意见处理。'), 1, 'woken exactly once');
  // 改了内容：再触发一次（暂停时不检查）
  await call(phone, 'triggers.pause', { id: t.id });
  hub.triggers.tick(Date.now() + 10 * 3_600_000);
  assert.equal(hub.triggers.get(t.id)?.status, 'paused');
  const resumed = await call<Trigger>(phone, 'triggers.resume', { id: t.id });
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.fires, 1);
  const listed = await call<Trigger[]>(phone, 'triggers.list', { task });
  assert.deepEqual(listed.map((x) => x.id), [t.id]);
  await rejectsCode(call(phone, 'triggers.remove', { id: t.id }), RpcErrorCode.denied, /owner-only/);
  assert.deepEqual(await call(pi, 'triggers.remove', { id: t.id }), { ok: true, id: t.id });
  await host.whenSettled();
});

test('plugin triggers: declared per enabled workspace (pause only); the price tool fires only past the threshold; the agent can create / list / remove its own', async () => {
  const { task, project } = await newTask('价格监测', false);
  mkdirSync(join(project, '价格库'));
  writeFileSync(join(project, '价格库', 'price.json'), JSON.stringify({ 组件: 1.0, 逆变器: 0.2 }));
  await call(pi, 'plugins.enable', { task, id: 'gate-demo' });
  hub.triggers.sync(true);
  const mine = hub.triggers.list(task);
  assert.deepEqual(mine.map((x) => [x.plugin, x.declId, x.kind]).sort(), [['gate-demo', 'price', 'tool'], ['gate-demo', 'reviews', 'glob']]);
  const price = mine.find((x) => x.declId === 'price')!;
  await rejectsCode(call(pi, 'triggers.remove', { id: price.id }), RpcErrorCode.invalidParams, /comes from plugin gate-demo; pause it instead/);
  await hub.triggers.check(price.id); // 基线
  faux.setResponses([() => fauxAssistantMessage('已重算。')]);
  writeFileSync(join(project, '价格库', 'price.json'), JSON.stringify({ 组件: 1.02, 逆变器: 0.2 }));
  assert.equal((await hub.triggers.check(price.id)).status, 'unchanged', '2% is below the 5% threshold');
  writeFileSync(join(project, '价格库', 'price.json'), JSON.stringify({ 组件: 1.1, 逆变器: 0.2 }));
  const r = await hub.triggers.check(price.id);
  assert.equal(r.status, 'fired', JSON.stringify(r));
  assert.match((r as { summary: string }).summary, /组件 1 → 1\.1（10\.0%）/);
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.text === '已重算。'), 'agent recomputes');

  // agent 自己建触发器（工具只能是只读 / 计算类）
  const made = await hub.workspace.act(task, { kind: 'trigger.create', title: '政策页', watch: { url: webUrl, every: '2h' }, say: '看看政策变了什么' }, undefined);
  assert.equal(made.status, 'done', made.text);
  const bad = await hub.workspace.act(task, { kind: 'trigger.create', title: '太频繁', watch: { url: `${webUrl}?x`, every: '5m' }, say: 'x' }, undefined);
  assert.equal(bad.status, 'failed');
  assert.match(bad.text, /at most every 60 minutes/);
  const list = await hub.workspace.act(task, { kind: 'trigger.list' }, undefined);
  assert.equal((list.result as { triggers: Trigger[] }).triggers.length, 3);
  const own = (made.result as Trigger).id;
  assert.equal((await hub.workspace.act(task, { kind: 'trigger.remove', id: own }, undefined)).status, 'done');
  // 停用插件：它声明的触发器一起消失
  await call(pi, 'plugins.disable', { task, id: 'gate-demo' });
  hub.triggers.sync(true);
  assert.equal(hub.triggers.list(task).length, 0);
  await host.whenSettled();
});

test('URL trigger: local server (allowPrivate), ETag → 304 is unchanged, new text fires with the added lines; SSRF refused without allowPrivate', async () => {
  const { task } = await newTask('政策监测', false);
  const t = await call<Trigger>(pi, 'triggers.create', { task, title: '省级电价政策', watch: { url: webUrl }, say: '判断是否影响收益测算' });
  assert.equal(t.everyMs, 6 * 3_600_000, 'URLs default to every 6 h');
  await hub.triggers.check(t.id);
  const before304 = notModified;
  assert.equal((await hub.triggers.check(t.id)).status, 'unchanged');
  assert.equal(notModified, before304 + 1, 'the second request carried If-None-Match');
  faux.setResponses([() => fauxAssistantMessage('政策有更新，已评估。')]);
  page = '<html><head><title>电价政策</title></head><body><p>第一条：机制电价 0.35 元。</p><p>第二条：2026 年起执行双情景。</p></body></html>';
  pageEtag = '"v2"';
  const r = await hub.triggers.check(t.id);
  assert.equal(r.status, 'fired', JSON.stringify(r));
  assert.match((r as { summary: string }).summary, /「电价政策」有更新，新增内容：第二条：2026 年起执行双情景。/);
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.text === '政策有更新，已评估。'), 'agent woken');
  assert.ok(pageHits >= 3);

  toolsCfg.web.allowPrivate = false;
  try {
    const e = await checkSettled(t.id);
    assert.equal(e.status, 'error');
    assert.match((e as { error: string }).error, /refusing to fetch 127\.0\.0\.1/);
    assert.match(hub.triggers.get(t.id)?.lastError ?? '', /refusing/);
  } finally {
    toolsCfg.web.allowPrivate = true;
  }
  await host.whenSettled();
});

test('wake cap: trigger wakes count toward the consecutive auto-wake cap; a user message resets it', async () => {
  const { task } = await newTask('连续触发', false);
  // 直接看 AgentWake 的计数（宿主照常处理这些通知）
  ack(12);
  const statuses: string[] = [];
  for (let i = 0; i < hub.agentWake.cap + 2; i += 1) statuses.push(hub.agentWake.wakeFor(task, { ref: 'trg_x', kind: 'trigger-test', text: `[触发] 第 ${i} 次` }, `cap-test:${i}`).status);
  assert.deepEqual(statuses, [...Array(hub.agentWake.cap).fill('posted'), 'capped', 'capped']);
  assert.equal(cards(task, 'agent-paused').length, 1);
  assert.equal(hub.agentWake.wakeFor(task, { ref: 'trg_x', kind: 'trigger-test', text: 'x' }, 'cap-test:0').status, 'capped');
  hub.agentWake.userSpoke(task);
  assert.equal(hub.agentWake.wakeFor(task, { ref: 'trg_x', kind: 'trigger-test', text: 'x' }, 'cap-test:0').status, 'duplicate', 'the same key is posted once');
  assert.equal(hub.agentWake.wakeFor(task, { ref: 'trg_x', kind: 'trigger-test', text: 'x' }, 'cap-test:new').status, 'posted');
  await until(() => hub.store.pendingCount('agent') === 0, 'notices handled');
  await host.whenSettled();
});

test('engine (fake hub): identical changes fire once; while a wake is pending the trigger is not checked; changes merge into the next check', async () => {
  const store = new HubStore(join(mkdtempSync(join(tmpdir(), 'ao-p3-eng-')), 'hub.db'));
  cleanups.push(() => store.close());
  const t = store.createTask({ title: 'fake', project: '/w', worktree: false, branch: undefined, user: 'u', driver: 's' });
  let files: { path: string; size: number; mtimeMs: number; hash: string }[] = [];
  const woken: string[] = [];
  let pending = false;
  const fakeHub: TriggersHub = {
    store,
    plugins: { triggersFor: () => [], enabledFor: () => [] } as unknown as TriggersHub['plugins'],
    workspaceExec: () => 'local',
    execOffline: () => false,
    callExec: async <T>() => ({ ok: true, files }) as T,
    say: () => undefined,
    notify: () => undefined,
    changed: () => undefined,
    wake: (_task, notice) => {
      woken.push(notice.text.split('\n')[0]!);
      return { status: 'posted', event: `e${woken.length}` };
    },
    wakePending: () => pending,
    web: () => ({ cfg: {}, deps: { fetch } }),
  };
  const eng = new TriggerEngine(fakeHub);
  const tr = eng.create(t.id, { title: '资料', watch: { glob: '*.pdf' }, say: '读新资料' }, 'test');
  assert.equal((await eng.check(tr.id)).status, 'baseline');
  files = [{ path: 'a.pdf', size: 1, mtimeMs: 1, hash: 'h1' }];
  assert.equal((await eng.check(tr.id)).status, 'fired');
  pending = true;
  files = [{ path: 'a.pdf', size: 1, mtimeMs: 1, hash: 'h1' }, { path: 'b.pdf', size: 1, mtimeMs: 1, hash: 'h2' }];
  assert.equal((await eng.check(tr.id)).status, 'pending', 'no check while the agent has not handled the last wake');
  files.push({ path: 'c.pdf', size: 1, mtimeMs: 1, hash: 'h3' });
  pending = false;
  const merged = await eng.check(tr.id);
  assert.equal(merged.status, 'fired');
  assert.equal((merged as { summary: string }).summary, '新增 b.pdf、c.pdf');
  assert.deepEqual(woken, ['[触发] 资料：新增 a.pdf', '[触发] 资料：新增 b.pdf、c.pdf']);
  assert.equal((await eng.check(tr.id)).status, 'unchanged');
  // 并发的检查合并成一次
  const [x, y] = await Promise.all([eng.check(tr.id), eng.check(tr.id)]);
  assert.deepEqual(x, y);
  assert.throws(() => eng.create(t.id, { title: '重复', watch: { glob: '*.pdf' }, say: 'x' }, 'test'), /already watches that/);
});
