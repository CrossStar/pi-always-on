import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuApiError, type CardActionEvent, type CardActionResponse, type FeishuApi, type FeishuHandlers, type MessageEvent, type ReceiveIdType } from '../src/kernel/channels/feishu/api.ts';
import { buildCard, capElements, countElements, MAX_ELEMENTS } from '../src/kernel/channels/feishu/cards.ts';
import { FeishuChannel, feishuChannelFromConfig, UPDATE_WINDOW_MS, type FeishuConfig, type FeishuChannelOptions } from '../src/kernel/channels/feishu/channel.ts';
import type { Card } from '../src/kernel/hub/interfaces.ts';
import { HubService } from '../src/kernel/hub/service.ts';

type Call =
  | { op: 'send'; type: ReceiveIdType; to: string; content: string; id: string }
  | { op: 'reply'; root: string; content: string; inThread: boolean; id: string }
  | { op: 'patch'; id: string; content: string }
  | { op: 'urgent'; id: string; users: string[] };

class FakeFeishuApi implements FeishuApi {
  calls: Call[] = [];
  handlers: FeishuHandlers | undefined;
  /** 依次抛出的错误码（每次调用消耗一个；0 表示成功）。 */
  failures: number[] = [];
  #n = 0;
  #maybeFail(): void {
    const code = this.failures.shift();
    if (code !== undefined && code !== 0) throw new FeishuApiError(code, 'fake');
  }
  async sendMessage(type: ReceiveIdType, to: string, _msgType: string, content: string): Promise<string> {
    this.#maybeFail();
    const id = `om_${++this.#n}`;
    this.calls.push({ op: 'send', type, to, content, id });
    return id;
  }
  async replyMessage(root: string, _msgType: string, content: string, inThread: boolean): Promise<string> {
    this.#maybeFail();
    const id = `om_${++this.#n}`;
    this.calls.push({ op: 'reply', root, content, inThread, id });
    return id;
  }
  async patchMessage(id: string, content: string): Promise<void> {
    this.#maybeFail();
    this.calls.push({ op: 'patch', id, content });
  }
  async urgentApp(id: string, users: string[]): Promise<void> {
    this.calls.push({ op: 'urgent', id, users });
  }
  async startWs(h: FeishuHandlers): Promise<void> {
    this.handlers = h;
  }
  async close(): Promise<void> {}
  click(evt: CardActionEvent): Promise<CardActionResponse> {
    return this.handlers!.onCardAction(evt);
  }
  message(evt: MessageEvent): Promise<void> {
    return this.handlers!.onMessage(evt);
  }
  of<K extends Call['op']>(op: K): Extract<Call, { op: K }>[] {
    return this.calls.filter((c): c is Extract<Call, { op: K }> => c.op === op);
  }
}

const ME = 'ou_me';

function setup(config: Partial<FeishuConfig> = {}, opts: FeishuChannelOptions = {}) {
  const api = new FakeFeishuApi();
  const clock = { now: 1_000_000 };
  const sleeps: number[] = [];
  const logs: string[] = [];
  const ch = new FeishuChannel(
    { userOpenId: ME, ...config },
    { api, now: () => clock.now, sleep: async (ms) => void sleeps.push(ms), log: (l) => void logs.push(l), ...opts },
  );
  return { api, ch, clock, sleeps, logs };
}

const opsCard = (id = 'a_1', taskKey?: string): Card => ({
  severity: 'approval',
  title: '[任务] 重跑 seed 1',
  body: '· 证据 1\n· 证据 2',
  kind: 'ops-approval',
  approval: { id, kind: 'ops', status: 'pending', expiresAt: 1_000_000 + 86_400_000 },
  actions: [
    { label: '同意', value: { approval: id, decision: 'approved' } },
    { label: '拒绝', value: { approval: id, decision: 'denied' } },
  ],
  hint: `/ao approve ${id}`,
  ...(taskKey === undefined ? {} : { taskKey }),
});

const buttonsOf = (json: unknown): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (typeof x === 'object' && x !== null) {
      const r = x as Record<string, unknown>;
      if (r['tag'] === 'button') out.push(r);
      Object.values(r).forEach(walk);
    }
  };
  walk(json);
  return out;
};

const valueOf = (btn: Record<string, unknown>): Record<string, unknown> => ((btn['behaviors'] as { value: Record<string, unknown> }[])[0]!).value;

test('card JSON 2.0 shape: schema, update_multi, colours, buttons for ops and research approvals', () => {
  const ops = buildCard(opsCard(), { token: 'tk' });
  assert.equal(ops.schema, '2.0');
  assert.equal(ops.config.update_multi, true);
  assert.equal(ops.header.template, 'orange');
  const btns = buttonsOf(ops);
  assert.equal(btns.length, 2);
  assert.deepEqual(valueOf(btns[0]!), { approval: 'a_1', decision: 'approved', token: 'tk' });
  assert.equal((btns[0]!['behaviors'] as { type: string }[])[0]!.type, 'callback');
  assert.ok(JSON.stringify(ops).includes('/ao approve a_1'));

  const research: Card = { severity: 'approval', title: 'D12', body: '改 question.md', approval: { id: 'a_2', kind: 'research', status: 'pending' }, actions: [{ label: '同意', value: { approval: 'a_2', decision: 'approved' } }] };
  const r = buildCard(research, { token: 'tr' });
  assert.equal(r.header.template, 'purple');
  assert.equal(buttonsOf(r).length, 1, 'research approvals get buttons too (only the owner can press them)');
  assert.ok(!JSON.stringify(r).includes('只能在 pi'));

  assert.equal(buildCard({ severity: 'error', title: 'x', body: '' }).header.template, 'red');
  assert.equal(buildCard({ severity: 'warn', title: 'x', body: '' }).header.template, 'yellow');
  assert.equal(buildCard({ severity: 'info', title: 'x', body: '', kind: 'report' }).header.template, 'green');
  assert.equal(buildCard({ severity: 'info', title: 'x', body: '', kind: 'status' }).header.template, 'grey');

  const done = buildCard({ ...opsCard(), approval: { id: 'a_1', kind: 'ops', status: 'approved', via: 'feishu', answeredAt: 1_000_000 } });
  assert.equal(buttonsOf(done).length, 0);
  assert.ok(JSON.stringify(done).includes('✓ 已同意 · 飞书'));
  assert.equal(done.header.template, 'green');
});

test('element limit and long bodies are truncated with a pointer to pi', () => {
  const many = Array.from({ length: 300 }, (_, i) => ({ tag: 'markdown', content: String(i) }));
  const capped = capElements(many);
  assert.ok(countElements(capped) <= MAX_ELEMENTS);
  assert.ok(JSON.stringify(capped.at(-1)).includes('更多见 pi'));
  const long = buildCard({ severity: 'info', title: 't', body: Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n') });
  const text = JSON.stringify(long);
  assert.ok(text.includes('更多见 pi'));
  assert.ok(!text.includes('line 499'));
});

test('per-task topics: first card is the root, later cards reply in thread; overview cards stay outside', async () => {
  const { api, ch } = setup();
  const r1 = await ch.send({ severity: 'error', title: 'a', body: '', taskKey: 't_1' });
  const r2 = await ch.send({ severity: 'error', title: 'b', body: '', taskKey: 't_1' });
  const r3 = await ch.send({ severity: 'info', title: 'overview', body: '' });
  const r4 = await ch.send({ severity: 'error', title: 'c', body: '', taskKey: 't_2' });
  assert.deepEqual(
    api.calls.map((c) => c.op),
    ['send', 'reply', 'send', 'send'],
  );
  const reply = api.of('reply')[0]!;
  assert.equal(reply.root, r1);
  assert.equal(reply.inThread, true);
  assert.equal(r2, reply.id);
  assert.equal(api.of('send')[0]!.type, 'open_id');
  assert.equal(api.of('send')[0]!.to, ME);
  assert.notEqual(r3, r4);
  assert.equal(ch.store.get('topic:t_1'), r1);
});

test('topics=group sends task roots to the topic group and overview cards to the 1:1 chat', async () => {
  const { api, ch } = setup({ topics: 'group', groupChatId: 'oc_group' });
  await ch.send({ severity: 'error', title: 'a', body: '', taskKey: 't_1' });
  await ch.send({ severity: 'info', title: 'o', body: '' });
  const sends = api.of('send');
  assert.equal(sends[0]!.type, 'chat_id');
  assert.equal(sends[0]!.to, 'oc_group');
  assert.equal(sends[1]!.type, 'open_id');
});

test('replies inside a task topic carry the task; @mentions are stripped', async () => {
  const { api, ch } = setup({ topics: 'group', groupChatId: 'oc_group' });
  const got: { text: string; task: string | undefined }[] = [];
  ch.onMessage(async (_u, text, context) => void got.push({ text, task: context?.task }));
  await ch.start();
  const root = (await ch.send({ severity: 'error', title: 'a', body: '', taskKey: 't_1' }))!;
  const base = { senderOpenId: ME, chatId: 'oc_group', chatType: 'group', messageType: 'text', threadId: 'omt_1' };
  await api.message({ ...base, messageId: 'm1', text: '状态', rootId: root });
  await api.message({ ...base, messageId: 'm2', text: '状态', rootId: 'om_unknown' });
  assert.deepEqual(got, [
    { text: '状态', task: 't_1' },
    { text: '状态', task: undefined },
  ]);
  const { normalizeMessage } = await import('../src/kernel/channels/feishu/api.ts');
  const ev = normalizeMessage({ message: { message_type: 'text', content: JSON.stringify({ text: '@_user_1 状态' }), root_id: 'om_r' }, sender: { sender_id: { open_id: ME } } });
  assert.equal(ev.text, '状态');
  assert.equal(ev.rootId, 'om_r');
});

test('approval button → hub callback → toast within 1 s; the channel does not patch the card itself (the hub does); one-time token; the time is logged', async () => {
  const { api, ch, logs } = setup();
  const seen: { value: Record<string, unknown>; user: string }[] = [];
  ch.onAction(async (value, user) => {
    seen.push({ value, user });
    return 'approved';
  });
  await ch.start();
  const ref = (await ch.send(opsCard('a_1', 't_1')))!;
  const btn = buttonsOf(JSON.parse(api.of('send')[0]!.content))[0]!;
  const res = await api.click({ operatorOpenId: ME, messageId: ref, chatId: undefined, value: valueOf(btn) });
  assert.equal(res.toast?.type, 'success');
  assert.equal(res.toast?.content, '已同意，正在执行');
  assert.deepEqual(seen, [{ value: { approval: 'a_1', decision: 'approved' }, user: ME }]);
  assert.ok(logs.some((l) => /\[feishu\] card action approval answered in \d+ms/.test(l)));
  await new Promise((r) => setImmediate(r));
  assert.equal(api.of('patch').length, 0, 'card updates come from the hub');
  // 令牌一次性：再次点击失效，不再回调 hub
  const again = await api.click({ operatorOpenId: ME, messageId: ref, chatId: undefined, value: valueOf(btn) });
  assert.equal(again.toast?.type, 'warning');
  assert.equal(seen.length, 1);
  // hub 更新：已同意（正在执行）→ 已执行；晚到的“正在执行”不会盖掉“已执行”；同一步不重复更新
  const at = (outcome?: string): Card => ({ ...opsCard('a_1', 't_1'), approval: { id: 'a_1', kind: 'ops', status: 'approved', via: 'feishu', answeredAt: 5, ...(outcome === undefined ? {} : { outcome }) } });
  await ch.update(ref, at('正在执行…'));
  await ch.update(ref, at('已执行：作业 j_1 已提交'));
  await ch.update(ref, at('正在执行…'));
  await ch.update(ref, at('已执行：作业 j_1 已提交'));
  const patches = api.of('patch');
  assert.equal(patches.length, 2);
  assert.ok(patches[0]!.content.includes('正在执行…') && patches[0]!.content.includes('✓ 已同意'));
  assert.ok(patches[1]!.content.includes('已执行：作业 j_1 已提交'));
  assert.equal(buttonsOf(JSON.parse(patches[1]!.content)).length, 0);
});

test('a slow hub callback still gets a toast within about 1 s (default actionTimeoutMs)', async () => {
  const { api, ch } = setup();
  let resolve!: (s: string) => void;
  ch.onAction(() => new Promise((r) => (resolve = r)));
  await ch.start();
  const ref = (await ch.send(opsCard()))!;
  const btn = buttonsOf(JSON.parse(api.of('send')[0]!.content))[1]!;
  const t0 = Date.now();
  const res = await api.click({ operatorOpenId: ME, messageId: ref, chatId: undefined, value: valueOf(btn) });
  assert.ok(Date.now() - t0 < 1_500, `answered in ${Date.now() - t0}ms`);
  assert.equal(res.toast?.content, '已收到，正在处理');
  resolve('denied');
});

test('approval buttons are owner-only: a collaborator of the task gets "只有任务主人可以审批" and the hub is not called', async () => {
  const { api, ch } = setup();
  let actions = 0;
  ch.onAction(async () => {
    actions++;
    return 'approved';
  });
  await ch.start();
  const ref = (await ch.send(opsCard('a_1', 't_1')))!;
  const btn = buttonsOf(JSON.parse(api.of('send')[0]!.content))[0]!;
  const res = await api.click({ operatorOpenId: 'ou_colleague', messageId: ref, chatId: undefined, value: valueOf(btn) });
  assert.equal(res.toast?.type, 'error');
  assert.equal(res.toast?.content, '只有任务主人可以审批');
  assert.equal(actions, 0);
});

test('non-whitelisted operators and senders are rejected', async () => {
  const { api, ch, logs } = setup({ allowedOpenIds: [ME] });
  let actions = 0;
  const texts: string[] = [];
  ch.onAction(async () => {
    actions++;
    return 'approved';
  });
  ch.onMessage(async (_u, t) => void texts.push(t));
  await ch.start();
  const ref = (await ch.send(opsCard()))!;
  const btn = buttonsOf(JSON.parse(api.of('send')[0]!.content))[0]!;
  const res = await api.click({ operatorOpenId: 'ou_stranger', messageId: ref, chatId: undefined, value: valueOf(btn) });
  assert.equal(res.toast?.type, 'error');
  assert.equal(actions, 0);
  const msg = (sender: string, id: string): MessageEvent => ({ senderOpenId: sender, messageId: id, chatId: 'oc', chatType: 'p2p', messageType: 'text', text: '状态', rootId: undefined, threadId: undefined });
  await api.message(msg('ou_stranger', 'm1'));
  await api.message(msg(ME, 'm2'));
  await api.message(msg(ME, 'm2')); // 重推去重
  assert.deepEqual(texts, ['状态']);
  assert.ok(logs.some((l) => l.includes('non-whitelisted')));
  // 伪造令牌无效
  const forged = await api.click({ operatorOpenId: ME, messageId: ref, chatId: undefined, value: { approval: 'a_1', decision: 'approved', token: 'nope' } });
  assert.equal(forged.toast?.type, 'warning');
  assert.equal(actions, 0);
});

test('urgent only for configured kinds, at most once per hour per kind', async () => {
  const { api, ch, clock } = setup({ urgent: { enabled: true, kinds: ['error'] } });
  await ch.send({ severity: 'warn', title: 'w', body: '' });
  assert.equal(api.of('urgent').length, 0);
  const e1 = await ch.send({ severity: 'error', title: 'e1', body: '' });
  await ch.send({ severity: 'error', title: 'e2', body: '' });
  assert.deepEqual(api.of('urgent'), [{ op: 'urgent', id: e1, users: [ME] }]);
  clock.now += 3_600_001;
  await ch.send({ severity: 'error', title: 'e3', body: '' });
  assert.equal(api.of('urgent').length, 2);
  const off = setup({ urgent: { enabled: false, kinds: ['error'] } });
  await off.ch.send({ severity: 'error', title: 'e', body: '' });
  assert.equal(off.api.of('urgent').length, 0);
});

test('230020 rate limit backs off and retries; sends are throttled per user', async () => {
  const { api, ch, sleeps, logs } = setup({ rateLimitPerSecond: 5 });
  api.failures = [230020, 230020];
  const ref = await ch.send({ severity: 'error', title: 'x', body: '' });
  assert.equal(ref, api.of('send')[0]!.id);
  assert.ok(sleeps.includes(1000) && sleeps.includes(2000), `backoff sleeps: ${sleeps.join(',')}`);
  assert.ok(logs.some((l) => l.includes('230020')));
  // 其他错误码直接抛出
  api.failures = [99991663];
  await assert.rejects(ch.send({ severity: 'error', title: 'y', body: '' }), /99991663/);
  // 节流：同一时刻连发时按 200ms 间隔等待
  sleeps.length = 0;
  await ch.send({ severity: 'info', title: 'a', body: '' });
  await ch.send({ severity: 'info', title: 'b', body: '' });
  assert.ok(sleeps.length > 0 && sleeps.every((ms) => ms > 0 && ms <= 2000));
});

test('230071 marks topics unsupported and falls back to plain messages', async () => {
  const { api, ch, logs } = setup();
  await ch.send({ severity: 'error', title: 'root', body: '', taskKey: 't_1' });
  api.failures = [230071];
  const ref = await ch.send({ severity: 'error', title: 'b', body: '', taskKey: 't_1' });
  assert.equal(ch.topicsUnsupported, true);
  assert.ok(logs.some((l) => l.includes('230071')));
  const last = api.calls.at(-1)!;
  assert.equal(last.op, 'send');
  assert.equal(ref, (last as { id: string }).id);
  await ch.send({ severity: 'error', title: 'c', body: '', taskKey: 't_1' });
  assert.equal(api.of('reply').length, 0);
  assert.equal(api.calls.at(-1)!.op, 'send');
});

test('update patches recent cards but replaces cards older than 13 days', async () => {
  const { api, ch, clock } = setup();
  const card: Card = { severity: 'info', kind: 'progress', title: '矩阵', body: 'GRPO ✓▶', taskKey: 't_1' };
  const ref = (await ch.send(card))!;
  assert.equal(await ch.update(ref, { ...card, body: 'GRPO ✓✓' }), undefined);
  assert.equal(api.of('patch').length, 1);
  await ch.update(ref, { ...card, body: 'GRPO ✓✓' }); // 内容未变：不更新
  assert.equal(api.of('patch').length, 1);
  clock.now += UPDATE_WINDOW_MS + 1;
  const newRef = await ch.update(ref, { ...card, body: 'GRPO ✓✓✓' });
  assert.ok(newRef !== undefined && newRef !== ref);
  const replaced = api.calls.find((c) => (c.op === 'send' || c.op === 'reply') && c.id === newRef);
  assert.ok(replaced !== undefined, 'a new card was sent');
  const migrated = api.of('patch').at(-1)!;
  assert.equal(migrated.id, ref);
  assert.ok(migrated.content.includes('已迁移'));
  // 之后对旧 ref 的更新落到新卡上
  clock.now += 1000;
  await ch.update(ref, { ...card, body: 'done' });
  assert.equal(api.of('patch').at(-1)!.id, newRef);
});

test('feishuChannelFromConfig validates fields and reads credentials from env', () => {
  assert.throws(() => feishuChannelFromConfig({}), /userOpenId/);
  assert.throws(() => feishuChannelFromConfig({ userOpenId: ME, topics: 'x' }), /topics/);
  assert.throws(() => feishuChannelFromConfig({ userOpenId: ME, rateLimitPerSecond: 10 }), /rateLimit/);
  assert.throws(() => feishuChannelFromConfig({ userOpenId: ME }, { env: {} }), /FEISHU_APP_ID/);
  const ch = feishuChannelFromConfig({ userOpenId: ME, appIdEnv: 'X_ID', appSecretEnv: 'X_SECRET', urgent: { enabled: true, kinds: ['error'] } }, { env: { X_ID: 'cli', X_SECRET: 's' } });
  assert.equal(ch.name, 'feishu');
  assert.equal(ch.config.urgent?.enabled, true);
});

test('hub integration: the card shows only the four plain lines (no command / evidence); the click returns within 1 s while a 5 s action runs in the background; the card then shows the result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-feishu-'));
  const { api, ch } = setup();
  const executed: unknown[] = [];
  let finish!: () => void;
  const slow = new Promise<void>((r) => (finish = r));
  // 模拟在 moon 上提交作业要 5 秒：真的等 5 秒太慢，用一个手动完成的 promise，外加 5 秒兜底
  const fallback = setTimeout(() => finish(), 5_000);
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: {},
    defaultExec: 'none',
    channels: [ch],
    packs: [{ name: 'test', executeAction: (a) => (a['type'] === 'slow' ? slow.then(() => (executed.push(a), { id: 'j_42' })) : a['type'] === 'noop' ? Promise.resolve(void executed.push(a)) : undefined) }],
    reports: { daily: null, weekly: null },
  });
  try {
    await ch.start();
    const approval = hub.requestApproval({
      kind: 'ops',
      risk: 'spend',
      title: '重跑 seed 1',
      action: { type: 'slow' },
      evidence: ['sbatch --gres=gpu:2 train.py --seed 1', 'OOM at step 120'],
      requestedBy: 'rule',
      owner: 'sess',
      user: 'u',
      what: '把 seed 1 原样再跑一次',
      why: '上次因为节点故障中断了',
      cost: '2 张 GPU，最长约 4 小时',
      ifDenied: '这一格就停在失败状态',
    });
    const research = hub.requestApproval({ kind: 'research', risk: 'spend', title: 'D12 预算', action: { type: 'noop' }, evidence: [], requestedBy: 'agent', owner: 'sess', user: 'u' });
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
    const sends = api.of('send');
    assert.equal(sends.length, 2);
    const opsSend = sends.find((s) => s.content.includes('重跑 seed 1'))!;
    const opsJson = JSON.parse(opsSend.content) as { header: { title: { content: string } } };
    const resJson = JSON.parse(sends.find((s) => s.content.includes('D12'))!.content) as { header: { template: string; title: { content: string } } };
    assert.equal(opsJson.header.title.content, '【需要你批准】重跑 seed 1');
    const text = JSON.stringify(opsJson);
    for (const line of ['要做什么**：把 seed 1 原样再跑一次', '为什么要你批**：上次因为节点故障中断了', '代价**：2 张 GPU，最长约 4 小时', '不批会怎样**：这一格就停在失败状态']) assert.ok(text.includes(line), line);
    assert.ok(!text.includes('sbatch') && !text.includes('OOM'), 'no command or evidence on the card');
    assert.ok(!text.includes('/ao approve'), 'no pi command on the card');
    // 研究类也有按钮（紫色）
    assert.equal(buttonsOf(resJson).length, 2);
    assert.equal(resJson.header.template, 'purple');
    assert.ok(resJson.header.title.content.startsWith('【研究决定，需要你批准】'));
    const btn = buttonsOf(opsJson)[0]!;
    assert.equal(valueOf(btn)['approval'], approval.id);
    const t0 = Date.now();
    const res = await api.click({ operatorOpenId: ME, messageId: opsSend.id, chatId: undefined, value: valueOf(btn) });
    assert.ok(Date.now() - t0 < 1_000, `click answered in ${Date.now() - t0}ms`);
    assert.equal(res.toast?.content, '已同意，正在执行');
    assert.equal(hub.store.approval(approval.id)?.status, 'approved');
    assert.equal(hub.store.approval(approval.id)?.answerVia, 'feishu');
    assert.equal(executed.length, 0, 'still executing in the background');
    await new Promise((r) => setTimeout(r, 10));
    let patches = api.of('patch').filter((p) => p.id === opsSend.id);
    assert.equal(patches.length, 1);
    assert.ok(patches[0]!.content.includes('✓ 已同意') && patches[0]!.content.includes('正在执行…'));
    finish();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(executed.length, 1);
    patches = api.of('patch').filter((p) => p.id === opsSend.id);
    assert.equal(patches.length, 2);
    assert.ok(patches[1]!.content.includes('已执行'));
    assert.ok(JSON.parse(patches[1]!.content).header.title.content.startsWith('【已同意】'));
    // 研究类从飞书按钮也能批
    const rbtn = buttonsOf(resJson)[0]!;
    const rres = await api.click({ operatorOpenId: ME, messageId: sends.find((s) => s.content.includes('D12'))!.id, chatId: undefined, value: valueOf(rbtn) });
    assert.equal(rres.toast?.content, '已同意，正在执行');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hub.store.approval(research.id)?.status, 'approved');
  } finally {
    clearTimeout(fallback);
    finish();
    await hub.close();
  }
});

test('rich-text (post) messages are read; own group topics carry replyTo; replies go into that thread', async () => {
  const { parseText } = await import('../src/kernel/channels/feishu/api.ts');
  const post = JSON.stringify({ title: '', content: [[{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' 现在训练' }, { tag: 'text', text: '到哪了？' }], [{ tag: 'a', text: '链接', href: 'x' }]] });
  assert.equal(parseText('post', post), '现在训练到哪了？\n链接');
  assert.equal(parseText('post', JSON.stringify({ zh_cn: { title: '标题', content: [[{ tag: 'text', text: '正文' }]] } })), '标题\n正文');
  assert.equal(parseText('image', '{}'), undefined);

  const { api, ch, logs } = setup({ topics: 'group', groupChatId: 'oc_group' });
  const got: { text: string; ctx: unknown }[] = [];
  ch.onMessage(async (_u, text, context) => void got.push({ text, ctx: context }));
  await ch.start();
  await api.message({ senderOpenId: ME, messageId: 'om_root', chatId: 'oc_group', chatType: 'group', messageType: 'post', text: '我开的讨论', rootId: undefined, threadId: undefined });
  await api.message({ senderOpenId: ME, messageId: 'om_img', chatId: 'oc_group', chatType: 'group', messageType: 'image', text: undefined, rootId: 'om_root', threadId: 't' });
  assert.deepEqual(got, [{ text: '我开的讨论', ctx: { replyTo: 'om_root', chat: 'oc_group', messageId: 'om_root' } }]);
  assert.ok(logs.some((l) => /message image in group thread: no text, ignored/.test(l)));
  // hub 的回复带 replyTo：作为话题回复发出
  await ch.send({ severity: 'info', title: '回答', body: 'x', replyTo: 'om_root' });
  const reply = api.of('reply').at(-1)!;
  assert.equal(reply.root, 'om_root');
  assert.equal(reply.inThread, true);
});

test('long reply (attachment as inline): folded into the same card (head + collapsed "展开全文" panel), no file; too big for a card → cloud doc link; code fences stay balanced', async () => {
  const { foldLong } = await import('../src/kernel/channels/feishu/cards.ts');
  const f = foldLong(['结论：可以。', '', ...Array.from({ length: 10 }, (_, i) => `要点 ${i}`), '```', 'a = 1', 'b = 2', '```', '尾'].join('\n'), 13);
  assert.match(f.body, /^结论：可以。/);
  assert.equal((f.body.match(/^```/gm) ?? []).length % 2, 0);
  assert.equal((f.rest.match(/^```/gm) ?? []).length % 2, 0);

  const docs: string[] = [];
  const uploads: string[] = [];
  const { api, ch } = setup();
  Object.assign(api, {
    uploadFile: async (name: string) => (uploads.push(name), 'file_1'),
    createDoc: async (title: string) => (docs.push(title), { documentId: 'doc1', url: 'https://x/doc1' }),
    grantDoc: async () => undefined,
  });
  const text = Array.from({ length: 60 }, (_, i) => `第 ${i} 行`).join('\n');
  await ch.send({ severity: 'info', title: 'pi 的回复', body: '截断的', attachment: { name: 'pi-回复.md', text, as: 'inline' } });
  assert.equal(api.calls.length, 1, 'one message only');
  const json = JSON.parse((api.calls[0] as { content: string }).content) as unknown;
  const s = JSON.stringify(json);
  assert.ok(s.includes('第 0 行') && s.includes('第 59 行'), 'whole text is in the card');
  assert.ok(s.includes('collapsible_panel') && s.includes('展开全文'));
  assert.deepEqual(uploads, []);
  assert.deepEqual(docs, []);

  // 卡片放不下：卡片 + 云文档链接，仍不发文件
  const huge = Array.from({ length: 3_000 }, (_, i) => `很长的第 ${i} 行内容`).join('\n');
  await ch.send({ severity: 'info', title: 'pi 的回复', body: '截断的', attachment: { name: 'pi-回复.md', text: huge, as: 'inline' } });
  assert.deepEqual(docs, ['pi-回复']);
  assert.deepEqual(uploads, []);
  assert.ok(api.calls.slice(1).every((c) => Buffer.byteLength((c as { content: string }).content) < 30_000));
});
