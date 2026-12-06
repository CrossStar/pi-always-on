// P4 数据集（ao-desk design/plugins.md §3 C9，D48）：
// - DatasetStore：表结构校验、取值规整（数字、日期、是否）、主键 upsert（只改给出的列）、结构化查询（where / select / orderBy / 分页）、
//   stats（中位数、四分位、分组）、CSV 导入（列名、“列名（单位）”、引号、整批不合格不写、replace）与导出、删除要条件；
// - 插件声明的数据集：安装时建立并导入 seed；清单校验；
// - 工作区 agent 的 ws_dataset：读直接做；写在用户不在时发审批（批准后执行）、授权 dataset.write 直接做、cite 直接做、
//   agentWritable 的插件数据集直接写；faux 模型经 ws_dataset stats 对标；
// - 网关：手机只能 list / get / export（白名单与本人级检查）。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { RpcError, RpcErrorCode, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { loadManifest } from '../src/kernel/plugins/manifest.ts';
import { PluginRuntime } from '../src/kernel/plugins/runtime.ts';
import { REMOTE_DEVICE_METHODS } from '../src/kernel/relay/hub-relay.ts';
import { DatasetStore, type Dataset } from '../src/kernel/datasets/store.ts';
import { checkDatasetSchema, parseCsv } from '../src/kernel/datasets/schema.ts';
import { createAgentHost, type AgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import { renderDataset } from '../src/agent-host/format.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(root, 'tests', 'fixtures', 'plugins', 'dataset-demo');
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

const SCHEMA = {
  columns: [
    { key: 'project', label: '项目', type: 'text' },
    { key: 'province', label: '省份', type: 'text' },
    { key: 'year', label: '年份', type: 'number' },
    { key: 'unit_cost', label: '单位造价', type: 'number', unit: '元/kW' },
    { key: 'storage', label: '含储能', type: 'bool' },
    { key: 'cod', label: '投产日期', type: 'date' },
  ],
  key: ['project'],
};

// ---------------------------------------------------------------------------

test('DatasetStore: schema checks, typed upsert by key, structured query, stats, CSV import / export, delete needs where', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-ds-unit-'));
  const db = new DatabaseSync(join(dir, 'hub.db'));
  const ds = new DatasetStore(db, join(dir, 'datasets'));
  cleanups.push(() => {
    ds.close();
    db.close();
  });
  // 表结构
  assert.deepEqual(checkDatasetSchema({ columns: [] }).problems, ['schema.columns 必须是非空数组']);
  const bad = checkDatasetSchema({ columns: [{ key: 'a', type: 'money' }, { key: 'A', type: 'text' }, { key: '_id' }], key: ['b'], extra: 1 }).problems.join('\n');
  assert.match(bad, /不认识的字段 extra/);
  assert.match(bad, /type 必须是 text、number、date 或 bool/);
  assert.match(bad, /key A 重复（不区分大小写）/);
  assert.match(bad, /columns\[2\]\.key 必须是字母/);
  assert.match(bad, /schema\.key：没有列 b/);
  assert.throws(() => ds.create({ id: 'Bad Id', title: 'x', schema: SCHEMA, createdBy: 't' }), /id 必须是小写字母开头/);

  const d = ds.create({ id: 'fa', title: '决算指标', schema: SCHEMA, createdBy: 't' });
  assert.equal(d.rows, 0);
  assert.ok(existsSync(join(dir, 'datasets', 'fa.sqlite')), 'data in <home>/datasets/<id>.sqlite');
  assert.throws(() => ds.create({ id: 'fa', title: 'again', schema: SCHEMA, createdBy: 't' }), /已经存在/);

  // upsert：规整取值；有主键时更新给出的列
  const r1 = ds.upsert('fa', [
    { project: '甲', province: '江苏', year: '2021', unit_cost: '6,200', storage: '否', cod: '2021/12/3' },
    { project: '乙', province: '江苏', year: 2022, unit_cost: 5800, storage: true, cod: '2022-11' },
    { project: '丙', province: '内蒙古', year: 2022, unit_cost: 5100, storage: false },
    { project: '丁', province: '河北', year: 2023, unit_cost: 3600 },
  ]);
  assert.deepEqual([r1.inserted, r1.updated, r1.rows], [4, 0, 4]);
  const r2 = ds.upsert('fa', [{ project: '甲', unit_cost: 6000 }, { project: '戊', province: '内蒙古', year: 2023, unit_cost: 4800 }]);
  assert.deepEqual([r2.inserted, r2.updated, r2.rows], [1, 1, 5]);
  const jia = ds.query('fa', { where: { project: '甲' } }).rows[0]!;
  assert.deepEqual(jia, { project: '甲', province: '江苏', year: 2021, unit_cost: 6000, storage: false, cod: '2021-12-03' }, 'partial update keeps the other columns');
  assert.throws(() => ds.upsert('fa', [{ project: '己', unit_cost: '很贵' }]), /rows\[0\]\.unit_cost（number）："很贵" 不是合法的数字/);
  assert.throws(() => ds.upsert('fa', [{ province: '江苏' }]), /主键列 project 不能为空/);
  assert.throws(() => ds.upsert('fa', [{ project: '己', price: 1 }]), /没有列 price/);
  assert.equal(ds.get('fa')!.rows, 5, 'a bad batch writes nothing');

  // 查询
  const q = ds.query('fa', { where: { year: [{ op: '>=', value: 2022 }, { op: '<', value: 2024 }], province: ['江苏', '内蒙古'] }, select: ['project', 'unit_cost'], orderBy: ['-unit_cost'] });
  assert.deepEqual(q.rows, [{ project: '乙', unit_cost: 5800 }, { project: '丙', unit_cost: 5100 }, { project: '戊', unit_cost: 4800 }]);
  assert.equal(q.total, 3);
  assert.deepEqual(q.columns.map((c) => c.key), ['project', 'unit_cost']);
  assert.deepEqual(ds.query('fa', { where: { province: { op: 'like', value: '蒙' } } }).rows.map((r) => r['project']), ['丙', '戊']);
  assert.deepEqual(ds.query('fa', { where: { storage: true } }).rows.map((r) => r['project']), ['乙']);
  assert.deepEqual(ds.query('fa', { where: { cod: null } }).rows.map((r) => r['project']), ['丙', '丁', '戊']);
  const pg = ds.query('fa', { orderBy: '年份 desc', limit: 2, offset: 1 });
  assert.equal(pg.rows.length, 2);
  assert.equal(pg.truncated, true);
  assert.throws(() => ds.query('fa', { where: { year: { op: 'between', value: 1 } } }), /op 必须是/);
  assert.throws(() => ds.query('fa', { where: { "year; DROP TABLE rows": 1 } }), /没有列/);
  assert.equal(ds.query('fa', { limit: 99_999 }).limit, 2_000, 'limit is capped at 2000');

  // stats（对标）
  const st = ds.stats('fa', { column: 'unit_cost' });
  assert.deepEqual([st.count, st.min, st.max, st.median, st.p25, st.p75, st.unit], [5, 3600, 6000, 5100, 4800, 5800, '元/kW']);
  assert.equal(st.mean, (6000 + 5800 + 5100 + 3600 + 4800) / 5);
  const byProv = ds.stats('fa', { column: 'unit_cost', groupBy: 'province' });
  assert.deepEqual(byProv.groups?.map((g) => [g.group, g.count, g.median]), [['江苏', 2, 5900], ['内蒙古', 2, 4950], ['河北', 1, 3600]]);
  assert.throws(() => ds.stats('fa', { column: 'province' }), /stats 需要数字列/);
  assert.match(renderDataset('stats', byProv), /列 unit_cost（元\/kW）：个数 5，最小 3600，P25 4800，中位数 5100，/);
  assert.match(renderDataset('stats', byProv), /\n  江苏：个数 2，最小 5800/);

  // CSV：列名 / “列名（单位）”表头、引号里的逗号、整批不合格不写、replace
  assert.deepEqual(parseCsv('\ufeffa,b\r\n"x,1","say ""hi"""\r\n\r\n'), [['a', 'b'], ['x,1', 'say "hi"']]);
  const imp = ds.importCsv('fa', '项目,省份,单位造价（元/kW）,含储能\n"己,二期",江苏,6600,是\n甲,江苏,6100,\n', 'append');
  assert.deepEqual([imp.inserted, imp.updated, imp.rows], [1, 1, 6]);
  assert.throws(() => ds.importCsv('fa', '项目,单位造价\n庚,abc\n辛,1\n', 'append'), /第 2 行\.unit_cost/);
  assert.throws(() => ds.importCsv('fa', '项目,造价指数\n庚,1\n', 'append'), /不认识的列：造价指数/);
  assert.equal(ds.get('fa')!.rows, 6);
  const exp = ds.exportCsv('fa', { province: '江苏' });
  assert.equal(exp.rows, 3);
  assert.match(exp.csv, /^项目,省份,年份,单位造价,含储能,投产日期\r\n甲,江苏,2021,6100,false,2021-12-03\r\n/);
  assert.match(exp.csv, /"己,二期",江苏,,6600,true,/);
  const back = ds.create({ id: 'fa-copy', title: '副本', schema: SCHEMA, createdBy: 't' });
  assert.equal(ds.importCsv(back.id, ds.exportCsv('fa').csv, 'append').rows, 6, 'export → import round trip');
  assert.equal(ds.importCsv(back.id, '项目\n唯一\n', 'replace').rows, 1, 'replace clears first');

  // 删除
  assert.throws(() => ds.delete('fa', {}), /delete needs where/);
  assert.deepEqual(ds.delete('fa', { province: '河北' }), { id: 'fa', deleted: 1, rows: 5 });
  assert.ok(ds.remove('fa-copy'));
  assert.ok(!existsSync(join(dir, 'datasets', 'fa-copy.sqlite')));
});

test('manifest: datasets are validated (schema, seed file, agentWritable)', () => {
  const m = loadManifest(FIXTURE);
  assert.deepEqual(m.datasets?.map((d) => [d.id, d.seed, d.agentWritable === true, d.schema.key]), [
    ['final-accounts', 'data/final-accounts.csv', false, ['project']],
    ['price-cache', undefined, true, ['item']],
  ]);
  const dir = mkdtempSync(join(tmpdir(), 'ao-ds-bad-'));
  cpSync(FIXTURE, dir, { recursive: true });
  const bad = JSON.parse(JSON.stringify(m)) as Rec;
  const list = bad['datasets'] as Rec[];
  list[0]!['seed'] = 'data/没有.csv';
  list[1]!['schema'] = { columns: [{ key: 'item', type: 'blob' }] };
  list[1]!['agentWritable'] = 'yes';
  list.push({ id: 'Final', title: '' });
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(bad));
  assert.throws(
    () => loadManifest(dir),
    (e: Error) =>
      /datasets\[0\]\.seed data\/没有\.csv：文件不存在/.test(e.message) &&
      /datasets\[1\]\.schema\.columns\[0\]\.type 必须是/.test(e.message) &&
      /datasets\[1\]\.agentWritable 必须是布尔值/.test(e.message) &&
      /datasets\[2\]\.id 必须是小写字母开头/.test(e.message) &&
      /datasets\[2\]\.schema 必须是/.test(e.message),
  );
});

// ---------------------------------------------------------------------------
// hub：插件数据集、agent 动作的风险判定、网关权限、faux 模型

let hub: HubService;
let host: AgentHost;
let faux: ReturnType<typeof fauxProvider>;
let hubHome: string;
let call: <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown) => Promise<T>;
const pi = fakePeer();
const phone = fakePeer({ clientClass: 'remote-device', deviceId: 'd_phone' });
const ui = fakePeer({ clientClass: 'local-ui' });

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  hubHome = mkdtempSync(join(tmpdir(), 'ao-ds-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-ds-exec-'));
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
  hub = new HubService({
    dbPath: join(hubHome, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...runtime.handlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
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

async function newTask(title: string): Promise<string> {
  const project = mkdtempSync(join(tmpdir(), 'ao-ds-proj-'));
  return (await call<{ id: string }>(pi, 'tasks.create', { title, project })).id;
}

test('plugin-declared datasets are created on install with their seed rows; phones may only list / get / export', async () => {
  const list = await call<Dataset[]>(phone, 'datasets.list', {});
  const fa = list.find((d) => d.id === 'final-accounts')!;
  assert.equal(fa.rows, 6);
  assert.equal(fa.plugin, 'dataset-demo');
  assert.equal(fa.agentWritable, false);
  assert.equal(list.find((d) => d.id === 'price-cache')?.agentWritable, true);
  assert.ok(existsSync(join(hubHome, 'datasets', 'final-accounts.sqlite')));
  assert.ok(ui.notes.some((n) => n.method === 'changed' && n.params['kind'] === 'dataset' && n.params['id'] === 'final-accounts'));
  const got = await call<{ rows: Rec[]; total: number }>(phone, 'datasets.get', { id: 'final-accounts', where: { storage: true }, orderBy: 'year' });
  assert.deepEqual(got.rows.map((r) => [r['project'], r['cod']]), [['乙风电', '2022-11'], ['丁光伏', '2023'], ['戊风电', '2023-09-01']]);
  assert.match((await call<{ csv: string }>(phone, 'datasets.export', { id: 'final-accounts' })).csv, /^项目,省份,年份,容量,单位造价,含储能,投产日期\r\n/);
  // 再次安装 / 启用不会重复导入 seed
  const task = await newTask('重复启用');
  await call(pi, 'plugins.enable', { task, id: 'dataset-demo' });
  assert.equal((await call<Dataset[]>(pi, 'datasets.list', {})).find((d) => d.id === 'final-accounts')?.rows, 6);

  for (const m of ['datasets.list', 'datasets.get', 'datasets.export']) assert.ok(REMOTE_DEVICE_METHODS.includes(m), m);
  for (const m of ['datasets.create', 'datasets.import', 'datasets.remove']) assert.ok(!REMOTE_DEVICE_METHODS.includes(m), m);
  await rejectsCode(call(phone, 'datasets.create', { id: 'x', title: 'x', schema: SCHEMA }), RpcErrorCode.denied, /owner-only/);
  await rejectsCode(call(phone, 'datasets.import', { id: 'final-accounts', csv: '项目\n甲\n' }), RpcErrorCode.denied, /owner-only/);
  await rejectsCode(call(phone, 'datasets.remove', { id: 'final-accounts' }), RpcErrorCode.denied, /owner-only/);
  await rejectsCode(call(pi, 'datasets.remove', { id: 'final-accounts' }), RpcErrorCode.conflict, /declared by plugin dataset-demo/);
  await rejectsCode(call(pi, 'datasets.import', { id: 'final-accounts', path: 'relative.csv' }), RpcErrorCode.invalidParams, /absolute path/);
  // hub 机器上的 GB18030 CSV
  const csvPath = join(hubHome, '价格.csv');
  writeFileSync(csvPath, Buffer.from([...Buffer.from('item,price\n'), 0xd7, 0xe9, 0xbc, 0xfe, ...Buffer.from(',0.9\n')]));
  const imp = await call<{ inserted: number }>(pi, 'datasets.import', { id: 'price-cache', path: csvPath, mode: 'replace' });
  assert.equal(imp.inserted, 1);
  assert.deepEqual((await call<{ rows: Rec[] }>(pi, 'datasets.get', { id: 'price-cache' })).rows, [{ item: '组件', price: 0.9 }]);
});

test('ws dataset actions: reads are direct; writes ask while the user is away (approval executes), a dataset.write grant or a cite lets them through; agentWritable plugin datasets are written directly', async () => {
  const task = await newTask('入库');
  const q = await hub.workspace.act(task, { kind: 'dataset', op: 'query', id: 'final-accounts', where: { province: '内蒙古' }, select: ['project', 'unit_cost'] }, undefined);
  assert.equal(q.status, 'done', q.text);
  assert.deepEqual((q.result as { rows: Rec[] }).rows, [{ project: '丙风电', unit_cost: 5100 }, { project: '戊风电', unit_cost: 4800 }]);
  assert.equal((await hub.workspace.act(task, { kind: 'dataset', op: 'list' }, undefined)).status, 'done');
  const bad = await hub.workspace.act(task, { kind: 'dataset', op: 'query', id: 'nope' }, undefined).catch((e: unknown) => e);
  assert.ok(bad instanceof RpcError || (bad as { status?: string }).status === 'failed');

  // 写：用户不在 → 审批卡；批准后执行
  const row = { project: '庚风电', province: '甘肃', year: 2024, capacity: 100, unit_cost: 4500 };
  const w = await hub.workspace.act(task, { kind: 'dataset', op: 'upsert', id: 'final-accounts', rows: [row] }, undefined);
  assert.equal(w.status, 'approval', w.text);
  const pending = hub.store.pendingApprovalsFor(task);
  assert.equal(pending.length, 1);
  assert.match(pending[0]!.title, /写入数据集「决算指标库」（final-accounts）：1 行/);
  assert.equal(hub.datasets.get('final-accounts')!.rows, 6, 'nothing written before approval');
  await call(pi, 'approvals.answer', { id: pending[0]!.id, decision: 'approved' });
  await until(() => hub.datasets.get('final-accounts')!.rows === 7, 'row written after approval');
  const card = hub.conversation.history(task, undefined, 50).messages.map((m) => m.card).find((c) => c?.['type'] === 'dataset');
  assert.deepEqual(card, { type: 'dataset', dataset: 'final-accounts', op: 'upsert', inserted: 1, updated: 0, rows: 7 });

  // 授权 dataset.write
  assert.ok(hub.grantActionIds().includes('dataset.write'));
  const g = hub.grants.create({ owner: task, action: 'dataset.write', scope: { task }, maxUses: 1, createdBy: 'test' });
  const w2 = await hub.workspace.act(task, { kind: 'dataset', op: 'delete', id: 'final-accounts', where: { project: '庚风电' } }, undefined);
  assert.equal(w2.status, 'done', w2.text);
  assert.equal(w2.via, `grant:${g.id}`);
  assert.equal(hub.datasets.get('final-accounts')!.rows, 6);

  // cite：用户刚说过
  const msg = hub.conversation.append({ task, role: 'user', text: '把辛风电的决算指标入库：单位造价 4700' });
  const w3 = await hub.workspace.act(task, { kind: 'dataset', op: 'upsert', id: 'final-accounts', rows: [{ project: '辛风电', unit_cost: 4700 }] }, { message: msg.id, quote: '决算指标入库' });
  assert.equal(w3.status, 'done', w3.text);
  assert.equal(w3.via, `request:${msg.id}`);
  assert.equal(hub.datasets.get('final-accounts')!.rows, 7);

  // agentWritable：直接写；新建数据集仍要确认
  const w4 = await hub.workspace.act(task, { kind: 'dataset', op: 'upsert', id: 'price-cache', rows: [{ item: '逆变器', price: 0.11 }] }, undefined);
  assert.equal(w4.status, 'done', w4.text);
  assert.equal(w4.via, 'direct');
  const c = await hub.workspace.act(task, { kind: 'dataset', op: 'create', id: 'policy', title: '各省政策', schema: { columns: [{ key: 'province', label: '省份', type: 'text' }] } }, undefined);
  assert.equal(c.status, 'approval', c.text);
  await rejectsCode(hub.workspace.act(task, { kind: 'dataset', op: 'delete', id: 'final-accounts' }, undefined), RpcErrorCode.invalidParams, /delete needs where/);
});

test('workspace agent (faux model): ws_dataset stats for benchmarking reaches the model as text; the prompt mentions datasets', async () => {
  const task = await newTask('对标');
  let first = '';
  let afterTool = '';
  // 上一个测试里的审批答复会叫醒那个工作区的 agent：按对话内容回答，别的对话只回“知道了”
  const respond = (context: unknown): ReturnType<typeof fauxAssistantMessage> => {
    const ctx = JSON.stringify(context);
    if (!ctx.includes(`task=\\"${task}\\"`)) return fauxAssistantMessage('知道了。');
    if (!ctx.includes('数据集 final-accounts 列')) {
      first = ctx;
      return fauxAssistantMessage(fauxToolCall('ws_dataset', { op: 'stats', id: 'final-accounts', column: 'unit_cost', where: { year: { op: '>=', value: 2022 } }, groupBy: 'province' }), toolUse);
    }
    afterTool = ctx;
    return fauxAssistantMessage('2022 年以来同类项目单位造价中位数 4800 元/kW。');
  };
  faux.setResponses(Array.from({ length: 8 }, () => respond));
  await call(ui, 'agent.post', { task, text: '本项目单位造价 5200 元/kW，和历史项目对标一下' });
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.role === 'agent' && m.text.startsWith('2022 年以来')), 'agent reply');
  assert.match(first, /ws_dataset/);
  assert.match(first, /stats 对标/, 'the system prompt tells the agent about datasets');
  assert.match(afterTool, /数据集 final-accounts 列 unit_cost（元\/kW）：个数 \d+/, afterTool.slice(-1500));
  assert.match(afterTool, /内蒙古：个数 2/);
  await host.whenSettled();
});
