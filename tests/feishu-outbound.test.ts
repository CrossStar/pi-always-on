// 飞书的外发功能：卡片里的训练曲线与图片、长内容做成云文档、群讨论“记下来”与群日报、机器人菜单（静音、状态、日报）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubService } from '../src/kernel/hub/service.ts';
import { buildCard, CHART_POINT_BUDGET } from '../src/kernel/channels/feishu/cards.ts';
import { FeishuChannel, feishuChannelFromConfig } from '../src/kernel/channels/feishu/channel.ts';
import { normalizeMenu } from '../src/kernel/channels/feishu/api.ts';
import { downsample } from '../src/kernel/common/series.ts';
import { readMetricSeries } from '../src/packs/research/exec/series.ts';
import { formatJobNotice, researchReport } from '../src/packs/research/notices.ts';
import { EventTypes, type AoEvent } from '../src/kernel/domain/event.ts';
import type { Card } from '../src/kernel/hub/interfaces.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;

function fakePeer(): RpcPeer {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return peer;
}

/** 假的飞书接口：记下所有调用。 */
function fakeApi(opts: { images?: boolean; docs?: boolean; docFails?: boolean } = {}) {
  const calls: { op: string; type?: string; to?: string; msgType?: string; content: string }[] = [];
  let handlers: { onMessage(e: unknown): Promise<void>; onMenu?(e: unknown): Promise<void> } | undefined;
  const api: Rec = {
    sendMessage: async (type: string, to: string, msgType: string, content: string) => (calls.push({ op: 'send', type, to, msgType, content }), `om_${calls.length}`),
    replyMessage: async (root: string, msgType: string, content: string) => (calls.push({ op: 'reply', to: root, msgType, content }), `om_${calls.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
    botOpenId: async () => 'ou_bot',
    chatMemberNames: async () => ({ ou_alice: '小王', ou_bob: '小李' }),
    uploadFile: async (name: string) => (calls.push({ op: 'upload', content: name }), 'file_key_1'),
  };
  if (opts.images !== false) api['uploadImage'] = async (name: string, data: Buffer) => (calls.push({ op: 'image', content: `${name}:${data.length}` }), `img_${calls.length}`);
  if (opts.docs === true) {
    api['createDoc'] = async (title: string, md: string) => {
      if (opts.docFails === true) throw new Error('99991672 Access denied: docx:document');
      calls.push({ op: 'doc', content: `${title}:${md.length}` });
      return { documentId: 'doxcn1', url: 'https://x.feishu.cn/docx/doxcn1' };
    };
    api['grantDoc'] = async (id: string, type: string, member: string, perm: string) => void calls.push({ op: 'grant', content: `${id}:${type}:${member}:${perm}` });
  }
  return { api, calls, handlers: () => handlers! };
}

const elementsOf = (content: string): Rec[] => {
  const out: Rec[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (typeof x === 'object' && x !== null) {
      const r = x as Rec;
      if (typeof r['tag'] === 'string') out.push(r);
      Object.values(r).forEach(walk);
    }
  };
  walk(JSON.parse(content));
  return out;
};

test('downsample keeps the ends and spikes and caps the point count', () => {
  const pts = Array.from({ length: 5_000 }, (_, i) => [i, i === 2_500 ? 100 : Math.sin(i / 100)] as [number, number]);
  const d = downsample(pts, 200);
  assert.ok(d.length <= 200);
  assert.deepEqual(d[0], [0, 0]);
  assert.equal(d.at(-1)![0], 4_999);
  assert.ok(d.some(([, y]) => y === 100), 'the spike survives');
  assert.deepEqual(downsample([[1, 2]], 200), [[1, 2]]);
});

test('card charts: native chart element (VChart line spec), downsampled within the point budget; cards without charts are unchanged', () => {
  const long = Array.from({ length: 3_000 }, (_, i) => [i, 1 / (i + 1)] as [number, number]);
  const card: Card = { severity: 'info', title: 'train done', body: 'ok', charts: [{ title: 'loss', xLabel: 'step', series: [{ name: 'loss', points: long }] }, { title: 'reward', series: [{ name: 'a', points: long }, { name: 'b', points: long }] }] };
  const json = buildCard(card);
  assert.equal(json.schema, '2.0');
  const charts = json.body.elements.filter((e) => e['tag'] === 'chart');
  assert.equal(charts.length, 2);
  const spec = charts[0]!['chart_spec'] as Rec;
  assert.equal(spec['type'], 'line');
  assert.equal(spec['xField'], 'x');
  assert.equal(spec['seriesField'], 's');
  const total = charts.reduce((n, c) => n + ((c['chart_spec'] as { data: { values: unknown[] } }).data.values.length), 0);
  assert.ok(total <= CHART_POINT_BUDGET, `${total} points`);
  assert.ok(JSON.stringify(json).length < 28_000, 'request body stays under 30KB');
  assert.equal(buildCard({ severity: 'info', title: 't', body: 'b' }).body.elements.some((e) => e['tag'] === 'chart'), false);
});

test('a card whose chart is rejected by Feishu is sent again without it', async () => {
  const { FeishuApiError } = await import('../src/kernel/channels/feishu/api.ts');
  const sent: string[] = [];
  const logs: string[] = [];
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => {
      if (content.includes('"chart"')) throw new FeishuApiError(230099, 'invalid card');
      sent.push(content);
      return 'om_1';
    },
    replyMessage: async () => 'om_2',
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: (l) => void logs.push(l) });
  const id = await ch.send({ severity: 'info', title: '完成', body: 'ok', charts: [{ title: 'loss', series: [{ name: 'loss', points: [[0, 1], [1, 0.5]] }] }] });
  assert.equal(id, 'om_1');
  assert.equal(sent.length, 1);
  assert.ok(logs.some((l) => /rejected, sending without them/.test(l)));
});

test('training curves: exec reads per-step metrics from events.jsonl / records.jsonl; the job notice and the daily report carry charts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-series-'));
  const lines: string[] = [];
  for (let s = 0; s < 600; s++) lines.push(JSON.stringify({ seq: s, type: 'metric', data: { step: s * 10, loss: 2 / (s + 1), lr: 1e-4, time: 1_700_000_000 + s } }));
  lines.push('{"type":"metric","data":{"loss":'); // 不完整的最后一行
  writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`);
  const run2 = mkdtempSync(join(tmpdir(), 'ao-series-'));
  writeFileSync(join(run2, 'records.jsonl'), Array.from({ length: 5 }, (_, i) => JSON.stringify({ epoch: i, acc: 0.5 + i / 10 })).join('\n'));
  const series = readMetricSeries([dir]);
  assert.equal(series[0]!.name, 'loss', 'loss-like metrics first');
  assert.equal(series[0]!.x, 'step');
  assert.ok(series[0]!.points.length <= 200);
  assert.deepEqual(series[0]!.points[0], [0, 2]);
  assert.ok(!series.some((s) => s.name === 'time'), 'timestamps are not curves');
  assert.equal(readMetricSeries([run2])[0]!.x, 'epoch');
  assert.deepEqual(readMetricSeries([mkdtempSync(join(tmpdir(), 'ao-series-'))]), []);

  const ev = (id: number, payload: Rec, owner = 't_1'): AoEvent =>
    ({ id, type: EventTypes.jobTerminal, severity: 'info', dedupeKey: `k${id}`, subject: { job: `j${id}` }, payload, owner, user: 'u', origin: 'local', at: 1, createdAt: 1 }) as unknown as AoEvent;
  const n = formatJobNotice(ev(1, { name: 'grpo', state: 'completed', category: 'formal', series }), { targets: [{ metric: 'lr', value: 1e-4, tolerance: 0 }] })!;
  assert.equal(n.charts?.length, 2);
  assert.equal(n.charts![0]!.title, 'lr', 'target metrics first');
  assert.equal(n.charts![1]!.xLabel, 'step');
  assert.equal(formatJobNotice(ev(2, { name: 'x', state: 'completed' }))!.charts, undefined);
  const r = await researchReport(
    { kind: 'daily', since: 0, now: Date.now(), events: [ev(3, { name: 'smoke', state: 'completed', series }), ev(4, { name: 'formal', state: 'completed', category: 'formal', series })], pendingApprovals: [], execs: [], label: (o) => o },
    { call: async () => [] as never },
  );
  assert.equal(r.charts?.length, 2);
  assert.match(r.charts![0]!.title, /^formal · loss/, 'formal runs first');
});

test('images: hub reads a task artifact or a file inside the task folder and the Feishu card embeds the uploaded image; files outside are refused', async () => {
  const { api, calls } = fakeApi();
  const logs: string[] = [];
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  const base = mkdtempSync(join(tmpdir(), 'ao-img-'));
  const project = join(base, 'proj');
  mkdirSync(project);
  writeFileSync(join(project, 'fig.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(base, 'secret.png'), Buffer.from([1, 2, 3]));
  const hub = new HubService({ dbPath: join(base, 'hub.db'), execs: {}, defaultExec: 'none', localExec: 'local', channels: [ch], packs: [], reports: { daily: null, weekly: null }, log: (l: string) => void logs.push(l) });
  try {
    await hub.start();
    const pi = fakePeer();
    const h = hub.handlers();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'away' }, { peer: pi });
    const t = (await h.get('tasks.create')!({ title: '画图', project }, { peer: pi })) as { id: string };
    hub.notify({ severity: 'info', title: '图', body: 'b', dedupeKey: 'status:img:1', owner: t.id, images: [{ path: join(project, 'fig.png') }, { path: join(base, 'secret.png') }, { path: join(project, '..', 'secret.png') }] });
    await hub.tick(Date.now());
    assert.deepEqual(calls.filter((c) => c.op === 'image').map((c) => c.content), ['fig.png:7']);
    const card = calls.find((c) => c.op === 'send' && c.content.includes('"img"'))!;
    assert.ok(elementsOf(card.content).some((e) => e['tag'] === 'img' && e['img_key'] === 'img_1'));
    assert.equal(logs.filter((l) => /image skipped: .*outside the task folder/.test(l)).length, 2);
    // 交付一张 png 产出：自动发一条带图的通知
    calls.length = 0;
    const row = hub.artifacts.create({ task: t.id, type: 'file', title: 'loss 曲线', payload: { file: { name: 'loss.png', mime: 'image/png', size: 4 } }, data: new Uint8Array([1, 2, 3, 4]) });
    await hub.gates.deliver(t.id, row.id, { by: 'agent' });
    await hub.tick(Date.now());
    assert.deepEqual(calls.filter((c) => c.op === 'image').map((c) => c.content), ['loss.png:4']);
    assert.ok(calls.some((c) => c.op === 'send' && c.content.includes('产出：loss 曲线')));
  } finally {
    await hub.close();
  }
});

test('longAs=doc: the attachment becomes a cloud doc shared with you (and the bound group) and a link card; on failure it falls back to the .md file', async () => {
  const ok = fakeApi({ docs: true });
  const ch = feishuChannelFromConfig({ userOpenId: 'ou_me', topics: 'off', longAs: 'doc', docFolderToken: 'fld1' }, { api: ok.api as never, log: () => undefined });
  ch.bindChat('t_1', 'oc_team');
  await ch.send({ severity: 'info', title: '回答', body: '开头', taskKey: 't_1', attachment: { name: '回答-1.md', text: '# 标题\n\n正文' } });
  assert.deepEqual(ok.calls.map((c) => c.op), ['send', 'doc', 'grant', 'grant', 'send']);
  assert.deepEqual(ok.calls.filter((c) => c.op === 'grant').map((c) => c.content), ['doxcn1:openid:ou_me:full_access', 'doxcn1:openchat:oc_team:view']);
  const link = elementsOf(ok.calls.at(-1)!.content).find((e) => e['tag'] === 'button')!;
  assert.deepEqual((link['behaviors'] as Rec[])[0], { type: 'open_url', default_url: 'https://x.feishu.cn/docx/doxcn1' });
  assert.equal(ok.calls.at(-1)!.to, 'oc_team');

  const logs: string[] = [];
  const bad = fakeApi({ docs: true, docFails: true });
  const ch2 = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off', longAs: 'doc' }, { api: bad.api as never, log: (l) => void logs.push(l) });
  await ch2.send({ severity: 'info', title: '回答', body: '开头', attachment: { name: '回答-1.md', text: 'x' } });
  assert.deepEqual(bad.calls.map((c) => `${c.op}:${c.msgType ?? ''}`), ['send:interactive', 'upload:', 'send:file']);
  assert.ok(logs.some((l) => /docx:document, docx:document\.block:convert, docs:permission\.member:create/.test(l)));
  assert.throws(() => feishuChannelFromConfig({ userOpenId: 'ou_me', longAs: 'pdf' }, { api: ok.api as never }), /longAs/);
});

test('summarize: the discussion since the last note is summarized into decisions, stored in the task conversation and posted; viewers cannot, collaborators can; daily on sends the group a digest', async () => {
  const { api, calls, handlers } = fakeApi();
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-notes-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: '* * * * *', weekly: null } });
  const prompts: { system: string; user: string }[] = [];
  hub.agent = {
    status: () => ({}),
    ask: async () => 'unused',
    complete: async (req) => (prompts.push(req), req.system.includes('结论') ? '**结论**\n- 学习率改成 cosine\n**待办**\n- 小李跑 smoke\n**分歧**\n- 无' : '- 讨论了学习率'),
  };
  const say = (sender: string, text: string, mentioned: string[] = []) =>
    handlers().onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, mentionedIds: mentioned, mentionsBot: mentioned.includes('ou_bot'), senderType: 'user', mentions: [] });
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(Date.now());
  };
  try {
    await hub.start();
    const pi = fakePeer();
    const h = hub.handlers();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi });
    const t = (await h.get('tasks.create')!({ title: '讨论', project: '/tmp' }, { peer: pi })) as { id: string };
    await say(ME, 'bind 讨论', ['ou_bot']);
    await say('ou_alice', '我觉得 loss 在 300 步之后变平了');
    await say('ou_bob', '学习率衰减太快，改 cosine 吧');
    await new Promise((r) => setTimeout(r, 20));
    // 中途 @ 一次（推进的是 @ 的游标，不影响“记下来”）
    await say(ME, 'status', ['ou_bot']);
    await say('ou_alice', '好，我来跑 smoke');
    await flush();
    calls.length = 0;
    await say(ME, 'summarize', ['ou_bot']);
    await flush();
    assert.match(prompts[0]!.user, /小王：我觉得 loss[\s\S]*小李：学习率衰减[\s\S]*小王：好，我来跑 smoke/);
    const decision = hub.conversation.history(t.id).messages.find((m) => m.card?.['type'] === 'decision')!;
    assert.match(decision.text, /学习率改成 cosine/);
    assert.equal(decision.card!['messages'], 3);
    assert.ok(calls.some((c) => c.to === 'oc_team' && c.content.includes('已记下') && c.content.includes('小李跑 smoke')));
    // 再记一次：没有新讨论
    calls.length = 0;
    await say(ME, 'Summarize', ['ou_bot']);
    await flush();
    assert.ok(calls.some((c) => c.content.includes('没有新的讨论可以记')));
    // 只能查看的成员不能记；协作者可以
    await say('ou_bob', '新的想法：试试 warmup');
    calls.length = 0;
    await say('ou_alice', 'summarize', ['ou_bot']);
    await flush();
    assert.ok(calls.some((c) => c.content.includes('需要协作权限')));
    ch.setMember(t.id, 'ou_alice', { id: 'ou_alice', name: '小王', role: 'collaborator', addedAt: Date.now() });
    await say('ou_alice', 'summarize', ['ou_bot']);
    await flush();
    assert.equal(hub.conversation.history(t.id).messages.filter((m) => m.card?.['type'] === 'decision').length, 2);
    // 成员不能开日报；主人可以
    calls.length = 0;
    await say('ou_alice', 'daily on', ['ou_bot']);
    await flush();
    assert.ok(calls.some((c) => c.content.includes('只有主人可以设置')));
    await say(ME, 'daily on', ['ou_bot']);
    await flush();
    assert.ok(calls.some((c) => c.content.includes('群日报已打开')));
    await say('ou_bob', '明天开组会讨论结果');
    calls.length = 0;
    // 每分钟的早报到点：早报发给你，群日报只发到绑定群（带讨论摘要）
    await hub.tick(Date.now() + 120_000);
    const digest = calls.find((c) => c.content.includes('群日报'))!;
    assert.equal(digest.to, 'oc_team');
    assert.match(digest.content, /群里的讨论（5 条）[\s\S]*讨论了学习率/);
    assert.ok(calls.some((c) => c.content.includes('早报') && c.to !== 'oc_team'));
    // 下一份群日报不再重复同一段讨论
    prompts.length = 0;
    calls.length = 0;
    await hub.tick(Date.now() + 240_000);
    assert.ok(calls.some((c) => c.content.includes('群日报') && !c.content.includes('群里的讨论')));
    assert.equal(prompts.length, 0);
  } finally {
    await hub.close();
  }
});

test('bot menu: owner mutes remote pushes for 2 hours and unmutes; status and report; members only see their bound task; unknown keys are ignored', async () => {
  assert.deepEqual(normalizeMenu({ event: { operator: { operator_id: { open_id: 'ou_x' } }, event_key: 'status' } }), { operatorOpenId: 'ou_x', eventKey: 'status' });
  const { api, calls, handlers } = fakeApi();
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'off' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-menu-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const menu = (who: string, key: string) => handlers().onMenu!({ operatorOpenId: who, eventKey: key });
  const flush = async (at = Date.now()): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(at);
  };
  try {
    await hub.start();
    const pi = fakePeer();
    const h = hub.handlers();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'away' }, { peer: pi });
    const t = (await h.get('tasks.create')!({ title: '菜单', project: '/tmp' }, { peer: pi })) as { id: string };
    await menu(ME, 'mute2h');
    await flush();
    const until = hub.mutedUntil();
    assert.ok(until !== undefined && Math.abs(until - (Date.now() + 2 * 3_600_000)) < 10_000);
    assert.ok(calls.some((c) => c.content.includes('已静音')), 'the reply to your own command still arrives');
    calls.length = 0;
    hub.notify({ severity: 'info', title: '作业完成', body: '', dedupeKey: 'event:x1', owner: 'system' });
    hub.notify({ severity: 'error', title: '作业失败', body: '', dedupeKey: 'event:x2', owner: 'system' });
    await flush();
    assert.equal(calls.filter((c) => c.content.includes('作业完成')).length, 0, 'held while muted');
    assert.equal(calls.filter((c) => c.content.includes('作业失败')).length, 1, 'errors still come through');
    await menu(ME, 'unmute');
    await flush();
    assert.equal(hub.mutedUntil(), undefined);
    assert.ok(calls.some((c) => c.content.includes('期间的 1 条消息') && c.content.includes('作业完成')));
    calls.length = 0;
    await menu(ME, 'status');
    await menu(ME, 'report');
    await menu(ME, 'nonsense');
    await flush();
    assert.ok(calls.some((c) => c.content.includes('待审批 0 项')));
    assert.ok(calls.some((c) => c.content.includes('早报')));
    // 成员：只能看他所在的绑定群的任务，结果发在那个群；不能静音
    ch.bindChat(t.id, 'oc_team');
    await handlers().onMessage({ senderOpenId: 'ou_alice', messageId: 'mx', chatId: 'oc_team', chatType: 'group', messageType: 'text', text: '随便聊聊', rootId: undefined, threadId: undefined, mentionedIds: [], senderType: 'user' });
    calls.length = 0;
    await menu('ou_alice', 'mute2h');
    await menu('ou_alice', 'status');
    await menu('ou_stranger', 'status');
    await flush();
    assert.ok(calls.some((c) => c.to === 'ou_alice' && c.content.includes('只有主人可以用')));
    assert.ok(calls.some((c) => c.to === 'oc_team' && c.content.includes('任务状态')));
    assert.ok(calls.some((c) => c.to === 'ou_stranger' && c.content.includes('没有可看的任务')));
    assert.equal(hub.mutedUntil(), undefined);
  } finally {
    await hub.close();
  }
});

test('tasks.chat (pi) and "chat" in a task topic (Feishu) give an existing task its own group; second time reuses it; closed or unknown tasks are refused', async () => {
  const { api, calls, handlers } = fakeApi();
  const ME = 'ou_owner';
  (api as Record<string, unknown>)['createChat'] = async (o: { name: string }) => (calls.push({ op: 'createChat', content: o.name }), `oc_new${calls.filter((c) => c.op === 'createChat').length}`);
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_g' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-taskchat-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  try {
    await hub.start();
    const pi = fakePeer();
    const h = hub.handlers();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'away' }, { peer: pi });
    const a = (await h.get('tasks.create')!({ title: '任务 A', project: '/tmp' }, { peer: pi })) as { id: string };
    const r = (await h.get('tasks.chat')!({}, { peer: pi })) as { chat: string; created: boolean; title: string };
    assert.deepEqual([r.chat, r.created, r.title], ['oc_new1', true, '任务 A']);
    assert.equal(ch.boundChat(a.id), 'oc_new1');
    assert.equal(((await h.get('tasks.chat')!({ task: a.id }, { peer: pi })) as { created: boolean }).created, false);
    // 飞书：在另一个任务的话题里发 chat
    const b = (await h.get('tasks.create')!({ title: '任务 B', project: '/tmp' }, { peer: pi })) as { id: string };
    for (let i = 0; i < 20 && calls.filter((c) => c.op === 'send' && c.to === 'oc_g').length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
    const root = calls.findIndex((c) => c.op === 'send' && c.to === 'oc_g' && c.content.includes('任务 B'));
    assert.ok(root >= 0, `task B opened a topic in the topic group: ${JSON.stringify(calls.map((c) => [c.op, c.to, c.content.slice(0, 60)]))}`);
    await handlers().onMessage({ senderOpenId: ME, messageId: 'm1', chatId: 'oc_g', chatType: 'group', messageType: 'text', text: 'chat', rootId: `om_${root + 1}`, threadId: undefined, mentionedIds: ['ou_bot'], mentionsBot: true, senderType: 'user' } as never);
    for (let i = 0; i < 5 && ch.boundChat(b.id) === undefined; i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(ch.boundChat(b.id), 'oc_new2', 'chat in the task topic created its group');
    assert.ok(calls.some((c) => c.content.includes('已搬到专属群')), 'note left in the old topic');
    await h.get('tasks.close')!({ task: b.id }, { peer: pi });
    await assert.rejects(Promise.resolve(h.get('tasks.chat')!({ task: b.id }, { peer: pi })), /已关闭/);
    await assert.rejects(Promise.resolve(h.get('tasks.chat')!({ task: 'nope' }, { peer: pi })), /没有任务/);
  } finally {
    await hub.close();
  }
});
