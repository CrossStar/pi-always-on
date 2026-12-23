// 飞书入站：图片 / 文件 / 语音、引用回复、“处理中 / 完成”表情与进度卡。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuApiError, normalizeMessage, parseResources, ResourceTooLargeError, type FeishuApi, type FeishuHandlers, type MessageEvent, type ReceiveIdType } from '../src/kernel/channels/feishu/api.ts';
import { FeishuChannel, type FeishuConfig, type FeishuChannelOptions } from '../src/kernel/channels/feishu/channel.ts';
import { safeFileName, saveMedia, sniffMime } from '../src/kernel/channels/feishu/media.ts';
import { copyIntoTree, HubService } from '../src/kernel/hub/service.ts';
import type { MessageContext } from '../src/kernel/hub/interfaces.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { renderEventBatch, toolProgressText } from '../src/adapter/pi/format.ts';

const ME = 'ou_me';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')]);

interface Out {
  op: 'send' | 'reply' | 'patch';
  id: string;
  to?: string;
  msgType?: string;
  content: string;
}

class FakeApi implements FeishuApi {
  out: Out[] = [];
  chats: { op: 'create' | 'delete' | 'rename'; id: string; name?: string }[] = [];
  async createChat(p: { name: string }): Promise<string> {
    const id = `oc_new${this.chats.length}`;
    this.chats.push({ op: 'create', id, name: p.name });
    return id;
  }
  async deleteChat(id: string): Promise<void> {
    this.chats.push({ op: 'delete', id });
  }
  reactions: { op: 'add' | 'del'; msg: string; emoji?: string; id: string }[] = [];
  files = new Map<string, Buffer>();
  downloads: { messageId: string; key: string; type: string }[] = [];
  downloadError: Error | undefined;
  messages = new Map<string, { messageType: string; content: string; senderType?: string; senderId?: string }>();
  stt: string | Error = '把 seed3 重跑一下';
  sttInput: Buffer | undefined;
  handlers: FeishuHandlers | undefined;
  #n = 0;
  async sendMessage(_t: ReceiveIdType, to: string, msgType: string, content: string): Promise<string> {
    const id = `om_${++this.#n}`;
    this.out.push({ op: 'send', id, to, msgType, content });
    return id;
  }
  async replyMessage(root: string, msgType: string, content: string): Promise<string> {
    const id = `om_${++this.#n}`;
    this.out.push({ op: 'reply', id, to: root, msgType, content });
    return id;
  }
  async patchMessage(id: string, content: string): Promise<void> {
    this.out.push({ op: 'patch', id, content });
  }
  async urgentApp(): Promise<void> {}
  async startWs(h: FeishuHandlers): Promise<void> {
    this.handlers = h;
  }
  async close(): Promise<void> {}
  async downloadResource(messageId: string, key: string, type: 'image' | 'file', maxBytes: number): Promise<{ data: Buffer }> {
    if (this.downloadError !== undefined) throw this.downloadError;
    if (key === 'big') throw new ResourceTooLargeError(maxBytes);
    const data = this.files.get(key);
    if (data === undefined) throw new Error(`no resource ${key}`);
    this.downloads.push({ messageId, key, type });
    return { data };
  }
  async getMessage(id: string) {
    return this.messages.get(id);
  }
  async addReaction(msg: string, emoji: string): Promise<string> {
    const id = `r_${++this.#n}`;
    this.reactions.push({ op: 'add', msg, emoji, id });
    return id;
  }
  async deleteReaction(msg: string, id: string): Promise<void> {
    this.reactions.push({ op: 'del', msg, id });
  }
  async speechToText(pcm: Buffer): Promise<string> {
    this.sttInput = pcm;
    if (this.stt instanceof Error) throw this.stt;
    return this.stt;
  }
  message(evt: Partial<MessageEvent> & { messageId: string }): Promise<void> {
    return this.handlers!.onMessage({ senderOpenId: ME, chatId: 'oc_dm', chatType: 'p2p', messageType: 'text', text: undefined, rootId: undefined, threadId: undefined, ...evt });
  }
  hints(): string[] {
    return this.out.filter((o) => o.op === 'reply' && o.msgType === 'interactive').map((o) => o.content);
  }
}

function setup(config: Partial<FeishuConfig> = {}, opts: FeishuChannelOptions = {}) {
  const api = new FakeApi();
  const dir = mkdtempSync(join(tmpdir(), 'ao-inbound-'));
  const clock = { now: new Date(2026, 0, 1, 12, 0).getTime() };
  const logs: string[] = [];
  const got: { user: string; text: string; ctx: MessageContext | undefined }[] = [];
  const ch = new FeishuChannel({ userOpenId: ME, ...config }, { api, mediaDir: join(dir, 'media'), now: () => clock.now, sleep: async () => undefined, log: (l) => void logs.push(l), transcode: async () => Buffer.alloc(3_200), ...opts });
  ch.onMessage(async (user, text, ctx) => void got.push({ user, text, ctx }));
  return { api, ch, dir, clock, logs, got };
}

test('parse resources from image / file / audio / post messages; parent_id is kept', () => {
  assert.deepEqual(parseResources('image', JSON.stringify({ image_key: 'img_1' })), [{ kind: 'image', key: 'img_1' }]);
  assert.deepEqual(parseResources('file', JSON.stringify({ file_key: 'f_1', file_name: 'a.pdf' })), [{ kind: 'file', key: 'f_1', name: 'a.pdf' }]);
  assert.deepEqual(parseResources('audio', JSON.stringify({ file_key: 'au_1', duration: 3000 })), [{ kind: 'audio', key: 'au_1' }]);
  const post = JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: '看图' }, { tag: 'img', image_key: 'img_2' }], [{ tag: 'media', file_key: 'v_1', file_name: 'b.mp4' }]] } });
  assert.deepEqual(parseResources('post', post), [{ kind: 'image', key: 'img_2' }, { kind: 'media', key: 'v_1', name: 'b.mp4' }]);
  assert.deepEqual(parseResources('text', JSON.stringify({ text: 'hi' })), []);
  const evt = normalizeMessage({ event: { sender: { sender_id: { open_id: 'ou' } }, message: { message_id: 'om_x', chat_id: 'oc', chat_type: 'p2p', message_type: 'image', content: JSON.stringify({ image_key: 'img_3' }), parent_id: 'om_p', root_id: 'om_p' } } });
  assert.equal(evt.parentId, 'om_p');
  assert.deepEqual(evt.resources, [{ kind: 'image', key: 'img_3' }]);
});

test('media files: safe names, 0600, never overwritten; mime sniffed from content', () => {
  assert.equal(safeFileName('../../etc/passwd', 'x'), 'passwd');
  assert.equal(safeFileName('..', 'fallback'), 'fallback');
  assert.equal(safeFileName('a b;rm -rf $(x).png', 'x'), 'a_b_rm_-rf_x_.png');
  assert.equal(safeFileName('.bashrc', 'x'), 'bashrc');
  assert.ok(safeFileName(`${'长'.repeat(120)}.pdf`, 'x').endsWith('.pdf'));
  assert.equal(sniffMime(PNG), 'image/png');
  assert.equal(sniffMime(Buffer.from('hello'), undefined, 'x.csv'), 'text/csv');
  const root = mkdtempSync(join(tmpdir(), 'ao-media-'));
  const when = new Date(2026, 0, 2, 3, 4, 5);
  const a = saveMedia(root, '../t_1', 'x.png', PNG, when);
  const b = saveMedia(root, '../t_1', 'x.png', PNG, when);
  assert.notEqual(a, b);
  assert.ok(a.startsWith(join(root, 't_1')), a);
  assert.match(a, /20260102-030405-x\.png$/);
  assert.equal(statSync(a).mode & 0o777, 0o600);
});

test('owner sends an image: downloaded into the media dir and passed as context.media with a placeholder text', async () => {
  const { api, ch, got, dir } = setup();
  await ch.start();
  api.files.set('img_k1', PNG);
  await api.message({ messageId: 'om_in1', messageType: 'image', resources: [{ kind: 'image', key: 'img_k1' }] });
  assert.equal(got.length, 1);
  assert.equal(got[0]!.text, '（发来 1 张图片）');
  const m = got[0]!.ctx!.media![0]!;
  assert.equal(m.kind, 'image');
  assert.equal(m.mime, 'image/png');
  assert.equal(m.size, PNG.length);
  assert.ok(m.path.startsWith(join(dir, 'media', 'dm')), m.path);
  assert.deepEqual(readFileSync(m.path), PNG);
  assert.equal(got[0]!.ctx!.messageId, 'om_in1');
  assert.deepEqual(api.downloads, [{ messageId: 'om_in1', key: 'img_k1', type: 'image' }]);
  // 文件：名字来自发送人，只取安全的部分
  api.files.set('f_k', Buffer.from('a,b\n1,2\n'));
  await api.message({ messageId: 'om_in2', messageType: 'file', text: undefined, resources: [{ kind: 'file', key: 'f_k', name: '../../结果.csv' }] });
  assert.equal(got[1]!.ctx!.media![0]!.name, '结果.csv');
  assert.equal(got[1]!.ctx!.media![0]!.mime, 'text/csv');
  assert.equal(api.downloads.at(-1)!.type, 'file');
});

test('too large or no im:resource permission: the sender gets a small card; text still goes through', async () => {
  const { api, ch, got, logs } = setup();
  await ch.start();
  await api.message({ messageId: 'om_big', messageType: 'file', resources: [{ kind: 'file', key: 'big', name: 'huge.bin' }] });
  assert.equal(got.length, 0, 'nothing left to deliver');
  assert.match(api.hints().at(-1)!, /超过 20 MB/);
  api.downloadError = new FeishuApiError(99991672, 'Access denied. One of the following scopes is required: [im:resource]');
  await api.message({ messageId: 'om_perm', messageType: 'post', text: '看看这张图', resources: [{ kind: 'image', key: 'img_x' }] });
  assert.match(api.hints().at(-1)!, /获取与上传图片或文件资源/);
  assert.ok(logs.some((l) => /im:resource/.test(l)));
  assert.equal(got.at(-1)!.text, '看看这张图');
  assert.equal(got.at(-1)!.ctx!.media, undefined);
});

test('voice: opus → PCM (injected transcoder) → speech_to_text; prefixed （语音）; no ffmpeg or no permission → a card, nothing delivered', async () => {
  const opus = Buffer.from('OggS fake opus');
  const seen: Buffer[] = [];
  const { api, ch, got } = setup({}, { transcode: async (b) => (seen.push(b), Buffer.alloc(32_000)) });
  await ch.start();
  api.files.set('au_1', opus);
  await api.message({ messageId: 'om_v1', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
  assert.deepEqual(seen, [opus]);
  assert.equal(api.sttInput?.length, 32_000);
  assert.equal(got.at(-1)!.text, '（语音）把 seed3 重跑一下');
  assert.equal(got.at(-1)!.ctx!.media, undefined, 'voice is not kept as an attachment');

  const noFfmpeg = setup({}, { transcode: async () => undefined });
  await noFfmpeg.ch.start();
  noFfmpeg.api.files.set('au_1', opus);
  await noFfmpeg.api.message({ messageId: 'om_v2', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
  assert.equal(noFfmpeg.got.length, 0);
  assert.match(noFfmpeg.api.hints().at(-1)!, /ffmpeg/);
  assert.ok(noFfmpeg.logs.some((l) => /needs ffmpeg on PATH/.test(l)));

  api.stt = new FeishuApiError(99991672, 'scope speech_to_text:speech required');
  await api.message({ messageId: 'om_v3', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
  assert.match(api.hints().at(-1)!, /speech_to_text:speech/);
});

test('voice: feishu speech_to_text frequency limit (99991400) is retried, then falls back to local ASR; asr=local uses only local; no local ASR → a clear busy hint', async () => {
  const opus = Buffer.from('OggS fake opus');
  const limited = (): FeishuApiError => new FeishuApiError(99991400, 'request trigger frequency limit');
  // 重试后飞书识别成功
  {
    const { api, ch, got } = setup();
    await ch.start();
    api.files.set('au_1', opus);
    let calls = 0;
    api.speechToText = async () => (++calls < 2 ? Promise.reject(limited()) : '重试后识别出来了');
    await api.message({ messageId: 'om_r1', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
    assert.equal(got.at(-1)!.text, '（语音）重试后识别出来了');
    assert.equal(calls, 2);
  }
  // 一直限流：用本地识别
  {
    const localIn: Buffer[] = [];
    const { api, ch, got, logs } = setup({ asr: 'feishu' }, { localAsr: async (pcm) => (localIn.push(pcm), '本地识别的结果') });
    await ch.start();
    api.files.set('au_1', opus);
    api.stt = limited();
    await api.message({ messageId: 'om_r2', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
    assert.equal(got.at(-1)!.text, '（语音）本地识别的结果');
    assert.equal(localIn.length, 1);
    assert.ok(logs.some((l) => /recognized locally \(feishu 99991400\)/.test(l)), logs.join('\n'));
  }
  // asr = local：不调飞书
  {
    const { api, ch, got } = setup({ asr: 'local' }, { localAsr: async () => '只用本地' });
    await ch.start();
    api.files.set('au_1', opus);
    api.stt = new Error('should not be called');
    await api.message({ messageId: 'om_r3', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
    assert.equal(got.at(-1)!.text, '（语音）只用本地');
    assert.equal(api.sttInput, undefined);
  }
  // 没有本地识别：说明是飞书太忙
  {
    const { api, ch, got } = setup();
    await ch.start();
    api.files.set('au_1', opus);
    api.stt = limited();
    await api.message({ messageId: 'om_r4', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
    assert.equal(got.length, 0);
    assert.match(api.hints().at(-1)!, /太忙/);
  }
});

test('voice: default asr is local; not installed → the first voice message gets the install command once and is recognized by feishu meanwhile; once installed, local only', async () => {
  const opus = Buffer.from('OggS fake opus');
  let installed = false;
  const kv = new Map<string, string>();
  const { api, ch, got } = setup({}, { localAsr: async () => '本机识别', localAsrReady: () => installed, asrInstallHint: 'ao asr install', store: { get: (k) => kv.get(k), set: (k, v) => (v === undefined ? kv.delete(k) : kv.set(k, v), undefined), entries: () => [] } });
  await ch.start();
  api.files.set('au_1', opus);
  await api.message({ messageId: 'om_h1', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
  assert.equal(got.at(-1)!.text, '（语音）把 seed3 重跑一下', 'recognized by feishu meanwhile');
  assert.match(api.hints().at(-1)!, /ao asr install/);
  const hints = api.hints().length;
  await api.message({ messageId: 'om_h2', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
  assert.equal(api.hints().length, hints, 'hinted only once');
  installed = true;
  api.stt = new Error('feishu should not be called once local ASR is installed');
  await api.message({ messageId: 'om_h3', messageType: 'audio', resources: [{ kind: 'audio', key: 'au_1' }] });
  assert.equal(got.at(-1)!.text, '（语音）本机识别');
});

test('topics=chat: a new task gets its own normal group (bound, welcome card there); closing the task disbands only that auto-created group', async () => {
  const kv = new Map<string, string>();
  const store = { get: (k: string) => kv.get(k), set: (k: string, v: string | undefined) => (v === undefined ? kv.delete(k) : kv.set(k, v), undefined), entries: () => [] as [string, string][] };
  const { api, ch } = setup({ topics: 'chat', groupChatId: 'oc_g' }, { store });
  await ch.start();
  await ch.taskCreated('t_a', '训练 A', '项目：/x');
  assert.deepEqual(api.chats[0], { op: 'create', id: 'oc_new0', name: '训练 A' });
  assert.equal(ch.boundChat('t_a'), 'oc_new0');
  assert.equal(api.out.at(-1)!.to, 'oc_new0', 'the welcome card goes to the new group');
  // 手动绑定的群：关闭任务时不动
  ch.bindChat('t_b', 'oc_manual');
  await ch.taskClosed('t_b');
  assert.equal(api.chats.filter((c) => c.op === 'delete').length, 0);
  await ch.taskClosed('t_a');
  assert.deepEqual(api.chats.at(-1), { op: 'delete', id: 'oc_new0' });
  assert.equal(ch.boundChat('t_a'), undefined);
});

test('taskChat: an existing task in the topic group gets its own group (note left in the old topic first, then bound; disbanded on close); a second call reuses it', async () => {
  const kv = new Map<string, string>();
  const store = { get: (k: string) => kv.get(k), set: (k: string, v: string | undefined) => (v === undefined ? kv.delete(k) : kv.set(k, v), undefined), entries: () => [] as [string, string][] };
  const { api, ch } = setup({ topics: 'group', groupChatId: 'oc_g' }, { store });
  await ch.start();
  await ch.taskCreated('t_a', 'Pi AO', '项目：/x');
  assert.ok(kv.get('topic:t_a') !== undefined, 'started as a topic in the topic group');
  const n = api.out.length;
  const r = await ch.taskChat('t_a', 'Pi AO');
  assert.deepEqual(r, { chat: 'oc_new0', created: true });
  const sent = api.out.slice(n);
  assert.match(JSON.stringify(sent[0]), /已搬到专属群/);
  assert.notEqual(sent[0]!.to, 'oc_new0', 'the move note goes to the old topic');
  assert.equal(sent.at(-1)!.to, 'oc_new0', 'the welcome card goes to the new group');
  assert.equal(ch.boundChat('t_a'), 'oc_new0');
  assert.deepEqual(await ch.taskChat('t_a', 'Pi AO'), { chat: 'oc_new0', created: false });
  assert.equal(api.chats.filter((c) => c.op === 'create').length, 1);
  await ch.taskClosed('t_a');
  assert.deepEqual(api.chats.at(-1), { op: 'delete', id: 'oc_new0' });
});

test('auto-created task chat: the owner needs no @ and replies are not split (no audience) while only owner and bot are there; once someone else speaks, an @ is needed again and it is a shared group', async () => {
  const kv = new Map<string, string>();
  const store = { get: (k: string) => kv.get(k), set: (k: string, v: string | undefined) => (v === undefined ? kv.delete(k) : kv.set(k, v), undefined), entries: () => [] as [string, string][] };
  const { api, ch, got } = setup({ topics: 'chat', groupChatId: 'oc_g' }, { store });
  await ch.start();
  await ch.taskCreated('t_a', '训练 A', '项目：/x');
  assert.equal(ch.boundChat('t_a'), 'oc_new0');
  await api.message({ messageId: 'om_c1', chatId: 'oc_new0', chatType: 'group', messageType: 'text', text: '看一下日志', mentionedIds: [] });
  assert.equal(got.length, 1, 'no @ needed');
  assert.equal(got[0]!.ctx!.task, 't_a');
  assert.equal(ch.audience('t_a'), undefined, 'private: replies stay whole in the chat');
  // 手动绑定的群：仍要 @
  ch.bindChat('t_b', 'oc_manual');
  await api.message({ messageId: 'om_c2', chatId: 'oc_manual', chatType: 'group', messageType: 'text', text: '随便说', mentionedIds: [] });
  assert.equal(got.length, 1);
  assert.match(ch.audience('t_b') ?? '', /shared Feishu project group/);
  // 别人发言后：要 @
  await api.message({ messageId: 'om_c3', chatId: 'oc_new0', chatType: 'group', senderOpenId: 'ou_wang', messageType: 'text', text: '我也看看', mentionedIds: [] });
  await api.message({ messageId: 'om_c4', chatId: 'oc_new0', chatType: 'group', messageType: 'text', text: '我们先讨论', mentionedIds: [] });
  assert.equal(got.length, 1, 'shared now: needs an @');
  assert.match(ch.audience('t_a') ?? '', /shared Feishu project group/, 'shared now: private parts go to the owner');
  await api.message({ messageId: 'om_c5', chatId: 'oc_new0', chatType: 'group', messageType: 'text', text: '总结一下', mentionedIds: ['ou_bot'], mentionsBot: true });
  assert.equal(got.length, 2);
});

test('group discussion: images posted without @ are recorded as [图片] and downloaded when the bot is @-mentioned', async () => {
  const { api, ch, got } = setup({ topics: 'group', groupChatId: 'oc_g' });
  await ch.start();
  api.files.set('img_d', PNG);
  await api.message({ messageId: 'om_d1', chatId: 'oc_g', chatType: 'group', senderOpenId: 'ou_wang', messageType: 'image', mentionedIds: [], resources: [{ kind: 'image', key: 'img_d' }] });
  assert.equal(got.length, 0);
  assert.equal(api.downloads.length, 0, 'not downloaded until someone @-mentions the bot');
  await api.message({ messageId: 'om_d2', chatId: 'oc_g', chatType: 'group', messageType: 'text', text: '看看上面那张图', mentionedIds: ['ou_bot'], mentionsBot: true });
  const ctx = got[0]!.ctx!;
  assert.equal(ctx.history?.[0]?.text, '[图片]');
  assert.equal(ctx.media?.[0]?.fromDiscussion, true);
  assert.deepEqual(api.downloads, [{ messageId: 'om_d1', key: 'img_d', type: 'image' }]);
  // 下一次 @ 不再带上已经交出去的图
  await api.message({ messageId: 'om_d3', chatId: 'oc_g', chatType: 'group', messageType: 'text', text: '好的', mentionedIds: ['ou_bot'], mentionsBot: true });
  assert.equal(got[1]!.ctx!.media, undefined);
});

test('quoted reply: our card → quotedRef; someone else\'s message → its text; plain replies in a topic are not quotes', async () => {
  const { api, ch, got } = setup();
  await ch.start();
  const card = (await ch.send({ severity: 'error', title: 'seed3 failed', body: 'OOM' }))!;
  await api.message({ messageId: 'om_q1', text: '重跑一下', parentId: card, rootId: card });
  assert.equal(got.at(-1)!.ctx!.quotedRef, card);
  api.messages.set('om_user', { messageType: 'text', content: JSON.stringify({ text: '先别动 seed2' }), senderType: 'user', senderId: 'ou_x' });
  await api.message({ messageId: 'om_q2', text: '同意', parentId: 'om_user', rootId: 'om_user' });
  assert.deepEqual(got.at(-1)!.ctx!.quoted, { text: '先别动 seed2' });
  await api.message({ messageId: 'om_q3', text: '话题里接着说', parentId: 'om_root', rootId: 'om_root', threadId: 'th_1' });
  assert.equal(got.at(-1)!.ctx!.quoted, undefined);
  assert.equal(got.at(-1)!.ctx!.quotedRef, undefined);
});

test('reactions: acknowledge adds OnIt; the answer card swaps it for DONE. progress=card: one 处理中 card, patched at most every 3 s, then replaced by the answer', async () => {
  const { api, ch, clock } = setup({ progress: 'card' });
  await ch.start();
  await api.message({ messageId: 'om_ask', text: '训练到哪了' });
  await ch.acknowledge('om_ask');
  assert.deepEqual(api.reactions.map((r) => [r.op, r.msg, r.emoji]), [['add', 'om_ask', 'OnIt']]);
  await ch.progress('om_ask', '运行 squeue -u me');
  const prog = api.out.filter((o) => o.content.includes('处理中'));
  assert.equal(prog.length, 1);
  assert.match(prog[0]!.content, /squeue/);
  await ch.progress('om_ask', '读 log.txt');
  assert.equal(api.out.filter((o) => o.op === 'patch').length, 0, 'throttled');
  clock.now += 3_100;
  await ch.progress('om_ask', '读 log.txt');
  assert.match(api.out.filter((o) => o.op === 'patch').at(-1)!.content, /log\.txt/);
  const sendsBefore = api.out.filter((o) => o.op !== 'patch').length;
  const ref = await ch.send({ severity: 'info', title: 'pi 的回复', body: '第 812 步', answers: ['om_ask'] });
  assert.equal(ref, prog[0]!.id, 'the progress card became the answer');
  assert.equal(api.out.filter((o) => o.op !== 'patch').length, sendsBefore, 'no new card');
  assert.match(api.out.at(-1)!.content, /第 812 步/);
  assert.deepEqual(api.reactions.slice(1).map((r) => [r.op, r.msg, r.emoji]), [['del', 'om_ask', undefined], ['add', 'om_ask', 'DONE']]);
  // 默认（reaction）：不发进度卡
  const plain = setup();
  await plain.ch.start();
  await plain.api.message({ messageId: 'om_a2', text: 'x' });
  await plain.ch.progress('om_a2', '运行 ls');
  assert.equal(plain.api.out.length, 0);
});

function fakePeer(): { peer: RpcPeer } {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return { peer };
}

test('hub: an image reply to a failed-job card reaches pi with the quoted card and the image; media.read is per task; session.reply marks the message done', async () => {
  const { api, ch, dir } = setup({ topics: 'group', groupChatId: 'oc_private' });
  const hub = new HubService({ dbPath: join(dir, 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null }, notify: { whenPresent: true } });
  const h = hub.handlers();
  const pi = fakePeer();
  const other = fakePeer();
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
    await new Promise((r) => setImmediate(r));
  };
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    await h.get('session.hello')!({ sessionId: 's2', user: 'u', presence: 'present' }, { peer: other.peer });
    const t = (await h.get('tasks.create')!({ title: '消融', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    ch.bindChat(t.id, 'oc_team');
    hub.notify({ severity: 'error', title: 'seed3 failed', body: 'OOM at step 120', dedupeKey: 'event:e1', owner: t.id, fields: [{ label: '作业', value: 'j_abc123' }] });
    await flush();
    const jobCard = api.out.find((o) => o.content.includes('seed3 failed'))!;
    api.files.set('img_k', PNG);
    await api.message({ messageId: 'om_u1', chatId: 'oc_team', chatType: 'group', messageType: 'post', text: '重跑一下', parentId: jobCard.id, rootId: jobCard.id, resources: [{ kind: 'image', key: 'img_k' }] });
    const ev = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    const quoted = ev.payload['quoted'] as { title: string; body: string };
    assert.match(quoted.title, /seed3 failed/);
    assert.match(quoted.body, /OOM at step 120\n作业：j_abc123/);
    const media = ev.payload['media'] as { id: string; kind: string; path: string }[];
    assert.equal(media[0]!.kind, 'image');
    assert.deepEqual(ev.payload['reply'], { channel: 'feishu', message: 'om_u1' });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(api.reactions.map((r) => [r.msg, r.emoji]), [['om_u1', 'OnIt']]);
    const rendered = renderEventBatch('b1', [ev]);
    assert.match(rendered, /<quoted title="\[消融\] seed3 failed"[^>]*>OOM at step 120/);
    assert.match(rendered, /<attachment kind="image"[^>]*path="[^"]+"\/>/);
    // 图片经 RPC 读取：只有这个任务的会话能读
    const r = (await h.get('media.read')!({ id: media[0]!.id }, { peer: pi.peer })) as { data: string; mime: string };
    assert.deepEqual(Buffer.from(r.data, 'base64'), PNG);
    assert.equal(r.mime, 'image/png');
    await assert.rejects(async () => h.get('media.read')!({ id: media[0]!.id }, { peer: other.peer }), /another task/);
    // pi 的回复带回消息 ID：换成“完成”；伪造的 ID 被忽略
    await h.get('session.reply')!({ text: '已重跑 seed3', messages: ['om_u1', 'om_forged'] }, { peer: pi.peer });
    await flush();
    assert.deepEqual(api.reactions.slice(1).map((x) => [x.op, x.msg, x.emoji]), [['del', 'om_u1', undefined], ['add', 'om_u1', 'DONE']]);
    assert.ok(api.out.some((o) => o.content.includes('已重跑 seed3')));
  } finally {
    await hub.close();
  }
});

test('hub: background agent gets the quote as a prefix; the Q&A agent is told it cannot see images', async () => {
  const { api, ch, dir } = setup({ topics: 'group', groupChatId: 'oc_private' });
  const hub = new HubService({ dbPath: join(dir, 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const asked: { owner: string; q: string }[] = [];
  hub.agent = { status: () => ({}), ask: async (owner, q) => (asked.push({ owner, q }), '好的') };
  const h = hub.handlers();
  const pi = fakePeer();
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
    await new Promise((r) => setImmediate(r));
  };
  try {
    await hub.start();
    // 单聊、没有任务：后台 agent 回答；引用的是别人的消息
    api.messages.set('om_prev', { messageType: 'text', content: JSON.stringify({ text: 'lr 改成 3e-5 了' }), senderType: 'user' });
    await api.message({ messageId: 'om_o1', text: '这个改动合理吗', parentId: 'om_prev', rootId: 'om_prev' });
    await flush();
    assert.match(asked.at(-1)!.q, /^\[引用的消息\] lr 改成 3e-5 了\n\[引用结束\]\n\n这个改动合理吗$/);
    assert.deepEqual(api.reactions.map((r) => [r.op, r.msg, r.emoji]), [['add', 'om_o1', 'OnIt'], ['del', 'om_o1', undefined], ['add', 'om_o1', 'DONE']]);

    // 共享群里的问答成员
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '消融', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    ch.bindChat(t.id, 'oc_team');
    ch.setMember(t.id, 'ou_qa', { id: 'ou_qa', name: '李四', role: 'qa', addedAt: Date.now() });
    api.files.set('img_q', PNG);
    asked.length = 0;
    await api.message({ messageId: 'om_qa1', senderOpenId: 'ou_qa', chatId: 'oc_team', chatType: 'group', messageType: 'image', resources: [{ kind: 'image', key: 'img_q' }] });
    await flush();
    assert.equal(asked.length, 0);
    assert.ok(api.out.some((o) => o.content.includes('看不了图片')));
    api.files.set('f_q', Buffer.from('%PDF-1.4 fake'));
    await api.message({ messageId: 'om_qa2', senderOpenId: 'ou_qa', chatId: 'oc_team', chatType: 'group', messageType: 'post', text: '这份报告的结论是什么', resources: [{ kind: 'file', key: 'f_q', name: 'report.pdf' }] });
    await flush();
    assert.match(asked.at(-1)!.q, /这份报告的结论是什么\n\n\[附件\]\n文件 report\.pdf（1 KB）：你读不到这个文件/);
  } finally {
    await hub.close();
  }
});

test('dev members: attachments are copied into the worktree under .sandbox-home/inbox (not committed), never overwritten', () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-devtree-'));
  const tree = join(root, 'proj-member-li');
  mkdirSync(tree);
  const src = join(root, 'a.png');
  writeFileSync(src, PNG);
  const first = copyIntoTree(tree, [{ kind: 'image', path: src, name: 'a.png', mime: 'image/png', size: PNG.length }]);
  const second = copyIntoTree(tree, [{ kind: 'image', path: src, name: '../a.png', mime: 'image/png', size: PNG.length }]);
  assert.equal(first[0]!.path, join('.sandbox-home', 'inbox', 'a.png'));
  assert.equal(second[0]!.path, join('.sandbox-home', 'inbox', '1-a.png'));
  assert.ok(existsSync(join(tree, '.sandbox-home', 'inbox', 'a.png')));
});

test('tool progress text is short and names the target', () => {
  assert.equal(toolProgressText('bash', { command: 'squeue -u me   && tail -n 50 log.txt' }), '运行 squeue -u me && tail -n 50 log.txt');
  assert.equal(toolProgressText('read', { path: '/a/b.ts' }), '读 /a/b.ts');
  assert.equal(toolProgressText('ao_run', {}), '调用 ao_run');
  assert.ok(toolProgressText('bash', { command: 'x'.repeat(500) }).length <= 120);
});
