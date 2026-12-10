// 飞书上切换模型 / 思考级别、重新加载 pi 只属于任务主人：群成员（包括“完全”权限）发这些命令会被拒绝，
// 不会产生 kernel.session.model / kernel.session.reload，也不转给 pi。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentShells, agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

test('feishu: model / effort / reload are owner-only (members, even with full rights, are refused)', async () => {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const out: string[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (out.push(content), `om_${out.length}`),
    replyMessage: async (_m: string, _t: string, content: string) => (out.push(content), `om_${out.length}`),
    patchMessage: async (_id: string, content: string) => void out.push(content),
    urgentApp: async () => undefined,
    uploadFile: async () => 'file_key',
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_owner', topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const shells = new AgentShells({ sandboxProbe: () => ({ ok: false, reason: 'fake: no bwrap' }) });
  cleanups.push(() => shells.close());
  const execHandlers = agentToolHandlers(shells);
  execHandlers.set('events.subscribe', () => ({ ok: true }));
  const hub = new HubService({
    dbPath: join(mkdtempSync(join(tmpdir(), 'ao-owner-only-')), 'hub.db'),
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
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
  const call = async <T = Rec>(m: string, p?: unknown): Promise<T> => (await h.get(m)!(p, { peer })) as T;
  const msg = async (sender: string, text: string, extra: Rec = {}): Promise<void> =>
    handlers!.onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: 'oc_team', chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, ...extra });
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
  };

  const t = await call<{ id: string }>('tasks.create', { title: '消融实验', project: mkdtempSync(join(tmpdir(), 'ao-owner-only-proj-')) });
  await msg('ou_owner', 'bind 消融实验');
  await msg('ou_owner', 'grant full', { mentions: [{ openId: 'ou_full', name: 'Alice' }] });
  await msg('ou_owner', 'grant dev', { mentions: [{ openId: 'ou_dev', name: 'Bob' }] });
  await flush();
  const of = (type: string): number => hub.store.eventsForOwner(t.id, 0, 500).filter((e) => e.type === type).length;
  const userMsgs = (): number => hub.store.eventsForOwner(t.id, 0, 500).filter((e) => e.type === 'kernel.user.message').length;

  const before = userMsgs();
  const refused = out.length;
  for (const who of ['ou_full', 'ou_dev']) {
    for (const text of ['model', 'model opus', 'MODEL opus effort high', 'effort high', 'Effort low', 'reload', 'reload all']) await msg(who, text);
  }
  await flush();
  assert.equal(of('kernel.session.model'), 0, 'members cannot switch the model');
  assert.equal(of('kernel.session.reload'), 0, 'members cannot reload pi');
  assert.equal(userMsgs(), before, 'the commands are not passed on to pi either');
  assert.ok(out.slice(refused).filter((c) => c.includes('只有主人可以用')).length >= 14, out.slice(refused).join('\n'));

  // 普通的话（以 model 开头）照常转给 pi
  await msg('ou_full', 'model 为什么 不收敛 呢');
  await flush();
  assert.equal(userMsgs(), before + 1);

  // 主人照常可以用
  await msg('ou_owner', 'model opus');
  await msg('ou_owner', 'effort high');
  await flush();
  assert.equal(of('kernel.session.model'), 2);
});
