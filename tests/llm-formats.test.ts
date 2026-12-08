// 模型接口格式（D45）：chat-completions / responses / anthropic-messages 三种请求的形状（鉴权头、图片部分、结构化输出）与回复解析，
// 稳健的 JSON 提取，按厂商猜看图能力，以及厂商设置（预设固定、用户自定义厂商的保存 / 删除、旧版 custom 的迁移）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatJson, guessVision, LlmError, parseJsonObject, type ChatMessage, type ModelApi } from '../src/kernel/models/llm.ts';
import { ModelSettings } from '../src/kernel/models/settings.ts';

interface Seen {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

/** 本地假服务：记下请求，按路径回一个该格式的回复。 */
async function fakeServer(reply: (path: string) => { status?: number; json: unknown }): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString('utf8')));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> });
      const r = reply(req.url ?? '');
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
const MESSAGES: ChatMessage[] = [
  { role: 'system', content: '只输出 JSON。' },
  {
    role: 'user',
    content: [
      { type: 'text', text: '文件：扫描件\n\n（第 1 页是图片，见下图）' },
      { type: 'image', mime: 'image/png', data: PNG },
    ],
  },
];

test('chat-completions: Bearer auth, image_url data URL part, json_object, usage', async () => {
  const s = await fakeServer(() => ({ json: { choices: [{ message: { content: '{"a": 1}' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } }));
  try {
    const r = await chatJson({ api: 'chat-completions', baseUrl: `${s.url}/`, model: 'm', apiKey: 'sk-cc-1234', messages: MESSAGES, headers: { 'X-Org': 'o1', Authorization: 'nope' } });
    assert.equal(r.content, '{"a": 1}');
    assert.deepEqual(r.usage, { promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    const q = s.seen[0]!;
    assert.equal(q.url, '/v1/chat/completions');
    assert.equal(q.headers['authorization'], 'Bearer sk-cc-1234', 'extra headers cannot override auth');
    assert.equal(q.headers['x-org'], 'o1');
    assert.deepEqual(q.body['response_format'], { type: 'json_object' });
    const user = (q.body['messages'] as { role: string; content: unknown }[])[1]!;
    assert.deepEqual(user.content, [
      { type: 'text', text: '文件：扫描件\n\n（第 1 页是图片，见下图）' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
    ]);
  } finally {
    await s.close();
  }
});

test('responses: instructions + input_text / input_image, text.format json_schema, output[].content[].text, usage', async () => {
  const s = await fakeServer(() => ({
    json: { status: 'completed', output: [{ type: 'reasoning', content: [] }, { type: 'message', content: [{ type: 'output_text', text: '{"b":' }, { type: 'output_text', text: ' 2}' }] }], usage: { input_tokens: 7, output_tokens: 4, total_tokens: 11 } },
  }));
  try {
    const schema = { type: 'object', properties: { b: { type: 'integer' } } };
    const r = await chatJson({ api: 'responses', baseUrl: s.url, model: 'gpt-x', apiKey: 'sk-resp-1234', messages: [...MESSAGES, { role: 'assistant', content: '上次' }, { role: 'user', content: '再来' }], jsonSchema: schema, maxTokens: 50 });
    assert.equal(r.content, '{"b": 2}');
    assert.deepEqual(r.usage, { promptTokens: 7, completionTokens: 4, totalTokens: 11 });
    const q = s.seen[0]!;
    assert.equal(q.url, '/v1/responses');
    assert.equal(q.headers['authorization'], 'Bearer sk-resp-1234');
    assert.equal(q.body['instructions'], '只输出 JSON。');
    assert.equal(q.body['max_output_tokens'], 50);
    assert.deepEqual(q.body['text'], { format: { type: 'json_schema', name: 'output', schema, strict: false } });
    const input = q.body['input'] as { role: string; content: unknown[] }[];
    assert.deepEqual(input.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.deepEqual(input[0]!.content, [
      { type: 'input_text', text: '文件：扫描件\n\n（第 1 页是图片，见下图）' },
      { type: 'input_image', image_url: `data:image/png;base64,${PNG}` },
    ]);
    assert.deepEqual(input[1]!.content, [{ type: 'output_text', text: '上次' }]);
    // output_text 简写也认
    const s2 = await fakeServer(() => ({ json: { output_text: '{"c": 3}' } }));
    try {
      assert.equal((await chatJson({ api: 'responses', baseUrl: s2.url, model: 'm', apiKey: 'k-12345678', messages: [{ role: 'user', content: 'json' }] })).content, '{"c": 3}');
      assert.deepEqual(s2.seen[0]!.body['text'], { format: { type: 'json_object' } });
    } finally {
      await s2.close();
    }
  } finally {
    await s.close();
  }
});

test('anthropic-messages: x-api-key + anthropic-version, top-level system, max_tokens, base64 image block, content[].text, usage', async () => {
  const s = await fakeServer(() => ({ json: { content: [{ type: 'text', text: '好的，结果如下：\n{"d": "x{y}"} 以上。' }], usage: { input_tokens: 9, output_tokens: 6 } } }));
  try {
    const r = await chatJson({ api: 'anthropic-messages', baseUrl: s.url, model: 'claude-x', apiKey: 'sk-ant-1234', messages: MESSAGES });
    assert.deepEqual(parseJsonObject(r.content).value, { d: 'x{y}' }, 'JSON extracted from surrounding prose');
    assert.deepEqual(r.usage, { promptTokens: 9, completionTokens: 6, totalTokens: 15 });
    const q = s.seen[0]!;
    assert.equal(q.url, '/v1/messages');
    assert.equal(q.headers['x-api-key'], 'sk-ant-1234');
    assert.equal(q.headers['anthropic-version'], '2023-06-01');
    assert.equal(q.headers['authorization'], undefined);
    assert.equal(q.body['system'], '只输出 JSON。');
    assert.equal(typeof q.body['max_tokens'], 'number');
    const msgs = q.body['messages'] as { role: string; content: unknown[] }[];
    assert.equal(msgs.length, 1, 'system is not a message');
    assert.deepEqual(msgs[0]!.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } });
  } finally {
    await s.close();
  }
});

test('errors per format: 401 is auth (no retry), anthropic 529 retried, missing text is a model error; the key never appears', async () => {
  for (const api of ['chat-completions', 'responses', 'anthropic-messages'] as ModelApi[]) {
    const s = await fakeServer(() => ({ status: 401, json: { error: { message: 'bad key sk-secret-9999' } } }));
    try {
      const e = await chatJson({ api, baseUrl: s.url, model: 'm', apiKey: 'sk-secret-9999', messages: [{ role: 'user', content: 'json' }], sleep: async () => {} }).catch((x: unknown) => x);
      assert.ok(e instanceof LlmError && e.kind === 'auth', api);
      assert.ok(!(e as Error).message.includes('sk-secret-9999'), 'key scrubbed');
      assert.equal(s.seen.length, 1);
    } finally {
      await s.close();
    }
  }
  let n = 0;
  const s = await fakeServer(() => (++n === 1 ? { status: 529, json: { error: { type: 'overloaded_error' } } } : { json: { content: [{ type: 'text', text: '{}' }] } }));
  try {
    const r = await chatJson({ api: 'anthropic-messages', baseUrl: s.url, model: 'm', apiKey: 'k-12345678', messages: [{ role: 'user', content: 'x' }], sleep: async () => {} });
    assert.equal(r.attempts, 2);
  } finally {
    await s.close();
  }
  const empty = await fakeServer(() => ({ json: { output: [] } }));
  try {
    await assert.rejects(chatJson({ api: 'responses', baseUrl: empty.url, model: 'm', apiKey: 'k-12345678', messages: [{ role: 'user', content: 'x' }] }), /no output text/);
  } finally {
    await empty.close();
  }
});

test('parseJsonObject: fenced, prose around, braces inside strings; guessVision by provider and model', () => {
  assert.deepEqual(parseJsonObject('```json\n{"a": 1}\n```').value, { a: 1 });
  assert.deepEqual(parseJsonObject('结果：```\n{"a": "}"}\n``` 完').value, { a: '}' });
  assert.deepEqual(parseJsonObject('先说明 {不是 JSON} 然后 {"ok": true, "s": "a\\"}b"}').value, { ok: true, s: 'a"}b' });
  assert.match(parseJsonObject('no json here').error ?? '', /not valid JSON/);
  assert.equal(parseJsonObject('[1, 2]').error, 'output is not a JSON object');
  assert.equal(guessVision('qwen', 'qwen-vl-max'), true);
  assert.equal(guessVision('qwen', 'qwen-plus'), false);
  assert.equal(guessVision('zhipu', 'glm-4v-plus'), true);
  assert.equal(guessVision('doubao', 'doubao-seed-1-6-250615'), true);
  assert.equal(guessVision('deepseek', 'deepseek-chat'), false);
  assert.equal(guessVision('anthropic', 'claude-sonnet-4-5'), true);
});

test('model settings: presets fixed, user-defined providers (slug id, headers, key into secrets), legacy custom migrated, selected provider cannot be removed', () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-models-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ exec: { tickMs: 5 }, docs: { model: { provider: 'custom', model: 'old-m', baseUrl: 'http://gw.local/v1' } } }));
  const secrets: Record<string, string> = {};
  const env: NodeJS.ProcessEnv = {};
  const ms = new ModelSettings({ home, env, saveSecret: (k, v) => (secrets[k] = v) });
  // 旧版 custom：读取时迁成用户自定义厂商
  assert.deepEqual(ms.configured(), { provider: 'custom', model: 'old-m', baseUrl: 'http://gw.local/v1', api: 'chat-completions', vision: false });
  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { docs: { customProviders: unknown[] }; exec: unknown };
  assert.deepEqual(cfg.docs.customProviders, [{ id: 'custom', name: '自定义', api: 'chat-completions', baseUrl: 'http://gw.local/v1', vision: false, models: ['old-m'] }]);
  assert.deepEqual(cfg.exec, { tickMs: 5 }, 'other config kept');
  const p = ms.providers();
  assert.deepEqual(p.filter((x) => !x.custom).map((x) => `${x.id}:${x.api}:${x.vision}`), [
    'deepseek:chat-completions:false',
    'qwen:chat-completions:false',
    'doubao:chat-completions:true',
    'kimi:chat-completions:false',
    'zhipu:chat-completions:false',
    'openai:responses:true',
    'anthropic:anthropic-messages:true',
  ]);
  // 预设：模型不同则按名字猜看图；baseUrl 不能改
  assert.equal(ms.choice('qwen', 'qwen-vl-max').vision, true);
  assert.throws(() => ms.set({ provider: 'qwen', model: 'qwen-plus', baseUrl: 'http://x' }), /belongs to the provider/);
  // 自定义厂商：名字是中文时 id 为 provider，带头，key 进 secrets
  const saved = ms.saveProvider({ name: '院内网关', api: 'anthropic-messages', baseUrl: 'https://gw.example/v1/', vision: true, models: ['claude-a', 'claude-b'], headers: { 'X-Org': 'econ' }, apiKey: 'sk-inst-12345678' });
  assert.deepEqual(saved, { id: 'provider', name: '院内网关', api: 'anthropic-messages', baseUrl: 'https://gw.example/v1', model: 'claude-a', models: ['claude-a', 'claude-b'], vision: true, custom: true, keyEnv: 'AO_LLM_API_KEY_PROVIDER', keyPresent: true, keyHint: '…5678' });
  assert.equal(secrets['AO_LLM_API_KEY_PROVIDER'], 'sk-inst-12345678');
  assert.ok(!readFileSync(join(home, 'config.json'), 'utf8').includes('sk-inst'), 'no key in config.json');
  assert.equal(ms.saveProvider({ name: 'My GW', api: 'responses', baseUrl: 'https://x/v1', models: ['m'] }).id, 'my-gw');
  assert.equal(ms.saveProvider({ name: 'My GW', api: 'responses', baseUrl: 'https://x/v1', models: ['m'] }).id, 'my-gw-2');
  assert.throws(() => ms.saveProvider({ id: 'anthropic', name: 'x', api: 'responses', baseUrl: 'https://x', models: ['m'] }), /built-in provider/);
  assert.throws(() => ms.saveProvider({ name: 'x', api: 'grpc', baseUrl: 'https://x', models: ['m'] }), /api must be one of/);
  assert.throws(() => ms.saveProvider({ name: 'x', api: 'responses', baseUrl: 'https://x', models: ['m'], headers: { Authorization: 'x' } }), /not allowed/);
  // 选中后：api / vision / headers 来自厂商；info 不带 headers
  const info = ms.set({ provider: 'provider', model: 'claude-b' });
  assert.deepEqual([info['api'], info['vision'], info['model'], info['headers']], ['anthropic-messages', true, 'claude-b', undefined]);
  assert.deepEqual(ms.resolve(undefined).headers, { 'X-Org': 'econ' });
  assert.throws(() => ms.removeProvider({ id: 'provider' }), /selected model's provider/);
  assert.throws(() => ms.removeProvider({ id: 'openai' }), /built-in/);
  assert.deepEqual(ms.removeProvider({ id: 'my-gw' }), { ok: true, id: 'my-gw' });
  assert.throws(() => ms.choice('my-gw', undefined), /unknown provider/);
});
