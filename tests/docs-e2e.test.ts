// docs 包端到端（framework.md §7 F1）：daemon（hub + exec 同进程）+ 假模型服务。
// 20 份文件（.txt / .docx / 一份不支持的 .pdf）的批次，跑到一半停掉作业，续跑只做剩下的；
// onlyFailed 只重做失败项；审阅状态合并；模型设置写 secrets.env（600、保留其他行、不回显 key）；key 无效时整批停止。
// 需要 dist/（ao-exec.mjs、ao-batch.mjs），测试开始时自动构建。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { docx, ESSAY_SCHEMA, FakeLlm } from './fixtures/fake-llm.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const KEY = 'sk-e2e-secret-9876';
let daemon: Daemon;
let client: RpcPeer;
let home: string;
let llm: FakeLlm;
const logLines: string[] = [];

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  llm = await new FakeLlm().start();
  home = mkdtempSync(join(tmpdir(), 'ao-docs-e2e-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 } }));
  writeFileSync(join(home, 'secrets.env'), '# 其他凭据\nFEISHU_APP_ID=cli_keep\n', { mode: 0o600 });
  daemon = await startDaemon(home, (line) => logLines.push(line));
  client = await connectLocal(socketAddress(home, 'hub'));
  await client.call('session.hello', { sessionId: 's-docs', user: 'teacher', presence: 'present' });
});

after(async () => {
  client.close();
  await daemon.shutdown('test');
  await llm.close();
});

type Batch = {
  id: string;
  jobIds: string[];
  job: { id: string; state: string } | null;
  counts: { total: number; ok: number; failed: number; pending: number; review: Record<string, number> };
  items: { index: number; label: string; status: string; result?: { ok: boolean; errorKind?: string; output?: Record<string, unknown> }; review?: { status: string }; effective?: Record<string, unknown> }[];
};

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const getBatch = (id: string): Promise<Batch> => client.call('docs.batch.get', { id }) as Promise<Batch>;
const TERMINAL = ['completed', 'failed', 'killed', 'lost'];
const waitTerminal = (id: string, jobId: string): Promise<Batch> =>
  waitFor(async () => {
    const b = await getBatch(id);
    return b.job?.id === jobId && TERMINAL.includes(b.job.state) ? b : undefined;
  });

test('models: providers, set (key into secrets.env, 600, other lines kept, never echoed), get, test', async () => {
  const providers = (await client.call('docs.models.providers')) as { id: string; keyEnv: string }[];
  assert.deepEqual(providers.map((p) => p.id), ['deepseek', 'qwen', 'doubao', 'kimi', 'zhipu', 'openai', 'anthropic']);
  assert.equal(((await client.call('docs.models.get')) as { configured: boolean }).configured, false);
  const set = await client.call('docs.models.set', { provider: 'custom', model: 'fake-model', baseUrl: llm.url, apiKey: KEY });
  assert.ok(!JSON.stringify(set).includes(KEY), 'the key must not be echoed');
  assert.deepEqual(set, { configured: true, provider: 'custom', model: 'fake-model', baseUrl: llm.url, api: 'chat-completions', vision: false, keyEnv: 'AO_LLM_API_KEY_CUSTOM', keyPresent: true, keyHint: '…9876' });
  // 旧版的 custom + baseUrl 变成一个用户自定义厂商（D45）
  const after = (await client.call('docs.models.providers')) as { id: string; custom: boolean; api: string; models?: string[] }[];
  assert.deepEqual(after.at(-1), { id: 'custom', name: '自定义', api: 'chat-completions', baseUrl: llm.url, model: 'fake-model', models: ['fake-model'], vision: false, custom: true, keyEnv: 'AO_LLM_API_KEY_CUSTOM', keyPresent: true, keyHint: '…9876' });
  const secrets = readFileSync(join(home, 'secrets.env'), 'utf8');
  assert.equal(secrets, `# 其他凭据\nFEISHU_APP_ID=cli_keep\nAO_LLM_API_KEY_CUSTOM=${KEY}\n`);
  if (process.platform !== 'win32') assert.equal(statSync(join(home, 'secrets.env')).mode & 0o777, 0o600);
  const config = readFileSync(join(home, 'config.json'), 'utf8');
  assert.ok(!config.includes(KEY));
  assert.deepEqual((JSON.parse(config) as { docs: unknown }).docs, {
    customProviders: [{ id: 'custom', name: '自定义', api: 'chat-completions', baseUrl: llm.url, vision: false, models: ['fake-model'] }],
    model: { provider: 'custom', model: 'fake-model', baseUrl: llm.url, api: 'chat-completions', vision: false },
  });
  assert.equal(((JSON.parse(config) as { exec: { tickMs: number } }).exec.tickMs), 100, 'other config kept');
  assert.ok(!logLines.join('\n').includes(KEY));
  const t = (await client.call('docs.models.test', {})) as { ok: boolean; latencyMs: number };
  assert.equal(t.ok, true);
  assert.equal(llm.requests.at(-1)?.auth, `Bearer ${KEY}`);
});

let batchId: string;
let docsDir: string;
const labels: string[] = [];

test('20 files: kill mid-way, resume runs only the remaining items; onlyFailed redoes only the failed one; notifications', async () => {
  docsDir = mkdtempSync(join(tmpdir(), 'ao-docs-e2e-files-'));
  const files: { path: string }[] = [];
  for (let i = 1; i <= 20; i += 1) {
    const name = `学生${String(i).padStart(2, '0')}`;
    labels.push(name);
    let path: string;
    if (i === 20) {
      path = join(docsDir, `${name}.rtf`);
      writeFileSync(path, '{\\rtf1 scanned}');
    } else if (i % 3 === 0) {
      path = join(docsDir, `${name}.docx`);
      writeFileSync(path, docx([`${name}的作文`, '春天来了，'.repeat(i)]));
    } else {
      path = join(docsDir, `${name}.txt`);
      writeFileSync(path, `${name}的作文。${'夏天很热。'.repeat(i)}`);
    }
    files.push({ path });
  }
  // 闸门：前 8 个请求正常回答，之后的挂起；在挂起时停掉作业，不依赖运行器快慢
  llm.holdAfter = 8;
  llm.invalidOnce.add('学生02');
  const created = (await client.call('docs.batch.create', { name: '三班作文', files, instruction: '按评分标准打分，满分 40。', schema: ESSAY_SCHEMA, concurrency: 2 })) as { id: string; jobId: string; total: number; dir: string };
  batchId = created.id;
  assert.equal(created.total, 20);
  assert.ok(!readFileSync(join(created.dir, 'batch.json'), 'utf8').includes(KEY), 'the key is not written into the batch directory');
  // 跑了几份、其余请求挂在闸门上时停掉作业；停稳之后再放行（挂起的回答发往已退出的进程）
  await waitFor(async () => ((await getBatch(batchId)).counts.ok >= 5 && llm.blocked >= 1 ? true : undefined));
  await client.call('job.stop', { id: created.jobId });
  const stopped = await waitTerminal(batchId, created.jobId);
  llm.release();
  assert.equal(stopped.job?.state, 'killed');
  const doneBefore = new Set(stopped.items.filter((i) => i.status !== 'pending').map((i) => i.label));
  assert.ok(doneBefore.size >= 5 && doneBefore.size < 20, `done before resume: ${doneBefore.size}`);
  await waitFor(async () => (logLines.some((l) => l.includes('「三班作文」已停止')) ? true : undefined));

  // 续跑：只做没有结果的条目；顺便让一份一直输出不合规
  const firstRunRequests = llm.requests.length;
  const pendingLabels = stopped.items.filter((i) => i.status === 'pending' && i.label !== '学生20').map((i) => i.label);
  const badLabel = pendingLabels.at(-1)!;
  llm.invalidAlways.add(badLabel);
  llm.delayMs = 0;
  const r1 = (await client.call('docs.batch.resume', { id: batchId })) as { jobId: string; reset: number[] };
  assert.deepEqual(r1.reset, []);
  const resumed = await waitTerminal(batchId, r1.jobId);
  const second = llm.requests.slice(firstRunRequests).map((r) => r.label);
  for (const l of second) assert.ok(!doneBefore.has(l ?? ''), `${String(l)} already had a result but was requested again`);
  assert.deepEqual([...new Set(second)].sort(), pendingLabels.sort());
  assert.equal(resumed.job?.state, 'failed', 'some items failed → exit 2 → failed');
  assert.equal(resumed.counts.ok, 18);
  assert.equal(resumed.counts.failed, 2);
  assert.equal(resumed.counts.pending, 0);
  assert.equal(resumed.items[19]?.result?.errorKind, 'unsupported');
  assert.equal(resumed.items.find((i) => i.label === badLabel)?.result?.errorKind, 'format');
  assert.equal(resumed.jobIds.length, 2);
  await waitFor(async () => (logLines.some((l) => l.includes('「三班作文」完成：18/20 份，2 份失败')) ? true : undefined));
  const notice = logLines.find((l) => l.includes('「三班作文」完成：18/20 份'))!;
  assert.match(notice, /\[notify\] warn .*2 份失败（[^）]*格式不支持 1/);
  assert.match(notice, /2 份失败（[^）]*输出格式不符 1/);

  // 只重做失败的：格式不支持的那份不重做
  llm.invalidAlways.delete(badLabel);
  const beforeRetry = llm.requests.length;
  const r2 = (await client.call('docs.batch.resume', { id: batchId, onlyFailed: true })) as { jobId: string; reset: number[] };
  assert.deepEqual(r2.reset, [labels.indexOf(badLabel)]);
  const final = await waitTerminal(batchId, r2.jobId);
  assert.deepEqual([...new Set(llm.requests.slice(beforeRetry).map((r) => r.label))], [badLabel]);
  assert.equal(final.counts.ok, 19);
  assert.equal(final.counts.failed, 1);
  assert.equal(final.job?.state, 'failed');
  // ao.log 进度与自报结果经 exec 监控进了作业
  const detail = (await client.call('jobs.get', { id: r2.jobId })) as { job: { summary?: string } };
  assert.match(detail.job.summary ?? '', /19\/20 ok, 1 failed/);
});

test('review.set: states and edits merge into batch.get; edited value wins in effective, original kept', async () => {
  await client.call('docs.review.set', { batch: batchId, item: 0, status: 'accepted' });
  const r = (await client.call('docs.review.set', { batch: batchId, item: 1, status: 'edited', edits: { score: 40, comment: '老师改过' } })) as { status: string };
  assert.equal(r.status, 'edited');
  await client.call('docs.review.set', { batch: batchId, item: 2, status: 'rejected' });
  await assert.rejects(client.call('docs.review.set', { batch: batchId, item: 99, status: 'accepted' }), /item must be an index/);
  await assert.rejects(client.call('docs.review.set', { batch: batchId, item: 0, status: 'great' }), /status must be one of/);
  const b = await getBatch(batchId);
  assert.equal(b.items[0]?.review?.status, 'accepted');
  const one = b.items[1]!;
  assert.equal(one.review?.status, 'edited');
  assert.equal(one.effective?.['score'], 40);
  assert.equal(one.effective?.['comment'], '老师改过');
  assert.equal(one.effective?.['level'], '良');
  assert.notEqual(one.result?.output?.['comment'], '老师改过');
  assert.deepEqual(b.counts.review, { pending: 16, accepted: 1, edited: 1, rejected: 1 });
  const list = (await client.call('docs.batch.list')) as { id: string; name: string }[];
  assert.ok(list.some((x) => x.id === batchId && x.name === '三班作文'));
});

test('files.list / files.read and a batch from a directory (supported files only, sorted)', async () => {
  const listed = (await client.call('docs.files.list', { dir: docsDir })) as { entries: { name: string; supported: boolean }[] };
  assert.equal(listed.entries.length, 20);
  assert.equal(listed.entries.filter((e) => !e.supported).map((e) => e.name).join(), '学生20.rtf');
  const read = (await client.call('docs.files.read', { path: join(docsDir, '学生03.docx'), maxChars: 9 })) as { text: string; truncated: boolean; format: string };
  assert.equal(read.format, 'docx');
  assert.equal(read.text, '学生03的作文\n春');
  assert.equal(read.truncated, true);
  await assert.rejects(client.call('docs.files.read', { path: join(docsDir, '学生20.rtf') }), /unsupported format/);
  await assert.rejects(client.call('docs.files.list', { dir: 'relative/dir' }), /absolute path/);
  const fromDir = (await client.call('docs.batch.create', { name: '目录批次', dir: docsDir, instruction: '打分', schema: ESSAY_SCHEMA, concurrency: 4 })) as { id: string; total: number; jobId: string };
  assert.equal(fromDir.total, 19);
  const done = await waitTerminal(fromDir.id, fromDir.jobId);
  assert.equal(done.job?.state, 'completed');
  assert.deepEqual(done.items.map((i) => i.label), labels.slice(0, 19));
  await waitFor(async () => (logLines.some((l) => /\[notify\] info .*「目录批次」完成：19\/19 份/.test(l)) ? true : undefined));
});

test('an invalid key stops the batch (no items written, resumable) and models.test reports auth without echoing the key', async () => {
  llm.authFail = true;
  try {
    const t = (await client.call('docs.models.test', {})) as { ok: boolean; errorKind?: string; error?: string };
    assert.equal(t.ok, false);
    assert.equal(t.errorKind, 'auth');
    assert.ok(!(t.error ?? '').includes(KEY));
    const b = (await client.call('docs.batch.create', { name: '坏 key', files: [{ path: join(docsDir, '学生01.txt') }, { path: join(docsDir, '学生02.txt') }, { path: join(docsDir, '学生04.txt') }], instruction: '打分', schema: ESSAY_SCHEMA, concurrency: 1 })) as { id: string; jobId: string };
    const done = await waitTerminal(b.id, b.jobId);
    assert.equal(done.job?.state, 'failed');
    assert.equal(done.counts.pending, 3);
    await waitFor(async () => (logLines.some((l) => /\[notify\] warn .*「坏 key」中止：0\/3 份已完成/.test(l)) ? true : undefined));
    const authRequests = llm.requests.filter((r) => r.label !== undefined && ['学生01', '学生02', '学生04'].includes(r.label)).length;
    assert.ok(authRequests >= 1);
    // 换好 key（这里是服务恢复）后续跑，三份都重做
    llm.authFail = false;
    const r = (await client.call('docs.batch.resume', { id: b.id })) as { jobId: string };
    const ok = await waitTerminal(b.id, r.jobId);
    assert.equal(ok.counts.ok, 3);
  } finally {
    llm.authFail = false;
  }
  // 没配 key 的厂商：创建时就报错
  await assert.rejects(client.call('docs.batch.create', { name: 'x', files: [{ path: join(docsDir, '学生01.txt') }], instruction: 'x', schema: ESSAY_SCHEMA, model: { provider: 'deepseek' } }), /no API key for deepseek/);
  assert.ok(!logLines.join('\n').includes(KEY));
});
