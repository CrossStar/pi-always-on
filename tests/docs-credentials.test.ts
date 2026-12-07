// 凭据跟着工作走：模型 key 只在 hub（托管实例的 secrets.env），电脑（exec，另一个进程、环境里没有 key）跑批次时，
// hub 在提交作业时把 key 作为 secretEnv 下发；exec 只注入子进程环境，不写进任何文件、作业库或日志。
// 覆盖：批次跑通（坏的 docx 干净地失败）；跑到一半重启电脑上的 daemon，脱离的批次进程照常跑完；续跑再次下发 key；
// 两边 home 里（hub 的 secrets.env 除外）、电脑的输出里都找不到 key；旧版 exec / 没有 key 时的报错；sbatch 拒绝 secretEnv。
// 需要 dist/（cli.mjs、ao-exec.mjs、ao-batch.mjs），测试开始时自动构建。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, RpcError, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { joinHub } from '../src/kernel/relay/exec-node.ts';
import { FakeRelay } from './fixtures/fake-relay.ts';
import { docx, ESSAY_SCHEMA, FakeLlm } from './fixtures/fake-llm.ts';
import { batchCredentials } from '../src/packs/docs/hub-pack.ts';
import { checkSecretEnv, redactSecrets } from '../src/packs/research/exec/service.ts';
import { SbatchLauncher } from '../src/packs/research/exec/launchers.ts';
import { Slurm } from '../src/packs/research/exec/slurm.ts';
import { withoutModelKeys } from '../src/packs/docs/pytool.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'sk-hub-only-5c1e7a9d2b';
const KEY_ENV = 'AO_LLM_API_KEY_CUSTOM';
type Rec = Record<string, unknown>;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(100);
  }
}

let relay: FakeRelay;
let llm: FakeLlm;
let hubHome: string;
let pcHome: string;
let pcDir: string;
let hub: Daemon;
let client: RpcPeer;
let pc: ChildProcess | undefined;
const pcOut: string[] = [];
const hubLog: string[] = [];

/** 电脑上的 daemon：独立进程，环境里没有任何模型 key。 */
function startPc(): ChildProcess {
  const env = withoutModelKeys(process.env);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(root, 'dist/runtime/cli.mjs'), 'daemon', '--home', pcHome], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (d: Buffer) => pcOut.push(d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => pcOut.push(d.toString('utf8')));
  return child;
}

async function stopPc(): Promise<void> {
  const p = pc;
  if (p === undefined || p.exitCode !== null) return;
  const exited = new Promise<void>((r) => p.once('exit', () => r()));
  p.kill('SIGTERM');
  await exited;
}

const peerConnected = async (): Promise<boolean> => ((await client.call('peers.list')) as Rec[]).some((p) => p['name'] === 'pc' && p['connected'] === true);

/** 目录里所有文件（递归），找含 needle 的。 */
function filesContaining(dir: string, needle: string, skip: (path: string) => boolean = () => false): string[] {
  const hits: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (skip(p)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && statSync(p).size < 64 * 1024 * 1024 && readFileSync(p).includes(needle)) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  delete process.env[KEY_ENV];
  relay = await new FakeRelay().start();
  llm = await new FakeLlm().start();
  hubHome = mkdtempSync(join(tmpdir(), 'ao-cred-hub-'));
  pcHome = mkdtempSync(join(tmpdir(), 'ao-cred-pc-'));
  pcDir = mkdtempSync(join(tmpdir(), 'ao-cred-files-'));
  writeFileSync(join(hubHome, 'config.json'), JSON.stringify({ origin: 'cloud', roles: ['hub'], relay: { url: relay.url }, exec: { tickMs: 100, settleMs: 100 } }));
  writeFileSync(join(pcHome, 'config.json'), JSON.stringify({ origin: 'pc', roles: ['exec'], exec: { tickMs: 100, settleMs: 100 } }));
  hub = await startDaemon(hubHome, (l) => hubLog.push(l));
  client = await connectLocal(socketAddress(hubHome, 'hub'));
  const pairing: Rec[] = [];
  client.onNotification('devices.pairing', (p) => pairing.push(p as Rec));
  await client.call('session.hello', { sessionId: 's-cred', user: 'teacher', presence: 'present', cwd: pcDir });
  await until(() => hub.relay?.connected, 'hub connected to relay');
  const code = (await client.call('setup.devices.pair', { kind: 'exec', name: 'pc' })) as { uri: string; slot: string };
  const joined = joinHub({ home: pcHome, uri: code.uri, name: 'pc', onCode: () => undefined });
  await until(() => pairing.find((n) => n['slot'] === code.slot), 'pairing request');
  await client.call('setup.devices.confirm', { slot: code.slot, accept: true });
  await joined;
});

after(async () => {
  await stopPc();
  client.close();
  await hub.shutdown('test');
  await relay.close();
  await llm.close();
  delete process.env[KEY_ENV];
});

test('the hub hands its model key to a batch on a computer that has none; exec restart mid-batch; resume; the key is never written down', async () => {
  pc = startPc();
  await until(peerConnected, 'pc connected');
  // key 只设在 hub（写进 hub 的 secrets.env 与 hub 进程环境）；电脑进程启动时已去掉
  await client.call('docs.models.set', { provider: 'custom', model: 'fake-model', baseUrl: llm.url, apiKey: KEY });
  assert.equal(process.env[KEY_ENV], KEY);

  const dir = join(pcDir, '作业');
  mkdirSync(dir);
  for (let i = 1; i <= 4; i += 1) writeFileSync(join(dir, `学生${i}.txt`), `第 ${i} 篇作文：今天天气很好。${'春天来了。'.repeat(i)}`);
  writeFileSync(join(dir, '学生5.docx'), docx(['学生5的作文', '秋天到了。']));
  writeFileSync(join(dir, '坏文件.docx'), Buffer.from('this is not a zip file'));

  // 前 2 个请求正常回答，之后挂起：此时重启电脑上的 daemon
  llm.holdAfter = 2;
  llm.invalidAlways.add('学生4'); // 一份一直输出不合规：留给续跑重做
  const b = (await client.call('docs.batch.create', { exec: 'pc', name: '五班作文', dir, instruction: '给作文打分', schema: ESSAY_SCHEMA, concurrency: 2 })) as { id: string; jobId: string };
  await until(() => llm.blocked >= 1, 'requests held');
  await stopPc();
  await until(async () => !(await peerConnected()), 'pc offline');
  pc = startPc();
  await until(peerConnected, 'pc back');
  llm.release();
  const done = await until(async () => {
    const g = (await client.call('docs.batch.get', { id: b.id })) as { job: { id: string; state: string } | null; counts: { ok: number; failed: number; total: number }; items: { label: string; status: string; result?: { error?: string } }[] };
    return g.job !== null && g.job.id === b.jobId && ['completed', 'failed', 'killed', 'lost'].includes(g.job.state) ? g : undefined;
  }, 'batch done', 60_000);
  // 有一份失败时 ao-batch 以 2 退出（作业 failed，摘要 5/6）；没有 key 时是整批 fatal、0 份成功
  assert.match(String((done.job as Rec | null)?.['summary']), /^4\/6 ok, 2 failed/, 'the detached batch process kept its key across the exec restart');
  assert.deepEqual([done.counts.ok, done.counts.failed, done.counts.total], [4, 2, 6]);
  assert.equal(done.items.find((i) => i.label === '坏文件')?.status, 'failed');
  assert.ok(llm.requests.length >= 4 && llm.requests.every((r) => r.auth === `Bearer ${KEY}`), 'every model call used the hub key');

  // 续跑（只重做失败项）：hub 再次下发 key
  const before = llm.requests.length;
  llm.invalidAlways.delete('学生4');
  const r = (await client.call('docs.batch.resume', { id: b.id, onlyFailed: true })) as { jobId: string; reset: number[] };
  assert.equal(r.reset.length, 1);
  const again = await until(async () => {
    const g = (await client.call('docs.batch.get', { id: b.id })) as { job: { id: string; state: string; summary?: string } | null; counts: { ok: number; failed: number } };
    return g.job?.id === r.jobId && ['completed', 'failed', 'killed', 'lost'].includes(g.job.state) ? g : undefined;
  }, 'resume done', 60_000);
  assert.match(again.job?.summary ?? '', /^5\/6 ok, 1 failed/, 'not "API key missing"');
  assert.deepEqual([again.counts.ok, again.counts.failed], [5, 1]);
  assert.ok(llm.requests.length > before && llm.requests.slice(before).every((q) => q.auth === `Bearer ${KEY}`), 'the resumed job got the key again');

  // key 不在电脑的任何文件里（作业库、spec.json、日志、批次目录），也不在电脑 daemon 的输出里
  assert.deepEqual(filesContaining(pcHome, KEY), []);
  assert.deepEqual(filesContaining(pcDir, KEY), []);
  assert.ok(!pcOut.join('').includes(KEY));
  // hub 上只有 secrets.env 里有
  assert.deepEqual(filesContaining(hubHome, KEY).map((p) => p.slice(hubHome.length + 1)), ['secrets.env']);
  assert.ok(!hubLog.join('\n').includes(KEY));
});

test('no key on the hub nor on the exec: a clear refusal naming the variable only', async () => {
  await client.call('docs.models.providers.key', { id: 'custom', apiKey: null });
  assert.equal(process.env[KEY_ENV], undefined);
  await assert.rejects(
    client.call('docs.batch.create', { exec: 'pc', name: '没有 key', dir: join(pcDir, '作业'), instruction: '打分', schema: ESSAY_SCHEMA }),
    (e: unknown) => e instanceof RpcError && /no API key for custom \(AO_LLM_API_KEY_CUSTOM\)/.test(e.message),
  );
});

test('batchCredentials: hub key wins; exec-local key when the hub has none; an old exec without a local key asks for an update', () => {
  const hubEnv = { [KEY_ENV]: KEY };
  assert.deepEqual(batchCredentials(hubEnv, 'pc', 'custom', KEY_ENV, { keyPresent: false, acceptsSecretEnv: true }), { [KEY_ENV]: KEY });
  assert.deepEqual(batchCredentials(hubEnv, 'pc', 'custom', KEY_ENV, { keyPresent: true, acceptsSecretEnv: true }), { [KEY_ENV]: KEY });
  assert.equal(batchCredentials({}, 'pc', 'custom', KEY_ENV, { keyPresent: true, acceptsSecretEnv: true }), undefined);
  assert.equal(batchCredentials(hubEnv, 'pc', 'custom', KEY_ENV, { keyPresent: true }), undefined, 'old exec with its own key keeps working');
  assert.throws(() => batchCredentials(hubEnv, 'pc', 'custom', KEY_ENV, { keyPresent: false }), (e: Error) => /older AO Desk.*update the AO Desk app/.test(e.message) && !e.message.includes(KEY));
  assert.throws(() => batchCredentials({}, 'pc', 'custom', KEY_ENV, { keyPresent: false, acceptsSecretEnv: true }), /no API key/);
  // 旧版 exec 的续跑（不知道本机有没有 key）：照旧提交
  assert.equal(batchCredentials(hubEnv, 'pc', 'custom', KEY_ENV, {}), undefined);
});

test('secretEnv: validated, redacted, refused by sbatch (it would land in job.sbatch), kept out of plugin processes', async () => {
  assert.equal(checkSecretEnv(undefined), undefined);
  assert.equal(checkSecretEnv({}), undefined);
  assert.deepEqual(checkSecretEnv({ [KEY_ENV]: KEY }), { [KEY_ENV]: KEY });
  assert.throws(() => checkSecretEnv({ 'A;rm': 'x' }), /invalid variable name/);
  assert.throws(() => checkSecretEnv({ A: 1 }), /non-empty string/);
  assert.equal(redactSecrets(`bad ${KEY} here`, { [KEY_ENV]: KEY }), 'bad *** here');
  const runDir = mkdtempSync(join(tmpdir(), 'ao-cred-sbatch-'));
  if (process.platform !== 'win32') {
    await assert.rejects(
      new SbatchLauncher(new Slurm()).launch({ jobId: 'j', name: 'n', runId: 'r', runDir, spec: { command: ['true'], cwd: runDir, launcher: 'sbatch' }, aoExec: { node: 'node', script: 'x' }, logLibDir: runDir, secretEnv: { [KEY_ENV]: KEY } }),
      /cannot carry secret/,
    );
    assert.deepEqual(readdirSync(runDir), []);
  }
  assert.deepEqual(withoutModelKeys({ PATH: '/bin', [KEY_ENV]: KEY, AO_LLM_API_KEY_DEEPSEEK: 'x' }), { PATH: '/bin' });
});
