// docs 包的单元部分：.docx 提取、输出校验、单个条目的重试、整批的 auth 停止与缺 key、secrets.env 写入。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docxText, extractText, readZipEntry, truncate, UnsupportedFormatError, wordXmlToText } from '../src/packs/docs/extract.ts';
import { checkSchema, validate } from '../src/packs/docs/schema.ts';
import { processItem, readItem, resetFailed, runBatch, writeItem, type BatchManifest } from '../src/packs/docs/batch.ts';
import { classifyHttp, LlmError } from '../src/kernel/models/llm.ts';
import { loadSecrets, saveSecret } from '../src/runtime/secrets.ts';
import { docx, ESSAY_SCHEMA, FakeLlm, zip } from './fixtures/fake-llm.ts';

let llm: FakeLlm;
before(async () => {
  llm = await new FakeLlm().start();
});
after(async () => {
  await llm.close();
});

const noSleep = async (): Promise<void> => {};

function manifest(dir: string, files: string[], extra: Partial<BatchManifest> = {}): BatchManifest {
  const m: BatchManifest = {
    id: 'b_test',
    name: '测试批次',
    files: files.map((path) => ({ path })),
    instruction: '按评分标准给作文打分，满分 40。',
    schema: ESSAY_SCHEMA,
    model: { provider: 'custom', model: 'fake', baseUrl: llm.url, keyEnv: 'AO_TEST_KEY' },
    concurrency: 2,
    maxInputChars: 2_000,
    retryBaseMs: 5,
    ...extra,
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'batch.json'), JSON.stringify(m));
  return m;
}

test('docx: paragraphs, tabs, breaks and entities; stored and deflated entries; bad archives', () => {
  const buf = docx(['第一段：春天来了。', 'A & B <c>', '', '第三段'], {});
  assert.equal(docxText(buf), '第一段：春天来了。\nA & B <c>\n\n第三段');
  assert.equal(docxText(docx(['stored'], { store: true })), 'stored');
  assert.equal(wordXmlToText('<w:p><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t><w:br/><w:t>&#x4E2D;&#25991;&quot;</w:t></w:r></w:p>'), 'a\tb\n中文"');
  assert.equal(readZipEntry(zip([{ name: 'x.txt', data: Buffer.from('hi') }]), 'missing'), undefined);
  assert.throws(() => docxText(zip([{ name: 'x.txt', data: Buffer.from('hi') }])), /word\/document.xml missing/);
  assert.throws(() => docxText(Buffer.from('not a zip at all, definitely not')), /not a zip/);
  const dir = mkdtempSync(join(tmpdir(), 'ao-docs-x-'));
  writeFileSync(join(dir, 'a.docx'), buf);
  writeFileSync(join(dir, 'b.md'), '\ufeff# 标题\n正文');
  // GB18030（Windows 记事本的“ANSI”）编码的“你好”
  writeFileSync(join(dir, 'c.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
  writeFileSync(join(dir, 'd.pdf'), '%PDF-1.4');
  assert.equal(extractText(join(dir, 'a.docx')).format, 'docx');
  assert.equal(extractText(join(dir, 'b.md')).text, '# 标题\n正文');
  assert.equal(extractText(join(dir, 'c.txt')).text, '你好');
  assert.throws(() => extractText(join(dir, 'd.pdf')), UnsupportedFormatError);
  assert.deepEqual(truncate('abcdef', 4), { text: 'abcd', truncated: true });
  assert.deepEqual(truncate('a😀', 2), { text: 'a', truncated: true });
});

test('schema: checkSchema and validate cover type, required, enum, bounds, items', () => {
  assert.deepEqual(checkSchema(ESSAY_SCHEMA), []);
  assert.match(checkSchema({ type: 'thing' })[0] ?? '', /unknown type/);
  assert.deepEqual(validate(ESSAY_SCHEMA, { score: 30, level: '良', comment: 'x' }), []);
  const errors = validate(ESSAY_SCHEMA, { score: 41.5, level: '好' });
  assert.ok(errors.some((e) => e.includes('$.score: expected integer')));
  assert.ok(errors.some((e) => e.includes('$.level: must be one of')));
  assert.ok(errors.some((e) => e.includes('$.comment: is required')));
  // 模型给的 enum: [] 不算约束
  assert.deepEqual(validate({ type: 'object', properties: { title: { type: 'string', enum: [] } } }, { title: '风电场' }), []);
  assert.deepEqual(validate({ type: 'integer', maximum: 40 }, 41), ['$: must be <= 40']);
  assert.deepEqual(validate({ type: 'array', items: { type: 'string' }, minItems: 1 }, [1]), ['$[0]: expected string, got integer']);
  assert.deepEqual(validate({ type: 'number' }, 3), []);
  assert.deepEqual(validate({ type: ['string', 'null'] }, null), []);
});

test('processItem: invalid output is retried once with the errors; 429 backs off and retries; 401 throws auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-docs-p-'));
  writeFileSync(join(dir, '张三.txt'), '我的春天作文。');
  writeFileSync(join(dir, '李四.txt'), '李四的作文。');
  writeFileSync(join(dir, '王五.txt'), '王五的作文。');
  writeFileSync(join(dir, '赵六.txt'), '赵六的作文。');
  const m = manifest(dir, ['张三', '李四', '王五', '赵六'].map((n) => join(dir, `${n}.txt`)));
  llm.invalidOnce.add('张三');
  const a = await processItem(m, 0, 'sk-unit', { sleep: noSleep });
  assert.equal(a.ok, true, a.error);
  assert.equal(llm.count('张三'), 2);
  const retry = llm.requests.filter((r) => r.label === '张三')[1]!;
  assert.match(retry.messages.at(-1)!.content, /不符合要求[\s\S]*not valid JSON/);
  assert.match(retry.messages[0]!.content, /JSON Schema[\s\S]*"score"/);
  assert.equal(retry.auth, 'Bearer sk-unit');
  assert.equal(a.usage?.totalTokens, 30);

  llm.invalidAlways.add('李四');
  const b = await processItem(m, 1, 'sk-unit', { sleep: noSleep });
  assert.equal(b.ok, false);
  assert.equal(b.errorKind, 'format');
  assert.match(b.error ?? '', /score: expected integer/);
  assert.equal(llm.count('李四'), 2);

  llm.rateOnce.add('王五');
  const c = await processItem(m, 2, 'sk-unit', { sleep: noSleep });
  assert.equal(c.ok, true);
  assert.equal(llm.count('王五'), 2);

  llm.authFail = true;
  try {
    await assert.rejects(processItem(m, 3, 'sk-unit', { sleep: noSleep }), (e: unknown) => e instanceof LlmError && e.kind === 'auth' && !e.message.includes('sk-unit'));
  } finally {
    llm.authFail = false;
  }
  assert.deepEqual(classifyHttp(429, '{"error":"insufficient_quota"}'), { kind: 'quota', retry: false });
  assert.deepEqual(classifyHttp(503, ''), { kind: 'model', retry: true });
});

test('runBatch: skips items with results, writes ao.log events, exit 2 on failed items; auth stops the batch; missing key is fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-docs-r-'));
  const files: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const f = join(dir, `r${i}.txt`);
    writeFileSync(f, `作文 ${i} `.repeat(i + 1));
    files.push(f);
  }
  files.push(join(dir, 'scan.pdf'));
  writeFileSync(join(dir, 'scan.pdf'), '%PDF');
  const bdir = join(dir, 'batch');
  manifest(bdir, files);
  // 第 0 条已经有结果：跳过
  writeItem(bdir, { index: 0, path: files[0]!, label: 'r0', ok: true, output: { score: 1, level: '良', comment: 'x' }, chars: 1, truncated: false, ms: 1 });
  const events: { type: string; level: string; msg?: string; data?: Record<string, unknown> }[] = [];
  const lines: string[] = [];
  const hooks = {
    env: { AO_TEST_KEY: 'sk-run' } as NodeJS.ProcessEnv,
    sleep: noSleep,
    say: (stage: string, msg: string) => lines.push(`[${stage}] ${msg}`),
    emit: (type: string, level: 'info' | 'warn' | 'error', msg: string | undefined, data?: Record<string, unknown>) => events.push({ type, level, ...(msg === undefined ? {} : { msg }), ...(data === undefined ? {} : { data }) }),
  };
  const before0 = llm.count('r0');
  const out = await runBatch(bdir, hooks);
  assert.equal(llm.count('r0'), before0, 'item 0 had a result and must not be re-run');
  assert.equal(out.exitCode, 2);
  assert.equal(out.ok, 6);
  assert.equal(out.failed, 1);
  assert.equal(out.skipped, 1);
  assert.equal(readItem(bdir, 6)?.errorKind, 'unsupported');
  const last = events.at(-1)!;
  assert.equal(last.type, 'result');
  assert.equal(last.data?.['status'], 'failed');
  assert.match(String(last.data?.['summary']), /^6\/7 ok, 1 failed \(格式不支持 1\)/);
  assert.ok(events.some((e) => e.type === 'progress' && e.data?.['done'] === 7 && e.data['total'] === 7));
  assert.ok(events.some((e) => e.type === 'log' && e.level === 'warn' && /scan/.test(e.msg ?? '')));
  assert.ok(!lines.join('\n').includes('sk-run'));
  // 不支持的格式重置后结果不变，所以 onlyFailed 不删它
  assert.deepEqual(resetFailed(bdir), []);

  // key 无效：整批停止，出错的条目不写结果
  const adir = join(dir, 'auth');
  manifest(adir, files.slice(0, 4), { concurrency: 1 });
  llm.authFail = true;
  try {
    const bad = await runBatch(adir, { ...hooks, emit: () => {} });
    assert.equal(bad.exitCode, 1);
    assert.match(bad.fatal ?? '', /API key 无效/);
    assert.equal(bad.ok + bad.failed, 0);
    assert.equal(existsSync(join(adir, 'items', '0.json')), false);
  } finally {
    llm.authFail = false;
  }
  // 缺 key：不调模型
  const n = llm.requests.length;
  const missing = await runBatch(adir, { ...hooks, env: {}, emit: () => {} });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.fatal ?? '', /AO_TEST_KEY is not set/);
  assert.equal(llm.requests.length, n);
});

test('saveSecret: mode 600, other lines kept, existing key replaced, readable by loadSecrets', { skip: process.platform === 'win32' && 'POSIX permissions' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-docs-s-'));
  writeFileSync(join(home, 'secrets.env'), '# 飞书\nFEISHU_APP_ID=cli_x\nexport AO_LLM_API_KEY_DEEPSEEK=old\n', { mode: 0o600 });
  saveSecret(home, 'AO_LLM_API_KEY_DEEPSEEK', 'sk-new-1234');
  saveSecret(home, 'AO_LLM_API_KEY_QWEN', 'sk-qwen-5678');
  const text = readFileSync(join(home, 'secrets.env'), 'utf8');
  assert.equal(text, '# 飞书\nFEISHU_APP_ID=cli_x\nAO_LLM_API_KEY_DEEPSEEK=sk-new-1234\nAO_LLM_API_KEY_QWEN=sk-qwen-5678\n');
  assert.equal(statSync(join(home, 'secrets.env')).mode & 0o777, 0o600);
  const env: NodeJS.ProcessEnv = {};
  loadSecrets(home, env);
  assert.equal(env['AO_LLM_API_KEY_DEEPSEEK'], 'sk-new-1234');
  assert.throws(() => saveSecret(home, 'X', 'a\nb'), /line breaks/);
});
