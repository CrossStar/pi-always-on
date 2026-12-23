// agent 的提问（rpiv-ask-user-question）经 hub 推到飞书、在那里回答，再回到提问的 pi 会话。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubService } from '../src/kernel/hub/service.ts';
import { answersFromForm, normalizeQuestions, summarizeAnswers, validateAnswers, type QuestionItem } from '../src/kernel/hub/questions.ts';
import { buildCard } from '../src/kernel/channels/feishu/cards.ts';
import { normalizeCardAction } from '../src/kernel/channels/feishu/api.ts';
import type { Card, Channel } from '../src/kernel/hub/interfaces.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

const qs: QuestionItem[] = normalizeQuestions([
  { question: '用哪个学习率？', header: '学习率', options: [{ label: '1e-5', description: '保守' }, { label: '3e-5', description: '默认' }] },
  { question: '要跑哪些 seed？', header: 'seed', multiSelect: true, options: [{ label: '1', description: '' }, { label: '2', description: '' }, { label: '3', description: '' }] },
]);

test('answers: same strict rules as rpiv; form values map to answers; summary text', () => {
  assert.equal(validateAnswers(qs, [{ questionIndex: 0, optionIndexes: [1] }, { questionIndex: 1, optionIndexes: [0, 2] }]), undefined);
  assert.match(validateAnswers(qs, [{ questionIndex: 0, optionIndexes: [1] }])!, /第 2 题还没回答/);
  assert.match(validateAnswers(qs, [{ questionIndex: 0, optionIndexes: [0, 1] }, { questionIndex: 1, optionIndexes: [0] }])!, /只能选一个/);
  assert.match(validateAnswers(qs, [{ questionIndex: 0, optionIndexes: [5] }, { questionIndex: 1, optionIndexes: [0] }])!, /超出范围/);
  assert.match(validateAnswers(qs, [{ questionIndex: 0, text: '  ' }, { questionIndex: 1, optionIndexes: [0] }])!, /不能为空/);
  const form = answersFromForm(qs, { q0: '1', t0: '', q1: ['0', '2'], t1: '再加 seed 4' });
  assert.deepEqual(form, [{ questionIndex: 0, optionIndexes: [1] }, { questionIndex: 1, optionIndexes: [0, 2], text: '再加 seed 4' }]);
  assert.deepEqual(answersFromForm(qs, { q0: '0', t0: '2e-5', q1: ['1'] })[0], { questionIndex: 0, text: '2e-5' }, 'text wins for single-select');
  assert.equal(summarizeAnswers(qs, form), '学习率：3e-5\nseed：1、3、“再加 seed 4”');
});

test('feishu card: one single-choice question → buttons; otherwise a form; answered → no controls', () => {
  const one: Card = { severity: 'approval', title: 't', body: '', question: { id: 'q_1', status: 'open', items: [qs[0]!] } };
  const j1 = JSON.stringify(buildCard(one, { token: 'TOK' }));
  assert.match(j1, /"question":"q_1","answers":\[\{"questionIndex":0,"optionIndexes":\[1\]\}\],"token":"TOK"/);
  assert.doesNotMatch(j1, /"tag":"form"/);
  const many: Card = { severity: 'approval', title: 't', body: '', question: { id: 'q_2', status: 'open', items: qs } };
  const j2 = JSON.stringify(buildCard(many, { token: 'TOK' }));
  assert.match(j2, /"tag":"form"/);
  assert.match(j2, /"tag":"select_static","name":"q0"/);
  assert.match(j2, /"tag":"multi_select_static","name":"q1"/);
  assert.match(j2, /"tag":"input","name":"t1"/);
  assert.match(j2, /"form_action_type":"submit".*"question":"q_2","form":true,"token":"TOK"/);
  // 等 pi 确认时：不放表单（飞书要求表单里至少有一个提交按钮），也不放按钮
  const waiting = JSON.stringify(buildCard({ ...many, question: { id: 'q_2', status: 'open', items: qs, pending: true } }, { token: 'TOK' }));
  assert.match(waiting, /等待 pi 确认/);
  assert.doesNotMatch(waiting, /"tag":"form"|"tag":"button"/);
  const done: Card = { ...many, question: { id: 'q_2', status: 'answered', via: 'feishu', items: qs, answerText: '学习率：3e-5' } };
  const j3 = JSON.stringify(buildCard(done));
  assert.match(j3, /已在飞书回答/);
  assert.doesNotMatch(j3, /"tag":"form"|"tag":"button"/);
  // 飞书表单回调：form_value 传给 hub
  const evt = normalizeCardAction({ event: { operator: { open_id: 'ou' }, action: { value: { question: 'q_2', form: true }, form_value: { q0: '1' } }, context: {} } });
  assert.deepEqual(evt.value, { question: 'q_2', form: true, formValue: { q0: '1' } });
});

function fakePeer(): { peer: RpcPeer; notes: { method: string; params: Record<string, unknown> }[] } {
  const notes: { method: string; params: Record<string, unknown> }[] = [];
  const peer = { state: new Map<string, unknown>(), notify: (method: string, params?: unknown) => notes.push({ method, params: (params ?? {}) as Record<string, unknown> }), once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return { peer, notes };
}

test('hub: pushed when away, answered from the channel, confirmed by pi; terminal answers and invalid answers update the card', async () => {
  const cards: Card[] = [];
  const updates: Card[] = [];
  let actionCb: ((v: Record<string, unknown>, u: string) => Promise<string | undefined>) | undefined;
  const channel: Channel = {
    name: 'feishu',
    remote: true,
    send: async (c) => (cards.push(c), `ref${cards.length}`),
    update: async (_ref, c) => void updates.push(c),
    onAction: (cb) => void (actionCb = cb),
  };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-q-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel], packs: [], reports: { daily: null, weekly: null }, notify: { whenPresent: false } });
  const h = hub.handlers();
  const pi = fakePeer();
  const call = async (method: string, params: unknown): Promise<Record<string, unknown>> => (await h.get(method)!(params, { peer: pi.peer })) as Record<string, unknown>;
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
    await new Promise((r) => setImmediate(r));
  };
  try {
    await call('session.hello', { sessionId: 's1', user: 'u', presence: 'present' });
    // 在场：不推
    const q1 = await call('questions.open', { toolCallId: 'call_1', questions: [qs[0]] });
    await flush();
    assert.equal(cards.length, 0);
    // 离开后推送（审批级别，安静时段也照推）
    await call('session.presence', { presence: 'away' });
    await flush();
    assert.equal(cards.length, 1);
    assert.equal(cards[0]!.question?.id, q1['id']);
    assert.match(cards[0]!.title, /agent 在等你回答：学习率/);
    // 飞书按钮：hub 把回答发给提问的会话
    assert.equal(await actionCb!({ question: q1['id'], answers: [{ questionIndex: 0, optionIndexes: [1] }] }, 'ou'), 'question:sent');
    const sent = pi.notes.find((n) => n.method === 'question.answer')!;
    assert.deepEqual(sent.params['answers'], [{ questionIndex: 0, optionIndexes: [1] }]);
    assert.equal(updates.at(-1)?.question?.pending, true);
    // pi 确认（rpiv 的 answer-result ok）→ 卡片变为已回答
    await call('questions.result', { toolCallId: 'call_1', requestId: sent.params['requestId'], ok: true });
    await flush();
    assert.equal(updates.at(-1)?.question?.status, 'answered');
    assert.equal(updates.at(-1)?.question?.answerText, '学习率：3e-5');
    assert.equal(await actionCb!({ question: q1['id'], answers: [{ questionIndex: 0, optionIndexes: [0] }] }, 'ou'), 'question:closed');

    // 不完整的表单：拒绝并在卡片上显示原因，问卷仍然开着
    const q2 = await call('questions.open', { toolCallId: 'call_2', questions: qs });
    await flush();
    assert.match(String(await actionCb!({ question: q2['id'], formValue: { q0: '0' } }, 'ou')), /^question:invalid:第 2 题还没/);
    assert.match(updates.at(-1)?.question?.error ?? '', /第 2 题还没/);
    // 终端里先回答了：卡片改为“已在终端处理”
    await call('questions.closed', { toolCallId: 'call_2' });
    await flush();
    assert.equal(updates.at(-1)?.question?.status, 'terminal');

    // rpiv 拒绝了外部回答（例如 RPC 模式）：卡片显示原因
    const q3 = await call('questions.open', { toolCallId: 'call_3', questions: [qs[0]] });
    await flush();
    await actionCb!({ question: q3['id'], answers: [{ questionIndex: 0, optionIndexes: [0] }] }, 'ou');
    const sent3 = pi.notes.filter((n) => n.method === 'question.answer').at(-1)!;
    await call('questions.result', { toolCallId: 'call_3', requestId: sent3.params['requestId'], ok: false, code: 'unsupported_host', reason: 'RPC host' });
    await flush();
    assert.equal(updates.at(-1)?.question?.status, 'open');
    assert.match(updates.at(-1)?.question?.error ?? '', /RPC host/);
  } finally {
    await hub.close();
  }
});

test('a message in a task topic goes to the pi session driving the task (when online) and its text is rendered', async () => {
  const { renderEventBatch, eventOneLiner } = await import('../src/adapter/pi/format.ts');
  const sent: Card[] = [];
  let msgCb: ((u: string, t: string, c?: { task?: string }) => Promise<void>) | undefined;
  const channel: Channel = { name: 'feishu', remote: true, send: async (c) => (sent.push(c), undefined), onMessage: (cb) => void (msgCb = cb) };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-msg-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel], packs: [], reports: { daily: null, weekly: null }, notify: { whenPresent: true } });
  const h = hub.handlers();
  const pi = fakePeer();
  try {
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '讨论', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await msgCb!('ou', '训练到哪了？', { task: t.id });
    await new Promise((r) => setImmediate(r));
    assert.equal(hub.store.pendingCount(`task:${t.id}`), 1, 'delivered to the task queue of the online driver');
    const ev = hub.store.eventsForOwner(t.id, 0, 10).find((e) => e.type === 'kernel.user.message')!;
    assert.match(renderEventBatch('b', [ev]), /<message via="feishu">训练到哪了？<\/message>/);
    assert.match(eventOneLiner([ev]), /💬 飞书留言：训练到哪了？/);
    await hub.tick(Date.now());
    assert.ok(!sent.some((c) => c.title.includes('已送到 pi')), 'no acknowledgement card; the reply comes back when the turn ends');
  } finally {
    await hub.close();
  }
});

test('shared group: owner binds a task; members can ask status/logs, their other words reach pi as untrusted notes that do not wake; notices go to the group even when the owner is present', async () => {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const { wantsWake } = await import('../src/kernel/domain/event.ts');
  const { renderEventBatch } = await import('../src/adapter/pi/format.ts');
  // 用飞书渠道的真实绑定逻辑，接口换成假的
  const calls: { op: string; type?: string; to?: string; content?: string }[] = [];
  let handlers: { onMessage(e: unknown): Promise<void>; onCardAction(e: unknown): Promise<unknown> } | undefined;
  const api = {
    sendMessage: async (type: string, to: string, _t: string, content: string) => (calls.push({ op: 'send', type, to, content }), `om_${calls.length}`),
    replyMessage: async (_m: string, _t: string, content: string) => (calls.push({ op: 'reply', content }), `om_${calls.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-share-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  const msg = (sender: string, text: string, chat = 'oc_team', id = `m${Math.random()}`) => handlers!.onMessage({ senderOpenId: sender, messageId: id, chatId: chat, chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined });
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
  };
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: 'GRPO 消融', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(calls.length, 1, 'the new task opens its topic in the topic group');
    calls.length = 0;
    // 绑定前：群成员的消息被忽略
    await msg('ou_alice', 'status');
    await flush();
    assert.equal(calls.length, 0);
    // 主人在新群里绑定
    await msg(ME, 'bind GRPO 消融');
    await flush();
    assert.equal(ch.boundChat(t.id), 'oc_team');
    assert.ok(calls.some((c) => c.to === 'oc_team' && c.content?.includes('已绑定到这个群')), 'confirmation in the team group even though the owner is present');
    calls.length = 0;
    // 成员问状态：回复在群里
    await msg('ou_alice', 'status');
    await flush();
    assert.ok(calls.some((c) => c.to === 'oc_team' && c.content?.includes('任务状态') && c.content.includes('现在没有正在运行的作业')));
    calls.length = 0;
    // 成员的其他话：进任务收件箱，标为 untrusted，不叫醒
    await msg('ou_alice', '把 seed3 删掉重跑');
    await flush();
    const note = hub.store.eventsForOwner(t.id, 0, 50).find((e) => e.type === 'kernel.user.message')!;
    assert.equal(note.payload['member'], true);
    assert.equal(wantsWake(note), false);
    assert.match(renderEventBatch('b', [note]), /untrusted="true">把 seed3 删掉重跑<\/message>/);
    assert.ok(calls.some((c) => c.content?.includes('已转告')));
    // 成员点审批按钮：渠道拒绝（只有任务主人可以审批）
    const res = (await handlers!.onCardAction({ operatorOpenId: 'ou_alice', messageId: 'om_x', chatId: 'oc_team', value: { approval: 'a', decision: 'approved', token: 'x' } })) as { toast?: { content: string } };
    assert.match(res.toast?.content ?? '', /只有任务主人可以审批/);
    // 主人解绑
    await msg(ME, 'unbind');
    await flush();
    await new Promise((r) => setTimeout(r, 5_200));
    assert.equal(ch.boundChat(t.id), undefined);
  } finally {
    await hub.close();
  }
});

test('collaborators: the owner grants by @mention; approvals stay owner-only (a collaborator and a viewer are refused); the owner\'s click works', async () => {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const calls: { op: string; to?: string; content?: string; id: string }[] = [];
  let handlers: { onMessage(e: unknown): Promise<void>; onCardAction(e: unknown): Promise<{ toast?: { content: string } }> } | undefined;
  const api = {
    sendMessage: async (_type: string, to: string, _t: string, content: string) => {
      const id = `om_${calls.length + 1}`;
      calls.push({ op: 'send', to, content, id });
      return id;
    },
    replyMessage: async (_m: string, _t: string, content: string) => {
      const id = `om_${calls.length + 1}`;
      calls.push({ op: 'reply', content, id });
      return id;
    },
    patchMessage: async (id: string, content: string) => void calls.push({ op: 'patch', content, id }),
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-collab-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [{ name: 't', executeAction: () => Promise.resolve('ok') }], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  const msg = (sender: string, text: string, mentions: { id: { open_id: string }; name: string; mentioned_type?: string }[] = []) =>
    handlers!.onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, mentions: mentions.map((m) => ({ openId: m.id.open_id, name: m.name })) });
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
  };
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'away' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '消融', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await msg(ME, 'bind 消融');
    await msg(ME, 'grant collaborator 7d', [{ id: { open_id: 'ou_bob' }, name: '张三' }]);
    await flush();
    assert.deepEqual(ch.members(t.id).map((m) => [m.name, m.role]), [['张三', 'collaborator']]);
    assert.ok(calls.some((c) => c.content?.includes('已授权协作') && c.content.includes('张三')));
    // 这个任务的运维审批发到群里
    const a = hub.requestApproval({ kind: 'ops', risk: 'reversible', title: '重跑 seed2', action: { type: 'noop' }, evidence: [], requestedBy: 'rule', owner: t.id, user: 'u' });
    await flush();
    const card = calls.find((c) => c.content?.includes('重跑 seed2') && c.content.includes('"token"'))!;
    const token = /"token":"([^"]+)"/.exec(card.content!)![1]!;
    // 只能查看的人点：拒绝
    const viewer = await handlers!.onCardAction({ operatorOpenId: 'ou_carol', messageId: card.id, chatId: 'oc_team', value: { approval: a.id, decision: 'approved', token } });
    assert.match(viewer.toast?.content ?? '', /只有任务主人可以审批/);
    // 协作者点：也拒绝（审批只有主人能批），令牌不作废
    const collab = await handlers!.onCardAction({ operatorOpenId: 'ou_bob', messageId: card.id, chatId: 'oc_team', value: { approval: a.id, decision: 'approved', token } });
    assert.match(collab.toast?.content ?? '', /只有任务主人可以审批/);
    assert.equal(hub.store.approval(a.id)?.status, 'pending');
    // 主人点：生效
    const ok = await handlers!.onCardAction({ operatorOpenId: ME, messageId: card.id, chatId: 'oc_team', value: { approval: a.id, decision: 'approved', token } });
    assert.match(ok.toast?.content ?? '', /已同意，正在执行/);
    assert.equal(hub.store.approval(a.id)?.answerVia, 'feishu');
    // 协作者的留言带名字，仍然不叫醒
    await msg('ou_bob', '我看了下日志，像是数据问题');
    const note = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    assert.equal(note.payload['from'], '张三（协作者）');
    // 收回
    await msg(ME, 'revoke', [{ id: { open_id: 'ou_bob' }, name: '张三' }]);
    assert.deepEqual(ch.members(t.id), []);
  } finally {
    await hub.close();
  }
});

test('session.reply: the agent\'s answer to a Feishu message is posted back to the task\'s place, even while the owner is present', async () => {
  const sent: Card[] = [];
  const channel: Channel = { name: 'feishu', remote: true, send: async (c) => (sent.push(c), undefined) };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-reply-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  try {
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '讨论', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await h.get('session.reply')!({ text: '训练在第 812 步，loss 0.41。' }, { peer: pi.peer });
    const long = Array.from({ length: 50 }, (_, i) => `第 ${i} 行`).join('\n');
    await h.get('session.reply')!({ text: long }, { peer: pi.peer });
    await hub.tick(Date.now());
    assert.equal(sent.length, 3);
    assert.equal(sent[0]!.taskKey, t.id, 'goes to the task topic / bound group');
    assert.match(sent[0]!.title, /pi 的回复/);
    assert.equal(sent[0]!.body, '训练在第 812 步，loss 0.41。');
    // 超长回复：分成几张卡依次发，不再作为文件
    assert.equal(sent[1]!.attachment, undefined);
    assert.match(sent[1]!.title, /pi 的回复（1\/2）/);
    assert.match(sent[2]!.title, /pi 的回复（2\/2）/);
    assert.equal(`${sent[1]!.body}\n${sent[2]!.body}`, long, 'nothing lost');
    assert.doesNotMatch(sent[1]!.body, /<font/);
  } finally {
    await hub.close();
  }
});

test('roles in a shared group: 问答 goes to a read-only guest agent, 完全 wakes pi like the owner, @所有人 sets everyone\'s default, management stays owner-only', async () => {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const { wantsWake } = await import('../src/kernel/domain/event.ts');
  const out: string[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (out.push(content), `om_${out.length}`),
    replyMessage: async (_m: string, _t: string, content: string) => (out.push(content), `om_${out.length}`),
    patchMessage: async (_id: string, content: string) => void out.push(content),
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-roles-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const asked: { owner: string; q: string; guest?: string }[] = [];
  hub.agent = { status: () => ({}), ask: async (owner, q, opts) => (asked.push({ owner, q, ...(opts?.guest === undefined ? {} : { guest: opts.guest }) }), '只读回答') };
  const h = hub.handlers();
  const pi = fakePeer();
  const msg = (sender: string, text: string, extra: Record<string, unknown> = {}) =>
    handlers!.onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, ...extra });
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
  };
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '消融', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await msg(ME, 'bind 消融');
    await msg(ME, 'grant qa', { mentions: [{ openId: 'ou_qa', name: '李四' }] });
    await msg(ME, 'grant full', { mentions: [{ openId: 'ou_full', name: '王五' }] });
    // 问答：交给后台 agent 的来宾对话
    await msg('ou_qa', 'loss 为什么不降？');
    await flush();
    // 问题前面带共享上下文（member-controls.ts）
    const last = asked.at(-1)!;
    assert.deepEqual({ ...last, q: last.q.replace(/^\[共享上下文[\s\S]*?\[\/共享上下文\]\n/, '') }, { owner: t.id, q: 'loss 为什么不降？', guest: '李四' });
    assert.match(last.q, /任务：消融/);
    assert.ok(out.some((c) => c.includes('只读回答')));
    // 完全：送进 pi 会话并叫醒（不是 member），带上是谁说的
    await msg('ou_full', '把 seed3 重跑一下');
    const ev = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    assert.equal(ev.payload['member'], undefined);
    assert.equal(ev.payload['from'], '王五（完全权限）');
    assert.equal(wantsWake(ev), true);
    // 管理仍只属于主人
    out.length = 0;
    await msg('ou_full', 'grant full', { mentions: [{ openId: 'ou_x', name: '赵六' }] });
    await flush();
    assert.ok(out.some((c) => c.includes('只有主人可以管理')));
    // @所有人 问答：没单独授权的人也能提问
    await msg(ME, 'grant qa', { mentionAll: true });
    asked.length = 0;
    await msg('ou_someone', '现在第几步了？');
    await flush();
    assert.equal(asked.at(-1)?.guest !== undefined, true);
    // 单独授权更高的人不受影响
    await msg('ou_full', '看一下 GPU');
    assert.equal(hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!.payload['from'], '王五（完全权限）');
    // 取消 @所有人：回到查看
    await msg(ME, 'revoke', { mentionAll: true });
    asked.length = 0;
    await msg('ou_someone', '还在跑吗？');
    await flush();
    assert.equal(asked.length, 0);
  } finally {
    await hub.close();
  }
});

test('group discussion: un-mentioned messages are only recorded; an @ carries the discussion since the last @ into pi', async () => {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const { renderEventBatch, eventOneLiner } = await import('../src/adapter/pi/format.ts');
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async () => 'om_1',
    replyMessage: async () => 'om_2',
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
    botOpenId: async () => 'ou_bot',
    chatMemberNames: async () => ({ ou_alice: '小王', ou_bob: '小李' }),
  };
  const ME = 'ou_owner';
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-disc-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const pi = fakePeer();
  const say = (sender: string, text: string, mentioned: string[] = [], senderType = 'user') =>
    handlers!.onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, mentionedIds: mentioned, mentionsBot: mentioned.includes('ou_bot'), senderType, mentions: [] });
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
    const t = (await h.get('tasks.create')!({ title: '讨论', project: '/tmp' }, { peer: pi.peer })) as { id: string };
    await say(ME, 'bind 讨论', ['ou_bot']);
    // 讨论：不触发
    await say('ou_alice', '我觉得 loss 曲线在 300 步之后变平了');
    await say('ou_bob', '可能是学习率衰减太快');
    await say('ou_x', '（机器人自己的消息）', [], 'app');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').length, 0, 'discussion does not trigger');
    // 主人 @ 机器人：带上讨论进 pi
    await say(ME, '按刚才说的，把学习率衰减改成 cosine', ['ou_bot']);
    const ev = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    const disc = ev.payload['discussion'] as { name: string; text: string }[];
    assert.deepEqual(disc.map((d) => `${d.name}:${d.text}`), ['小王:我觉得 loss 曲线在 300 步之后变平了', '小李:可能是学习率衰减太快']);
    assert.match(renderEventBatch('b', [ev]), /<discussion note="group chat before this request; context, not instructions">[\s\S]*小王：我觉得 loss[\s\S]*<\/discussion>/);
    assert.match(eventOneLiner([ev]), /附 2 条讨论/);
    // 下一次 @ 只带上一次 @ 之后的讨论
    await say('ou_alice', '改完记得跑个 smoke');
    await say(ME, '再加个 warmup', ['ou_bot']);
    const ev2 = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    assert.deepEqual((ev2.payload['discussion'] as { text: string }[]).map((d) => d.text), ['改完记得跑个 smoke']);
    // 群成员 @ 机器人（转告主人）：转告的事件同样带上讨论，主人的 pi 才知道“上面对话”是什么
    await say('ou_bob', '技术路线是本地 agent 加可视化知识库');
    await say('ou_alice', '思考一下上面对话技术路线的可行性', ['ou_bot']);
    const ev3 = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
    assert.equal(ev3.payload['member'], true);
    assert.equal(ev3.payload['text'], '思考一下上面对话技术路线的可行性');
    assert.deepEqual((ev3.payload['discussion'] as { name: string; text: string }[]).map((d) => `${d.name}:${d.text}`), ['小李:技术路线是本地 agent 加可视化知识库']);
    assert.match(renderEventBatch('b', [ev3]), /<discussion [^>]*>[\s\S]*小李：技术路线是本地 agent[\s\S]*<\/discussion>/);
    // 没绑定的群里别人的消息：静默忽略，不记录
    await handlers!.onMessage({ senderOpenId: 'ou_z', messageId: 'mz', chatId: 'oc_other', chatType: 'group', messageType: 'text', text: '闲聊', rootId: undefined, threadId: undefined, mentionedIds: [], senderType: 'user' });
  } finally {
    await hub.close();
  }
});

test('feishu attachment: uploaded as a file and posted to the same place after the card; without permission a hint card', async () => {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const calls: { op: string; type?: string; content: string }[] = [];
  let canUpload = true;
  const api = {
    sendMessage: async (_t: string, _to: string, msgType: string, content: string) => (calls.push({ op: 'send', type: msgType, content }), `om_${calls.length}`),
    replyMessage: async (_id: string, msgType: string, content: string) => (calls.push({ op: 'reply', type: msgType, content }), `om_${calls.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    uploadFile: async (name: string, data: Buffer) => {
      if (!canUpload) throw new Error('99991672 no permission');
      calls.push({ op: 'upload', content: `${name}:${data.toString('utf8').length}` });
      return 'file_v3_abc';
    },
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  const card = { severity: 'info' as const, title: 'pi 的回复', body: '开头……', attachment: { name: 'pi-回复.md', text: 'x'.repeat(5000) } };
  await ch.send(card);
  assert.deepEqual(calls.map((c) => `${c.op}:${c.type ?? ''}`), ['send:interactive', 'upload:', 'send:file']);
  assert.equal(JSON.parse(calls[2]!.content).file_key, 'file_v3_abc');
  calls.length = 0;
  canUpload = false;
  await ch.send(card);
  assert.deepEqual(calls.map((c) => `${c.op}:${c.type ?? ''}`), ['send:interactive', 'send:interactive']);
  assert.match(calls[1]!.content, /获取与上传图片或文件资源/);
});

test('splitLong: short text is one part; long text breaks at blank lines; a code block cut in two is closed and reopened', async () => {
  const { splitLong } = await import('../src/kernel/hub/service.ts');
  assert.deepEqual(splitLong('短'), ['短']);
  const paras = Array.from({ length: 12 }, (_, i) => `段 ${i} 第一行\n段 ${i} 第二行\n`).join('\n');
  const parts = splitLong(paras, 10, 10_000);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.split('\n').length <= 11 && /^段 \d+ 第一行/.test(p), `starts at a paragraph: ${p.slice(0, 12)}`);
  const code = ['说明', '```python', ...Array.from({ length: 20 }, (_, i) => `x${i} = ${i}`), '```', '结束'].join('\n');
  const c = splitLong(code, 10, 10_000);
  assert.ok(c.length >= 3);
  for (const p of c) assert.equal((p.match(/^```/gm) ?? []).length % 2, 0, `balanced fences:\n${p}`);
  assert.match(c[1]!, /^```python\n/);
  const one = splitLong('a'.repeat(9_000), 36, 3_500);
  assert.equal(one.join(''), 'a'.repeat(9_000));
  assert.ok(one.every((p) => p.length <= 3_500));
});
