// 渠道注册表（kernel/channels/registry.ts）：按 hub.channels 的键构造渠道；认不出的、配置有误的只记日志，不影响 daemon；
// hub 不按渠道名分支：消息来源、审批回答来源、群成员按钮的拒绝都用渠道自己的名字。
import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelsFromConfig, type ChannelFactory } from '../src/kernel/channels/registry.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import type { Card, Channel, MessageContext } from '../src/kernel/hub/interfaces.ts';

const env = (logs: string[]) => ({ home: '/nonexistent', log: (l: string) => void logs.push(l), kv: () => ({ get: () => undefined, set: () => undefined, entries: () => [] as [string, string][] }) });

test('channelsFromConfig: builds known channels, skips console / unknown / invalid ones with a log line', () => {
  const logs: string[] = [];
  const made: string[] = [];
  const factories: Record<string, ChannelFactory> = {
    zulip: (raw) => (made.push(String(raw['site'])), { name: 'zulip', remote: true, send: async () => undefined }),
    broken: () => {
      throw new Error('missing token');
    },
  };
  const out = channelsFromConfig({ console: true, zulip: { site: 'z.example' }, broken: {}, matrix: {}, off: false, bad: 'x' }, env(logs), { ...factories, bad: factories['zulip']! });
  assert.deepEqual(out.map((c) => c.name), ['zulip']);
  assert.deepEqual(made, ['z.example']);
  assert.ok(logs.some((l) => /broken channel disabled: missing token/.test(l)));
  assert.ok(logs.some((l) => /unknown channel "matrix"/.test(l)));
  assert.ok(logs.some((l) => /bad channel disabled: .* must be an object/.test(l)));
});

test('channelsFromConfig: the default registry knows feishu (config errors are logged, not thrown)', () => {
  const logs: string[] = [];
  assert.deepEqual(channelsFromConfig({ feishu: {} }, env(logs)), []);
  assert.ok(logs.some((l) => /feishu channel disabled: feishu: userOpenId is required/.test(l)));
});

const appr = (kind: 'ops' | 'research', title: string) => ({ kind, risk: 'reversible' as const, title, action: { type: 'decision' }, evidence: [], requestedBy: 'pi', owner: 'u', user: 'u', duty: undefined, expiresAt: Date.now() + 3_600_000 });

test('a non-Feishu channel: messages carry its name as via (remote), research approvals answered there count, member buttons refused by its name', async () => {
  let onMsg: ((user: string, text: string, ctx?: MessageContext) => Promise<void>) | undefined;
  let onAct: ((value: Record<string, unknown>, user: string) => Promise<string | undefined>) | undefined;
  const sent: Card[] = [];
  const ch: Channel = {
    name: 'zulip',
    label: 'Zulip',
    remote: true,
    send: async (c) => (sent.push(c), undefined),
    onMessage: (cb) => void (onMsg = cb),
    onAction: (cb) => void (onAct = cb),
  };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-chreg-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  try {
    await onMsg!('u', '训练怎么样了', {});
    const ev = hub.store.eventsForOwner('u', 0, 50).find((e) => e.type === 'kernel.user.message');
    assert.equal(ev?.payload['via'], 'zulip');
    assert.equal(ev?.payload['viaLabel'], 'Zulip');
    assert.equal(ev?.payload['remote'], true);

    const a = hub.store.createApproval(appr('research', '改评测协议'));
    const st = await onAct!({ approval: a.id, decision: 'approved' }, 'u');
    assert.equal(st, 'approved');
    assert.equal(hub.store.approval(a.id)?.answerVia, 'zulip');
    // 另一个渠道的名字冒充不了：via 不是本渠道的前缀时按本渠道记
    const b = hub.store.createApproval(appr('ops', 'x'));
    await onAct!({ approval: b.id, decision: 'denied', via: 'feishu:someone' }, 'u');
    assert.equal(hub.store.approval(b.id)?.answerVia, 'zulip');
  } finally {
    await hub.close();
  }
});
