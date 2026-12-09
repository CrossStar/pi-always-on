import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FeishuChannel, subagentCard } from '../src/kernel/channels/feishu/channel.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

test('subagent card: running first, durations, tool uses, tokens, failure reason', () => {
  const now = 1_000_000;
  const c = subagentCard('t_x', [
    { id: 'a', state: 'running', description: '实现收发图片', type: 'Implement', startedAt: now - 125_000, steps: 8, activity: '修改 src/kernel/channels/feishu/channel.ts' },
    { id: 'b', state: 'failed', description: '跑全量测试', startedAt: now - 60_000, endedAt: now, durationMs: 42_000, toolUses: 7, tokens: 1_234_567, error: '429 负载过高\nstack…' },
  ], now);
  assert.equal(c.title, '子 agent：1 个运行中');
  assert.equal(c.taskKey, 't_x');
  assert.match(c.body, /⏳ \*\*实现收发图片\*\*\nImplement · 已运行 2 分钟 · 第 8 步\n最近：修改 src\/kernel\/channels\/feishu\/channel\.ts/);
  assert.match(c.body, /❌ \*\*跑全量测试\*\*\n用时 42 秒 · 7 次工具调用 · 1\.2M token\n原因：429 负载过高\n\n更新于 \d\d:\d\d:\d\d$/);
  // 运行中超过 5 分钟没有动静：标出来
  const q = subagentCard('t_x', [{ id: 'q', state: 'running', description: '卡住的', startedAt: now - 900_000, lastActivityAt: now - 420_000 }], now);
  assert.match(q.body, /已运行 15 分钟 · ⚠ 7 分钟没有动静/);
  assert.equal(subagentCard('t_x', [{ id: 'c', state: 'completed', description: 'x', startedAt: 0, endedAt: 1 }], 2).title, '子 agent：全部完成');
});

test('feishu subagent board: one card per task, updated in place; off disables it', async () => {
  const calls: string[] = [];
  const api = {
    sendMessage: async (_t: string, to: string) => (calls.push(`send:${to}`), `om_${calls.length}`),
    replyMessage: async () => (calls.push('reply'), `om_r${calls.length}`),
    patchMessage: async (id: string) => void calls.push(`patch:${id}`),
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: api as never, log: () => undefined });
  const t0 = Date.now();
  await ch.subagents('t_x', [{ id: 'a', state: 'running', description: '甲', startedAt: t0 }]);
  await ch.subagents('t_x', [{ id: 'a', state: 'completed', description: '甲', startedAt: t0, endedAt: t0 + 1 }]);
  assert.deepEqual(calls, ['send:ou_me', 'patch:om_1']);
  const off = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off', subagents: 'off' }, { api: api as never, log: () => undefined });
  calls.length = 0;
  await off.subagents('t_x', [{ id: 'a', state: 'running', description: '甲', startedAt: t0 }]);
  assert.deepEqual(calls, []);
});

test('hub session.subagent: only for a session on a task; feeds the channel board', async () => {
  const boards: { task: string; items: { id: string; state: string }[] }[] = [];
  const channel = { name: 'feishu', remote: true, send: async () => undefined, subagents: async (task: string, items: { id: string; state: string }[]) => void boards.push({ task, items: [...items] }) };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-sub-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel as never], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  try {
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
    assert.deepEqual(await h.get('session.subagent')!({ id: 'a', state: 'running' }, { peer }), { ok: false }, 'no task, no board');
    const t = (await h.get('tasks.create')!({ title: '子', project: '/tmp' }, { peer })) as { id: string };
    await h.get('session.subagent')!({ id: 'a', state: 'running', description: '甲' }, { peer });
    await h.get('session.subagent')!({ id: 'a', state: 'failed', error: 'boom\nmore' }, { peer });
    await new Promise((r) => setTimeout(r, 10));
    const last = boards.at(-1)!;
    assert.equal(last.task, t.id);
    assert.deepEqual(last.items.map((x) => [x.id, x.state, (x as { description?: string }).description, (x as { error?: string }).error]), [['a', 'failed', '甲', 'boom']]);
  } finally {
    await hub.close();
  }
});

test('hub subagent board streams: every progress report (step, activity, tokens) is pushed at once; 30 s repaints only fill quiet gaps; a finished one is not revived', async () => {
  const boards: { at: number; items: { id: string; state: string; tokens?: number; steps?: number; activity?: string }[] }[] = [];
  const channel = { name: 'feishu', remote: true, send: async () => undefined, subagents: async (_task: string, items: { id: string; state: string }[]) => void boards.push({ at: Date.now(), items: items.map((x) => ({ ...x })) }) };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-roll-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel as never], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  try {
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
    await h.get('tasks.create')!({ title: '流式', project: '/tmp' }, { peer });
    await h.get('session.subagent')!({ id: 'a', state: 'running', description: '甲' }, { peer });
    assert.equal(boards.length, 1);
    await h.get('session.subagent')!({ id: 'a', state: 'running', steps: 3, activity: '修改 README.md', tokens: 5_000, toolUses: 3 }, { peer });
    assert.equal(boards.length, 2, 'progress is pushed at once');
    assert.deepEqual([boards[1]!.items[0]!.steps, boards[1]!.items[0]!.activity, boards[1]!.items[0]!.tokens], [3, '修改 README.md', 5_000]);
    await hub.tick(Date.now() + 10_000);
    assert.equal(boards.length, 2, 'no extra repaint right after a push');
    await hub.tick(Date.now() + 31_000);
    assert.equal(boards.length, 3, 'quiet for 30 s → repaint so the elapsed time moves');
    await h.get('session.subagent')!({ id: 'a', state: 'completed', tokens: 6_000 }, { peer });
    assert.equal(boards.at(-1)!.items[0]!.state, 'completed');
    assert.equal(boards.at(-1)!.items[0]!.activity, undefined, 'no "latest action" once finished');
    const n = boards.length;
    await h.get('session.subagent')!({ id: 'a', state: 'running', tokens: 7_000 }, { peer });
    await hub.tick(Date.now() + 120_000);
    assert.equal(boards.length, n, 'a late progress report does not revive it');
  } finally {
    await hub.close();
  }
});
