// T3：执行节点主动连出。真实的两个 daemon（hub：只有 hub 角色，像托管的值守机器；电脑：只有 exec 角色）+ 进程内假中继。
// 覆盖：电脑用 `exec join` 的同一段代码配对（确认码、kind 不匹配被忽略、配对文件 600、hub 记为 kind exec 并设为默认 exec）；
// 经中继跑作业、读日志、读大文件（分段）、docs 批次；工作区 agent 在电脑上跑命令不需要“远程计算”扩展（ssh 仍需要）；
// 电脑离线时查询返回 -32005、派发类工作（run.submit、批次、工作区动作、command 定时器）排队，上线后派发并说明推迟到几点；
// 网络断开重连换新会话；hub 重启后电脑重新报到；吊销后移除 exec。还有帧流分段与 ssh peer 不变的单元测试。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Duplex, PassThrough } from 'node:stream';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, RpcError, RpcErrorCode, RpcPeer, socketAddress } from '../src/kernel/rpc/peer.ts';
import { execNodePath, joinHub, loadExecNodeState } from '../src/kernel/relay/exec-node.ts';
import { CHUNK_CHARS, FrameStream, type ExecFrame } from '../src/kernel/relay/exec-link.ts';
import { createIdentity, deriveSession, unb64 } from '../src/kernel/relay/protocol/crypto.ts';
import { parseInvite, sealJoin } from '../src/kernel/relay/protocol/messages.ts';
import { RelayConnection } from '../src/kernel/relay/protocol/connection.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { EXEC_OFFLINE_MESSAGE } from '../src/kernel/hub/exec-queue.ts';
import { FakeRelay } from './fixtures/fake-relay.ts';
import { unzip } from '../src/kernel/hub/office/zip.ts';
import { MAX_FILE_BYTES } from '../src/kernel/hub/artifacts.ts';
import { readProjectFileBase64 } from '../src/packs/research/exec/files.ts';
import { ESSAY_SCHEMA, FakeLlm } from './fixtures/fake-llm.ts';
import { findUv } from '../src/kernel/plugins/runtime.ts';
import { WsExecEnv } from '../src/agent-host/exec-env.ts';
import type { AgentHubApi } from '../src/agent-host/api.ts';
import type { Context } from '@earendil-works/chord/context';
import { fakeHome } from './fixtures/tools.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
type Rec = Record<string, unknown>;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}

let relay: FakeRelay;
let llm: FakeLlm;
let hubHome: string;
let pcHome: string;
let pcDir: string;
let hub: Daemon;
let pc: Daemon | undefined;
let client: RpcPeer;
const hubLog: string[] = [];
const pcLog: string[] = [];
const notes: { method: string; params: Rec }[] = [];
let task: string;

async function openClient(): Promise<RpcPeer> {
  const c = await connectLocal(socketAddress(hubHome, 'hub'));
  c.onNotification('devices.pairing', (p) => notes.push({ method: 'devices.pairing', params: p as Rec }));
  await c.call('session.hello', { sessionId: 's-teacher', user: 'teacher', presence: 'present', cwd: pcDir });
  return c;
}

const peerRow = async (name: string): Promise<Rec | undefined> => ((await client.call('peers.list')) as Rec[]).find((p) => p['name'] === name);

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  relay = await new FakeRelay().start();
  llm = await new FakeLlm().start();
  hubHome = mkdtempSync(join(tmpdir(), 'ao-t3-hub-'));
  pcHome = mkdtempSync(join(tmpdir(), 'ao-t3-pc-'));
  pcDir = mkdtempSync(join(tmpdir(), 'ao-t3-files-'));
  // 值守机器：只有 hub 角色（没有本机 exec），像托管实例
  writeFileSync(join(hubHome, 'config.json'), JSON.stringify({ origin: 'netcup', roles: ['hub'], relay: { url: relay.url }, exec: { tickMs: 100, settleMs: 100 } }));
  // 电脑：只有 exec 角色
  writeFileSync(join(pcHome, 'config.json'), JSON.stringify({ origin: 'pc', roles: ['exec'], exec: { tickMs: 100, settleMs: 100 } }));
  hub = await startDaemon(hubHome, (l) => hubLog.push(l));
  client = await openClient();
  await until(() => hub.relay?.connected, 'hub connected to relay');
});

after(async () => {
  client.close();
  await pc?.shutdown('test');
  await hub.shutdown('test');
  await relay.close();
  await llm.close();
});

test('exec join refuses a phone pairing code; a phone cannot use an exec code', async () => {
  const phoneCode = (await client.call('setup.devices.pair')) as { uri: string; kind: string };
  assert.equal(phoneCode.kind, 'device');
  await assert.rejects(joinHub({ home: mkdtempSync(join(tmpdir(), 'ao-t3-x-')), uri: phoneCode.uri, name: 'pc', onCode: () => {} }), /devices pair --exec/);

  // 手机扫执行节点的码：hub 忽略（不会弹确认）
  const execCode = (await client.call('setup.devices.pair', { kind: 'exec', name: 'other' })) as { uri: string; slot: string };
  assert.match(execCode.uri, /[?&]x=exec(&|$)/);
  const { identity } = await createIdentity();
  const invite = parseInvite(execCode.uri);
  const conn = RelayConnection.connect(invite.relay, 'device', identity);
  await conn.ready;
  await deriveSession(identity, invite.hubDhPub, invite.hub, identity.id, unb64(invite.secret));
  conn.send({ t: 'pair.join', slot: invite.slot, body: await sealJoin(invite.secret, invite.slot, { deviceId: identity.id, signPub: identity.signPub, dhPub: identity.dhPub, name: 'phone', platform: 'android' }) });
  await until(() => hubLog.some((l) => l.includes('is a device but the code was opened for a exec')), 'kind mismatch logged');
  assert.equal(notes.filter((n) => n.params['slot'] === execCode.slot).length, 0);
  conn.close();
  // 名字不合法、与已有 exec 冲突时直接拒绝
  await assert.rejects(client.call('setup.devices.pair', { kind: 'exec', name: 'a b' }), /exec name/);
  await assert.rejects(client.call('setup.devices.pair', { kind: 'exec', name: 'local' }), /already exists/);
});

test('pairing an exec node end to end: confirmation code, kind exec, pairing file 600, registered as the default exec', async () => {
  const code = (await client.call('setup.devices.pair', { kind: 'exec', name: 'pc' })) as { uri: string; slot: string; name: string };
  assert.equal(code.name, 'pc');
  let shown = '';
  // 新链接仍写 aodesk://；执行节点也接受框架自己的 alwayson://（两种写法等价）
  assert.match(code.uri, /^aodesk:\/\/pair\?/);
  const joined = joinHub({ home: pcHome, uri: code.uri.replace(/^aodesk:/, 'alwayson:'), name: 'laptop', onCode: (c) => (shown = c) });
  const req = await until(() => notes.find((n) => n.params['slot'] === code.slot), 'devices.pairing on the hub socket');
  assert.equal(req.params['kind'], 'exec');
  assert.equal(req.params['name'], 'pc', 'the hub-side name wins');
  await until(() => shown.length > 0, 'code shown on the computer');
  assert.equal(req.params['code'], shown);
  const r = (await client.call('setup.devices.confirm', { slot: code.slot, accept: true })) as { accepted: boolean; device: Rec };
  assert.equal(r.accepted, true);
  assert.equal(r.device['kind'], 'exec');
  const state = await joined;
  assert.equal(state.name, 'pc');
  assert.equal(state.hub.id, hub.relay?.hubId);
  if (process.platform !== 'win32') assert.equal(statSync(execNodePath(pcHome)).mode & 0o777, 0o600);
  assert.ok(!readFileSync(execNodePath(pcHome), 'utf8').includes('"pc-secret"'));

  const list = (await client.call('setup.devices.list')) as { devices: Rec[] };
  assert.deepEqual(list.devices.filter((d) => d['kind'] === 'exec').map((d) => d['name']), ['pc']);
  const row = await peerRow('pc');
  assert.equal(row?.['kind'], 'relay');
  assert.equal(row?.['connected'], false);
  assert.equal(row?.['state'], 'offline');
  // hub 没有本机 exec：电脑成为默认 exec，写进 config.json（扩展开关同时落盘，remote-compute 仍关闭）
  const info = (await client.call('hub.info')) as { defaultExec: string; execs: string[] };
  assert.equal(info.defaultExec, 'pc');
  assert.deepEqual(info.execs, ['pc']);
  const cfg = JSON.parse(readFileSync(join(hubHome, 'config.json'), 'utf8')) as { hub: { defaultExec: string }; extensions: Rec };
  assert.equal(cfg.hub.defaultExec, 'pc');
  assert.deepEqual(cfg.extensions['remote-compute'], { enabled: false });
});

test('while the computer has never connected: queries fail with -32005 and the clear message', async () => {
  const err = await client.call('docs.files.list', { exec: 'pc', dir: pcDir }).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(err instanceof RpcError);
  assert.equal(err.code, RpcErrorCode.execOffline);
  assert.equal(err.message, EXEC_OFFLINE_MESSAGE);
  const jobs = (await client.call('jobs.list')) as { exec: string; error?: string }[];
  assert.deepEqual(jobs, [{ exec: 'pc', jobs: [], error: EXEC_OFFLINE_MESSAGE }]);
});

test('the exec daemon dials out: jobs, logs, large file reads and a docs batch over the relay', async () => {
  pc = await startDaemon(pcHome, (l) => pcLog.push(l));
  assert.ok(pc.execNode !== undefined, 'exec node started from exec-node.json');
  await until(async () => (await peerRow('pc'))?.['connected'] === true, 'pc connected');
  assert.equal(pc.execNode.online, true);

  const r = (await client.call('run.submit', { name: 'hello', exec: 'pc', category: 'analysis', spec: { command: ['node', '-e', 'console.log("来自电脑的问候")'], cwd: pcDir, launcher: 'local' } })) as { job: { id: string }; exec: string };
  assert.equal(r.exec, 'pc');
  const done = await until(async () => {
    const d = (await client.call('jobs.get', { id: r.job.id })) as { exec: string; job: { state: string } };
    return ['completed', 'failed', 'killed', 'lost'].includes(d.job.state) ? d : undefined;
  }, 'job done');
  assert.equal(done.exec, 'pc');
  assert.equal(done.job.state, 'completed');
  // 作业的事件经中继流回 hub
  await until(() => hub.hub!.store.cursor('pc') > 0, 'events imported from pc');
  const log = (await client.call('logs.read', { id: r.job.id })) as { text: string };
  assert.match(log.text, /来自电脑的问候/);

  // 大文件：约 2.5 MB 的中文文本，经多段帧传回
  const big = '批改作文的评语。'.repeat(330_000);
  writeFileSync(join(pcDir, '大文件.txt'), big);
  const read = (await client.call('docs.files.read', { exec: 'pc', path: join(pcDir, '大文件.txt'), maxChars: 3_000_000 })) as { text: string; truncated: boolean };
  assert.equal(read.truncated, false);
  assert.equal(read.text.length, big.length);
  assert.ok(read.text === big);

  // docs 批次：文件在电脑上，ao-batch 在电脑上跑
  await client.call('docs.models.set', { provider: 'custom', model: 'fake-model', baseUrl: llm.url, apiKey: 'sk-t3-test' });
  mkdirSync(join(pcDir, '作文'));
  for (let i = 1; i <= 3; i += 1) writeFileSync(join(pcDir, '作文', `${i}.txt`), `第 ${i} 篇作文：今天天气很好。`);
  const listed = (await client.call('docs.files.list', { exec: 'pc', dir: join(pcDir, '作文') })) as { entries: { name: string }[] };
  assert.equal(listed.entries.length, 3);
  const b = (await client.call('docs.batch.create', { exec: 'pc', name: '三班作文', dir: join(pcDir, '作文'), instruction: '给作文打分', schema: ESSAY_SCHEMA, concurrency: 2 })) as { id: string; jobId: string; exec: string };
  assert.equal(b.exec, 'pc');
  const batch = await until(async () => {
    const g = (await client.call('docs.batch.get', { id: b.id })) as { job: { state: string } | null; counts: { ok: number; total: number } };
    return g.job !== null && ['completed', 'failed'].includes(g.job.state) ? g : undefined;
  }, 'batch done', 60_000);
  assert.equal(batch.job?.state, 'completed');
  assert.deepEqual([batch.counts.ok, batch.counts.total], [3, 3]);
  // 中继只看到密文
  assert.ok(!relay.frames.some((f) => f.includes('三班作文') || f.includes('来自电脑的问候')));
});

test('extension gating: the computer is the user\'s own machine (no remote-compute needed); ssh peers stay gated', async () => {
  const h = hub.hub!;
  assert.equal(h.extensionEnabled('remote-compute'), false);
  assert.equal(h.isOwnMachine('pc'), true);
  assert.deepEqual(h.remoteExecs(), []);
  task = ((await client.call('tasks.create', { title: '三班作文', project: pcDir })) as { id: string }).id;
  const run = await h.workspace.act(task, { kind: 'run.submit', name: 'count', category: 'analysis', command: ['node', '-e', 'console.log(1)'] }, undefined);
  assert.equal(run.status, 'done', JSON.stringify(run));
  const files = await h.workspace.files(task, 'list', undefined, undefined);
  assert.ok((files['entries'] as unknown[]).length > 0);
  // 工作区记住自己的机器：tasks.create { exec }，未知的机器直接拒绝
  const pinned = ((await client.call('tasks.create', { title: '指定机器', project: pcDir, exec: 'pc' })) as { id: string }).id;
  assert.equal(h.store.task(pinned)?.exec, 'pc');
  assert.equal(h.workspaceExec(pinned), 'pc');
  const listed = (await client.call('tasks.list', { scope: 'all' })) as Rec[];
  assert.equal(listed.find((t) => t['id'] === pinned)?.['exec'], 'pc');
  await assert.rejects(client.call('tasks.create', { title: 'x', exec: 'nope' }), /unknown exec "nope"/);
  await client.call('tasks.use', { task, takeover: true }); // tasks.create rebinds the session; later tests use the first task
  // ssh 机器仍属于“远程计算”扩展
  await assert.rejects(client.call('peers.add', { name: 'gpu', ssh: 'gpu-host' }), /扩展“远程计算”未启用/);
  await assert.rejects(h.workspace.act(task, { kind: 'run.submit', name: 'x', category: 'analysis', command: 'ls', exec: 'gpu' }, undefined), /扩展“远程计算”未启用/);
});

test('file artifacts over the relay: a 5 MB file on the computer (chunked frames) and a generated docx whose copy is written back to the computer', async () => {
  const h = hub.hub!;
  const bytes = randomBytes(5 * 1024 * 1024);
  writeFileSync(join(pcDir, '扫描件.pdf'), bytes);
  const r = await h.workspace.act(task, { kind: 'artifact.create', type: 'file', path: '扫描件.pdf', title: '扫描件' }, undefined);
  assert.equal(r.status, 'done', r.text);
  const made = r.result as Rec;
  assert.equal(made['path'], '扫描件.pdf');
  const got = (await client.call('artifacts.get', { id: made['id'] })) as { file: { name: string; mime: string; size: number; data: string } };
  assert.equal(got.file.mime, 'application/pdf');
  assert.equal(got.file.size, bytes.length);
  assert.ok(Buffer.from(got.file.data, 'base64').equals(bytes));
  const listed = (await client.call('artifacts.list', { task })) as { file?: Rec }[];
  assert.equal(listed[0]?.file?.['data'], undefined);
  await assert.rejects(h.workspace.act(task, { kind: 'artifact.create', type: 'file', path: '../外面.pdf' }, undefined), /outside the workspace folder/);

  const d = await h.workspace.act(task, { kind: 'artifact.create', type: 'docx', title: '电脑上的报告', content: '# 电脑上的报告\n\n你好' }, undefined);
  assert.equal(d.status, 'done', d.text);
  assert.equal((d.result as Rec)['path'], '输出/电脑上的报告.docx');
  assert.ok(unzip(readFileSync(join(pcDir, '输出', '电脑上的报告.docx'))).has('word/document.xml'));
  assert.ok(!relay.frames.some((f) => f.includes('电脑上的报告')), 'the relay only sees ciphertext');
});

test('pi workspace tools over the relay (D46): read / write / edit / grep / find and bash run on the computer; a 6 MB file is read in chunks; path escapes refused', async () => {
  const h = hub.hub!;
  const api = { wsFs: (p: Rec) => h.tools.fs(String(p['task']), p), wsShell: (p: Rec) => h.tools.shell(String(p['task']), p) } as unknown as AgentHubApi;
  const env = new WsExecEnv({ hub: api, task, folder: pcDir, exec: 'pc' });
  const ctx = { abortSignal: undefined } as unknown as Context;
  // 写、读回、改（与 pi 的 edit 一样：整读整写）
  assert.equal((await env.writeFile(join(pcDir, '代码', 'main.py'), 'print("hello")\n')).ok, true);
  const text = await env.readTextFile(join(pcDir, '代码', 'main.py'), ctx);
  assert.ok(text.ok && text.value === 'print("hello")\n');
  assert.equal((await env.writeFile('代码/main.py', 'print("你好")\n')).ok, true, 'relative paths resolve in the workspace folder');
  assert.equal(readFileSync(join(pcDir, '代码', 'main.py'), 'utf8'), 'print("你好")\n');
  // 大文件：经多段帧，按块读，按行扫描
  const big = `${'第一行\n'}${'x'.repeat(1023)}\n`.repeat(6 * 1024);
  writeFileSync(join(pcDir, '大日志.txt'), big);
  const reader = await env.openBinaryReader(join(pcDir, '大日志.txt'), undefined, ctx);
  assert.ok(reader.ok);
  const info = await reader.value.info(ctx);
  assert.ok(info.ok && info.value.size === Buffer.byteLength(big));
  const scan = await reader.value.scanLines({ startLine: 0, endLine: 2 }, ctx);
  assert.ok(scan.ok && scan.value.newlines === 12 * 1024);
  const tail = await reader.value.read(Buffer.byteLength(big) - 5, 5, ctx);
  assert.ok(tail.ok && Buffer.from(tail.value).toString() === 'xxxx\n');
  await reader.value.close(ctx);
  // grep / find 在电脑上
  const g = await h.tools.fs(task, { op: 'grep', pattern: '你好', glob: '*.py' });
  assert.equal(g['text'], '代码/main.py:1: print("你好")');
  const f = await h.tools.fs(task, { op: 'find', pattern: '*.py' });
  assert.deepEqual(f['paths'], ['代码/main.py']);
  // 越界：hub 拒绝，不经过电脑
  const escaped = await env.readTextFile(join(dirname(pcDir), 'x.txt'), ctx);
  assert.ok(!escaped.ok && escaped.error.code === 'permission_denied');
  // bash：在电脑上的工作区文件夹里运行，输出经中继回来
  let out = '';
  // Windows 上 shell 是 Git Bash（pwd 打印 /c/…）或 PowerShell：用 node 打印工作目录，两种 shell 都认 ; 与 ls
  const cmd = process.platform === 'win32' ? 'node -e "console.log(process.cwd())"; ls 代码' : 'python3 --version >/dev/null 2>&1; pwd; ls 代码';
  const run = await env.exec(cmd, { onOutput: (t) => (out += t) }, ctx);
  assert.ok(run.ok && run.value.exitCode === 0, JSON.stringify(run));
  assert.match(out, new RegExp(`${pcDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`));
  assert.match(out, /main\.py/);
  assert.ok(!relay.frames.some((f) => f.includes('print("你好")')), 'the relay only sees ciphertext');
});

test('plugins over the relay (D44): the hub syncs the plugin to the computer by hash (chunked frames) and its tools run there, in the workspace folder', async () => {
  const h = hub.hub!;
  // 示例插件加一份 300 KB 的数据文件：上传时超过单帧，经分段传输
  const src = join(mkdtempSync(join(tmpdir(), 'ao-t3-plugin-')), 'hello-calc');
  cpSync(join(root, 'tests', 'fixtures', 'plugins', 'hello-calc'), src, { recursive: true });
  mkdirSync(join(src, 'data'));
  const big = randomBytes(300 * 1024).toString('hex');
  writeFileSync(join(src, 'data', 'big.txt'), big);
  await client.call('plugins.install', { source: src });
  await client.call('plugins.enable', { task, id: 'hello-calc', settings: { digits: 1 } });
  assert.equal(h.workspaceExec(task), 'pc');
  const r = await h.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'stats', input: { values: [2, 4] } }, undefined);
  assert.equal(r.status, 'done', r.text);
  const out = (r.result as { output: Rec }).output;
  assert.equal(out['mean'], 3);
  assert.deepEqual(out['settings'], { digits: 1, currency: 'CNY' });
  const dir = String(out['pluginDir']);
  assert.ok(dir.startsWith(join(pcHome, 'plugins', 'hello-calc')), `synced under the computer's home: ${dir}`);
  assert.equal(readFileSync(join(dir, 'data', 'big.txt'), 'utf8'), big);
  assert.ok(pcLog.some((l) => l.includes('[plugins] hello-calc') && l.includes('installed under')));
  if (findUv(pcHome, process.env) !== undefined) {
    const py = await h.workspace.act(task, { kind: 'plugin.tool', plugin: 'hello-calc', tool: 'compound', input: { principal: 100, rate: 0.1, years: 1 } }, undefined);
    assert.equal(py.status, 'done', py.text);
    assert.equal((py.result as { output: Rec }).output['amount'], 110);
    assert.equal((py.result as { output: Rec }).output['cwd'], pcDir);
  }
  await client.call('plugins.disable', { task, id: 'hello-calc' });
});

test('default workspace folder over the relay: tasks.create without project from a client makes <home>/ao-desk/<title> on the computer', async () => {
  const ui = await connectLocal(socketAddress(hubHome, 'hub'));
  await ui.call('session.hello', { sessionId: 'ui:t3-desk', kind: 'ui', presence: 'present' });
  const home = mkdtempSync(join(tmpdir(), 'ao-t3-home-'));
  const restoreHome = fakeHome(home); // 电脑的 daemon 在同一进程里：它的用户目录指向临时目录
  try {
    const t = (await ui.call('tasks.create', { title: '电脑上的新工作区', exec: 'pc' })) as { id: string };
    const want = join(home, 'ao-desk', '电脑上的新工作区');
    assert.ok(existsSync(want) && statSync(want).isDirectory(), 'created on the computer');
    assert.equal(hub.hub!.store.task(t.id)?.project, want);
    const up = (await ui.call('files.upload', { task: t.id, name: 'a.txt', data: Buffer.from('hi').toString('base64') })) as { path: string };
    assert.equal(readFileSync(join(want, up.path), 'utf8'), 'hi');
  } finally {
    restoreHome();
    ui.close();
  }
});

test('triggers over the relay (P3 C8): the hub watches a folder on the computer by snapshot; a new file fires once with what changed', async () => {
  const h = hub.hub!;
  assert.equal(h.workspaceExec(task), 'pc');
  const t = (await client.call('triggers.create', { task, title: '评审意见', watch: { glob: '评审/*.docx' }, say: '逐条修改' })) as { id: string };
  await h.triggers.check(t.id); // 基线（电脑上的快照）
  mkdirSync(join(pcDir, '评审'), { recursive: true });
  writeFileSync(join(pcDir, '评审', '专家.docx'), randomBytes(2_000_000)); // 哈希在电脑上算，内容不过中继
  const r = await h.triggers.check(t.id);
  assert.equal(r.status, 'fired', JSON.stringify(r));
  assert.equal((r as { summary: string }).summary, '新增 评审/专家.docx');
  const card = h.conversation
    .history(task, undefined, 200)
    .messages.map((m) => m.card)
    .filter((c) => c?.['type'] === 'trigger')
    .at(-1);
  assert.equal(card?.['summary'], '新增 评审/专家.docx');
  const again = await h.triggers.check(t.id);
  assert.notEqual(again.status, 'fired', 'the same change fires once');
  await client.call('triggers.remove', { id: t.id });
});

test('offline: dispatches queue (run.submit, docs batch, workspace action, command timer), dispatched with a note when the computer is back', async () => {
  const h = hub.hub!;
  await pc!.shutdown('lid closed');
  pc = undefined;
  // 正常退出时发 bye：hub 立刻知道电脑离线
  await until(async () => (await peerRow('pc'))?.['connected'] === false, 'pc offline');
  await assert.rejects(client.call('docs.batch.get', { id: (h.store.db.prepare('SELECT id FROM docs_batches LIMIT 1').get() as { id: string }).id }), (e: unknown) => e instanceof RpcError && e.code === RpcErrorCode.execOffline);

  const sub = (await client.call('run.submit', { name: '离线作业', exec: 'pc', category: 'analysis', spec: { command: ['node', '-e', 'console.log("补跑")'], cwd: pcDir, launcher: 'local' } })) as { deferred: Rec; exec: string };
  assert.equal(sub.deferred['deferred'], true);
  assert.equal(sub.exec, 'pc');
  const batch = (await client.call('docs.batch.create', { exec: 'pc', name: '四班作文', dir: join(pcDir, '作文'), instruction: '给作文打分', schema: ESSAY_SCHEMA })) as Rec;
  assert.equal(batch['deferred'], true);
  const ws = await h.workspace.act(task, { kind: 'run.submit', name: 'ws-离线', category: 'analysis', command: ['node', '-e', 'console.log(2)'] }, undefined);
  assert.equal(ws.status, 'done');
  assert.equal((ws.result as Rec)['deferred'], true);
  await client.call('timers.create', { in: '1s', text: '每晚汇总', command: { command: ['node', '-e', 'console.log("定时")'], cwd: pcDir, exec: 'pc' } });
  await until(() => h.execQueue.count('pc') === 4, 'four queued items');
  const row = await peerRow('pc');
  assert.equal(row?.['queued'], 4);
  assert.ok(h.conversation.history(task, undefined, 200).messages.some((m) => m.text.includes('已排队')));

  // 开机：电脑重新连上，hub 按顺序派发
  pc = await startDaemon(pcHome, (l) => pcLog.push(l));
  await until(() => h.execQueue.count('pc') === 0, 'queue drained', 30_000);
  const jobs = await until(async () => {
    const l = (await client.call('jobs.list', { exec: 'pc' })) as { jobs: { name: string }[] }[];
    const names = l[0]?.jobs.map((j) => j.name) ?? [];
    return ['离线作业', '四班作文', 'ws-离线', '每晚汇总'].every((n) => names.includes(n)) ? names : undefined;
  }, 'queued work submitted on pc');
  assert.ok(jobs.length >= 4);
  const notesText = h.conversation.history(task, undefined, 200).messages.map((m) => m.text).join('\n');
  assert.match(notesText, /因电脑离线，作业「ws-离线」推迟到 \d\d:\d\d 执行/);
  // 通知经发件箱异步送出（控制台渠道写进 hub 日志）
  await until(() => hubLog.some((l) => /\[notify\].*因电脑离线，批次「四班作文」推迟到 \d\d:\d\d 执行/.test(l)), 'notification for the deferred batch');
  await until(() => hubLog.some((l) => /\[notify\].*因电脑离线，定时任务「每晚汇总」推迟到/.test(l)), 'notification for the deferred timer');
});

test('network drop: the computer reconnects with a new session; hub restart: the computer reports again', async () => {
  const h = hub.hub!;
  const before = pcLog.filter((l) => l.includes('reporting to hub')).length;
  pc!.execNode!.dropConnection();
  await until(() => pcLog.filter((l) => l.includes('reporting to hub')).length > before, 'reconnected with a new session');
  await until(async () => (await peerRow('pc'))?.['connected'] === true && pc!.execNode!.online, 'online again');
  const r = (await client.call('docs.files.list', { exec: 'pc', dir: pcDir })) as { entries: unknown[] };
  assert.ok(r.entries.length > 0);
  void h;

  // hub 重启：已配对的电脑从数据库恢复为 exec，并经 probe 重新报到
  client.close();
  await hub.shutdown('restart');
  hub = await startDaemon(hubHome, (l) => hubLog.push(l));
  client = await openClient();
  await until(async () => (await peerRow('pc'))?.['connected'] === true, 'pc back after hub restart');
  assert.equal(((await client.call('hub.info')) as { defaultExec: string }).defaultExec, 'pc');
  const again = (await client.call('docs.files.list', { exec: 'pc', dir: pcDir })) as { entries: unknown[] };
  assert.ok(again.entries.length > 0);
});

test('revoking the exec node removes the exec; the computer stops reconnecting', async () => {
  const list = (await client.call('setup.devices.list')) as { devices: Rec[] };
  const d = list.devices.find((x) => x['kind'] === 'exec' && x['revokedAt'] === null)!;
  await client.call('setup.devices.revoke', { id: d['id'] });
  assert.equal((await peerRow('pc')), undefined);
  const err = await client.call('docs.files.list', { exec: 'pc', dir: pcDir }).then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  assert.match(String(err?.message), /unknown exec/);
  await until(() => pcLog.some((l) => l.includes('was revoked on hub')), 'computer told it was revoked');
  assert.ok(existsSync(execNodePath(pcHome)));
  assert.equal(loadExecNodeState(pcHome)?.name, 'pc');
});

// ---------------------------------------------------------------------------
// 单元

test('FrameStream: long lines are split into chunks and reassembled; other sessions and malformed chunks are dropped', async () => {
  const sent: ExecFrame[] = [];
  const a = new FrameStream('s1', (f) => sent.push(f));
  const b = new FrameStream('s1', () => {});
  const got: string[] = [];
  b.setEncoding('utf8');
  b.on('data', (d: string) => got.push(d));
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { text: '长'.repeat(CHUNK_CHARS * 3 + 17) } });
  a.write(`${line}\n{"jsonrpc":"2.0","id":2,"result":null}\n`);
  assert.equal(sent.length, 5, '4 chunks + 1 single frame');
  // 乱序投递（中继不保证顺序之外的情况也能处理），重复段忽略
  const chunks = sent.slice(0, 4) as Extract<ExecFrame, { x: 'm' }>[];
  for (const f of [chunks[2]!, chunks[0]!, chunks[3]!, chunks[0]!, chunks[1]!]) b.deliver(f);
  b.deliver(sent[4] as Extract<ExecFrame, { x: 'm' }>);
  b.deliver({ x: 'm', s: 's1', d: 'x', id: 9, i: 5, n: 2 });
  await wait(10);
  assert.deepEqual(got.join('').split('\n').filter((l) => l.length > 0), [line, '{"jsonrpc":"2.0","id":2,"result":null}']);
});

test('RPC over a pair of FrameStreams carries multi-megabyte results', async () => {
  const ab = new PassThrough({ objectMode: true });
  const ba = new PassThrough({ objectMode: true });
  const hubSide = new FrameStream('s', (f) => ab.write(f));
  const execSide = new FrameStream('s', (f) => ba.write(f));
  ab.on('data', (f: Extract<ExecFrame, { x: 'm' }>) => execSide.deliver(f));
  ba.on('data', (f: Extract<ExecFrame, { x: 'm' }>) => hubSide.deliver(f));
  const payload = 'a"b\\c中'.repeat(1_500_000);
  new RpcPeer(execSide, new Map([['big', () => ({ payload })]]), 'exec');
  const caller = new RpcPeer(hubSide, new Map(), 'hub');
  const r = await caller.call<{ payload: string }>('big');
  assert.equal(r.payload.length, payload.length);
  caller.close();
});

test('exec.fileReadBase64 over a plain stdio pipe (the ssh bridge framing) carries an 8 MB file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-t3-b64-'));
  const bytes = randomBytes(MAX_FILE_BYTES);
  writeFileSync(join(dir, 'big.pptx'), bytes);
  const toExec = new PassThrough();
  const toHub = new PassThrough();
  new RpcPeer(Duplex.from({ readable: toExec, writable: toHub }), new Map([['exec.fileReadBase64', (p: unknown) => readProjectFileBase64(dir, String((p as Rec)['path']), MAX_FILE_BYTES)]]), 'exec');
  const caller = new RpcPeer(Duplex.from({ readable: toHub, writable: toExec }), new Map(), 'hub');
  const r = await caller.call<{ data: string; size: number }>('exec.fileReadBase64', { path: 'big.pptx' });
  assert.equal(r.size, bytes.length);
  assert.ok(Buffer.from(r.data, 'base64').equals(bytes));
  caller.close();
});

test('ssh / socket peers are unchanged: kind ssh, gated by remote-compute, never queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-t3-ssh-'));
  const h = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { gpu: inProcessOpener(new Map([['events.subscribe', () => ({})]]), 'gpu') },
    defaultExec: 'gpu',
    extensions: { 'remote-compute': false },
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
  });
  await h.start();
  try {
    assert.equal(h.execKind('gpu'), 'ssh');
    assert.equal(h.isOwnMachine('gpu'), false);
    assert.deepEqual(h.remoteExecs(), ['gpu']);
    assert.equal(h.execOffline('gpu'), false, 'ssh peers are never treated as an offline computer');
    assert.equal(h.deferIfOffline({ type: 'submit', exec: 'gpu', request: { name: 'x' } }, 'o', 'u'), undefined);
    const rows = (await h.handlers().get('peers.list')!(undefined, { peer: undefined as unknown as RpcPeer })) as Rec[];
    assert.equal(rows.find((r) => r['name'] === 'gpu')?.['kind'], 'ssh');
  } finally {
    await wait(20);
    await h.close();
  }
});
