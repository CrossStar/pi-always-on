// 飞书上的 ao 命令（src/kernel/hub/owner-console.ts）：控制台卡片、作业（列表 / 日志 / 停止）、定时器、审批、在场、通知、关闭任务。
// 走真实的飞书渠道（假的接口）和真实的 hub（假的 exec），从“发一条消息 / 点一个按钮”一直到 hub 的状态。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { FeishuChannel } from '../src/kernel/channels/feishu/channel.ts';
import { aoCommandArgs, logTail } from '../src/kernel/hub/owner-console.ts';
import { MENU_ITEMS } from '../src/runtime/setup/setup.ts';
import type { Handler, RpcPeer } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;
const ME = 'ou_owner';

function fakePeer(): RpcPeer & { notes: { method: string; params: unknown }[] } {
  const notes: { method: string; params: unknown }[] = [];
  const peer = { state: new Map<string, unknown>(), notify: (method: string, params: unknown) => void notes.push({ method, params }), once: () => peer, on: () => peer, isClosed: false, notes } as unknown as RpcPeer & { notes: typeof notes };
  return peer;
}

/** 卡片 JSON 里所有带 ao 的按钮：[文字, ao 命令, 类型]。 */
function aoButtons(content: string): [string, string, string][] {
  const out: [string, string, string][] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (typeof x === 'object' && x !== null) {
      const r = x as Rec;
      if (r['tag'] === 'button') {
        const v = ((r['behaviors'] as Rec[] | undefined)?.[0]?.['value'] ?? {}) as Rec;
        if (typeof v['ao'] === 'string') out.push([String((r['text'] as Rec)['content']), v['ao'], String(r['type'])]);
      }
      Object.values(r).forEach(walk);
    }
  };
  walk(JSON.parse(content));
  return out;
}

async function setup() {
  const sent: { to: string; content: string; id: string }[] = [];
  let handlers: { onMessage(e: unknown): Promise<void>; onCardAction(e: unknown): Promise<Rec>; onMenu?(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, to: string, _m: string, content: string) => {
      const id = `om_${sent.length + 1}`;
      sent.push({ to, content, id });
      return id;
    },
    replyMessage: async (root: string, _m: string, content: string) => {
      const id = `om_${sent.length + 1}`;
      sent.push({ to: root, content, id });
      return id;
    },
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    uploadFile: async () => 'file_key',
    deleteChat: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: ME, topics: 'off' }, { api: api as never, log: () => undefined });
  // 假 exec：两个作业，一个运行中（slurm），一个已失败
  const now = Date.now();
  const jobs: Rec[] = [];
  const stops: { id: string; approved: unknown }[] = [];
  const h = (fn: (p: Rec) => unknown): Handler => (p) => fn((p ?? {}) as Rec);
  const exec = new Map<string, Handler>([
    ['events.subscribe', h(() => ({}))],
    ['exec.capabilities', h(() => ({}))],
    ['exec.jobs', h(() => jobs)],
    ['exec.job', h((p) => ({ job: jobs.find((j) => j['id'] === p['id']) }))],
    ['exec.logs', h((p) => ({ source: p['source'] ?? 'stdout', text: `\u001b[32mstep 1\u001b[0m\nloss 0.9\rloss 0.5\n${p['source'] === 'stderr' ? 'warn: x' : 'done'}\n` }))],
    ['exec.stop', h((p) => (stops.push({ id: String(p['id']), approved: p['approved'] }), { ok: true }))],
  ]);
  const settingsCalls: Rec[] = [];
  const hub = new HubService({
    dbPath: join(mkdtempSync(join(tmpdir(), 'ao-console-')), 'hub.db'),
    execs: { moon: inProcessOpener(exec, 'moon') },
    defaultExec: 'moon',
    channels: [ch],
    packs: [],
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
    applySettings: (patch) => void settingsCalls.push(patch),
  });
  await hub.start();
  const hh = hub.handlers();
  const pi = fakePeer();
  await hh.get('session.hello')!({ sessionId: 's_pi', user: 'u', presence: 'present', cwd: '/proj' }, { peer: pi });
  const task = (await hh.get('tasks.create')!({ title: 'GRPO 消融', project: '/proj' }, { peer: pi })) as { id: string };
  jobs.push(
    { id: 'j_01train0000000000001', name: 'train', state: 'running', owner: task.id, createdAt: now - 3_600_000, startedAt: now - 3_600_000, category: 'formal', spec: { launcher: 'sbatch' }, kind: 'run' },
    { id: 'j_02eval00000000000002', name: 'eval', state: 'failed', owner: task.id, createdAt: now - 7_200_000, startedAt: now - 7_200_000, endedAt: now - 600_000, failure: 'code', category: 'analysis', spec: { launcher: 'local' }, kind: 'run' },
  );
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    await hub.tick(Date.now());
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  };
  let n = 0;
  const say = async (text: string, who = ME): Promise<void> => {
    await handlers!.onMessage({ senderOpenId: who, messageId: `in_${++n}`, chatId: 'oc_dm', chatType: 'p2p', messageType: 'text', text, rootId: undefined, threadId: undefined, mentionedIds: [], senderType: 'user' });
    await flush();
  };
  /** 在群里发（已 @ 机器人）；返回这条消息的 ID（群里的回复都回到它下面）。 */
  const sayIn = async (chat: string, text: string, who = ME): Promise<string> => {
    const id = `in_${++n}`;
    await handlers!.onMessage({ senderOpenId: who, messageId: id, chatId: chat, chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, senderType: 'user' });
    await flush();
    return id;
  };
  const click = async (card: { id: string }, ao: string, who = ME, chatId?: string): Promise<Rec> => {
    const r = await handlers!.onCardAction({ operatorOpenId: who, messageId: card.id, chatId, value: { ao } });
    await flush();
    return r;
  };
  const last = (re: RegExp) => [...sent].reverse().find((s) => re.test(s.content));
  return { hub, ch, sent, say, sayIn, click, last, task, pi, stops, settingsCalls, jobs, handlers: () => handlers!, flush };
}

test('aoCommandArgs: only "ao" or "ao <known subcommand>" is a command; other text starting with ao is an ordinary message', () => {
  assert.equal(aoCommandArgs('ao'), '');
  assert.equal(aoCommandArgs('  AO  '), '');
  assert.equal(aoCommandArgs('ao task close GRPO'), 'task close GRPO');
  assert.equal(aoCommandArgs('ao stop j_01 --yes'), 'stop j_01 --yes');
  assert.equal(aoCommandArgs('ao 的设计怎么样'), undefined);
  assert.equal(aoCommandArgs('aorta'), undefined);
  assert.equal(aoCommandArgs('status'), undefined);
  assert.deepEqual(logTail('\u001b[1ma\u001b[0m\nx\r50%\r100%\n\n'), ['a', '100%']);
});

test('feishu ao: the console card lists jobs with log / stop buttons, timers, settings; the bot menu opens it', async () => {
  const s = await setup();
  try {
    await s.hub.handlers().get('timers.create')!({ in: '30m', text: '检查训练进度' }, { peer: s.pi });
    await s.say('ao');
    const card = s.last(/ao 控制台/)!;
    assert.ok(card, 'console card sent');
    assert.match(card.content, /train/);
    assert.match(card.content, /eval/);
    assert.match(card.content, /检查训练进度/);
    const buttons = aoButtons(card.content);
    const ao = buttons.map((b) => b[1]);
    assert.ok(ao.includes('logs j_01train0000000000001'));
    assert.ok(ao.includes('stop j_01train0000000000001'), 'a running job has a stop button');
    assert.ok(!ao.includes('stop j_02eval00000000000002'), 'a finished job has none');
    assert.ok(ao.some((a) => a.startsWith('timers cancel ')));
    assert.ok(ao.includes('away'), 'present session → offer “away”');
    assert.ok(ao.includes('mute 2h'));
    assert.ok(ao.includes(`console ${s.task.id}`), 'overview links to each task');
    assert.equal(buttons.find((b) => b[1].startsWith('stop '))?.[2], 'danger');
    // 机器人菜单的“控制台”
    assert.ok(MENU_ITEMS.some((m) => m.eventKey === 'console'));
    s.sent.length = 0;
    await s.handlers().onMenu!({ operatorOpenId: ME, eventKey: 'console' });
    await s.flush();
    assert.ok(s.last(/ao 控制台/));
    // 一个任务的控制台：带“关闭任务”
    await s.click(card, `console ${s.task.id}`);
    const tcard = s.last(/ao 控制台 · GRPO 消融/)!;
    assert.ok(aoButtons(tcard.content).some((b) => b[1] === `task close ${s.task.id}`));
  } finally {
    await s.hub.close();
  }
});

test('feishu ao: logs and stop (with confirmation) from buttons; the owner stops a Slurm job without an approval round-trip', async () => {
  const s = await setup();
  try {
    await s.say('ao list');
    const list = s.last(/作业/)!;
    await s.click(list, 'logs j_01train');
    const logs = s.last(/日志 · j_01train/)!;
    assert.match(logs.content, /loss 0\.5/);
    assert.doesNotMatch(logs.content, /loss 0\.9|\\u001b/, 'progress frames and colour codes are cleaned');
    assert.ok(aoButtons(logs.content).some((b) => b[1] === 'logs j_01train0000000000001 stderr'));
    // 停止：先确认
    await s.click(logs, 'stop j_01train');
    const confirm = s.last(/停止作业 train？/)!;
    assert.equal(s.stops.length, 0, 'nothing stopped before confirming');
    assert.deepEqual(aoButtons(confirm.content).map((b) => b[1]), ['stop j_01train0000000000001 --yes']);
    const r = await s.click(confirm, 'stop j_01train0000000000001 --yes');
    assert.match(String((r['toast'] as Rec)['content']), /已确认/);
    assert.deepEqual(s.stops, [{ id: 'j_01train0000000000001', approved: true }]);
    assert.ok(s.last(/已请求停止/));
    // 已结束的作业：不停
    await s.say('ao stop j_02eval --yes');
    assert.equal(s.stops.length, 1);
    assert.ok(s.last(/作业已经结束/));
  } finally {
    await s.hub.close();
  }
});

test('feishu ao task close: in a task topic or by name; confirmation lists running jobs and timers; then the task is closed and sessions unbound', async () => {
  const s = await setup();
  try {
    await s.hub.handlers().get('timers.create')!({ in: '1h', text: '看结果' }, { peer: s.pi });
    // 单聊里不写任务：列出任务让你选
    await s.say('ao task close');
    const pick = s.last(/关闭哪个任务/)!;
    assert.ok(aoButtons(pick.content).some((b) => b[1] === `task close ${s.task.id}`));
    // 按标题的一部分
    await s.say('ao task close GRPO');
    const confirm = s.last(/关闭任务「GRPO 消融」？/)!;
    assert.match(confirm.content, /还有 1 个作业在跑/);
    assert.match(confirm.content, /还有 1 个定时器/);
    assert.match(confirm.content, /不能重新打开/);
    assert.equal(s.hub.store.task(s.task.id)?.status, 'active', 'not closed before confirming');
    await s.click(confirm, `task close ${s.task.id} --yes`);
    assert.equal(s.hub.store.task(s.task.id)?.status, 'closed');
    assert.ok(s.last(/任务已关闭/));
    const cur = await s.hub.handlers().get('tasks.current')!({}, { peer: s.pi });
    assert.equal(cur, null, 'the pi session is unbound');
    // 再关一次：说明已关闭
    await s.say(`ao task close ${s.task.id} --yes`);
    assert.ok(s.last(/没有进行中的任务|已经关闭/));
  } finally {
    await s.hub.close();
  }
});

test('feishu ao: away / back reach the pi session; notify and idle are saved; timers cancel; approvals list with buttons', async () => {
  const s = await setup();
  try {
    await s.say('ao away');
    assert.ok(s.pi.notes.some((n) => n.method === 'session.presence' && (n.params as Rec)['presence'] === 'away'), 'pi is told');
    assert.equal(s.hub.presenceOf(s.task.id), 'away');
    assert.ok(s.last(/已设为离开/));
    await s.say('ao back');
    assert.equal(s.hub.presenceOf(s.task.id), 'present');
    await s.say('ao notify critical --present off');
    assert.deepEqual(s.settingsCalls, [{ notifyLevel: 'critical', notifyWhenPresent: false }]);
    await s.say('ao notify loud');
    assert.ok(s.last(/没能执行[\s\S]*用法：ao notify/));
    await s.say('ao idle 45');
    assert.deepEqual(s.settingsCalls.at(-1), { idleAwayMinutes: 45 });
    const timer = (await s.hub.handlers().get('timers.create')!({ in: '2h', text: '复查' }, { peer: s.pi })) as { id: string };
    await s.say(`ao timers cancel ${timer.id}`);
    assert.ok(s.last(/已取消定时器/));
    assert.equal(s.hub.timers.list().some((t) => t.id === timer.id), false);
    const ap = s.hub.requestApproval({ kind: 'ops', risk: 'reversible', title: '重跑 eval', action: { type: 'noop' }, evidence: [], requestedBy: 'x', owner: s.task.id, user: 'u' });
    await s.say('ao approvals');
    const card = s.last(/待审批/)!;
    assert.ok(aoButtons(card.content).some((b) => b[1] === `approve ${ap.id}`));
    await s.click(card, `deny ${ap.id}`);
    assert.equal(s.hub.store.approval(ap.id)?.status, 'denied');
    // ao mute / ao status：和不带 ao 一样
    await s.say('ao mute 30m');
    assert.ok(s.hub.mutedUntil() !== undefined);
    await s.say('ao unmute');
    assert.equal(s.hub.mutedUntil(), undefined);
    // 不认识的子命令：帮助
    await s.say('ao help');
    assert.ok(s.last(/ao 命令[\s\S]*ao task close/));
  } finally {
    await s.hub.close();
  }
});

test('feishu ao is owner-only: a full-rights member gets a refusal (message and buttons), nothing changes', async () => {
  const s = await setup();
  try {
    s.ch.bindChat(s.task.id, 'oc_team');
    s.ch.setMember(s.task.id, 'ou_alice', { id: 'ou_alice', name: '小王', role: 'full', addedAt: Date.now() });
    await s.handlers().onMessage({ senderOpenId: 'ou_alice', messageId: 'mm1', chatId: 'oc_team', chatType: 'group', messageType: 'text', text: 'ao task close --yes', rootId: undefined, threadId: undefined });
    await s.flush();
    assert.equal(s.hub.store.task(s.task.id)?.status, 'active');
    assert.ok(s.last(/ao 命令只有任务主人能用/), 'the member is told why');
    await s.say('ao');
    const card = s.last(/ao 控制台/)!;
    const r = await s.click(card, `task close ${s.task.id} --yes`, 'ou_alice');
    assert.match(String((r['toast'] as Rec)['content']), /只有任务主人/);
    assert.equal(s.hub.store.task(s.task.id)?.status, 'active');
    assert.equal(s.stops.length, 0);
  } finally {
    await s.hub.close();
  }
});

test('feishu ao in a group with other people: only this group\'s task is shown there; other tasks, overviews and settings go to your DM', async () => {
  const s = await setup();
  try {
    const p2 = fakePeer();
    await s.hub.handlers().get('session.hello')!({ sessionId: 's_pi2', user: 'u', presence: 'present', cwd: '/secret' }, { peer: p2 });
    const other = (await s.hub.handlers().get('tasks.create')!({ title: '私人任务', project: '/secret' }, { peer: p2 })) as { id: string };
    s.ch.bindChat(s.task.id, 'oc_team');
    // 发到群里：直接发到群（绑定了任务的卡片），或回复群里的那条消息
    const inGroup = (msg: string) => s.sent.filter((x) => x.to === msg || x.to === 'oc_team' || x.to === 'oc_random');
    const inDm = () => s.sent.filter((x) => x.to === ME);
    // 这个群的任务：贴在群里
    let m = await s.sayIn('oc_team', 'ao');
    assert.ok(inGroup(m).some((x) => /ao 控制台 · GRPO 消融/.test(x.content)));
    assert.ok(!s.sent.some((x) => x.content.includes('私人任务')), 'the group card never names other tasks');
    m = await s.sayIn('oc_team', 'ao logs j_01train');
    assert.ok(inGroup(m).some((x) => /日志 · j_01train/.test(x.content)));
    m = await s.sayIn('oc_team', 'ao task close');
    assert.ok(inGroup(m).some((x) => /关闭任务「GRPO 消融」？/.test(x.content)));
    // 别的任务、全部：私信，群里只回一句
    s.sent.length = 0;
    m = await s.sayIn('oc_team', 'ao task close 私人');
    assert.ok(inGroup(m).some((x) => /已私信给你/.test(x.content)));
    assert.ok(!inGroup(m).some((x) => x.content.includes('私人任务')), 'not even the title leaks into the group');
    assert.ok(inDm().some((x) => /关闭任务「私人任务」？/.test(x.content)));
    for (const cmd of ['ao task list', 'ao list all', 'ao timers all', 'ao notify', 'ao sessions', `ao console ${other.id}`, 'ao task close 没有这个任务']) {
      s.sent.length = 0;
      m = await s.sayIn('oc_team', cmd);
      assert.ok(inGroup(m).length === 1 && /已私信给你/.test(inGroup(m)[0]!.content), `${cmd}: only a pointer in the group`);
      assert.ok(inDm().length >= 1, `${cmd}: the result is in the DM`);
    }
    // 群里卡片上的按钮：同样的规则（这个任务的作业 → 群里）
    s.sent.length = 0;
    const card = { id: 'om_x' };
    await s.click(card, `list ${s.task.id}`, ME, 'oc_team');
    // 按钮没有 replyTo，结果发到任务绑定的群
    assert.ok(s.sent.some((x) => x.to === 'oc_team' && /作业 · GRPO 消融/.test(x.content)));
    s.sent.length = 0;
    await s.click(card, 'list all', ME, 'oc_team');
    assert.ok(s.sent.some((x) => x.to === ME && /所有作业/.test(x.content)));
    assert.ok(!s.sent.some((x) => x.to === 'oc_team' && /所有作业/.test(x.content)));
    // 没绑定任务的普通群：除了帮助都私信
    s.sent.length = 0;
    m = await s.sayIn('oc_random', 'ao');
    assert.ok(inGroup(m).some((x) => /已私信给你/.test(x.content)));
    assert.ok(inDm().some((x) => /ao 控制台/.test(x.content)));
    s.sent.length = 0;
    m = await s.sayIn('oc_random', 'ao status');
    assert.ok(inGroup(m).some((x) => /已私信给你/.test(x.content)));
    assert.ok(!inGroup(m).some((x) => /待审批/.test(x.content)));
    s.sent.length = 0;
    m = await s.sayIn('oc_random', 'ao help');
    assert.ok(inGroup(m).some((x) => /ao 命令/.test(x.content)), 'help has no task content and stays in the group');
  } finally {
    await s.hub.close();
  }
});
