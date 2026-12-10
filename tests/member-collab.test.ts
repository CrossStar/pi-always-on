// 群成员协作（docs/feishu.md §6.6“汇总、审阅与分工”），用临时 git 仓库：
// (a) exec 端：成员分支状态、合并的安全规则（工作目录不干净、分离的 HEAD、没有新提交时拒绝；冲突时放弃合并、工作目录不变）；
// (b) hub：分工 → 开发成员的 agent 看得到；请求做完 → 给主人的 pi 一条不叫醒的事件、记进请求表；members.* RPC；
//     提交审阅 → 主人私下收到审阅卡；【合并】（先因工作目录不干净被拒、再成功）、冲突（叫醒 pi、工作目录干净）、【退回】（意见交给成员 agent）；
//     非主人按按钮被拒；成员动态（主人版 / 群版、定时）；完成分工的权限。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentShells, agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { memberBranchStatus, mergeMemberBranch } from '../src/kernel/exec/member-git.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { openAssignments } from '../src/kernel/hub/assignments.ts';
import { wantsWake, type AoEvent } from '../src/kernel/domain/event.ts';
import { eventOneLiner, renderEventBatch } from '../src/adapter/pi/format.ts';
import type { MemberAsk } from '../src/kernel/hub/interfaces.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;
const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const SKIP = HAS_GIT ? false : 'git not installed';

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

const gitIn = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, '-c', 'user.name=owner', '-c', 'user.email=o@x', ...args], { encoding: 'utf8' }).trim();

function gitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'ao-collab-repo-'));
  gitIn(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# 项目\n第二行\n');
  gitIn(repo, 'add', '.');
  gitIn(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

function fakePeer(): RpcPeer {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return peer;
}

// ---------------------------------------------------------------------------------------------
// (a) exec 端

test('member git: status, and merge refuses a dirty tree / detached HEAD / nothing new; a conflict is aborted and leaves the tree clean', { skip: SKIP }, async () => {
  const repo = gitRepo();
  gitIn(repo, 'branch', 'member/alice');
  const wt = `${repo}-member-alice`;
  gitIn(repo, 'worktree', 'add', '-q', wt, 'member/alice');
  writeFileSync(join(wt, 'a.py'), 'print(1)\n');
  gitIn(wt, 'add', '.');
  gitIn(wt, 'commit', '-q', '-m', 'alice: a.py');
  const st = await memberBranchStatus({ project: repo, branch: 'member/alice', since: 0 });
  assert.equal(st.ownerBranch, 'main');
  assert.equal(st.ahead, 1);
  assert.equal(st.behind, 0);
  assert.equal(st.files, 1);
  assert.match(st.stat, /a\.py/);
  assert.equal(st.newCommits?.length, 2, 'since=0: every commit on the branch');
  await assert.rejects(memberBranchStatus({ project: repo, branch: 'main' }), /member\/<slug>/);
  await assert.rejects(memberBranchStatus({ project: repo, branch: 'member/nobody' }), /不存在/);

  // 工作目录不干净：拒绝，什么都不改
  writeFileSync(join(repo, 'README.md'), '# 项目\n没提交的改动\n');
  const dirty = await mergeMemberBranch({ project: repo, branch: 'member/alice', message: 'm' });
  assert.equal(dirty.ok, false);
  assert.equal(!dirty.ok && dirty.reason, 'dirty');
  assert.deepEqual(!dirty.ok && dirty.files, ['README.md']);
  assert.equal(existsSync(join(repo, 'a.py')), false);
  gitIn(repo, 'checkout', '--', 'README.md');

  // 分离的 HEAD：拒绝
  gitIn(repo, 'checkout', '-q', '--detach');
  const det = await mergeMemberBranch({ project: repo, branch: 'member/alice' });
  assert.equal(!det.ok && det.reason, 'detached');
  gitIn(repo, 'checkout', '-q', 'main');

  // 合并成功：--no-ff 的合并提交，钩子不运行
  writeFileSync(join(repo, '.git', 'hooks', 'pre-merge-commit'), '#!/bin/sh\ntouch HOOK_RAN\nexit 1\n', { mode: 0o755 });
  const ok = await mergeMemberBranch({ project: repo, branch: 'member/alice', message: '合并 Alice 的改动（member/alice）' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(gitIn(repo, 'log', '-1', '--format=%s'), '合并 Alice 的改动（member/alice）');
  assert.equal(gitIn(repo, 'rev-list', '--count', 'HEAD^2..HEAD^1'), '0');
  assert.equal(existsSync(join(repo, 'HOOK_RAN')), false, 'hooks are disabled');
  const again = await mergeMemberBranch({ project: repo, branch: 'member/alice' });
  assert.equal(!again.ok && again.reason, 'nothing');

  // 冲突：两边都改了 README 的同一行 → 放弃合并，工作目录干净、没有 MERGE_HEAD
  writeFileSync(join(repo, 'README.md'), '# 项目\n主人改的\n');
  gitIn(repo, 'commit', '-q', '-am', 'owner edit');
  writeFileSync(join(wt, 'README.md'), '# 项目\n成员改的\n');
  gitIn(wt, 'commit', '-q', '-am', 'alice edit');
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  const c = await mergeMemberBranch({ project: repo, branch: 'member/alice' });
  assert.equal(!c.ok && c.reason, 'conflict');
  assert.deepEqual(!c.ok && c.files, ['README.md']);
  assert.equal(gitIn(repo, 'status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), '# 项目\n主人改的\n');
  assert.throws(() => gitIn(repo, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'));
});

// ---------------------------------------------------------------------------------------------
// (b) hub

interface Sent {
  id: string;
  to: string;
  content: string;
}

async function setupHub(): Promise<{
  hub: HubService;
  sent: Sent[];
  ch: import('../src/kernel/channels/feishu/channel.ts').FeishuChannel;
  msg: (sender: string, text: string, chat: string, extra?: Rec) => Promise<void>;
  flush: () => Promise<void>;
  call: <T = Rec>(m: string, p?: unknown) => Promise<T>;
  collab: <T = Rec>(m: string, p?: unknown) => Promise<T>;
}> {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const sent: Sent[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, to: string, _m: string, content: string) => {
      const id = `om_${sent.length + 1}`;
      sent.push({ id, to, content });
      return id;
    },
    replyMessage: async (root: string, _t: string, content: string) => {
      const id = `om_${sent.length + 1}`;
      sent.push({ id, to: `reply:${root}`, content });
      return id;
    },
    patchMessage: async (id: string, content: string) => void sent.push({ id, to: 'patch', content }),
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_owner', topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined, actionTimeoutMs: 20_000 });
  const shells = new AgentShells({ sandboxProbe: () => ({ ok: false, reason: 'fake: no bwrap' }) });
  cleanups.push(() => shells.close());
  const execHandlers = agentToolHandlers(shells);
  execHandlers.set('events.subscribe', () => ({ ok: true }));
  const hub = new HubService({
    dbPath: join(mkdtempSync(join(tmpdir(), 'ao-collab-hub-')), 'hub.db'),
    execs: { local: inProcessOpener(execHandlers, 'local') },
    defaultExec: 'local',
    localExec: 'local',
    channels: [ch],
    packs: [],
    agentEnabled: true,
    handoffGraceMs: 0,
    reports: { daily: null, weekly: null },
  });
  await hub.start();
  cleanups.push(() => hub.close());
  const h = hub.handlers();
  const pi = fakePeer();
  await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi });
  const collabHandlers = hub.memberCollab.handlers((peer) => hub.sessionOwner(peer));
  const msg = async (sender: string, text: string, chat: string, extra: Rec = {}): Promise<void> =>
    handlers!.onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: chat, chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, mentionsBot: true, ...extra });
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
  };
  const call = async <T = Rec>(m: string, p?: unknown): Promise<T> => (await h.get(m)!(p, { peer: pi })) as T;
  const collab = async <T = Rec>(m: string, p?: unknown): Promise<T> => (await collabHandlers.get(m)!(p, { peer: pi })) as T;
  return { hub, sent, ch, msg, flush, call, collab };
}

/** 卡片里带某个值的按钮（或表单提交按钮）的回调值。 */
function findButton(content: string, pred: (v: Rec) => boolean): Rec | undefined {
  let found: Rec | undefined;
  const walk = (x: unknown): void => {
    if (found !== undefined || x === null || typeof x !== 'object') return;
    if (Array.isArray(x)) return x.forEach(walk);
    const r = x as Rec;
    if (r['tag'] === 'button' && Array.isArray(r['behaviors'])) {
      const v = (r['behaviors'] as Rec[])[0]?.['value'] as Rec | undefined;
      if (v !== undefined && pred(v)) found = v;
    }
    Object.values(r).forEach(walk);
  };
  walk(JSON.parse(content));
  return found;
}

/** 卡片原地更新是异步的（渠道按限速排队）：等到这条消息出现一次更新。 */
async function lastPatch(sent: Sent[], id: string): Promise<Sent | undefined> {
  for (let i = 0; i < 100; i++) {
    const p = sent.filter((s) => s.to === 'patch' && s.id === id).at(-1);
    if (p !== undefined) return p;
    await new Promise((r) => setTimeout(r, 20));
  }
  return undefined;
}

const titleOf = (s: Sent): string => String((JSON.parse(s.content) as { header?: { title?: { content?: string } } }).header?.title?.content ?? '');

test('hub: assignments reach the member agent; done notice; members.* RPC; review → merge (dirty refused, then merged), conflict wakes pi, return feeds the member agent; digests', { skip: SKIP }, async () => {
  const { hub, sent, ch, msg, flush, call, collab } = await setupHub();
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '消融', project: repo });
  const asked: { q: string; member?: MemberAsk }[] = [];
  let edit: ((folder: string) => void) | undefined = (f) => writeFileSync(join(f, 'eval.py'), 'seed = 1\n');
  hub.agent = {
    status: () => ({}),
    ask: async (_owner, q, opts) => {
      asked.push({ q, ...(opts?.member === undefined ? {} : { member: opts.member }) });
      if (opts?.member !== undefined && edit !== undefined) edit(opts.member.workspace.folder);
      return '改好了。';
    },
  };
  await msg('ou_owner', 'bind 消融', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_owner', 'grant collaborator', 'oc_team', { mentions: [{ openId: 'ou_bob', name: 'Bob' }] });
  await flush();

  // D1：分工（主人）；协作成员不能分工；开发成员的 agent 看得到自己未完成的分工
  sent.length = 0;
  await msg('ou_owner', 'assign 给 eval.py 加 seed 参数', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_bob', 'assign 写周报', 'oc_team', { mentions: [{ openId: 'ou_bob', name: 'Bob' }] });
  await flush();
  assert.ok(sent.some((s) => s.content.includes('#1 Alice：给 eval.py 加 seed 参数')), sent.map((s) => s.content).join('\n'));
  assert.ok(sent.some((s) => s.content.includes('只有主人可以分工')));
  assert.equal(openAssignments(hub.store.db, t.id, 'ou_dev').length, 1);
  await msg('ou_dev', '加个 seed', 'oc_team');
  await flush();
  const first = asked.at(-1)!;
  assert.ok(first.member !== undefined);
  assert.match(first.q, /\[你的分工/);
  assert.match(first.q, /#1 给 eval\.py 加 seed 参数/);

  // A3：请求做完 → 不叫醒的事件；记进请求表
  const done = hub.store.eventsForOwner(t.id, 0, 100).filter((e) => e.type === 'kernel.member.done').at(-1);
  assert.ok(done !== undefined);
  assert.match(String(done.payload['msg']), /^Alice：已在 member\/alice 完成「加个 seed」，提交 [0-9a-f]{7,}，改 1 个文件/);
  assert.equal(wantsWake(done), false);
  assert.match(eventOneLiner([done]), /Alice：已在 member\/alice 完成/);
  assert.equal(hub.memberCollab.requests.since(t.id, 0).length, 1);

  // A2：members.list（会话绑定在这个任务上）
  const list = await collab<{ ownerBranch: string; members: Rec[]; assignments: Rec[] }>('members.list', {});
  assert.equal(list.ownerBranch, 'main');
  assert.equal(list.members.length, 1);
  assert.equal(list.members[0]!['name'], 'Alice');
  assert.equal(list.members[0]!['role'], 'dev');
  assert.equal(list.members[0]!['ahead'], 1);
  assert.equal(list.members[0]!['files'], 1);
  assert.equal(list.assignments.length, 1);

  // D2：pi 里分工、完成
  const a2 = await collab<{ no: number }>('members.assign', { name: 'Bob', text: '整理结果表' });
  assert.equal(a2.no, 2);
  await assert.rejects(collab('members.assign', { name: 'Nobody', text: 'x' }), /unknown member/);
  // 完成：不是自己的分工不行；本人可以
  sent.length = 0;
  await msg('ou_bob', 'done 1', 'oc_team');
  await msg('ou_dev', 'done 1', 'oc_team');
  await flush();
  assert.ok(sent.some((s) => s.content.includes('不是你的分工')));
  assert.equal(hub.memberCollab.assignments.get(t.id, 1)?.status, 'done');
  assert.equal(openAssignments(hub.store.db, t.id, 'ou_dev').length, 0);
  const done2 = await collab<{ status: string }>('members.done', { no: 2 });
  assert.equal(done2.status, 'done');

  // B1：成员提交审阅 → 主人私下收到审阅卡（按钮 + 退回表单），群里一句“已提交审阅”
  sent.length = 0;
  await msg('ou_dev', 'submit', 'oc_team');
  await flush();
  const card = sent.find((s) => titleOf(s).includes('审阅：Alice 的改动'));
  assert.ok(card !== undefined, sent.map((s) => titleOf(s)).join('\n'));
  assert.equal(card.to, 'ou_owner', 'the review card goes only to the owner');
  assert.ok(sent.some((s) => s.to === 'oc_team' && s.content.includes('已提交给任务主人审阅')));
  const mergeBtn = findButton(card.content, (v) => v['decision'] === 'merge');
  assert.ok(mergeBtn !== undefined && typeof mergeBtn['token'] === 'string');
  assert.ok(findButton(card.content, (v) => v['decision'] === 'return' && v['form'] === true) !== undefined);
  const reviewId = String(mergeBtn['review']);

  // 只有主人能按
  const denied = await ch.handleCardAction({ operatorOpenId: 'ou_dev', messageId: card.id, chatId: undefined, value: mergeBtn });
  assert.match(String(denied.toast?.content), /只有本人/);

  // B2：工作目录不干净 → 拒绝，卡片更新（新令牌），什么都不合并
  writeFileSync(join(repo, 'README.md'), '# 项目\n主人没提交的改动\n');
  sent.length = 0;
  const r1 = await ch.handleCardAction({ operatorOpenId: 'ou_owner', messageId: card.id, chatId: undefined, value: mergeBtn });
  assert.match(String(r1.toast?.content), /未提交的改动/);
  await flush();
  assert.equal(existsSync(join(repo, 'eval.py')), false);
  const patched = await lastPatch(sent, card.id);
  assert.ok(patched !== undefined, 'card updated in place');
  const retry = findButton(patched.content, (v) => v['decision'] === 'merge');
  assert.ok(retry !== undefined && retry['token'] !== mergeBtn['token'], 'a fresh one-time token');
  gitIn(repo, 'checkout', '--', 'README.md');
  sent.length = 0;
  const r2 = await ch.handleCardAction({ operatorOpenId: 'ou_owner', messageId: card.id, chatId: undefined, value: retry });
  assert.match(String(r2.toast?.content), /已合并/);
  await flush();
  assert.equal(readFileSync(join(repo, 'eval.py'), 'utf8'), 'seed = 1\n');
  assert.equal(gitIn(repo, 'log', '-1', '--format=%s'), '合并 Alice 的改动（member/alice）');
  assert.equal(hub.memberCollab.reviews.get(reviewId)?.status, 'merged');
  assert.ok(sent.some((s) => s.to === 'oc_team' && s.content.includes('任务主人合并了 Alice 的改动')));
  const merged = hub.store.eventsForOwner(t.id, 0, 200).find((e) => e.type === 'kernel.member.merged');
  assert.ok(merged !== undefined && wantsWake(merged) === false);
  // 用过的令牌不能再用
  const stale = await ch.handleCardAction({ operatorOpenId: 'ou_owner', messageId: card.id, chatId: undefined, value: retry });
  assert.match(String(stale.toast?.content), /按钮已失效/);

  // B2 冲突：成员改完 README 之后，主人也改了同一处 → 放弃合并、工作目录干净；叫醒主人的 pi
  // （主人先改的话，成员下一次请求前会先把主线合进他的分支，冲突在那时就处理掉了）
  edit = (f) => writeFileSync(join(f, 'README.md'), '# 项目\n成员改的\n');
  await msg('ou_dev', '改一下 README', 'oc_team');
  await flush();
  writeFileSync(join(repo, 'README.md'), '# 项目\n主人改的\n');
  gitIn(repo, 'commit', '-q', '-am', 'owner edit');
  sent.length = 0;
  await msg('ou_owner', 'review', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await flush();
  const card2 = sent.find((s) => titleOf(s).includes('审阅：Alice 的改动'))!;
  assert.ok(card2 !== undefined);
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  const r3 = await ch.handleCardAction({ operatorOpenId: 'ou_owner', messageId: card2.id, chatId: undefined, value: findButton(card2.content, (v) => v['decision'] === 'merge')! });
  assert.match(String(r3.toast?.content), /冲突/);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), head);
  assert.equal(gitIn(repo, 'status', '--porcelain', '--untracked-files=no'), '');
  const conflict = hub.store.eventsForOwner(t.id, 0, 300).find((e) => e.type === 'kernel.member.merge-conflict');
  assert.ok(conflict !== undefined);
  assert.equal(wantsWake(conflict), true, 'the conflict wakes the owner pi');
  assert.deepEqual(conflict.payload['files'], ['README.md']);
  assert.match(renderEventBatch('b1', [conflict]), /<instruction[^>]*>[^<]*git merge --no-ff member\/alice/);
  // 主人版成员动态：待你处理里有冲突
  const digest = await collab<{ text: string }>('members.digest', {});
  assert.match(digest.text, /待你处理/);
  assert.match(digest.text, /合并有冲突/);

  // B3：退回 → 意见交给成员的 agent（同一条路径：在工作树里改、提交），群里有说明
  edit = (f) => writeFileSync(join(f, 'test_eval.py'), 'def test(): pass\n');
  hub.memberCollab.reviews.update(hub.memberCollab.reviews.list(t.id, ['conflict'])[0]!.id, { status: 'merged' });
  await msg('ou_dev', '再加个文件', 'oc_team');
  await flush();
  sent.length = 0;
  await msg('ou_dev', 'submit', 'oc_team');
  await flush();
  const card3 = sent.find((s) => titleOf(s).includes('审阅：Alice 的改动'))!;
  const ret = findButton(card3.content, (v) => v['decision'] === 'return')!;
  // 没写意见：不退回，卡片仍可操作
  const empty = await ch.handleCardAction({ operatorOpenId: 'ou_owner', messageId: card3.id, chatId: undefined, value: { ...ret, formValue: { feedback: '' } } });
  assert.match(String(empty.toast?.content), /退回意见/);
  await flush();
  const ret2 = findButton((await lastPatch(sent, card3.id))!.content, (v) => v['decision'] === 'return')!;
  const before = asked.length;
  sent.length = 0;
  edit = (f) => writeFileSync(join(f, 'test_eval.py'), 'def test():\n    assert True\n');
  const r4 = await ch.handleCardAction({ operatorOpenId: 'ou_owner', messageId: card3.id, chatId: undefined, value: { ...ret2, formValue: { feedback: '断言写具体一点', preset: '0' } } });
  assert.match(String(r4.toast?.content), /已退回/);
  for (let i = 0; i < 20 && asked.length === before; i++) await new Promise((r) => setTimeout(r, 20));
  await flush();
  assert.equal(asked.length, before + 1, 'the member agent got the feedback');
  assert.match(asked.at(-1)!.q, /任务主人的审阅意见/);
  assert.match(asked.at(-1)!.q, /需要补测试或验证结果；断言写具体一点/);
  assert.equal(asked.at(-1)!.member?.name, 'Alice');
  assert.ok(sent.some((s) => s.to === 'oc_team' && s.content.includes('任务主人退回了 Alice 的改动')));
  assert.match(gitIn(repo, 'log', '-1', '--format=%s', 'member/alice'), /任务主人的审阅意见/);
  assert.equal(hub.memberCollab.reviews.get(String(ret2['review']))?.status, 'returned');

  // A1：成员动态（群里要：群版发到群；主人要：另外私下发完整版）；定时日报两份
  sent.length = 0;
  await msg('ou_bob', 'digest', 'oc_team');
  await flush();
  const groupDigest = sent.filter((s) => titleOf(s).includes('成员动态'));
  assert.equal(groupDigest.length, 1);
  assert.equal(groupDigest[0]!.to, 'oc_team');
  assert.match(groupDigest[0]!.content, /Alice/);
  assert.match(groupDigest[0]!.content, /处理请求/);
  assert.doesNotMatch(groupDigest[0]!.content, /待你处理/);
  sent.length = 0;
  await msg('ou_owner', 'digest', 'oc_team');
  await flush();
  assert.ok(sent.some((s) => s.to === 'ou_owner' && titleOf(s).includes('仅你可见')));
  assert.ok(sent.some((s) => s.to === 'oc_team' && titleOf(s).includes('成员动态')));
  sent.length = 0;
  await hub.memberCollab.daily(Date.now());
  await flush();
  assert.ok(sent.some((s) => s.to === 'ou_owner' && titleOf(s).includes('成员动态')), sent.map((s) => `${s.to} ${titleOf(s)}`).join('\n'));
  assert.ok(sent.some((s) => s.to === 'oc_team' && titleOf(s).includes('成员动态')));
  // 推进了游标：紧接着再来一次没有新动静 → 不发
  sent.length = 0;
  await hub.memberCollab.daily(Date.now() + 1_000);
  await flush();
  assert.equal(sent.filter((s) => s.to === 'oc_team' && titleOf(s).includes('成员动态')).length, 0);
});

test('member progress card: a dev member request shows a live card in the group (steps, latest action) that turns into the answer', { skip: SKIP }, async () => {
  const { hub, sent, msg, flush, call } = await setupHub();
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '进度', project: repo });
  let release: (() => void) | undefined;
  hub.agent = {
    status: () => ({}),
    ask: async (_owner, _q, opts) => {
      const mw = hub.memberWorkspaces.list(t.id).find((w) => w.id === opts?.member?.workspace.id)!;
      hub.memberToolUsed(mw, { kind: 'tool', tool: 'read', summary: 'design/INTRODUCTION.md', status: 'ok' });
      await new Promise((r) => setTimeout(r, 3_200)); // 渠道每 3 秒最多更新一次
      hub.memberToolUsed(mw, { kind: 'tool', tool: 'edit', summary: 'design/INTRODUCTION.md', status: 'ok' });
      await new Promise<void>((r) => (release = r));
      return '改好了：场景四、五已按意见调整。';
    },
  };
  await msg('ou_owner', 'bind 进度', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await flush();
  sent.length = 0;
  const pending = msg('ou_dev', '把场景四和五的亮点放进过程里', 'oc_team');
  // 进度卡：标题带成员名字，正文有请求、第几步、最近在做什么
  let card: Sent | undefined;
  for (let i = 0; i < 100 && card === undefined; i++) {
    card = sent.find((s) => s.to !== 'patch' && titleOf(s).includes('Alice 的请求：处理中'));
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(card !== undefined, sent.map((s) => titleOf(s)).join(' | '));
  let latest: Sent | undefined;
  for (let i = 0; i < 300; i++) {
    latest = sent.filter((s) => s.to === 'patch' && s.id === card!.id).at(-1);
    if (latest !== undefined && latest.content.includes('修改 design/INTRODUCTION.md')) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.match(latest?.content ?? card.content, /「把场景四和五的亮点放进过程里」[\s\S]*第 2 步[\s\S]*最近：修改 design\/INTRODUCTION\.md/);
  release!();
  await pending;
  await flush();
  // 回答把进度卡原地替换（不另发一条）
  const answer = await lastPatch(sent.filter((s) => s.content.includes('改好了')), card.id);
  assert.ok(answer !== undefined && titleOf(answer).includes('回答'), 'the progress card became the answer');
  assert.equal(sent.filter((s) => s.to !== 'patch' && s.content.includes('改好了')).length, 0);
});

test('auto merge: automerge docs merges docs-only member changes into the owner branch, code changes get a review card; only the owner can set it', { skip: SKIP }, async () => {
  const { hub, sent, msg, flush, call } = await setupHub();
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '自动', project: repo });
  let edit: (folder: string) => void = () => undefined;
  hub.agent = {
    status: () => ({}),
    ask: async (_owner, _q, opts) => {
      if (opts?.member !== undefined) edit(opts.member.workspace.folder);
      return '改好了。';
    },
  };
  await msg('ou_owner', 'bind 自动', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_dev', 'automerge all', 'oc_team');
  await flush();
  assert.ok(sent.some((s) => s.content.includes('只有主人可以设置自动合并')));
  await msg('ou_owner', 'automerge docs', 'oc_team');
  await flush();
  assert.equal(hub.memberCollab.autoMergeMode(t.id), 'docs');
  // 只改文档：直接合并进主人的分支
  edit = (f) => {
    mkdirSync(join(f, 'docs'), { recursive: true });
    writeFileSync(join(f, 'docs', 'plan.md'), '# 计划\n');
  };
  sent.length = 0;
  await msg('ou_dev', '写一份计划', 'oc_team');
  await flush();
  for (let i = 0; i < 200 && !existsSync(join(repo, 'docs', 'plan.md')); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(existsSync(join(repo, 'docs', 'plan.md')), 'merged into the owner working tree');
  await flush();
  assert.ok(sent.some((s) => titleOf(s).includes('已自动合并')), sent.map(titleOf).join(' | '));
  // 改到代码：不合并，发审阅卡
  edit = (f) => writeFileSync(join(f, 'eval.py'), 'seed = 2\n');
  sent.length = 0;
  await msg('ou_dev', '改一下 seed', 'oc_team');
  await flush();
  for (let i = 0; i < 200 && !sent.some((s) => titleOf(s).includes('审阅：Alice')); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(sent.some((s) => titleOf(s).includes('审阅：Alice')), 'code change → review card');
  assert.equal(existsSync(join(repo, 'eval.py')) && readFileSync(join(repo, 'eval.py'), 'utf8').includes('seed = 2'), false, 'code not merged');
});

test('member progress text: mentions dropped, cut with an ellipsis, commands without the cd <worktree> prefix', async () => {
  const { memberStepText, excerpt } = await import('../src/kernel/hub/service.ts');
  const f = '/home/u/Projects/ao-collab-member-m-3f388fca05';
  assert.equal(memberStepText({ kind: 'tool', tool: 'bash', summary: `cd ${f} && git status --short`, status: 'started' }, f), '运行命令：git status --short');
  assert.equal(memberStepText({ kind: 'tool', tool: 'bash', summary: `ls ${f}/design/web-v1`, status: 'started' }, f), '运行命令：ls design/web-v1');
  assert.equal(excerpt('这是我在电商运营场景的一个详细设想。请你补充完善，然后绘制相应流程图，替换场景四。首先运营在群里提出一个上新想法', 20), '这是我在电商运营场景的一个详细设想。请…');
  assert.equal(excerpt('短句', 20), '短句');
});

test('auto merge pi: a finished member request wakes the owner pi to review (merge or give feedback); the group is told', { skip: SKIP }, async () => {
  const { hub, sent, msg, flush, call } = await setupHub();
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '派审', project: repo });
  hub.agent = {
    status: () => ({}),
    ask: async (_owner, _q, opts) => {
      if (opts?.member !== undefined) writeFileSync(join(opts.member.workspace.folder, 'eval.py'), 'seed = 3\n');
      return '改好了。';
    },
  };
  await msg('ou_owner', 'bind 派审', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_owner', 'automerge pi', 'oc_team');
  await flush();
  assert.equal(hub.memberCollab.autoMergeMode(t.id), 'pi');
  sent.length = 0;
  await msg('ou_dev', '改一下 seed', 'oc_team');
  await flush();
  let ev: AoEvent | undefined;
  for (let i = 0; i < 200 && ev === undefined; i++) {
    ev = hub.store.eventsForOwner(t.id, 0, 200).find((e) => e.type === 'kernel.user.message' && e.payload['from'] === '自动审阅');
    if (ev === undefined) await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(ev !== undefined, 'the owner pi gets a review request');
  assert.equal(wantsWake(ev), true);
  assert.equal(ev.payload['via'], 'feishu', 'its answer goes back to the group');
  assert.match(String(ev.payload["text"]), /eval\.py[\s\S]*git merge --no-ff member\/alice/);
  await flush();
  assert.ok(sent.some((s) => titleOf(s).includes('已交给 pi 审阅')));
  assert.equal(existsSync(join(repo, 'eval.py')) && readFileSync(join(repo, 'eval.py'), 'utf8').includes('seed = 3'), false, 'hub itself does not merge in pi mode');
});

test('auto review by pi: pi is asked to merge and fix problems itself on the main line; its reply never sends work back to the member', { skip: SKIP }, async () => {
  const { hub, msg, flush, call } = await setupHub();
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '直修', project: repo });
  const asked: string[] = [];
  hub.agent = {
    status: () => ({}),
    ask: async (_owner, q, opts) => {
      if (opts?.member !== undefined) {
        asked.push(q);
        writeFileSync(join(opts.member.workspace.folder, 'eval.py'), 'seed = 7\n');
      }
      return '改好了。';
    },
  };
  await msg('ou_owner', 'bind 直修', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_owner', 'automerge pi', 'oc_team');
  await msg('ou_dev', '改一下 seed', 'oc_team');
  await flush();
  let ev: AoEvent | undefined;
  for (let i = 0; i < 200 && ev === undefined; i++) {
    ev = hub.store.eventsForOwner(t.id, 0, 500).find((e) => e.type === 'kernel.user.message' && e.payload['from'] === '自动审阅');
    if (ev === undefined) await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(ev !== undefined);
  const text = String(ev.payload['text']);
  assert.match(text, /git merge --no-ff member\/alice/);
  assert.match(text, /不要打回给 Alice，直接在 .+ 上修好/);
  assert.equal(hub.memberCollab.autoReviewState(hub.memberWorkspaces.list(t.id)[0]!.id, t.id)?.waitingPi, true, 'the board shows it is with pi');
  // pi 的回复里即使写了“修改意见：”，也不再交给成员
  await call('session.reply', { text: '已合并并修正。\n\n修改意见：\nseed 要用 42。' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(asked.length, 1, 'nothing is sent back to the member agent');
  assert.equal(hub.memberCollab.autoReviewState(hub.memberWorkspaces.list(t.id)[0]!.id, t.id), undefined, 'done');
});

test('per-member grants from the group: net / data / automerge @x / perms @x; only the owner; the sandbox gets them', { skip: SKIP }, async () => {
  const { hub, sent, msg, flush, call } = await setupHub();
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '授权', project: repo });
  hub.agent = { status: () => ({}), ask: async () => '好的。' };
  await msg('ou_owner', 'bind 授权', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_dev', '看一下 README', 'oc_team'); // 建出工作树
  await flush();
  const mw = hub.memberWorkspaces.find(t.id, 'ou_dev')!;
  assert.ok(mw !== undefined);
  const alice = { mentions: [{ openId: 'ou_dev', name: 'Alice' }] };
  // 成员自己不能给自己开
  sent.length = 0;
  await msg('ou_dev', 'net @Alice all', 'oc_team', alice);
  await flush();
  assert.equal(hub.memberSandboxGrants(mw).allowHosts, undefined);
  // 主人：网络（带有效期）、数据目录
  const data = mkdtempSync(join(tmpdir(), 'ao-data-'));
  await msg('ou_owner', 'net @Alice github.com huggingface.co 3d', 'oc_team', alice);
  await msg('ou_owner', `data @Alice ${data}`, 'oc_team', alice);
  await msg('ou_owner', 'automerge @Alice all', 'oc_team', alice);
  await flush();
  const g = hub.memberSandboxGrants(mw);
  assert.deepEqual(g.allowHosts, ['github.com', '*.github.com', 'huggingface.co', '*.huggingface.co']);
  assert.deepEqual(g.readOnlyPaths, [data]);
  assert.equal(hub.memberCollab.autoMergeMode(t.id, 'ou_dev'), 'all');
  assert.equal(hub.memberCollab.autoMergeMode(t.id), 'off', 'the task setting is unchanged');
  assert.ok(sent.some((s) => s.content.includes('已授权网络') && s.content.includes('github.com')));
  // 成员 agent 的上下文里写明了他能多做什么
  assert.match(hub.memberControls.contextFor(t.id, 'ou_dev'), /\[单独授权\][\s\S]*github\.com[\s\S]*只读数据目录/);
  // 权限 @某人：一览
  sent.length = 0;
  await msg('ou_owner', 'perms @Alice', 'oc_team', alice);
  await flush();
  const overview = sent.find((s) => s.content.includes('成员的单独设置'))!;
  assert.match(overview.content, /网络：github\.com、huggingface\.co（到 [\s\S]*数据：[\s\S]*自动合并：没有冲突就自动合并/);
  // 关
  await msg('ou_owner', 'net @Alice off', 'oc_team', alice);
  await msg('ou_owner', 'data @Alice off', 'oc_team', alice);
  await msg('ou_owner', 'automerge @Alice default', 'oc_team', alice);
  await flush();
  assert.deepEqual(hub.memberSandboxGrants(mw), {});
  assert.equal(hub.memberCollab.autoMergeMode(t.id, 'ou_dev'), 'off');
});
