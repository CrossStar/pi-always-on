// 平台能力（平台与领域插件的分工）：
// - 清单：工具的 model（输入 / 输出路径、scale、better）校验；x-platform 只对内置插件生效；
// - 平台内置插件（core-docs）每个工作区都启用、plugins.list 默认不列、不能停用、不能被安装的同 id 插件覆盖；
// - 平台工具（hub 侧）：params_table（插件数据结构的字段、单位换算、必填、来源 → TableData.sources、存 JSON、表格产出）、
//   compare（行数组 vs 工作区 CSV）、benchmark（直接查数据集）、sensitivity（调用插件声明了 model 的工具：敏感系数、
//   二分法临界值、相同输入只算一次）、scenarios（轴的组合、target）；
// - core-docs fill_mapped 用插件模板与映射填 Excel（hub 执行时补模板字节）；数值阈值触发器（value watch）超过阈值只触发一次；
// - tasks.create 不给 project 时在 exec 上建 <home>/ao-desk/<标题>；没有文件夹的工作区，files.* 给中文说明；
// - 工作区 agent（faux 模型）经 ws_sensitivity 拿到表格与临界值。
// Python 工具（data_values、fill_mapped、xlsx_read）需要 uv（没有时跳过那几项）。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Value } from 'typebox/value';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService, folderName } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { RpcError, RpcErrorCode, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { loadManifest, validateManifest } from '../src/kernel/plugins/manifest.ts';
import { findUv, PluginRuntime } from '../src/kernel/plugins/runtime.ts';
import { agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { buildParamsTable, compareTables, fieldsFromSchema, ModelRunner, sensitivity } from '../src/kernel/hub/platform.ts';
import { convertUnit, parseQuantity } from '../src/kernel/hub/units.ts';
import { TableData } from '../src/sdk/protocol.ts';
import { createAgentHost, type AgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import type { Artifact } from '../src/kernel/hub/artifacts.ts';
import { fakeHome } from './fixtures/tools.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(root, 'tests', 'fixtures', 'plugins', 'model-demo');
const UV = findUv(tmpdir(), process.env);
const noUv = UV === undefined ? 'uv is not installed; the core-docs Python tools need it' : false;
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

// ---------------------------------------------------------------------------
// 纯函数

test('units and quantities: money / power / energy / ratio, compound units, literal units only match themselves', () => {
  assert.equal(convertUnit(1.5, '亿元', '万元'), 15_000);
  assert.equal(convertUnit(0.52, '元/W', '元/kW'), 520);
  assert.equal(convertUnit(100, 'MW', 'kW'), 100_000);
  assert.equal(convertUnit(2.5, '亿kWh', '万kWh'), 25_000);
  assert.equal(convertUnit(45, '元/kW·a', '元/kW·年'), 45);
  assert.equal(convertUnit(1, 'MW', '万元'), undefined, 'different dimensions');
  assert.equal(convertUnit(3, '台', '套'), undefined, 'unknown units are literal');
  assert.deepEqual(parseQuantity('1,234.5 万元'), { value: 1234.5, unit: '万元' });
  assert.deepEqual(parseQuantity('约 100MW'), { value: 100, unit: 'MW' });
  assert.deepEqual(parseQuantity('3.5%'), { value: 3.5, unit: '%' });
  assert.equal(parseQuantity('不详'), undefined);
  assert.equal(folderName('新 工作区/测试:1'), '新 工作区_测试_1');
  assert.equal(folderName('  ..  '), '工作区');
  assert.equal(folderName('CON'), 'CON_');
});

test('params table (pure): schema conventions (x-unit / x-group / x-kind / required), unit conversion, enum problems, missing, sources parallel to rows', () => {
  const schema = JSON.parse(readFileSync(join(FIXTURE, 'schemas', 'params.json'), 'utf8')) as Rec;
  const fields = fieldsFromSchema(schema);
  assert.deepEqual(
    fields.map((f) => [f.key, f.type, f.unit ?? '', f.required === true, f.group ?? '']),
    [
      ['price', 'number', '元/kW', true, '价格'],
      ['cost', 'number', '元/kW', true, '价格'],
      ['volume', 'number', 'kW', true, '规模'],
      ['budget', 'number', '万元', false, '规模'],
      ['tax_rate', 'rate', '', false, '税费'],
      ['region', 'enum', '', false, ''],
    ],
  );
  const src = { file: '询价单.pdf', path: '资料/询价单.pdf', page: 3, quote: '单价 0.52 元/W', verified: true };
  const t = buildParamsTable(fields, { price: { value: '0.52 元/W', source: src }, volume: '100 MW', budget: { value: 1.5, unit: '亿元' }, tax_rate: '13%', region: '中部', extra: 1 }, '参数表');
  assert.deepEqual(t.params, { price: 520, volume: 100_000, budget: 15_000, tax_rate: 0.13, region: '中部' });
  assert.deepEqual(t.missing, [{ key: 'cost', label: '单位成本' }]);
  assert.deepEqual(t.unknown, ['extra']);
  assert.match(t.problems.join('\n'), /地区（region）：“中部” 不在可选值 东部 \/ 西部 里/);
  assert.match(t.conversions.join('\n'), /0\.52 元\/W → 520 元\/kW/);
  assert.equal(t.table.rows.length, 5);
  assert.equal(t.table.sources?.length, 5, 'sources parallel to rows');
  assert.deepEqual(t.table.sources?.[0], { value: src });
  assert.equal(t.table.rows.find((r) => r['key'] === 'tax_rate')?.['value'], 13, 'rates shown as %');
  assert.ok(Value.Check(TableData, t.table), 'matches the protocol TableData');
  assert.deepEqual(t.withoutSource, ['销量', '预算', '税率', '地区']);
});

test('compare (pure): matching by name / normalized name, amounts and %, flags over the threshold and one-sided items, total', () => {
  const r = compareTables(
    [{ name: '设备购置费', amount: 100 }, { name: '建安工程费', amount: 50 }, { name: '其他费用', amount: 10 }],
    [{ 名称: '设备购置费', amount: 103 }, { 名称: '建安 工程费（含道路）', amount: 60 }, { 名称: '预备费', amount: 5 }],
    { aLabel: '估算', bLabel: '概算', threshold: 0.05 },
  );
  assert.deepEqual(
    r.rows.map((x) => [x['name'], x['a'], x['b'], x['diff'], x['rate'], x['flag']]),
    [
      ['设备购置费', 100, 103, 3, 3, ''],
      ['建安工程费', 50, 60, 10, 20, '偏差超过 5%'],
      ['其他费用', 10, null, null, null, '概算无此项'],
      ['预备费', null, 5, null, null, '估算无此项'],
    ],
  );
  assert.deepEqual([r.total['a'], r.total['b'], r.total['rate'], r.total['flag']], [160, 168, 5, '']);
  assert.equal(r.flagged.length, 3);
  assert.match(r.summary, /概算较估算增加 8/);
  assert.ok(Value.Check(TableData, r.table));
});

test('sensitivity (pure, in-memory model): coefficients, bisection critical values, cache, run cap', async () => {
  let calls = 0;
  const runner = new ModelRunner(async (input) => {
    calls += 1;
    const p = (input['params'] ?? {}) as { price: number; cost: number; volume?: number };
    const v = p.volume ?? 100;
    return { ok: true, output: { indicators: { profit: v * (p.price - p.cost), margin: (p.price - p.cost) / p.price } }, stderrTail: '', durationMs: 1 };
  });
  const model = loadManifest(FIXTURE).tools![0]!.model!;
  const r = await sensitivity(runner, model, { base: { params: { price: 10, cost: 6 } }, range: [-0.1, 0.1], target: { output: 'indicators.profit', threshold: 200 } });
  const row = (r['rows'] as Rec[]).find((x) => x['variable'] === 'params.price' && x['change'] === -0.1)!;
  assert.equal((row['outputs'] as Rec)['indicators.profit'], 300);
  assert.equal((row['coefficient'] as Rec)['indicators.profit'], 2.5);
  const crit = Object.fromEntries((r['critical'] as Rec[]).map((c) => [c['variable'], c['change']]));
  assert.ok(Math.abs((crit['params.price'] as number) + 0.2) < 1e-4, String(crit['params.price']));
  assert.ok(Math.abs((crit['params.cost'] as number) - 1 / 3) < 1e-4, String(crit['params.cost']));
  assert.ok(Math.abs((crit['params.volume'] as number) + 0.5) < 1e-4, 'default base value for volume (100) from the model declaration');
  assert.equal(calls, runner.runs, 'every distinct input ran once');
  assert.ok(runner.hits > 0, 'identical inputs (e.g. ±10% in the range and in the critical search) come from the cache');
  const chart = r['chart'] as { series: { name: string; values: number[] }[]; x: { values: string[] } };
  assert.deepEqual(chart.series.map((s) => s.name), ['-10%', '+10%']);
  assert.equal(chart.x.values.length, 3);
  // 上限
  const tiny = new ModelRunner(async () => ({ ok: true, output: { indicators: { profit: 1, margin: 1 } }, stderrTail: '', durationMs: 1 }), { maxRuns: 3 });
  await assert.rejects(sensitivity(tiny, model, { base: { params: { price: 10, cost: 6 } } }), /超过上限 3/);
});

test('manifest: model declarations are validated; x-platform must be boolean', () => {
  const m = loadManifest(FIXTURE);
  assert.deepEqual(m.tools![0]!.model!.outputs[1], { path: 'indicators.margin', label: '利润率', unit: '%', better: 'higher', scale: 100 });
  const raw = JSON.parse(readFileSync(join(FIXTURE, 'plugin.json'), 'utf8')) as Rec;
  const tool = (raw['tools'] as Rec[])[0]!;
  tool['risk'] = 'write';
  tool['model'] = { inputs: [{ path: 'a b', label: '' }, { path: 'x', label: 'x', default: 'one' }], outputs: [{ path: 'y', label: 'y', better: 'more', scale: 0 }], extra: 1 };
  raw['x-platform'] = 'yes';
  assert.throws(
    () => validateManifest(raw, FIXTURE),
    (e: Error) =>
      /model：会改写文件的工具（risk write）不能声明为模型/.test(e.message) &&
      /model\.inputs\[0\]\.path 必须是点分隔的路径/.test(e.message) &&
      /model\.inputs\[0\]\.label 必须是非空字符串/.test(e.message) &&
      /model\.inputs\[1\]\.default 必须是数字/.test(e.message) &&
      /model\.outputs\[0\]\.better 必须是 higher 或 lower/.test(e.message) &&
      /model\.outputs\[0\]\.scale 必须是非 0 的数字/.test(e.message) &&
      /model：不认识的字段 extra/.test(e.message) &&
      /x-platform 必须是布尔值/.test(e.message),
  );
});

// ---------------------------------------------------------------------------
// hub：本地 exec 上的平台工具

let hub: HubService;
let host: AgentHost;
let faux: ReturnType<typeof fauxProvider>;
let hubHome: string;
let call: <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown) => Promise<T>;
const pi = fakePeer();
const ui = fakePeer({ clientClass: 'local-ui' });

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  hubHome = mkdtempSync(join(tmpdir(), 'ao-platform-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-platform-exec-'));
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
  if (UV !== undefined) {
    // uv 缓存链接到本机已有的缓存，不再下载一遍依赖
    mkdirSync(join(execHome, 'cache'), { recursive: true });
    symlinkSync(execFileSync(UV, ['cache', 'dir'], { encoding: 'utf8' }).trim(), join(execHome, 'cache', 'uv'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const runtime = new PluginRuntime({ home: execHome });
  hub = new HubService({
    dbPath: join(hubHome, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...runtime.handlers(), ...agentToolHandlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
    agentEnabled: true,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
    plugins: { builtinDirs: [join(root, 'plugins')] },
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
  await call(ui, 'session.hello', { sessionId: 'ui:main', kind: 'ui', presence: 'away' });
  await call(pi, 'plugins.install', { source: FIXTURE });
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function newTask(title: string, enable = true): Promise<{ task: string; project: string }> {
  const project = mkdtempSync(join(tmpdir(), 'ao-platform-proj-'));
  const task = (await call<{ id: string }>(pi, 'tasks.create', { title, project })).id;
  if (enable) await call(pi, 'plugins.enable', { task, id: 'model-demo' });
  return { task, project };
}

const platform = (task: string, op: string, args: Rec) => hub.workspace.act(task, { kind: 'platform', op: op as 'compare', args }, undefined);

test('platform built-ins: core-docs is always on, hidden from plugins.list, cannot be disabled or shadowed; plugins are off until enabled', async () => {
  const { task } = await newTask('平台能力', false);
  const list = await call<{ id: string }[]>(ui, 'plugins.list', {});
  assert.deepEqual(list.map((p) => p.id), ['model-demo'], 'only real plugins are listed');
  const all = await call<{ id: string; platform?: boolean; builtin: boolean }[]>(ui, 'plugins.list', { includeHidden: true });
  assert.deepEqual(all.map((p) => [p.id, p.platform === true]), [['core-docs', true], ['model-demo', false]]);
  const info = hub.workspace.info(task);
  assert.deepEqual(info.plugins?.map((p) => [p.id, p.platform === true]), [['core-docs', true]], 'a new workspace has the platform but not the plugin');
  assert.match(info.pluginPrompt ?? '', /【平台能力】/);
  const err = await call(pi, 'plugins.disable', { task, id: 'core-docs' }).catch((e: unknown) => e);
  assert.ok(err instanceof RpcError && err.code === RpcErrorCode.invalidParams && /平台能力/.test(err.message));
  // 同 id 的插件不能装来覆盖平台能力
  const shadow = mkdtempSync(join(tmpdir(), 'ao-platform-shadow-'));
  cpSync(FIXTURE, shadow, { recursive: true });
  const m = JSON.parse(readFileSync(join(shadow, 'plugin.json'), 'utf8')) as Rec;
  m['id'] = 'core-docs';
  m['x-platform'] = true;
  delete m['datasets'];
  writeFileSync(join(shadow, 'plugin.json'), JSON.stringify(m));
  await assert.rejects(call(pi, 'plugins.install', { source: shadow }), /平台能力，不能用安装的插件覆盖/);
  // 安装的插件写 x-platform 不生效：仍是普通插件
  const other = mkdtempSync(join(tmpdir(), 'ao-platform-other-'));
  cpSync(FIXTURE, other, { recursive: true });
  const o = JSON.parse(readFileSync(join(other, 'plugin.json'), 'utf8')) as Rec;
  o['id'] = 'sneaky';
  o['x-platform'] = true;
  delete o['datasets'];
  writeFileSync(join(other, 'plugin.json'), JSON.stringify(o));
  await call(pi, 'plugins.install', { source: other });
  assert.ok((await call<{ id: string }[]>(ui, 'plugins.list', {})).some((p) => p.id === 'sneaky'));
  assert.ok(!hub.plugins.enabledFor(task).some((p) => p.id === 'sneaky'));
  await call(pi, 'plugins.remove', { id: 'sneaky' });
});

test('params_table: fields from the plugin schema, conversion, missing, saved JSON for plugin tools, table artifact with sources', async () => {
  const { task, project } = await newTask('参数表');
  const src = { file: '询价单.pdf', page: 3, quote: '单价 0.52 元/W' };
  const r = await platform(task, 'params_table', { schema: 'model-demo/params', values: { price: { value: '0.52 元/W', source: src }, volume: '100 MW', tax_rate: '13%' }, save: true });
  assert.equal(r.status, 'done', r.text);
  assert.match(r.text, /整理参数表：model-demo\/params/);
  const out = r.result as Rec;
  assert.deepEqual(out['params'], { price: 520, volume: 100_000, tax_rate: 0.13 });
  assert.deepEqual(out['missing'], [{ key: 'cost', label: '单位成本' }]);
  assert.equal(out['saved'], '输出/参数表.json');
  const saved = JSON.parse(readFileSync(join(project, '输出', '参数表.json'), 'utf8')) as { params: Rec };
  assert.deepEqual(saved.params['price'], { value: 520, source: { file: '询价单.pdf', page: 3, quote: '单价 0.52 元/W' } });
  const art = out['artifact'] as { id: string; version: number };
  const a = hub.artifacts.get(art.id) as Artifact;
  assert.equal(a.type, 'table');
  assert.equal(a.title, '利润模型参数表');
  assert.deepEqual(a.table?.sources?.[0], { value: src });
  // 第二次：base 读已存的参数，补上 cost；同标题的产出出新版本
  const r2 = await platform(task, 'params_table', { schema: 'model-demo/params', base: '输出/参数表.json', values: { cost: '300' } });
  assert.equal(r2.status, 'done', r2.text);
  assert.deepEqual((r2.result as Rec)['missing'], []);
  assert.equal(((r2.result as Rec)['artifact'] as { version: number }).version, 2);
  // 错误：没有字段来源、没有启用的插件
  const bad = await platform(task, 'params_table', { values: { a: 1 } });
  assert.equal(bad.status, 'failed');
  assert.match(bad.text, /需要 schema/);
  const { task: other } = await newTask('没启用', false);
  assert.match((await platform(other, 'params_table', { schema: 'model-demo/params', values: { price: 1 } })).text, /没有在这个工作区启用/);
});

test('compare and benchmark: a row array against a CSV in the workspace; benchmark queries the plugin dataset itself', async () => {
  const { task, project } = await newTask('对比与对标');
  mkdirSync(join(project, '资料'));
  writeFileSync(join(project, '资料', '概算.csv'), '名称,amount\n设备购置费,103\n建安 工程费,60\n预备费,5\n');
  const c = await platform(task, 'compare', { a: [{ name: '设备购置费', amount: 100 }, { name: '建安工程费', amount: 50 }, { name: '其他费用', amount: 10 }], b: '资料/概算.csv', a_label: '估算', b_label: '概算', title: '估算与概算对比' });
  assert.equal(c.status, 'done', c.text);
  const cr = c.result as Rec;
  assert.equal((cr['flagged'] as Rec[]).length, 3);
  assert.equal(hub.artifacts.get(String((cr['artifact'] as Rec)['id']))?.title, '估算与概算对比');
  const b = await platform(task, 'benchmark', { dataset: 'unit-costs', where: { kind: '风电' }, metrics: [{ column: 'unit_cost', value: 5300 }] });
  assert.equal(b.status, 'done', b.text);
  const st = ((b.result as Rec)['stats'] as Rec[])[0]!;
  assert.deepEqual([st['n'], st['p25'], st['median'], st['p75'], st['position'], st['flag'], st['indicator']], [5, 4500, 4800, 5200, 80, '高于 P75', '单位造价（元/kW）']);
  assert.match(String((b.result as Rec)['summary']), /与单位造价库对标（5 个样本）：单位造价（元\/kW） 5300 高于 P75/);
  assert.match((await platform(task, 'benchmark', { dataset: 'unit-costs', metrics: [{ column: 'kind', value: 1 }] })).text, /kind 不是数字列/);
});

test('sensitivity / scenarios on a plugin model tool (node tool on the exec): critical values by bisection, identical inputs run once, artifacts and saved JSON', async () => {
  const { task, project } = await newTask('敏感性');
  const base = { params: { price: 10, cost: 6, volume: 100 } };
  const r = await platform(task, 'sensitivity', { tool: 'model_demo__profit', base, range: [-0.1, 0.1], target: { output: 'indicators.profit', threshold: 200 }, title: '利润敏感性', save: '输出/敏感性.json' });
  assert.equal(r.status, 'done', r.text);
  assert.match(r.text, /敏感性分析：利润测算/);
  const out = r.result as Rec;
  const crit = Object.fromEntries((out['critical'] as Rec[]).map((c) => [c['variable'], c['change']]));
  assert.ok(Math.abs((crit['params.price'] as number) + 0.2) < 1e-4);
  assert.ok(Math.abs((crit['params.cost'] as number) - 1 / 3) < 1e-4);
  assert.ok(Math.abs((crit['params.volume'] as number) + 0.5) < 1e-4);
  const runs = out['runs'] as { total: number; cached: number; failed: number };
  const calls = readFileSync(join(project, '.calls'), 'utf8').trim().split('\n');
  assert.equal(calls.length, runs.total, 'the tool ran once per distinct input');
  assert.equal(new Set(calls).size, calls.length, 'no input ran twice');
  assert.ok(runs.cached > 0);
  assert.equal(runs.failed, 0);
  // 表格：利润率按 scale 100 显示为 %
  const t = out['table'] as { columns: { label: string }[]; rows: Rec[] };
  assert.ok(t.columns.some((c) => c.label === '利润率（%）'));
  assert.equal(t.rows[0]!['o1'], 40);
  const arts = out['artifacts'] as Record<string, { id: string }>;
  assert.equal(hub.artifacts.get(arts['chart']!.id)?.type, 'chart');
  assert.equal(hub.artifacts.get(arts['critical']!.id)?.title, '利润敏感性（临界值）');
  assert.ok(existsSync(join(project, '输出', '敏感性.json')));
  // 情景：两个轴的组合
  const s = await platform(task, 'scenarios', {
    tool: 'model_demo__profit',
    base,
    axes: [
      { path: 'scenario.market', values: ['normal', 'weak'], labels: ['正常', '疲软'] },
      { path: 'params.volume', values: [100, 200] },
    ],
    target: { output: 'indicators.profit', threshold: 350 },
  });
  assert.equal(s.status, 'done', s.text);
  const rows = ((s.result as Rec)['table'] as { rows: Rec[] }).rows;
  assert.deepEqual(rows.map((x) => [x['a0'], x['a1'], x['o0'], x['meets']]), [['正常', '100', 400, '是'], ['正常', '200', 800, '是'], ['疲软', '100', 300, '否'], ['疲软', '200', 600, '是']]);
  // 没有 model 的工具、写工具：说明清楚
  const bad = await hub.workspace.act(task, { kind: 'platform', op: 'sensitivity', args: { tool: 'core_docs__doc_read', base: {} } }, undefined).catch((e: unknown) => e);
  assert.ok(bad instanceof RpcError && /没有声明 model/.test(bad.message), String(bad));
});

test('fill_mapped with a plugin template (hub supplies the template and its map); xlsx_read reads the values back', { skip: noUv }, async () => {
  const { task, project } = await newTask('出表');
  await call(pi, 'session.presence', { presence: 'present' });
  try {
    const data = { project: '甲项目', indicators: { profit: 400, margin: 0.4 }, items: [{ name: 'a', amount: 1 }, { name: 'b', amount: 3 }] };
    writeFileSync(join(project, '结果.json'), JSON.stringify(data));
    const r = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'core-docs', tool: 'fill_mapped', input: { plugin_template: 'model-demo/report', data_file: '结果.json', out: '输出/利润汇总.xlsx' } }, undefined);
    assert.equal(r.status, 'done', r.text);
    const out = (r.result as { output: Rec }).output;
    assert.equal(out['out'], '输出/利润汇总.xlsx');
    assert.equal(out['tag'], 'report');
    assert.deepEqual(out['missing'], []);
    assert.equal(out['written'], 7);
    const back = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'core-docs', tool: 'xlsx_read', input: { path: '输出/利润汇总.xlsx', sheet: '汇总', cells: ['B1', 'B2', 'B3'] } }, undefined);
    assert.equal(back.status, 'done', back.text);
    const bo = (back.result as { output: Rec }).output;
    assert.deepEqual(bo['cells'], { B1: '甲项目', B2: 400, B3: 0.4 });
    assert.ok((bo['formulas'] as number) >= 1, 'the template formula is kept');
    const bad = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'core-docs', tool: 'fill_mapped', input: { plugin_template: 'model-demo/nope', data: data } }, undefined);
    assert.equal(bad.status, 'failed');
    assert.match(bad.text, /没有模板 nope/);
  } finally {
    await call(pi, 'session.presence', { presence: 'away' });
  }
});

test('threshold trigger (value watch): a price column keyed by device, latest by date; +3% does not fire, +8% fires once, then the new baseline holds', { skip: noUv }, async () => {
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage('知道了。')));
  const { task, project } = await newTask('价格监测', false);
  mkdirSync(join(project, '价格库'));
  const write = (p: number): void =>
    writeFileSync(join(project, '价格库', '价格.csv'), `设备,规格,单价,日期\n风机,6MW,${p},2025-01-01\n风机,6MW,1600,2024-06-01\n塔筒,,9000,2025-01-01\n`);
  write(1650);
  assert.throws(() => hub.triggers.create(task, { title: 'x', watch: { value: '价格库/*.csv', threshold: 0.05 }, say: 'y' }, 'agent'), /需要 cell.*或 column/);
  // 文件监测带上 value 专用字段（严格函数调用的默认值）：忽略这些字段，照常建文件监测
  const fileTrig = hub.triggers.create(task, { title: '文件监测', watch: { glob: '作业/*.docx', column: '', threshold: 0, key: [] }, say: 'y' }, 'agent');
  assert.deepEqual(fileTrig.watch, { glob: '作业/*.docx' });
  const t = hub.triggers.create(task, { title: '设备价格', watch: { value: '价格库/*.csv', column: '单价', key: ['设备', '规格'], latest: '日期', threshold: 5 }, say: '按新价格重算' }, 'agent');
  assert.equal(t.kind, 'value');
  assert.equal((t.watch as { threshold: number }).threshold, 0.05, '5 means 5%');
  assert.equal((await hub.triggers.check(t.id)).status, 'baseline');
  write(1650 * 1.03);
  assert.equal((await hub.triggers.check(t.id)).status, 'unchanged');
  write(1650 * 1.08);
  const fired = await hub.triggers.check(t.id);
  assert.equal(fired.status, 'fired', JSON.stringify(fired));
  assert.match((fired as { summary: string }).summary, /^1 项变化超过 5%：风机\|6MW 1650→1782（\+8%）$/);
  // 同一变化不再触发（叫醒还没处理时是 pending，处理后是 unchanged）
  const again = await hub.triggers.check(t.id);
  assert.notEqual(again.status, 'fired');
});

test('tasks.create without a project: the client gets <home>/ao-desk/<title> on the exec (unique); folder-less workspaces get an actionable Chinese error from files.*', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-platform-home-'));
  const restoreHome = fakeHome(home);
  let a: { id: string };
  let b: { id: string };
  let c: { id: string };
  try {
    a = await call<{ id: string }>(ui, 'tasks.create', { title: '新 项目/一期' });
    b = await call<{ id: string }>(ui, 'tasks.create', { title: '新 项目/一期' });
    // 产品设置 hub.workspaceDirName：换父目录名（默认 ao-desk）
    hub.config.workspaceDirName = 'My Product';
    c = await call<{ id: string }>(ui, 'tasks.create', { title: '另一个' });
  } finally {
    delete hub.config.workspaceDirName;
    restoreHome();
  }
  assert.equal(hub.store.task(c.id)?.project, join(home, 'My Product', '另一个'));
  assert.equal(hub.store.task(a.id)?.project, join(home, 'ao-desk', '新 项目_一期'));
  assert.equal(hub.store.task(b.id)?.project, join(home, 'ao-desk', '新 项目_一期 (2)'));
  assert.ok(existsSync(join(home, 'ao-desk', '新 项目_一期 (2)')));
  const up = await call<{ path: string }>(ui, 'files.upload', { task: a.id, name: 'x.txt', data: Buffer.from('x').toString('base64') });
  assert.equal(up.path, 'x.txt');
  // 终端里的 pi 会话仍用它的当前目录
  const p = await call<{ id: string }>(pi, 'tasks.create', { title: '终端' });
  assert.equal(hub.store.task(p.id)?.project, hubHome);
  // 没有文件夹的工作区（旧数据）
  const bare = hub.store.createTask({ title: '旧工作区', project: undefined, worktree: false, branch: undefined, user: 'owner', driver: 's_pi' });
  await assert.rejects(call(ui, 'files.list', { task: bare.id }), /工作区「旧工作区」没有文件夹，不能列出或添加文件/);
});

test('workspace agent (faux model): ws_sensitivity reaches the model as a table with critical values; the prompt lists model tools', async () => {
  const { task } = await newTask('敏感性对话');
  let first = '';
  let afterTool = '';
  const respond = (context: unknown): ReturnType<typeof fauxAssistantMessage> => {
    const ctx = JSON.stringify(context);
    if (!ctx.includes(`task=\\"${task}\\"`)) return fauxAssistantMessage('知道了。');
    if (!ctx.includes('临界值：')) {
      first = ctx;
      return fauxAssistantMessage(fauxToolCall('ws_sensitivity', { tool: 'model_demo__profit', base: { params: { price: 10, cost: 6, volume: 100 } }, variables: ['params.price'], range: [-0.1, 0.1], target: { output: 'indicators.profit', threshold: 200 } }), toolUse);
    }
    afterTool = ctx;
    return fauxAssistantMessage('单价下降 20% 时利润降到 200。');
  };
  faux.setResponses(Array.from({ length: 8 }, () => respond));
  await call(ui, 'agent.post', { task, text: '做一下单价的敏感性，利润底线 200' });
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.role === 'agent' && m.text.startsWith('单价下降')), 'agent reply');
  assert.match(first, /ws_sensitivity/);
  assert.match(first, /model_demo__profit（输入 params\.price=单价/, 'the plugin prompt lists the model tool');
  assert.match(afterTool, /临界值：/);
  assert.match(afterTool, /单价 \| -20%/);
  await host.whenSettled();
});
