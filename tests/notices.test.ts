// 飞书等渠道的通知内容：作业结束卡片（中文状态、字段、证据、目标对照、下一步、日志）、早报、卡片 JSON、路由。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatJobNotice, notifyWhenAway, researchReport } from '../src/packs/research/notices.ts';
import { buildCard } from '../src/kernel/channels/feishu/cards.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { EventTypes, type AoEvent } from '../src/kernel/domain/event.ts';
import type { Channel, Card, HubPack } from '../src/kernel/hub/interfaces.ts';

const ev = (payload: Record<string, unknown>, over: Partial<AoEvent> = {}): AoEvent => ({
  seq: 1,
  id: `e_${Math.random()}`,
  origin: 'moon',
  dedupeKey: 'k',
  type: EventTypes.jobTerminal,
  severity: 'error',
  subject: { job: 'j_1' },
  payload,
  owner: 't_x',
  user: 'me',
  createdAt: 0,
  ...over,
});

test('failure notice: Chinese title, fields, evidence, next step, log tail', () => {
  const n = formatJobNotice(
    ev({ name: 'seed3', category: 'formal', state: 'failed', failure: 'resource', evidence: 'CUDA out of memory', exitCode: 1, attempt: 2, durationMs: 3_720_000, handle: { slurmJobId: '53412' }, logTail: ['a', 'b'], logSource: 'stderr', runDir: '/r' }),
    { next: { mode: 'auto', via: '交代单', attempt: 2, max: 3 } },
  )!;
  assert.equal(n.title, '✗ seed3 失败 · 资源不足（OOM/时限）');
  assert.deepEqual(
    n.fields!.map((f) => `${f.label}=${f.value}`),
    ['机器=moon', '用时=1h2m', '类别=正式', '尝试=第 2 次', '退出码=1', 'Slurm=53412'],
  );
  assert.match(n.body, /\*\*证据\*\* {2}CUDA out of memory/);
  assert.match(n.body, /\*\*下一步\*\* {2}将按交代单自动原样重跑（第 3 次，上限 3 次）/);
  assert.match(n.body, /运行目录 \/r/);
  assert.deepEqual(n.details, { title: '最后 2 行日志（stderr）', text: 'a\nb' });
  // 没有处理计划时给出按类别的建议
  const code = formatJobNotice(ev({ name: 'x', state: 'failed', failure: 'code' }))!;
  assert.match(code.body, /程序报错退出/);
});

test('success notice: metrics with targets; formal success is pushed when away', () => {
  const e = ev({ name: 'seed1', category: 'formal', state: 'completed', verdict: 'consistent', metrics: { eval_acc: 0.634, kl: 0.04, a: 1 } }, { severity: 'info' });
  const n = formatJobNotice(e, { targets: [{ metric: 'eval_acc', value: 0.62, tolerance: 0.02 }] })!;
  assert.equal(n.title, '✓ seed1 完成');
  assert.match(n.body, /\*\*指标\*\* {2}eval_acc 0\.634/);
  assert.match(n.body, /eval_acc 0\.634（目标 0\.62 ± 0\.02）✓ 达到/);
  assert.equal(notifyWhenAway(e), true);
  assert.equal(notifyWhenAway(ev({ state: 'completed', category: 'smoke' })), false);
  assert.equal(formatJobNotice(ev({ state: 'killed', verdict: 'stopped', name: 'x' }))!.title, '■ x 已停止 · 手动停止');
});

test('daily report groups by task, lists running jobs and pending decisions', async () => {
  const events = [
    ev({ name: 'seed1', state: 'completed', durationMs: 7_200_000, metrics: { acc: 0.8 } }, { owner: 't_a' }),
    ev({ name: 'seed3', state: 'failed', failure: 'infra', attempt: 2 }, { owner: 't_a' }),
    ev({ msg: 'kl spike', rule: 'spike' }, { type: EventTypes.jobAlert, owner: 't_a' }),
  ];
  const r = await researchReport(
    { kind: 'daily', since: 0, now: new Date(2026, 11, 7, 8, 30).getTime(), events, pendingApprovals: [{ id: 'a1', title: '重跑 seed3', owner: 't_a', kind: 'ops' }], execs: ['moon', 'down'], label: (o) => (o === 't_a' ? 'GRPO 消融' : o) },
    {
      call: async <T,>(exec: string): Promise<T> => {
        if (exec === 'down') throw new Error('offline');
        return [{ name: 'seed2', exec: 'moon', owner: 't_a', startedAt: new Date(2026, 11, 7, 6, 30).getTime(), createdAt: 0 }] as T;
      },
    },
  );
  assert.equal(r.title, '早报 · 12月7日');
  assert.deepEqual(r.fields!.map((f) => `${f.label}=${f.value}`), ['完成=1', '失败=1', '运行中=1', '待审批=1']);
  assert.match(r.body, /\*\*需要你决定\*\*\n· \[GRPO 消融\] 重跑 seed3/);
  assert.match(r.body, /\[GRPO 消融\]\n {2}✗ 失败 seed3 · 节点或集群故障 · 第 2 次\n {2}✓ 完成 seed1 · 2h · acc 0\.8/);
  assert.match(r.body, /\*\*正在运行\*\*\n· \[GRPO 消融\] seed2 · 已运行 2h · moon/);
  assert.match(r.body, /未能连上：down/);
  assert.match(r.body, /\*\*监控告警\*\* 1 条/);
});

test('feishu card: fields become column rows, details a collapsed panel', () => {
  const card: Card = { severity: 'error', title: 't', body: 'b', fields: [{ label: '机器', value: 'moon' }, { label: '用时', value: '1h' }, { label: '类别', value: '正式' }, { label: '退出码', value: '1' }], details: { title: '最后 2 行日志（stderr）', text: 'x\n```y' } };
  const json = buildCard(card) as unknown as { body: { elements: Record<string, unknown>[] } };
  const els = json.body.elements;
  assert.equal(els[0]!['tag'], 'column_set');
  assert.equal((els[0]!['columns'] as unknown[]).length, 3);
  assert.equal((els[1]!['columns'] as unknown[]).length, 1);
  assert.equal(els[2]!['tag'], 'markdown');
  const panel = els[3]!;
  assert.equal(panel['tag'], 'collapsible_panel');
  assert.equal(panel['expanded'], false);
  const code = String((panel['elements'] as { content: string }[])[0]!.content);
  assert.ok(code.startsWith('```\n') && code.endsWith('\n```'));
  assert.ok(!code.slice(4, -4).includes('```'), 'inner fences neutralised');
});

test('hub: pack-formatted notices carry fields/details through the outbox; formal success reaches channels when away', async () => {
  const sent: Card[] = [];
  const channel: Channel = { name: 'cap', send: async (c) => (sent.push(c), undefined) };
  const pack: HubPack = {
    name: 'research',
    formatNotice: (e) => (e.type === EventTypes.jobTerminal ? { title: `T ${String(e.payload['name'])}`, body: 'B', fields: [{ label: '机器', value: e.origin }], details: { title: 'log', text: 'tail' } } : undefined),
    notifyWhenAway: (e) => e.payload['category'] === 'formal' && e.payload['state'] === 'completed',
  };
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-notice-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [channel], packs: [pack], reports: { daily: null, weekly: null } });
  try {
    hub.emit({ type: EventTypes.jobTerminal, severity: 'info', dedupeKey: 'd1', subject: { job: 'j1' }, payload: { name: 'seed1', state: 'completed', category: 'formal' }, owner: 'sess', user: 'u' });
    hub.emit({ type: EventTypes.jobTerminal, severity: 'info', dedupeKey: 'd2', subject: { job: 'j2' }, payload: { name: 'smoke', state: 'completed', category: 'smoke' }, owner: 'sess', user: 'u' });
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
    assert.equal(sent.length, 1, 'only the formal success is pushed');
    assert.match(sent[0]!.title, /T seed1/);
    assert.equal(sent[0]!.fields?.[0]?.label, '机器');
    assert.deepEqual(sent[0]!.details, { title: 'log', text: 'tail' });
  } finally {
    await hub.close();
  }
});
