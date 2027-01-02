import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { shareablePath } from '../src/adapter/pi/extension.ts';
import { renderEventBatch } from '../src/adapter/pi/format.ts';
import { FeishuChannel } from '../src/kernel/channels/feishu/channel.ts';
import type { Card, Channel } from '../src/kernel/hub/interfaces.ts';
import { HubService, splitPrivate } from '../src/kernel/hub/service.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

function fakePeer(): { peer: RpcPeer } {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return { peer };
}

test('splitPrivate: everything from a "仅自己可见：" line on is private', () => {
  assert.deepEqual(splitPrivate('结论 A'), { public: '结论 A' });
  assert.deepEqual(splitPrivate('结论 A\n\n**仅自己可见：**\n用户709105 要会议纪要，我没给'), { public: '结论 A', private: '用户709105 要会议纪要，我没给' });
  assert.deepEqual(splitPrivate('## 仅自己可见:\n- 主推哪种用法？'), { public: '', private: '- 主推哪种用法？' });
  assert.deepEqual(splitPrivate('提到“仅自己可见：”这种写法时不在行首'), { public: '提到“仅自己可见：”这种写法时不在行首' });
});

test('shareablePath: inside the working directory only, no secrets, no symlink escape', () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-share-'));
  const proj = join(root, 'proj');
  mkdirSync(join(proj, 'design'), { recursive: true });
  writeFileSync(join(proj, 'design', 'summary.md'), '# 总结');
  writeFileSync(join(proj, '.env'), 'KEY=1');
  writeFileSync(join(proj, 'server.pem'), 'x');
  writeFileSync(join(root, 'outside.txt'), 'x');
  symlinkSync(join(root, 'outside.txt'), join(proj, 'link.txt'));
  assert.equal(shareablePath(proj, 'design/summary.md'), join(proj, 'design', 'summary.md'));
  assert.throws(() => shareablePath(proj, '../outside.txt'), /inside the working directory/);
  assert.throws(() => shareablePath(proj, 'link.txt'), /inside the working directory/);
  assert.throws(() => shareablePath(proj, '.env'), /secret/);
  assert.throws(() => shareablePath(proj, 'server.pem'), /secret/);
  assert.throws(() => shareablePath(proj, 'nope.md'), /no such file/);
  // 报错里是实际查找的绝对路径和工作目录（相对路径按 cwd 解析）
  assert.throws(() => shareablePath(proj, 'sub/nope.pdf'), { message: `no such file: ${join(proj, 'sub', 'nope.pdf')} (cwd: ${proj})` });
  assert.throws(() => shareablePath(proj, join(proj, 'abs.pdf')), { message: `no such file: ${join(proj, 'abs.pdf')} (cwd: ${proj})` });
  assert.throws(() => shareablePath(proj, 'design'), /not a regular file/);
});

test('shared group: pi is told the audience; 仅自己可见 goes to the owner privately; ao_share posts the file to the group', async () => {
  const calls: { op: string; to?: string; type?: string; content: string }[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, to: string, msgType: string, content: string) => (calls.push({ op: 'send', to, type: msgType, content }), `om_${calls.length}`),
    replyMessage: async (_id: string, msgType: string, content: string) => (calls.push({ op: 'reply', type: msgType, content }), `om_${calls.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
    botOpenId: async () => 'ou_bot',
    uploadFile: async (name: string, data: Buffer) => (calls.push({ op: 'upload', content: `${name}:${data.toString('utf8')}` }), 'file_k'),
  };
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-aud-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '共享', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    const say = (text: string) => handlers!.onMessage({ senderOpenId: ME, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, mentionedIds: ['ou_bot'], senderType: 'user', mentions: [] });
    await say('bind 共享');
    await say('写一份阶段说明');
    const ev = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    assert.match(String(ev.payload['audience']), /shared Feishu project group/);
    const rendered = renderEventBatch('b', [ev]);
    assert.match(rendered, /<reply-audience>/);
    assert.match(rendered, /仅自己可见/);
    assert.match(rendered, /ao_share/);
    await hub.tick(Date.now());
    calls.length = 0;
    const r = (await h.get('session.reply')!({ text: '总结：A、B。\n\n仅自己可见：\n用户709105 要会议纪要，我没给。' }, { peer: pi.peer })) as { private?: boolean };
    assert.equal(r.private, true);
    await hub.tick(Date.now());
    const sends = calls.filter((c) => c.op === 'send');
    const group = sends.find((c) => c.to === 'oc_team')!;
    const priv = sends.find((c) => c.to === ME)!;
    assert.ok(group.content.includes('总结：A、B。') && !group.content.includes('709105'), 'group gets only the public part');
    assert.ok(priv.content.includes('709105') && priv.content.includes('仅你可见'), 'owner gets the private part in the single chat');
    // ao_share：文件发到群里
    calls.length = 0;
    const s = (await h.get('session.share')!({ name: 'summary.md', data: Buffer.from('# 总结').toString('base64'), caption: '阶段总结' }, { peer: pi.peer })) as { place: string };
    assert.match(s.place, /shared Feishu project group/);
    await hub.tick(Date.now());
    assert.deepEqual(calls.map((c) => `${c.op}:${c.to ?? ''}:${c.type ?? ''}`), ['send:oc_team:interactive', 'upload::', 'send:oc_team:file']);
    assert.equal(calls[1]!.content, 'summary.md:# 总结');
    // 没有绑定群的任务：不分割，整段发到任务话题
    const t2 = (await h.get('tasks.create')!({ title: '私人', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    void t2;
    await new Promise((r) => setTimeout(r, 1_200)); // 新任务的话题卡（渠道每秒限速）
    calls.length = 0;
    const r2 = (await h.get('session.reply')!({ text: '结论\n仅自己可见：细节' }, { peer: pi.peer })) as { private?: boolean };
    assert.equal(r2.private, undefined);
    await hub.tick(Date.now());
    assert.equal(calls.filter((c) => c.op !== 'upload').length, 1);
    assert.ok(calls[0]!.content.includes('细节'));
  } finally {
    await hub.close();
  }
});

test('topic group: a new task gets its topic right away', async () => {
  const sends: { to: string; content: string }[] = [];
  const api = {
    sendMessage: async (_t: string, to: string, _m: string, content: string) => (sends.push({ to, content }), `om_${sends.length}`),
    replyMessage: async () => 'om_r',
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-newtopic-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  try {
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '新实验', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sends.length, 1);
    assert.equal(sends[0]!.to, 'oc_topics');
    assert.match(sends[0]!.content, /新实验/);
    assert.equal(ch.store.get(`topic:${t.id}`), 'om_1', 'the card is the topic root');
  } finally {
    await hub.close();
  }
});

test('@ rules: the owner needs no @ in the private topic group or single chat; shared groups still need it', async () => {
  const got: string[] = [];
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_private' }, { api: { sendMessage: async () => 'om', replyMessage: async () => 'om', patchMessage: async () => undefined, urgentApp: async () => undefined, startWs: async () => undefined, close: async () => undefined } as never, log: () => undefined });
  ch.onMessage(async (_u, text) => void got.push(text));
  ch.store.set('chattask:oc_team', 't_x');
  const msg = (chatId: string, chatType: string, sender: string, text: string) => ch.handleMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId, chatType, messageType: 'text', text, rootId: undefined, threadId: undefined, mentionedIds: [], senderType: 'user' } as never);
  await msg('oc_p2p', 'p2p', 'ou_me', '单聊不用 @');
  await msg('oc_private', 'group', 'ou_me', '话题群不用 @');
  await msg('oc_team', 'group', 'ou_me', '项目群没 @ 不处理');
  await msg('oc_private', 'group', 'ou_other', '别人在私人话题群里没 @ 不处理');
  assert.deepEqual(got, ['单聊不用 @', '话题群不用 @']);
});

test('expanded event view is readable text, not the XML the model gets', async () => {
  const { eventDetailText } = await import('../src/adapter/pi/format.ts');
  const ev = { id: 'e1', type: 'kernel.user.message', severity: 'info', payload: { text: '把 metrics 画成一张图', via: 'feishu', viaLabel: '飞书', remote: true, discussion: [{ name: '小王', text: '看下 reward', at: Date.parse('2026-12-08T03:00:00Z') }] } } as never;
  const t = eventDetailText([ev]);
  assert.doesNotMatch(t, /<ao-events|<message/);
  assert.match(t, /群里之前的讨论：\n {2}\d\d:\d\d 小王：看下 reward\n你（飞书）：把 metrics 画成一张图/);
});

test('a terminal pi session cannot create a second active task with the same title; it is told to /ao task use', async () => {
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-dup-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  try {
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present', cwd: '/tmp' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: 'Custom Prover', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await assert.rejects(async () => h.get('tasks.create')!({ title: 'Custom Prover', project: '/tmp' }, { peer: pi.peer }), new RegExp(`已有同名的进行中任务[\\s\\S]*/ao task use ${t.id}`));
  } finally {
    await hub.close();
  }
});

test('feishu: a shared image is sent as an image message (shown inline); falls back to a file when the image upload fails', async () => {
  const calls: string[] = [];
  let imageOk = true;
  const api = {
    sendMessage: async (_t: string, _to: string, msgType: string, content: string) => (calls.push(`${msgType}:${content.slice(0, 40)}`), `om_${calls.length}`),
    replyMessage: async () => 'om_r',
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    uploadFile: async () => 'file_k',
    uploadImage: async () => {
      if (!imageOk) throw new Error('234001 bad image');
      return 'img_k';
    },
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  const card = { severity: 'info' as const, title: 'pi 分享了文件：arch.png', body: '', attachment: { name: 'arch.png', text: '', data: Buffer.from('89504e47', 'hex').toString('base64'), as: 'file' as const } };
  await ch.send(card);
  assert.deepEqual(calls.slice(1), ['image:{"image_key":"img_k"}']);
  calls.length = 0;
  imageOk = false;
  await ch.send(card);
  assert.deepEqual(calls.slice(1), ['file:{"file_key":"file_k"}']);
  calls.length = 0;
  await ch.send({ ...card, attachment: { ...card.attachment, name: 'data.csv' } });
  assert.deepEqual(calls.slice(1), ['file:{"file_key":"file_k"}'], 'non-images stay files');
});

test('docImages: SVG uses a same-name PNG when present, otherwise converts to PNG; without a converter the reason is given', async () => {
  const { docImages } = await import('../src/kernel/common/shareable.ts');
  const root = mkdtempSync(join(tmpdir(), 'ao-svg-'));
  mkdirSync(join(root, 'ui'), { recursive: true });
  writeFileSync(join(root, 'ui', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(join(root, 'ui', 'a.png'), Buffer.from('89504e47aa', 'hex'));
  writeFileSync(join(root, 'ui', 'b.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const md = join(root, 'doc.md');
  const text = '![a](ui/a.svg)\n![b](ui/b.svg)\n';
  writeFileSync(md, text);
  const converted: string[] = [];
  const ok = await docImages(root, md, text, { svgToPng: (f) => (converted.push(f), { png: Buffer.from('89504e47bb', 'hex') }) });
  assert.deepEqual(ok.images.map((i) => [i.ref, i.name, i.data.toString('hex')]), [['ui/a.svg', 'a.png', '89504e47aa'], ['ui/b.svg', 'b.png', '89504e47bb']]);
  assert.deepEqual(converted, [join(root, 'ui', 'b.svg')], 'only the SVG without a PNG is converted');
  const none = await docImages(root, md, text, { svgToPng: () => ({ error: 'rsvg-convert is not installed' }) });
  assert.deepEqual(none.images.map((i) => i.ref), ['ui/a.svg']);
  assert.match(none.warnings[0]!, /ui\/b\.svg skipped: rsvg-convert is not installed/);
});

test('member board: one row per member (working / auto review / waiting for review / idle); pinned as the group top notice, then updated in place; falls back to pin', async () => {
  const { memberBoardCard } = await import('../src/kernel/hub/service.ts');
  const now = Date.parse('2026-12-08T14:00:00Z');
  const card = memberBoardCard('t_x', {
    now,
    rows: [
      { name: '林雨生', progress: { request: '补充电商场景', startedAt: now - 125_000, steps: 3, last: '修改 design/INTRODUCTION.md' }, reviewing: false, today: 4 },
      { name: '顾晨曦', auto: { round: 2, waitingPi: true }, reviewing: false, today: 2 },
      { name: '用户709105', reviewing: true, today: 1 },
      { name: '张三', reviewing: false, today: 0, last: { at: now - 3_600_000, text: '把架构图改成两张' } },
    ],
  });
  assert.equal(card.title, '任务状态：1 个成员处理中');
  assert.match(card.body, /🟢 \*\*林雨生\*\* 处理中：「补充电商场景」\n　已用 2 分 5 秒 · 第 3 步 · 修改 design\/INTRODUCTION\.md/);
  assert.match(card.body, /🔁 \*\*顾晨曦\*\* 改动已交给 pi：合并并修正中/);
  assert.match(card.body, /📝 \*\*用户709105\*\* 等任务主人审阅/);
  assert.match(card.body, /⚪ \*\*张三\*\* 空闲 · 今天 0 次请求 · 最近 \d\d:\d\d「把架构图改成两张」/);

  const calls: string[] = [];
  let topOk = false;
  let ids = 0;
  const api = {
    sendMessage: async (_t: string, to: string) => (calls.push(`send:${to}`), `om_${++ids}`),
    replyMessage: async () => 'om_r',
    patchMessage: async (id: string) => void calls.push(`patch:${id}`),
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    putTopNotice: async (chat: string, id: string) => {
      calls.push(`top:${chat}:${id}`);
      if (!topOk) throw new Error('99991672 no permission');
    },
    pinMessage: async (id: string) => void calls.push(`pin:${id}`),
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  ch.store.set('taskchat:t_x', 'oc_team');
  await ch.memberBoard('t_x', card);
  assert.deepEqual(calls, ['send:oc_team', 'top:oc_team:om_1', 'pin:om_1'], 'top notice refused → pinned instead');
  calls.length = 0;
  await ch.memberBoard('t_x', { ...card, title: '成员 agent 状态：都空闲' });
  assert.deepEqual(calls, ['patch:om_1'], 'later changes update the same card');
  calls.length = 0;
  topOk = true;
  await ch.memberBoard('t_x', card, { renew: true });
  assert.deepEqual(calls, ['send:oc_team', 'top:oc_team:om_2'], 'renew posts a new card and sets it as the top notice');
});

test('names refresh: members renamed in Feishu are picked up (name table, member roles, hub member workspaces)', async () => {
  let names: Record<string, string> = { ou_a: '用户709105', ou_b: '林雨生' };
  let clock = 1_000_000_000_000;
  const api = {
    sendMessage: async () => 'om_1',
    replyMessage: async () => 'om_r',
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    chatMemberNames: async () => names,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics' }, { api: api as never, log: () => undefined, now: () => clock });
  ch.store.set('taskchat:t_x', 'oc_team');
  ch.store.set('member:t_x', JSON.stringify({ ou_a: { id: 'ou_a', name: '用户709105', role: 'dev', addedAt: 1 } }));
  const changes: { id: string; name: string }[] = [];
  ch.onNamesChanged((c) => changes.push(...c));
  await ch.refreshNames();
  assert.equal(ch.store.get('name:ou_a'), '用户709105');
  assert.deepEqual(changes, [], 'first sight is not a rename');
  names = { ou_a: '王小明', ou_b: '林雨生' };
  clock += 10 * 60_000;
  await ch.refreshNames();
  assert.equal(ch.store.get('name:ou_a'), '用户709105', 'not more often than every ~25 minutes');
  clock += 30 * 60_000;
  await ch.refreshNames();
  assert.equal(ch.store.get('name:ou_a'), '王小明');
  assert.deepEqual(changes, [{ id: 'ou_a', name: '王小明' }]);
  assert.equal((JSON.parse(ch.store.get('member:t_x')!) as Record<string, { name: string }>)['ou_a']!.name, '王小明');
  // “刷新名字”：立即刷新（不受 25 分钟间隔限制），回复谁改了名
  names = { ou_a: '王晓明', ou_b: '林雨生' };
  const r = await ch.refreshNames({ force: true });
  assert.deepEqual(r.changed, [{ from: '王小明', to: '王晓明' }]);
  assert.equal(r.chats, 2);
  // hub：成员工作区记录里的名字跟着改
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-rename-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [], packs: [], reports: { daily: null, weekly: null } });
  try {
    const mw = hub.memberWorkspaces.create({ task: 't_x', member: 'ou_a', name: '用户709105', exec: 'local', folder: '/tmp/x', branch: 'member/709105', gitDir: '/tmp/x/.git' });
    assert.equal(hub.memberWorkspaces.rename('ou_a', '王小明'), 1);
    assert.equal(hub.memberWorkspaces.get(mw.id)?.name, '王小明');
  } finally {
    await hub.close();
  }
});

test('alias: alias @某人 新名字 sets a name that Feishu refreshes do not overwrite; unalias restores the Feishu name', async () => {
  const names: Record<string, string> = { ou_a: '用户709105' };
  const replies: string[] = [];
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (replies.push(content), 'om_1'),
    replyMessage: async (_id: string, _m: string, content: string) => (replies.push(content), 'om_r'),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    chatMemberNames: async () => names,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics' }, { api: api as never, log: () => undefined });
  ch.store.set('taskchat:t_x', 'oc_team');
  ch.store.set('member:t_x', JSON.stringify({ ou_a: { id: 'ou_a', name: '用户709105', role: 'dev', addedAt: 1 } }));
  await ch.refreshNames({ force: true });
  const changes: { id: string; name: string }[] = [];
  ch.onNamesChanged((c) => changes.push(...c));
  const say = (text: string) => ch.handleMessage({ senderOpenId: 'ou_me', messageId: `m${Math.random()}`, chatId: 'oc_dm', chatType: 'p2p', messageType: 'text', text, rootId: undefined, threadId: undefined, mentions: [{ openId: 'ou_a', name: '用户709105' }], senderType: 'user' } as never);
  await say('alias @用户709105 王小明');
  assert.equal(ch.store.get('name:ou_a'), '王小明');
  assert.deepEqual(changes, [{ id: 'ou_a', name: '王小明' }]);
  assert.equal((JSON.parse(ch.store.get('member:t_x')!) as Record<string, { name: string }>)['ou_a']!.name, '王小明');
  assert.match(replies.at(-1)!, /用户709105 → 王小明/);
  await ch.refreshNames({ force: true });
  assert.equal(ch.store.get('name:ou_a'), '王小明', 'the Feishu name does not overwrite an alias');
  await say('unalias @用户709105');
  assert.equal(ch.store.get('name:ou_a'), '用户709105');
  assert.equal((JSON.parse(ch.store.get('member:t_x')!) as Record<string, { name: string }>)['ou_a']!.name, '用户709105');
  assert.deepEqual(changes.at(-1), { id: 'ou_a', name: '用户709105' });
  assert.match(replies.at(-1)!, /已取消备注/);
});

test('handoff: session.reply with handoff posts "从这里继续" to the task topic with command buttons; only the owner can press them, which runs the command for that task', async () => {
  const sent: { content: string }[] = [];
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (sent.push({ content }), `om_${sent.length}`),
    replyMessage: async (_id: string, _m: string, content: string) => (sent.push({ content }), `om_r${sent.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-handoff-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  const got: { text: string; task?: string }[] = [];
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
    await assert.rejects(async () => h.get('session.reply')!({ text: 'x', handoff: true }, { peer }), /not driving a task/);
    const t = (await h.get('tasks.create')!({ title: '交接', project: '/tmp' }, { peer })) as { id: string };
    await new Promise((r) => setTimeout(r, 1_200));
    sent.length = 0;
    await h.get('session.reply')!({ text: '**最近在做**：画对比图', handoff: true }, { peer });
    await hub.tick(Date.now());
    const card = sent.find((s) => s.content.includes('从这里继续：交接'))!;
    assert.ok(card !== undefined);
    assert.match(card.content, /"cmd":"status"[\s\S]*"cmd":"report"[\s\S]*"cmd":"mute2h"/);
    ch.onMessage(async (_u, text, context) => void got.push({ text, ...(context?.task === undefined ? {} : { task: context.task }) }));
    const id = `om_r${sent.indexOf(card) + 1}`;
    const r1 = await ch.handleCardAction({ operatorOpenId: 'ou_other', messageId: id, chatId: undefined, value: { cmd: 'status' } } as never);
    assert.match(String(r1.toast?.content), /只有任务主人/);
    const r2 = await ch.handleCardAction({ operatorOpenId: 'ou_me', messageId: id, chatId: undefined, value: { cmd: 'status' } } as never);
    assert.match(String(r2.toast?.content), /已执行：status/);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(got, [{ text: 'status', task: t.id }]);
  } finally {
    await hub.close();
  }
});

test('cheatsheet: "cheatsheet" (anyone who can talk to the bot) gets the PDF as a file reply; without one configured, a hint card', async () => {
  const calls: string[] = [];
  const api = {
    sendMessage: async (_t: string, _to: string, m: string) => (calls.push(`send:${m}`), 'om_1'),
    replyMessage: async (_id: string, m: string) => (calls.push(`reply:${m}`), 'om_r'),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    uploadFile: async (name: string) => (calls.push(`upload:${name}`), 'file_k'),
  };
  const dir = mkdtempSync(join(tmpdir(), 'ao-cs-'));
  writeFileSync(join(dir, 'c.pdf'), '%PDF-1.4');
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined, cheatsheet: join(dir, 'c.pdf') });
  await ch.handleMessage({ senderOpenId: 'ou_me', messageId: 'm1', chatId: 'oc_dm', chatType: 'p2p', messageType: 'text', text: 'Cheatsheet', rootId: undefined, threadId: undefined, senderType: 'user' } as never);
  assert.deepEqual(calls, ['upload:pi-always-on 命令速查.pdf', 'send:file']);
  calls.length = 0;
  const none = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  await none.handleMessage({ senderOpenId: 'ou_me', messageId: 'm2', chatId: 'oc_dm', chatType: 'p2p', messageType: 'text', text: 'cheatsheet', rootId: undefined, threadId: undefined, senderType: 'user' } as never);
  assert.deepEqual(calls, ['send:interactive']);
});

test('approvals by text and resurfacing: "approve" approves the only pending one, several are listed and picked by number, research ones can be approved too; a pi reply mentioning an approval re-posts its card (plain lines, buttons) at most once per 10 minutes and only for approvals older than 2 minutes', async () => {
  const sent: { content: string }[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (sent.push({ content }), `om_${sent.length}`),
    replyMessage: async (_id: string, _m: string, content: string) => (sent.push({ content }), `om_r${sent.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-txtappr-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null }, notify: { whenPresent: true } });
  const h = hub.handlers();
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  const say = (text: string) => handlers!.onMessage({ senderOpenId: 'ou_me', messageId: `m${Math.random()}`, chatId: 'oc_dm', chatType: 'p2p', messageType: 'text', text, rootId: undefined, threadId: undefined, senderType: 'user' });
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
    const t = (await h.get('tasks.create')!({ title: '审批', project: '/tmp' }, { peer })) as { id: string };
    const ask = (title: string, kind: 'ops' | 'research' = 'ops') => hub.requestApproval({ kind, risk: 'reversible', title, evidence: ['证据'], action: { type: 'noop' }, owner: t.id, user: 'u', requestedBy: 'session:s1' });
    const a1 = ask('停止 A');
    await say('approve');
    assert.equal(hub.store.approval(a1.id)?.status, 'approved');
    // 多条：列出，按编号处理
    const a2 = ask('停止 B');
    const a3 = ask('研究决定 C', 'research');
    await hub.tick(Date.now());
    sent.length = 0;
    await say('approve');
    await hub.tick(Date.now());
    assert.ok(sent.some((s) => s.content.includes('有 2 条待审批') && s.content.includes('1. 停止 B')), sent.map((s) => s.content).join('\n'));
    await say('deny 1');
    assert.equal(hub.store.approval(a2.id)?.status, 'denied');
    sent.length = 0;
    await say('Approve');
    await hub.tick(Date.now());
    assert.ok(sent.some((s) => s.content.includes('已同意，正在执行')), sent.map((s) => s.content.slice(0, 120)).join('\n'));
    assert.equal(hub.store.approval(a3.id)?.status, 'approved', 'research approvals can be answered in Feishu by the owner');
    // pi 的回复提到审批：刚发的（不到 2 分钟）不重发
    const a4 = ask('停止 D');
    await hub.tick(Date.now());
    sent.length = 0;
    await h.get('session.reply')!({ text: '训练已经停了，需要你批准停止 D。' }, { peer });
    await hub.tick(Date.now());
    assert.equal(sent.filter((s) => s.content.includes(`"approval":"${a4.id}"`)).length, 0, 'not re-posted while the original card is fresh');
    // 建立超过 2 分钟：重新发一张到下面（白话四行、带按钮）
    hub.store.db.prepare('UPDATE approvals SET created_at = ? WHERE id = ?').run(Date.now() - 3 * 60_000, a4.id);
    await h.get('session.reply')!({ text: '还在等你批准停止 D。' }, { peer });
    await hub.tick(Date.now());
    const again = sent.filter((s) => s.content.includes(`"approval":"${a4.id}"`));
    assert.equal(again.length, 1, sent.map((s) => s.content.slice(0, 80)).join('\n'));
    assert.ok(again[0]!.content.includes('【需要你批准】停止 D'));
    assert.ok(again[0]!.content.includes('要做什么') && !again[0]!.content.includes('证据'));
    // 10 分钟内再提到：不再重发
    await h.get('session.reply')!({ text: '提醒一下，停止 D 还要你批准。' }, { peer });
    await hub.tick(Date.now());
    assert.equal(sent.filter((s) => s.content.includes(`"approval":"${a4.id}"`)).length, 1, 'at most once per 10 minutes');
  } finally {
    await hub.close();
  }
});

test('English-only commands: old Chinese spellings (状态, 批准, 静音 2小时, 授权 @x 开发, 绑定 …) are ordinary messages that reach pi; the English ones are commands', async () => {
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const sent: string[] = [];
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (sent.push(content), `om_${sent.length}`),
    replyMessage: async (_id: string, _m: string, content: string) => (sent.push(content), `om_r${sent.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
    botOpenId: async () => 'ou_bot',
  };
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-en-cmd-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '英文命令', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    const say = (text: string, mentions: { id: { open_id: string }; name: string }[] = []) =>
      handlers!.onMessage({ senderOpenId: ME, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, mentionedIds: ['ou_bot'], senderType: 'user', mentions });
    const piTexts = (): string[] => hub.store.eventsForOwner(t.id, 0, 500).filter((e) => e.type === 'kernel.user.message').map((e) => String(e.payload['text']));
    // 旧的“绑定”不再绑定群
    await say('绑定 英文命令');
    assert.equal(ch.boundChat(t.id), undefined);
    await say('BIND 英文命令');
    assert.equal(ch.boundChat(t.id), 'oc_team');
    const alice = [{ id: { open_id: 'ou_a' }, name: 'Alice' }];
    hub.requestApproval({ kind: 'ops', risk: 'reversible', title: '停止 A', evidence: ['证据'], action: { type: 'noop' }, owner: t.id, user: 'u', requestedBy: 'session:s1' });
    const pending = (): number => hub.store.approvals('pending').length;
    for (const text of ['状态', '批准', '静音 2小时', '授权 开发', '帮助', '日报 开', '模型 opus']) await say(text, text.startsWith('授权') ? alice : []);
    assert.deepEqual(piTexts().slice(-7), ['状态', '批准', '静音 2小时', '授权 开发', '帮助', '日报 开', '模型 opus'], 'old spellings go to pi as ordinary messages');
    assert.equal(pending(), 1, '批准 approves nothing');
    assert.equal(hub.mutedUntil(), undefined, '静音 does not mute');
    assert.equal(ch.members(t.id).length, 0, '授权 grants nothing');
    assert.equal(hub.store.eventsForOwner(t.id, 0, 1_000).filter((e) => e.type === 'kernel.session.model').length, 0);
    // 英文的照常是命令（不转给 pi）
    const before = piTexts().length;
    await say('grant dev 7d', alice);
    assert.equal(ch.members(t.id)[0]?.role, 'dev');
    assert.ok((ch.members(t.id)[0]?.until ?? 0) > Date.now() + 6 * 86_400_000);
    await say('mute 30m');
    assert.ok((hub.mutedUntil() ?? 0) > Date.now() + 25 * 60_000 && (hub.mutedUntil() ?? 0) < Date.now() + 31 * 60_000);
    await say('Unmute');
    assert.equal(hub.mutedUntil(), undefined);
    await say('approve');
    assert.equal(pending(), 0);
    assert.equal(piTexts().length, before, 'English commands are not passed on to pi');
  } finally {
    await hub.close();
  }
});

test('a helper session (subagent, hello with parentSession) belongs to the parent task: its shares go to the task; it does not take over driving or the task queue', async () => {
  const cards: Card[] = [];
  const channel: Channel = { name: 'feishu', remote: true, send: async (c) => (cards.push(c), undefined) };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-subshare-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const mk = () => ({ state: new Map<string, unknown>(), notify: () => undefined, once: () => undefined, on: () => undefined, isClosed: false }) as unknown as RpcPeer;
  const main = mk();
  const sub = mk();
  const stray = mk();
  try {
    await h.get('session.hello')!({ sessionId: 'main', user: 'u', presence: 'present', cwd: '/w/proj' }, { peer: main });
    const t = (await h.get('tasks.create')!({ title: '项目', project: '/w/proj' }, { peer: main })) as { id: string };
    const r = (await h.get('session.hello')!({ sessionId: 'sub', user: 'u', presence: 'present', cwd: '/w/proj', parentSession: 'main' }, { peer: sub })) as { task?: { id: string; helper?: boolean } };
    assert.equal(r.task?.id, t.id);
    assert.equal(r.task?.helper, true);
    await h.get('session.hello')!({ sessionId: 'stray', user: 'u', presence: 'present', cwd: '/w/proj' }, { peer: stray });
    assert.equal(hub.ownerFor('sub'), t.id, "the subagent's jobs and shares belong to the task");
    assert.equal(hub.ownerFor('stray'), 'stray', 'an unrelated session in the same folder is not bound');
    assert.equal(hub.store.task(t.id)?.driver, 'main', 'the main session stays the driver');
    const data = Buffer.from('png').toString('base64');
    await h.get('session.share')!({ name: 'flow.png', data }, { peer: sub });
    await h.get('session.share')!({ name: 'other.png', data }, { peer: stray });
    await hub.tick(Date.now());
    assert.equal(cards.find((c) => c.title.includes('flow.png'))?.taskKey, t.id, "the subagent's file goes to the task's place");
    assert.equal(cards.find((c) => c.title.includes('other.png'))?.taskKey, undefined, 'unbound session: private');
    // 任务的事件只给主会话领
    hub.emit({ type: 'kernel.user.message', severity: 'info', subject: {}, owner: t.id, user: 'u', dedupeKey: 'x1', payload: { text: 'hi', via: 'feishu', remote: true } } as never);
    const n = (r: unknown): number => JSON.stringify(r).split('"kernel.user.message"').length - 1;
    assert.equal(n(await h.get('events.claim')!({}, { peer: sub })), 0);
    assert.equal(n(await h.get('events.claim')!({}, { peer: main })), 1);
  } finally {
    await hub.close();
  }
});
