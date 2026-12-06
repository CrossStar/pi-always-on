// 插件（D44；ao-desk design/plugins.md §3 C1、C2）：清单校验、安装 / 列出 / 启用 / 停用 / 删除（目录、zip、git）、
// 只有本人级调用方能改（手机 -32003）、同步到执行节点并运行（Python 用 uv、Node 用本进程的 node）、设置经 AO_SETTINGS 传入、
// 环境变量最少化、超时杀进程树、没有 uv 时的提示、输出 schema 校验、write 工具的门控（审批 / 授权 / cite），
// 以及工作区 agent（faux 模型）看到插件工具与常驻技能、调用工具、用 ws_skill 读按需技能。
// 中继执行节点上的同步与运行在 exec-relay.test.ts。Python 工具需要 uv，没有 uv 时那几项跳过。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { RpcError, RpcErrorCode, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { agentToolName, loadManifest, pluginFiles } from '../src/kernel/plugins/manifest.ts';
import { findUv, PluginRuntime } from '../src/kernel/plugins/runtime.ts';
import { zip } from '../src/kernel/hub/office/zip.ts';
import { REMOTE_DEVICE_METHODS } from '../src/kernel/relay/hub-relay.ts';
import { createAgentHost, type AgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(root, 'tests', 'fixtures', 'plugins', 'hello-calc');
const HAS_UV = findUv(mkdtempSync(join(tmpdir(), 'ao-plug-uv-')), process.env) !== undefined;
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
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

/** 复制示例插件到临时目录，按需改清单。 */
function copyFixture(mutate?: (m: Rec) => void, id?: string): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'ao-plug-')), id ?? 'hello-calc');
  cpSync(FIXTURE, dir, { recursive: true });
  if (mutate !== undefined || id !== undefined) {
    const m = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')) as Rec;
    if (id !== undefined) m['id'] = id;
    mutate?.(m);
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify(m, null, 2));
  }
  return dir;
}

function tools(m: Rec): Rec[] {
  return m['tools'] as Rec[];
}

let hub: HubService;
let host: AgentHost;
let faux: ReturnType<typeof fauxProvider>;
let hubHome: string;
let project: string;
let call: <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown) => Promise<T>;
const pi = fakePeer();
const phone = fakePeer({ clientClass: 'remote-device', deviceId: 'd_phone' });
const ownerDevice = fakePeer({ clientClass: 'remote-owner', deviceId: 'd_owner' });
const ui = fakePeer({ clientClass: 'local-ui' });

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  hubHome = mkdtempSync(join(tmpdir(), 'ao-plug-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-plug-exec-'));
  project = mkdtempSync(join(tmpdir(), 'ao-plug-proj-'));
  // 内置插件目录：一份改了 id 的示例
  const builtins = mkdtempSync(join(tmpdir(), 'ao-plug-builtin-'));
  cpSync(copyFixture(undefined, 'hello-builtin'), join(builtins, 'hello-builtin'), { recursive: true });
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
    plugins: { builtinDirs: [builtins] },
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
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'owner', presence: 'away', cwd: project });
  await call(ui, 'events.subscribe', { scope: 'all' });
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function newTask(title: string): Promise<string> {
  return (await call<{ id: string }>(pi, 'tasks.create', { title, project })).id;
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

// ---------------------------------------------------------------------------

test('manifest: the example validates; gates / triggers are kept; every problem is reported with its field', () => {
  const m = loadManifest(FIXTURE);
  assert.equal(m.id, 'hello-calc');
  assert.deepEqual(m.tools?.map((t) => t.name), ['compound', 'stats', 'note', 'sleepy']);
  assert.equal(m.gates?.length, 1);
  assert.equal(m.triggers?.length, 1);
  assert.equal(agentToolName('hello-calc', 'compound'), 'hello_calc__compound');

  const problem = (mutate: (m: Rec) => void, extra?: (dir: string) => void): string => {
    const dir = copyFixture(mutate);
    extra?.(dir);
    try {
      loadManifest(dir);
    } catch (error) {
      return (error as Error).message;
    }
    assert.fail('expected the manifest to be rejected');
  };
  assert.match(problem((x) => (x['id'] = 'Hello_Calc')), /id 必须是 kebab-case/);
  assert.match(problem((x) => (x['version'] = '1.0')), /version 必须是 semver/);
  assert.match(problem((x) => ((tools(x)[0]!['run'] as Rec)['python'] = '../evil.py')), /tools\[0\]（compound）\.run\.python \.\.\/evil\.py：不能含 \.\./);
  assert.match(problem((x) => ((tools(x)[0]!['run'] as Rec)['python'] = '/etc/evil.py')), /必须是相对路径/);
  assert.match(problem((x) => (tools(x)[1]!['name'] = 'compound')), /compound 重复/);
  assert.match(problem((x) => (tools(x)[0]!['input'] = { type: 'array' })), /input\.type 必须是 "object"/);
  assert.match(problem((x) => (tools(x)[0]!['risk'] = 'danger')), /risk 必须是 read、compute 或 write/);
  assert.match(problem((x) => (tools(x)[0]!['run'] = { python: 'tools/compound.py', node: 'tools/stats.mjs' })), /恰好有 python 或 node 之一/);
  assert.match(problem((x) => ((tools(x)[0]!['run'] as Rec)['deps'] = ['--index-url=http://evil'])), /deps\[0\] 不是合法的依赖写法/);
  assert.match(problem((x) => (tools(x)[0]!['timeoutSec'] = 0)), /timeoutSec 必须是 1–3600 的整数/);
  assert.match(problem((x) => ((x['skills'] as Rec[])[0]!['file'] = 'skills/没有.md')), /文件不存在/);
  assert.match(problem((x) => delete (x['settings'] as Rec[])[1]!['options']), /enum 类型需要非空的字符串数组/);
  assert.match(problem((x) => ((x['settings'] as Rec[])[0]!['default'] = 'two')), /default 必须是数字/);
  assert.match(problem((x) => (x['surprise'] = 1)), /不认识的字段 surprise/);
  assert.match(problem(() => {}, (dir) => writeFileSync(join(dir, 'schemas', 'loan.json'), '{nope')), /schemas\[0\]\.file schemas\/loan\.json：不是合法的 JSON/);
  if (process.platform !== 'win32') {
    const outside = join(mkdtempSync(join(tmpdir(), 'ao-plug-out-')), 'x.md');
    writeFileSync(outside, 'secret');
    assert.match(
      problem((x) => ((x['skills'] as Rec[])[1]!['file'] = 'skills/link.md'), (dir) => symlinkSync(outside, join(dir, 'skills', 'link.md'))),
      /经符号链接指向插件目录之外/,
    );
  }
  // 所有问题一次报出
  const many = problem((x) => {
    x['id'] = 'BAD';
    x['version'] = 'x';
    tools(x)[0]!['risk'] = 'nope';
  });
  assert.equal(many.split('\n- ').length - 1, 3, many);
});

test('install / list / get / enable / disable / remove: directory, zip and git sources; built-ins; owner-only mutations (phone -32003); changed { kind: plugin }', async () => {
  // 手机（普通设备）：只能看
  assert.ok(REMOTE_DEVICE_METHODS.includes('plugins.list') && REMOTE_DEVICE_METHODS.includes('plugins.get'));
  for (const m of ['plugins.install', 'plugins.remove', 'plugins.enable', 'plugins.disable']) assert.ok(!REMOTE_DEVICE_METHODS.includes(m), m);
  await rejectsCode(call(phone, 'plugins.install', { source: FIXTURE }), RpcErrorCode.denied, /owner-only/);
  const before = await call<Rec[]>(phone, 'plugins.list');
  assert.deepEqual(before.map((p) => [p['id'], p['builtin']]), [['hello-builtin', true]]);

  // 主设备可以装（本机目录）
  const v = await call<Rec>(ownerDevice, 'plugins.install', { source: FIXTURE });
  assert.equal(v['id'], 'hello-calc');
  assert.equal(v['builtin'], false);
  assert.deepEqual((v['tools'] as Rec[]).map((t) => `${String(t['name'])}:${String(t['risk'])}`), ['compound:compute', 'stats:read', 'note:write', 'sleepy:compute']);
  assert.ok(existsSync(join(hubHome, 'plugins', 'hello-calc', '0.1.0', 'plugin.json')));
  assert.ok(ui.notes.some((n) => n.method === 'changed' && n.params['kind'] === 'plugin' && n.params['id'] === 'hello-calc'));
  const got = await call<Rec>(phone, 'plugins.get', { id: 'hello-calc' });
  assert.match(JSON.stringify(got['skillTexts']), /HELLO-CALC-ALWAYS-MARKER/);
  assert.equal((got['manifest'] as Rec)['version'], '0.1.0');
  await rejectsCode(call(pi, 'plugins.install', { source: 'relative/dir' }), RpcErrorCode.invalidParams, /absolute path/);
  await rejectsCode(call(pi, 'plugins.install', { source: copyFixture((x) => (x['version'] = 'bad')) }), RpcErrorCode.invalidParams, /version 必须是 semver/);

  // zip：顶层一个文件夹，版本 0.2.0 替换 0.1.0
  const src = copyFixture((x) => (x['version'] = '0.2.0'));
  const entries: { name: string; data: Buffer }[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else entries.push({ name: `hello-calc-main/${relative(src, join(d, e.name)).split('\\').join('/')}`, data: readFileSync(join(d, e.name)) });
    }
  };
  walk(src);
  const zipFile = join(mkdtempSync(join(tmpdir(), 'ao-plug-zip-')), 'hello-calc.zip');
  writeFileSync(zipFile, zip(entries));
  const z = await call<Rec>(pi, 'plugins.install', { source: zipFile });
  assert.equal(z['version'], '0.2.0');
  assert.deepEqual(readdirSync(join(hubHome, 'plugins', 'hello-calc')), ['0.2.0'], 'the old version is replaced');
  // 不安全的 zip 路径
  const evil = join(dirname(zipFile), 'evil.zip');
  writeFileSync(evil, zip([{ name: '../escape/plugin.json', data: '{}' }]));
  await rejectsCode(call(pi, 'plugins.install', { source: evil }), RpcErrorCode.invalidParams, /不安全的路径/);

  // git（本机仓库，file:// 地址）
  if (HAS_GIT) {
    const repo = copyFixture((x) => (x['version'] = '0.3.0'));
    const git = (...args: string[]): void => void execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    const g = await call<Rec>(pi, 'plugins.install', { source: `file://${repo}` });
    assert.equal(g['version'], '0.3.0');
    assert.ok(!existsSync(join(hubHome, 'plugins', 'hello-calc', '0.3.0', '.git')), '.git is not kept');
  }

  // 启用：设置按清单校验，生效设置带默认值
  const task = await newTask('插件工作区');
  await rejectsCode(call(phone, 'plugins.enable', { task, id: 'hello-calc' }), RpcErrorCode.denied, /owner-only/);
  await rejectsCode(call(pi, 'plugins.enable', { task, id: 'hello-calc', settings: { digits: 'x' } }), RpcErrorCode.invalidParams, /设置 digits（小数位数）必须是数字/);
  await rejectsCode(call(pi, 'plugins.enable', { task, id: 'hello-calc', settings: { nope: 1 } }), RpcErrorCode.invalidParams, /没有设置项 nope/);
  await rejectsCode(call(pi, 'plugins.enable', { task, id: 'missing' }), RpcErrorCode.invalidParams, /没有插件 missing/);
  const en = await call<Rec>(pi, 'plugins.enable', { task, id: 'hello-calc', settings: { digits: 3 } });
  assert.deepEqual(en['settings'], { digits: 3, currency: 'CNY' });
  assert.deepEqual(en['enabledIn'], [task]);
  const again = await call<Rec>(pi, 'plugins.enable', { task, id: 'hello-calc', settings: { owner: '张三' } });
  assert.deepEqual(again['settings'], { digits: 3, currency: 'CNY', owner: '张三' }, 'settings merge');
  const listed = await call<Rec[]>(pi, 'plugins.list');
  assert.deepEqual(listed.find((p) => p['id'] === 'hello-calc')?.['enabledIn'], [task]);
  const info = hub.workspace.info(task);
  assert.deepEqual(info.plugins?.map((p) => p.tools.map((t) => t.name)), [['hello_calc__compound', 'hello_calc__stats', 'hello_calc__note', 'hello_calc__sleepy']]);
  assert.match(info.pluginPrompt ?? '', /HELLO-CALC-ALWAYS-MARKER/);
  assert.match(info.pluginPrompt ?? '', /plugin=hello-calc file=skills\/进阶\.md「进阶」：用户问到连续复利时/);
  assert.doesNotMatch(info.pluginPrompt ?? '', /HELLO-CALC-ON-DEMAND-MARKER/, 'on-demand skills are not in the prompt');
  assert.match(hub.workspace.skill(task, 'hello-calc', 'skills/进阶.md').text, /HELLO-CALC-ON-DEMAND-MARKER/);
  assert.throws(() => hub.workspace.skill(task, 'hello-calc', 'plugin.json'), /没有技能文档 plugin\.json/);

  const off = await call<Rec>(pi, 'plugins.disable', { task, id: 'hello-calc' });
  assert.deepEqual(off, { ok: true, wasEnabled: true });
  assert.equal(hub.workspace.info(task).plugins, undefined);

  // 删除：内置的不能删；安装的删除后启用记录一并清掉
  await rejectsCode(call(pi, 'plugins.remove', { id: 'hello-builtin' }), RpcErrorCode.invalidParams, /内置插件，不能删除/);
  await call(pi, 'plugins.enable', { task, id: 'hello-calc' });
  await rejectsCode(call(phone, 'plugins.remove', { id: 'hello-calc' }), RpcErrorCode.denied, /owner-only/);
  const rm = await call<Rec>(pi, 'plugins.remove', { id: 'hello-calc' });
  assert.deepEqual(rm, { ok: true, id: 'hello-calc', builtinRemains: false });
  assert.ok(!existsSync(join(hubHome, 'plugins', 'hello-calc')));
  assert.equal(hub.plugins.enabledFor(task).length, 0);
});

test('running tools on the exec: sync by hash, node tool with settings and a minimal environment, python tool via uv, input validation, not-enabled tools', async (t) => {
  await call(pi, 'plugins.install', { source: FIXTURE });
  const task = await newTask('运行插件');
  await rejectsCode(hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'stats', input: { values: [1] } }, undefined), RpcErrorCode.invalidParams, /没有在这个工作区启用/);
  await call(pi, 'plugins.enable', { task, id: 'hello-calc', settings: { digits: 3 } });
  process.env['AO_TEST_SECRET'] = 'must-not-leak';
  try {
    const r = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'stats', input: { values: [1, 2, 3, 4] } }, undefined);
    assert.equal(r.status, 'done', r.text);
    assert.equal(r.via, 'direct');
    const out = (r.result as { output: Rec }).output;
    assert.equal(out['sum'], 10);
    assert.equal(out['mean'], 2.5);
    assert.deepEqual(out['settings'], { digits: 3, currency: 'CNY' });
    assert.equal(out['secret'], null, 'the daemon environment is not passed through');
    const hash = pluginFiles(FIXTURE).hash;
    assert.match(String(out['pluginDir']), new RegExp(`plugins[\\\\/]hello-calc[\\\\/]${hash}$`));
    assert.match((r.result as { stderrTail: string }).stderrTail, /stats: 4 values/);
  } finally {
    delete process.env['AO_TEST_SECRET'];
  }
  // 只读工具不在对话里记卡片
  assert.ok(!hub.conversation.history(task, undefined, 50).messages.some((m) => m.card?.['type'] === 'plugin-tool'));
  await rejectsCode(hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'stats', input: { values: ['x'] } }, undefined), RpcErrorCode.invalidParams, /输入不符合它的 input schema：\/values\/0/);
  await rejectsCode(hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'nope', input: {} }, undefined), RpcErrorCode.invalidParams, /没有工具 nope/);

  if (!HAS_UV) {
    t.skip('python tool: uv is not installed');
    return;
  }
  const py = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'compound', input: { principal: 1000, rate: 0.05, years: 2 } }, undefined);
  assert.equal(py.status, 'done', py.text);
  const out = (py.result as { output: Rec }).output;
  assert.equal(out['amount'], 1102.5);
  assert.equal(out['digits'], 3);
  assert.equal(out['cwd'], project, 'runs in the workspace folder');
  assert.match((py.result as { stderrTail: string }).stderrTail, new RegExp(`workspace=${project.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`));
  // 计算类工具记一张卡片
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.card?.['type'] === 'plugin-tool' && m.card['tool'] === 'compound' && m.card['ok'] === true), 'plugin-tool card');
});

test('timeout kills the whole process tree; missing uv gives the install hint; output schema is checked', async () => {
  const task = await newTask('超时');
  await call(pi, 'plugins.enable', { task, id: 'hello-calc' });
  const pidFile = join(mkdtempSync(join(tmpdir(), 'ao-plug-pid-')), 'child.pid');
  const r = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'sleepy', input: { pidFile } }, undefined);
  assert.equal(r.status, 'failed');
  assert.match(r.text, /工具运行超过 1 秒，已终止/);
  assert.equal((r.result as { timedOut?: boolean }).timedOut, true);
  if (process.platform !== 'win32') {
    const child = Number(readFileSync(pidFile, 'utf8'));
    await until(() => {
      try {
        process.kill(child, 0);
        return false;
      } catch {
        return true;
      }
    }, 'grandchild killed', 5_000);
  }

  // 没有 uv：PATH 里没有、<home>/bin 里也没有
  const home = mkdtempSync(join(tmpdir(), 'ao-plug-nouv-'));
  const rt = new PluginRuntime({ home, env: { PATH: dirname(process.execPath) } });
  const files = pluginFiles(FIXTURE);
  rt.put({ plugin: 'hello-calc', hash: files.hash, upload: 'u1', files: files.files.map((f) => ({ path: f.path, data: readFileSync(join(FIXTURE, f.path)).toString('base64') })), done: true });
  const miss = await rt.run({ plugin: 'hello-calc', hash: files.hash, tool: 'compound', input: { principal: 1, rate: 0, years: 0 }, cwd: project });
  assert.equal(miss.ok, false);
  assert.match(miss.error ?? '', /^执行节点上没有 uv：.*install\.sh/);
  // node 工具照常
  const ok = await rt.run({ plugin: 'hello-calc', hash: files.hash, tool: 'stats', input: { values: [2] }, cwd: project });
  assert.equal(ok.ok, true);
  // 哈希不符的上传被拒绝；路径不能越界
  assert.throws(() => rt.put({ plugin: 'hello-calc', hash: 'a'.repeat(24), upload: 'u2', files: [{ path: 'plugin.json', data: '' }], done: true }), /hash to/);
  assert.throws(() => rt.put({ plugin: 'hello-calc', hash: 'a'.repeat(24), upload: 'u3', files: [{ path: '../x', data: '' }] }), /不能含 \.\./);
  await assert.rejects(rt.run({ plugin: 'hello-calc', hash: files.hash, tool: 'stats', input: {}, cwd: join(project, 'missing') }), /工作区文件夹不存在/);

  // 输出不符合 output schema
  const strict = copyFixture((x) => {
    tools(x)[1]!['output'] = { type: 'object', required: ['median'], properties: { median: { type: 'number' } } };
  });
  const sf = pluginFiles(strict);
  rt.put({ plugin: 'hello-calc', hash: sf.hash, upload: 'u4', files: sf.files.map((f) => ({ path: f.path, data: readFileSync(join(strict, f.path)).toString('base64') })), done: true });
  const bad = await rt.run({ plugin: 'hello-calc', hash: sf.hash, tool: 'stats', input: { values: [2] }, cwd: project });
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? '', /不符合清单里的 output schema/);
  assert.equal((bad.output as Rec)['sum'], 2, 'the output is still returned');
});

test('write tools are gated like spend: away without a request → approval card; approving runs it; a plugin.write grant runs it directly', async () => {
  const task = await newTask('写文件');
  await call(pi, 'plugins.enable', { task, id: 'hello-calc' });
  const r = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'note', input: { text: '第一条' } }, undefined);
  assert.equal(r.status, 'approval', r.text);
  assert.ok(!existsSync(join(project, '输出', '备注.txt')), 'nothing written before approval');
  const pending = hub.store.pendingApprovalsFor(task);
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.action['type'], 'plugin.tool');
  assert.match(pending[0]!.title, /会改写工作区文件/);
  await call(pi, 'approvals.answer', { id: pending[0]!.id, decision: 'approved' });
  await until(() => existsSync(join(project, '输出', '备注.txt')), 'note written after approval');
  assert.equal(readFileSync(join(project, '输出', '备注.txt'), 'utf8'), '第一条');

  assert.ok(hub.grantActionIds().includes('plugin.write'));
  const g = hub.grants.create({ owner: task, action: 'plugin.write', scope: { task }, maxUses: 1, createdBy: 'test' });
  const r2 = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'note', input: { text: '第二条' } }, undefined);
  assert.equal(r2.status, 'done', r2.text);
  assert.equal(r2.via, `grant:${g.id}`);
  assert.equal(readFileSync(join(project, '输出', '备注.txt'), 'utf8'), '第二条');
});

test('workspace agent: plugin tools are offered as <plugin>__<tool>, always-skills are in the system prompt, ws_skill reads on-demand skills', async () => {
  const task = await newTask('agent 用插件');
  await call(pi, 'plugins.enable', { task, id: 'hello-calc', settings: { digits: 1 } });
  let first = '';
  let afterTool = '';
  let afterSkill = '';
  faux.setResponses([
    (context) => {
      first = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('hello_calc__stats', { values: [3, 4, 5] }), toolUse);
    },
    (context) => {
      afterTool = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('ws_skill', { op: 'read', plugin: 'hello-calc', file: 'skills/进阶.md' }), toolUse);
    },
    (context) => {
      afterSkill = JSON.stringify(context);
      return fauxAssistantMessage('平均值是 4。');
    },
  ]);
  await call(ui, 'agent.post', { task, text: '算一下 3、4、5 的平均值' });
  await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.role === 'agent' && m.text === '平均值是 4。'), 'agent reply');
  assert.match(first, /hello_calc__stats/, 'the plugin tool is offered');
  assert.match(first, /hello_calc__compound/);
  assert.match(first, /ws_skill/);
  assert.match(first, /HELLO-CALC-ALWAYS-MARKER/, 'the always-skill is in the system prompt');
  assert.doesNotMatch(first, /HELLO-CALC-ON-DEMAND-MARKER/);
  assert.match(afterTool, /\\"mean\\": 4/, 'the tool output reaches the model');
  assert.match(afterSkill, /HELLO-CALC-ON-DEMAND-MARKER/, 'ws_skill read returns the on-demand skill');

  // 别的工作区没有启用：同一个 agent 看不到这些工具
  const other = await newTask('没启用插件');
  let otherCtx = '';
  faux.setResponses([
    (context) => {
      otherCtx = JSON.stringify(context);
      return fauxAssistantMessage('好的。');
    },
  ]);
  await call(ui, 'agent.post', { task: other, text: '你好' });
  await until(() => hub.conversation.history(other, undefined, 50).messages.some((m) => m.role === 'agent' && m.text === '好的。'), 'other reply');
  assert.doesNotMatch(otherCtx, /hello_calc__stats/);
  assert.doesNotMatch(otherCtx, /HELLO-CALC-ALWAYS-MARKER/);
  await host.whenSettled();
});
