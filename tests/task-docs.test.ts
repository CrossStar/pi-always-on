import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeishuApiError, type ChatTab, type FeishuApi, type FeishuHandlers, type ReceiveIdType } from '../src/kernel/channels/feishu/api.ts';
import { FeishuChannel, type FeishuConfig } from '../src/kernel/channels/feishu/channel.ts';
import { notesMarkdown, statusMarkdown } from '../src/kernel/hub/task-docs.ts';

class DocApi implements Partial<FeishuApi> {
  docs = new Map<string, string>();
  grants: string[] = [];
  tabs = new Map<string, ChatTab[]>();
  ops: string[] = [];
  failWrite = false;
  tabError: Error | undefined;
  #n = 0;
  async sendMessage(_t: ReceiveIdType, _to: string): Promise<string> {
    return `om_${++this.#n}`;
  }
  async replyMessage(): Promise<string> {
    return `om_${++this.#n}`;
  }
  async patchMessage(): Promise<void> {}
  async urgentApp(): Promise<void> {}
  async startWs(_h: FeishuHandlers): Promise<void> {}
  async close(): Promise<void> {}
  async createChat(): Promise<string> {
    return `oc_auto${++this.#n}`;
  }
  async createDoc(title: string, md: string) {
    const id = `doc${++this.#n}`;
    this.docs.set(id, md);
    this.ops.push(`create ${title}`);
    return { documentId: id, url: `https://x.feishu.cn/docx/${id}` };
  }
  async rewriteDoc(id: string, md: string) {
    if (this.failWrite || !this.docs.has(id)) throw new Error('gone');
    this.docs.set(id, md);
    this.ops.push(`rewrite ${id}`);
  }
  async appendDoc(id: string, md: string) {
    if (this.failWrite || !this.docs.has(id)) throw new Error('gone');
    this.docs.set(id, `${this.docs.get(id)}\n${md}`);
    this.ops.push(`append ${id}`);
  }
  async grantDoc(id: string, type: string, member: string, perm: string) {
    this.grants.push(`${id}:${type}:${member}:${perm}`);
  }
  async listChatTabs(chat: string) {
    return this.tabs.get(chat) ?? [{ id: 'm', name: '', type: 'message' }];
  }
  async addDocTab(chat: string, name: string, url: string) {
    if (this.tabError !== undefined) throw this.tabError;
    const id = `tab${++this.#n}`;
    this.tabs.set(chat, [...(await this.listChatTabs(chat)), { id, name, type: 'doc', url }]);
    this.ops.push(`tab ${chat} ${name}`);
    return id;
  }
}

function channel(config: Partial<FeishuConfig> = {}) {
  const api = new DocApi();
  const kv = new Map<string, string>();
  const store = { get: (k: string) => kv.get(k), set: (k: string, v: string | undefined) => (v === undefined ? kv.delete(k) : kv.set(k, v), undefined), entries: () => [] as [string, string][] };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'chat', groupChatId: 'oc_g', ...config }, { api: api as unknown as FeishuApi, log: () => undefined, store });
  return { api, ch, kv };
}

test('task doc tabs: first status write creates the doc, shares it with the group and adds a "任务状态" tab; later writes rewrite in place; notes append', async () => {
  const { api, ch } = channel();
  await ch.taskCreated('t1', '训练 A', '');
  const chat = ch.boundChat('t1')!;
  assert.equal(await ch.taskDoc('t1', 'status', '训练 A', '# s1'), true);
  assert.deepEqual(api.ops, ['create 训练 A · 任务状态', `tab ${chat} 任务状态`]);
  assert.ok(api.grants.some((g) => g.includes(`openchat:${chat}:view`)), 'group can read the doc');
  assert.ok(api.grants.some((g) => g.includes('openid:ou_me:full_access')));
  await ch.taskDoc('t1', 'status', '训练 A', '# s2');
  assert.equal(api.ops.at(-1), `rewrite ${[...api.docs.keys()][0]}`);
  assert.equal([...api.docs.values()][0], '# s2');
  await ch.taskDoc('t1', 'notes', '训练 A', '## n1');
  await ch.taskDoc('t1', 'notes', '训练 A', '## n2');
  const notes = [...api.docs.entries()].find(([, v]) => v.includes('n1'))!;
  assert.match(notes[1], /结论[\s\S]*n1[\s\S]*n2/);
  assert.equal(api.ops.filter((o) => o.startsWith('tab')).length, 2, 'one tab per kind');
});

test('task doc tabs: only in auto-created chats by default (tabs: "all" includes bound groups, "off" none); never in the topic group; a deleted tab is re-added; an unwritable doc is replaced', async () => {
  const { api, ch } = channel();
  ch.bindChat('t2', 'oc_manual');
  assert.equal(await ch.taskDoc('t2', 'status', 'B', '# x'), false, 'manually bound group: not by default');
  assert.equal(await ch.taskDoc('t9', 'status', 'C', '# x'), false, 'no group');
  const all = channel({ tabs: 'all' });
  all.ch.bindChat('t2', 'oc_manual');
  assert.equal(await all.ch.taskDoc('t2', 'status', 'B', '# x'), true);
  const off = channel({ tabs: 'off' });
  await off.ch.taskCreated('t3', 'D', '');
  assert.equal(await off.ch.taskDoc('t3', 'status', 'D', '# x'), false);
  // 标签被删：重新挂
  await ch.taskCreated('t4', 'E', '');
  const chat = ch.boundChat('t4')!;
  await ch.taskDoc('t4', 'status', 'E', '# 1');
  api.tabs.set(chat, [{ id: 'm', name: '', type: 'message' }]);
  await ch.taskDoc('t4', 'status', 'E', '# 2');
  assert.equal(api.ops.filter((o) => o === `tab ${chat} 任务状态`).length, 2);
  // 文档写不进去（被删）：建一篇新的
  api.failWrite = true;
  const before = api.ops.filter((o) => o.startsWith('create')).length;
  api.failWrite = false;
  api.docs.clear();
  await ch.taskDoc('t4', 'status', 'E', '# 3');
  assert.equal(api.ops.filter((o) => o.startsWith('create')).length, before + 1);
  // 不支持标签页的群（232050）：记下，不再试
  const tg = channel();
  await tg.ch.taskCreated('t5', 'F', '');
  tg.api.tabError = new FeishuApiError(232050, 'chat mode not supported');
  await tg.ch.taskDoc('t5', 'status', 'F', '# 1');
  assert.equal(await tg.ch.taskDoc('t5', 'status', 'F', '# 2'), false);
});

test('status markdown: running jobs, approvals, recent ends with reasons, members, recent conclusions; stable for the same input', () => {
  const now = new Date(2026, 0, 2, 12, 0).getTime();
  const input = {
    title: '训练 A',
    exec: 'moon',
    driver: 'pi@desk',
    driverOnline: true,
    jobs: [
      { name: 'seed1 | lr', state: 'running', exec: 'moon', startedAt: now - 90 * 60_000, createdAt: now - 95 * 60_000 },
      { name: 'seed2', state: 'failed', exec: 'moon', createdAt: now - 5 * 3_600_000, endedAt: now - 3_600_000, failure: 'OOM' },
    ],
    approvals: [{ title: '停止 seed1', createdAt: now - 10 * 60_000 }],
    members: [{ name: '王', branch: 'member/wang' }],
    decisions: [{ at: now - 60_000, by: '主人', text: '群里讨论的结论\n学习率改 3e-4' }],
    now,
  };
  const md = statusMarkdown(input);
  assert.doesNotMatch(md, /# 训练 A/, 'the doc title already names it');
  assert.doesNotMatch(md, /\/p\b/, 'no local paths');
  assert.match(md, /^机器 moon · pi 在线（pi@desk）/);
  assert.match(md, /\| seed1 \\\| lr \| moon \| 1 小时 30 分 \|/);
  assert.match(md, /## 待审批（1）\n\n- 停止 seed1（10 分钟前）/);
  assert.match(md, /✗ 失败 \| seed2 \| .* \| OOM \|/);
  assert.match(md, /王：分支 `member\/wang`/);
  assert.match(md, /学习率改 3e-4/);
  assert.equal(statusMarkdown(input), md);
  assert.match(notesMarkdown(now, '主人', 5, '结论 A'), /^## 2026-01-02 12:00 · 主人 让我记下（5 条讨论）\n\n结论 A/);
});
