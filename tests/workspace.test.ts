// W2：工作区的引擎部分——常设授权（与审批、infra 重跑、docs 重做的衔接）、审批超时策略、
// 值守项（tasks.watch）、任务对话（agent.history / agent.post）、离开摘要（tasks.away）。
// hub 用进程内的假 exec（只实现用到的方法），事件经 hub.ingest 注入；handler 用假连接直接调用。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { Channel } from '../src/kernel/hub/interfaces.ts';
import type { Handler, RpcPeer } from '../src/kernel/rpc/peer.ts';
import { EventTypes, type AoEvent } from '../src/kernel/domain/event.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { DocsHubPack } from '../src/packs/docs/hub-pack.ts';
import { REMOTE_DEVICE_METHODS } from '../src/kernel/relay/hub-relay.ts';

type Rec = Record<string, unknown>;

interface FakePeer {
  peer: RpcPeer;
  notes: { method: string; params: Rec }[];
}

function fakePeer(state: Record<string, string> = {}): FakePeer {
  const notes: { method: string; params: Rec }[] = [];
  const peer = {
    state: new Map<string, unknown>(Object.entries(state)),
    notify: (method: string, params?: unknown) => notes.push({ method, params: (params ?? {}) as Rec }),
    once: () => peer,
    on: () => peer,
    isClosed: false,
  } as unknown as RpcPeer;
  return { peer, notes };
}

async function setup(opts: { docs?: boolean; autoApprove?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ao-w2-'));
  const jobs = new Map<string, Rec>();
  const progress = new Map<string, Rec>();
  const docsItems = new Map<string, Rec>();
  const calls: { method: string; params: Rec }[] = [];
  let n = 0;
  const h = (fn: (p: Rec) => unknown): Handler => (p) => fn((p ?? {}) as Rec);
  const exec = new Map<string, Handler>([
    ['events.subscribe', h(() => ({}))],
    [
      'exec.submit',
      h((p) => {
        calls.push({ method: 'exec.submit', params: p });
        const id = `j_${++n}`;
        jobs.set(id, { kind: 'run', category: 'analysis', ...p, id, state: 'running', attempt: p['attempt'] ?? 1, createdAt: Date.now(), startedAt: Date.now() });
        return { id };
      }),
    ],
    ['exec.job', h((p) => ({ job: jobs.get(String(p['id'])), ...(progress.has(String(p['id'])) ? { metrics: { progress: progress.get(String(p['id'])), updatedAt: Date.now() } } : {}) }))],
    ['exec.jobs', h(() => [...jobs.values()].filter((j) => ['admitting', 'running', 'exiting'].includes(String(j['state']))))],
    ['exec.capabilities', h(() => ({}))],
    [
      'exec.stop',
      h((p) => {
        calls.push({ method: 'exec.stop', params: p });
        return { ok: true };
      }),
    ],
    ['exec.docs.batch.items', h((p) => docsItems.get(String(p['batchId'])))],
    [
      'exec.docs.batch.reset',
      h((p) => {
        calls.push({ method: 'exec.docs.batch.reset', params: p });
        return { removed: [1] };
      }),
    ],
    ['exec.docs.batch.command', h(() => ({ command: ['ao-batch', 'run'] }))],
  ]);
  const sent: { title: string; body: string }[] = [];
  const channel: Channel = {
    name: 'test',
    send: async (card) => {
      sent.push({ title: card.title, body: card.body });
      return undefined;
    },
  };
  const research = new ResearchHubPack();
  const packs = opts.docs === true ? [research, new DocsHubPack({ home: dir, env: {}, saveSecret: () => undefined })] : [research];
  const hub = new HubService({
    // 这些测试检查系统通知的内容；会话在场时默认不推送，这里打开“在场时也推送”
    notify: { whenPresent: true },
    dbPath: join(dir, 'hub.db'),
    execs: { fake: inProcessOpener(exec, 'fake') },
    defaultExec: 'fake',
    packs,
    channels: [channel],
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
    ...(opts.autoApprove === undefined ? {} : { autoApprove: () => opts.autoApprove }),
  });
  await hub.start();
  const handlers = hub.handlers();
  const call = async <T = Rec>(fp: FakePeer, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
  // pi 会话（本人），绑定一个任务
  const pi = fakePeer();
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'u', presence: 'present', cwd: dir });
  const task = (await call<{ id: string }>(pi, 'tasks.create', { title: '工作区', project: dir })).id;
  let seq = 0;
  const terminal = (job: string, payload: Rec, subject: Rec = {}): AoEvent => ({
    seq: ++seq,
    id: `e_${job}_${seq}`,
    origin: 'fake',
    dedupeKey: `job:${job}:terminal`,
    type: EventTypes.jobTerminal,
    severity: payload['state'] === 'completed' ? 'info' : 'error',
    subject: { job, ...subject },
    payload: { name: 'train', ...payload },
    owner: task,
    user: 'u',
    createdAt: Date.now(),
  });
  const outbox = (): string[] => [...hub.store.outbox('pending'), ...hub.store.outbox('sent'), ...hub.store.outbox('held')].map((o) => `${o.title}\n${o.body}`);
  const events = (type: string): AoEvent[] => hub.store.eventsSinceTime(0).filter((e) => e.type === type);
  return { dir, hub, call, pi, task, jobs, progress, docsItems, calls, terminal, outbox, events, sent, research };
}

/** exec 侧一个已结束（失败）的作业记录。 */
function seed(jobs: Map<string, Rec>, id: string, task: string, extra: Rec = {}): void {
  jobs.set(id, { id, name: 'train', kind: 'run', category: 'formal', spec: { command: ['python', 'train.py'], cwd: '/proj', launcher: 'sbatch' }, attempt: 1, owner: task, user: 'u', state: 'failed', createdAt: Date.now(), ...extra });
}

test('grants: a retry.infra grant auto-approves N infra retries, records kernel.grant.used, then stops at maxUses and notifies once', async () => {
  const s = await setup();
  try {
    const duty = await s.call<{ id: string }>(s.pi, 'duties.create', { title: '训练', fields: { retryInfra: 'ask', maxRetriesPerCell: 5 } });
    const g = await s.call<{ id: string; createdBy: string; status: string; remaining: number }>(s.pi, 'grants.create', { action: 'retry.infra', maxUses: 2, condition: { failure: 'infra' } });
    assert.equal(g.createdBy, 'pi');
    assert.equal(g.remaining, 2);
    seed(s.jobs, 'j_a', s.task, { brief: duty.id });

    // 第 1 次 infra 失败：依据授权自动重跑，不发审批
    await s.hub.ingest('fake', [s.terminal('j_a', { state: 'failed', failure: 'infra', attempt: 1, evidence: 'node lost' }, { brief: duty.id })]);
    assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 1);
    assert.equal(s.hub.store.approvals('pending').length, 0);
    let used = s.events(EventTypes.grantUsed);
    assert.equal(used.length, 1);
    assert.equal(used[0]!.payload['grant'], g.id);
    assert.equal(used[0]!.payload['remaining'], 1);
    const retried = s.calls[0]!.params;
    assert.equal(retried['attempt'], 2);

    // 第 2 次：用完最后一次 → kernel.grant.ended + 通知（只一次）
    await s.hub.ingest('fake', [s.terminal('j_1', { state: 'failed', failure: 'infra', attempt: 2 }, { brief: duty.id })]);
    assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 2);
    used = s.events(EventTypes.grantUsed);
    assert.equal(used.length, 2);
    assert.equal(s.events(EventTypes.grantEnded).length, 1);
    assert.equal(s.outbox().filter((t) => t.includes(`授权 ${g.id} 已用完`)).length, 1);
    const view = (await s.call<{ id: string; status: string; used: number }[]>(s.pi, 'grants.list', { task: s.task })).find((x) => x.id === g.id)!;
    assert.equal(view.status, 'exhausted');
    assert.equal(view.used, 2);

    // 第 3 次：授权已用完 → 照常发审批
    await s.hub.ingest('fake', [s.terminal('j_2', { state: 'failed', failure: 'infra', attempt: 3 }, { brief: duty.id })]);
    assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 2);
    const pending = s.hub.store.approvals('pending');
    assert.equal(pending.length, 1);
    assert.equal(s.events(EventTypes.grantEnded).length, 1);

    // 对话里有授权卡片与审批卡片；时间线文字说明依据
    const history = await s.call<{ messages: { role: string; text: string; card?: Rec }[] }>(s.pi, 'agent.history', { task: s.task });
    const cards = history.messages.filter((m) => m.card !== undefined).map((m) => String(m.card!['type']));
    assert.ok(cards.includes('grant'));
    assert.ok(cards.includes('grant-ended'));
    assert.ok(cards.includes('approval'));
    assert.ok(history.messages.some((m) => m.text.includes(`依据授权 ${g.id} 自动原样重跑「train」`) && m.text.includes('剩 1 次')));
  } finally {
    await s.hub.close();
  }
});

test('grants: brief retryInfra auto is an implicit grant (recorded); a formal submission while away is submitted directly (no presence-based approval)', async () => {
  const s = await setup();
  try {
    const duty = await s.call<{ id: string }>(s.pi, 'duties.create', { title: '自动', fields: { retryInfra: 'auto' } });
    seed(s.jobs, 'j_a', s.task, { brief: duty.id });
    await s.hub.ingest('fake', [s.terminal('j_a', { state: 'failed', failure: 'infra', attempt: 1 }, { brief: duty.id })]);
    const used = s.events(EventTypes.grantUsed);
    assert.equal(used.length, 1);
    assert.equal(used[0]!.payload['implicit'], true);
    assert.equal(used[0]!.payload['grant'], `brief:${duty.id}`);

    // 离开时提交 formal：不再因为不在场要审批，直接提交
    await s.call(s.pi, 'session.presence', { presence: 'away' });
    const direct = await s.call<{ job?: { id: string }; pendingApproval?: string }>(s.pi, 'run.submit', { name: 'f1', category: 'formal', spec: { command: 'x', cwd: s.dir, launcher: 'local' } });
    assert.equal(direct.pendingApproval, undefined);
    assert.ok(direct.job !== undefined, JSON.stringify(direct));
    assert.equal(s.hub.store.approvals('pending').length, 0);
  } finally {
    await s.hub.close();
  }
});

test('grants: remote-device cannot create or widen, but can narrow and revoke; expired grants do not match; expiry in use is notified once', async () => {
  const s = await setup();
  try {
    assert.ok(!REMOTE_DEVICE_METHODS.includes('grants.create'));
    for (const m of ['grants.list', 'grants.revoke', 'grants.update', 'tasks.watch', 'tasks.away', 'agent.history', 'agent.post']) assert.ok(REMOTE_DEVICE_METHODS.includes(m), m);
    const phone = fakePeer({ clientClass: 'remote-device', deviceId: 'dev_1' });
    const ui = fakePeer({ clientClass: 'local-ui' });
    await assert.rejects(s.call(phone, 'grants.create', { task: s.task, action: 'retry.infra', maxUses: 3 }), /owner-only/);
    const g = await s.call<{ id: string; createdBy: string; expiresAt: number }>(ui, 'grants.create', { task: s.task, action: 'retry.infra', maxUses: 3, expiresIn: '2h' });
    assert.equal(g.createdBy, 'local-ui');
    await assert.rejects(s.call(phone, 'grants.update', { id: g.id, maxUses: 5 }), /owner-only/);
    await assert.rejects(s.call(phone, 'grants.update', { id: g.id, expiresAt: g.expiresAt + 3_600_000 }), /owner-only/);
    const narrowed = await s.call<{ maxUses: number; expiresAt: number }>(phone, 'grants.update', { id: g.id, maxUses: 1, expiresAt: g.expiresAt - 60_000 });
    assert.equal(narrowed.maxUses, 1);
    const widened = await s.call<{ maxUses: number }>(s.pi, 'grants.update', { id: g.id, maxUses: 4 });
    assert.equal(widened.maxUses, 4);
    const revoked = await s.call<{ status: string }>(phone, 'grants.revoke', { id: g.id });
    assert.equal(revoked.status, 'revoked');
    await assert.rejects(s.call(s.pi, 'grants.update', { id: g.id, maxUses: 9 }), /revoked/);

    // 已到期的授权不匹配：infra 失败照常发审批
    const duty = await s.call<{ id: string }>(s.pi, 'duties.create', { title: 'd', fields: { retryInfra: 'ask' } });
    s.hub.grants.create({ owner: s.task, action: 'retry.infra', scope: { task: s.task }, expiresAt: Date.now() - 1, createdBy: 'pi' });
    seed(s.jobs, 'j_a', s.task, { brief: duty.id });
    await s.hub.ingest('fake', [s.terminal('j_a', { state: 'failed', failure: 'infra', attempt: 1 }, { brief: duty.id })]);
    assert.equal(s.hub.store.approvals('pending').length, 1);
    assert.equal(s.events(EventTypes.grantUsed).length, 0);

    // 使用中到期：tick 时通知一次
    s.hub.grants.create({ owner: s.task, action: 'external.send', scope: { task: s.task }, condition: { channel: ['mail', 'slack'] }, createdBy: 'pi' });
    assert.equal(s.hub.useGrant({ action: 'external.send', owner: s.task, facts: { channel: 'sms' } }, { text: '发送' }), undefined);
    assert.ok(s.hub.useGrant({ action: 'external.send', owner: s.task, facts: { channel: 'mail' } }, { text: '发送' }) !== undefined);
    assert.equal(s.hub.useGrant({ action: 'external.send', owner: 't_other', facts: { channel: 'mail' } }, { text: '发送' }), undefined);
    const live = s.hub.grants.create({ owner: s.task, action: 'stop', scope: { task: s.task }, expiresAt: Date.now() + 80, createdBy: 'pi' });
    assert.ok(s.hub.useGrant({ action: 'stop', owner: s.task }, { text: '停止作业' }) !== undefined);
    await new Promise((r) => setTimeout(r, 120));
    await s.hub.tick(Date.now());
    await s.hub.tick(Date.now() + 1_000);
    assert.equal(s.outbox().filter((t) => t.includes(`授权 ${live.id} 已到期`)).length, 1);
    assert.equal(s.hub.useGrant({ action: 'stop', owner: s.task }, { text: '停止作业' }), undefined);
  } finally {
    await s.hub.close();
  }
});

test('approval timeout policy: remind re-notifies once and extends once, then denies; pause pauses the related matrix and keeps waiting', async () => {
  const s = await setup();
  try {
    const t0 = Date.now();
    const a = s.hub.requestApproval({ kind: 'ops', risk: 'spend', title: '要不要重跑', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: s.task, user: 'u', onTimeout: 'remind', timeoutMs: 60_000 });
    assert.equal(a.onTimeout, 'remind');
    await s.hub.tick(t0 + 61_000);
    let now = s.hub.store.approval(a.id)!;
    assert.equal(now.status, 'pending');
    assert.equal(now.reminded, true);
    assert.ok(now.expiresAt >= t0 + 120_000);
    assert.equal(s.outbox().filter((x) => x.includes('仍在等你：要不要重跑')).length, 1);
    await s.hub.tick(t0 + 62_000);
    assert.equal(s.hub.store.approval(a.id)!.status, 'pending');
    await s.hub.tick(now.expiresAt + 1);
    now = s.hub.store.approval(a.id)!;
    assert.equal(now.status, 'expired');
    assert.equal(s.outbox().filter((x) => x.includes('仍在等你')).length, 1);

    // pause：默认取自任务的交代单；相关矩阵暂停，审批保持 pending；回答后矩阵恢复
    const duty = await s.call<{ id: string }>(s.pi, 'duties.create', { title: '夜里', fields: { onTimeout: 'pause', approvalTimeoutMs: 60_000 } });
    await assert.rejects(s.call(s.pi, 'duties.create', { title: 'bad', fields: { onTimeout: 'later' } }), /onTimeout/);
    const m = s.research.matrices.create({ name: 'sweep', exec: 'fake', owner: s.task, user: 'u', category: 'formal', base: { command: ['x'], cwd: '/p', launcher: 'local' }, cells: [{ key: 'a' }, { key: 'b' }], concurrency: 1 });
    s.research.matrices.rebindCell(m.id, 'a', 'j_cell');
    const t1 = Date.now();
    const b = s.hub.requestApproval({ kind: 'ops', risk: 'spend', title: '重跑格子 a', action: { type: 'retry', exec: 'fake', jobId: 'j_cell' }, evidence: [], requestedBy: 'test', owner: s.task, user: 'u', duty: duty.id });
    assert.equal(b.onTimeout, 'pause');
    assert.ok(b.expiresAt - t1 <= 61_000);
    await s.hub.tick(b.expiresAt + 1);
    const paused = s.hub.store.approval(b.id)!;
    assert.equal(paused.status, 'pending');
    assert.ok(paused.timedOutAt !== undefined);
    assert.equal(s.research.matrices.matrix(m.id)!.status, 'paused');
    assert.match(s.research.matrices.matrix(m.id)!.pausedReason ?? '', new RegExp(b.id));
    assert.equal(s.events(EventTypes.approvalPaused).length, 1);
    // 已按 pause 处理过：之后的 tick 不再重复处理
    await s.hub.tick(b.expiresAt + 600_000);
    assert.equal(s.events(EventTypes.approvalPaused).length, 1);
    const watch = await s.call<{ kind: string; next: string }[]>(s.pi, 'tasks.watch', { task: s.task });
    assert.ok(watch.some((w) => w.kind === 'waiting' && w.next.includes('已暂停')));
    await s.call(s.pi, 'approvals.answer', { id: b.id, decision: 'denied' });
    assert.equal(s.research.matrices.matrix(m.id)!.status, 'active');
  } finally {
    await s.hub.close();
  }
});

test('tasks.watch: a running job (with ETA), a docs batch (counts, its job not listed twice), a timer and a pending approval; tasks.list activity', async () => {
  const s = await setup({ docs: true });
  try {
    s.jobs.set('j_run', { id: 'j_run', name: 'train-7b', kind: 'run', state: 'running', owner: s.task, user: 'u', createdAt: Date.now() - 600_000, startedAt: Date.now() - 600_000 });
    s.progress.set('j_run', { done: 30, total: 100, eta: 1_800 });
    s.jobs.set('j_other', { id: 'j_other', name: 'not mine', kind: 'run', state: 'running', owner: 'someone', user: 'u', createdAt: Date.now() });
    s.jobs.set('j_mon', { id: 'j_mon', name: 'slurm 123', kind: 'watch', state: 'running', owner: s.task, user: 'u', createdAt: Date.now(), spec: { watch: [{ rule: 'a' }] } });
    // docs 批次：直接登记（ao-batch 作业 j_batch 在运行）
    const docs = (s.hub as unknown as { config: { packs: unknown[] } }).config.packs[1] as DocsHubPack;
    docs.db
      .prepare('INSERT INTO docs_batches(id, exec, name, template, owner, user, created_at, job_ids, dir, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('b_1', 'fake', '三班作文', null, s.task, 'u', Date.now(), JSON.stringify(['j_batch']), '/b', 3);
    s.jobs.set('j_batch', { id: 'j_batch', name: '三班作文', kind: 'run', state: 'running', owner: s.task, user: 'u', createdAt: Date.now() });
    s.docsItems.set('b_1', { total: 3, items: [{ index: 0, status: 'ok' }, { index: 1, status: 'failed' }, { index: 2, status: 'pending' }] });
    s.hub.timers.create({ owner: s.task, user: 'u', kind: 'followup', in: '2h', text: '看一眼曲线' });
    s.hub.requestApproval({ kind: 'ops', risk: 'spend', title: '提交正式评测', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: s.task, user: 'u' });
    await s.call(s.pi, 'grants.create', { action: 'retry.infra', maxUses: 2 });

    const items = await s.call<{ id: string; kind: string; state: string; next: string; onTrouble?: string; progress?: { done: number; total: number }; ref: { type: string; id: string } }[]>(s.pi, 'tasks.watch', { task: s.task });
    const byKind = (k: string) => items.filter((i) => i.kind === k);
    assert.equal(byKind('waiting').length, 1);
    assert.equal(byKind('waiting')[0]!.state, 'needs-you');
    assert.equal(byKind('batch').length, 1);
    assert.deepEqual(byKind('batch')[0]!.progress, { done: 2, total: 3 });
    assert.equal(byKind('job').length, 1, JSON.stringify(items));
    const job = byKind('job')[0]!;
    assert.equal(job.id, 'j_run');
    assert.deepEqual(job.progress, { done: 30, total: 100 });
    assert.match(job.next, /预计/);
    assert.match(job.onTrouble ?? '', /依据授权 g_/);
    assert.equal(byKind('monitor').length, 1);
    assert.equal(byKind('timer').length, 1);
    assert.match(byKind('timer')[0]!.next, /下次/);
    assert.ok(!items.some((i) => i.id === 'j_batch' || i.id === 'j_other'));

    const list = await s.call<{ id: string; approvals: number; activity: string }[]>(s.pi, 'tasks.list', {});
    const mine = list.find((t) => t.id === s.task)!;
    assert.equal(mine.approvals, 1);
    assert.equal(mine.activity, 'needs-you');
  } finally {
    await s.hub.close();
  }
});

test('docs: a retry.format grant redoes the failed items of a finished batch once; batch events become conversation cards', async () => {
  const s = await setup({ docs: true });
  try {
    const docs = (s.hub as unknown as { config: { packs: unknown[] } }).config.packs[1] as DocsHubPack;
    docs.db
      .prepare('INSERT INTO docs_batches(id, exec, name, template, owner, user, created_at, job_ids, dir, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('b_1', 'fake', '三班作文', null, s.task, 'u', Date.now(), JSON.stringify(['j_batch']), '/b', 2);
    s.jobs.set('j_batch', { id: 'j_batch', name: '三班作文', kind: 'run', state: 'completed', owner: s.task, user: 'u', createdAt: Date.now() });
    s.docsItems.set('b_1', { total: 2, items: [{ index: 0, label: '甲', status: 'ok' }, { index: 1, label: '乙', status: 'failed', result: { errorKind: 'format', error: 'bad json' } }] });
    const g = await s.call<{ id: string }>(s.pi, 'grants.create', { action: 'retry.format', maxUses: 1 });
    await s.hub.ingest('fake', [s.terminal('j_batch', { state: 'completed', name: '三班作文' })]);
    assert.equal(s.calls.filter((c) => c.method === 'exec.docs.batch.reset').length, 1);
    assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 1);
    assert.ok(s.outbox().some((t) => t.includes(`已依据授权 ${g.id} 自动重做失败的 1 份`)));
    const history = await s.call<{ messages: { text: string; card?: Rec }[] }>(s.pi, 'agent.history', { task: s.task });
    assert.ok(history.messages.some((m) => m.card?.['type'] === 'batch' && m.card['state'] === 'completed'));
    assert.ok(history.messages.some((m) => m.card?.['type'] === 'grant' && m.text.includes('重做「三班作文」失败的 1 份')));
    // 批次作业自己的结束不在离开摘要里重复
    const away = await s.call<{ entries: { text: string }[] }>(s.pi, 'tasks.away', { task: s.task, since: 0 });
    assert.ok(!away.entries.some((e) => e.text.includes('作业「三班作文」')));
    assert.ok(away.entries.some((e) => e.text.includes('「三班作文」完成')));
  } finally {
    await s.hub.close();
  }
});

test('agent.post / agent.history: with the background agent off the message is kept, a system note replies, the task inbox gets it, subscribers get agent.message; with an agent the answer arrives', async () => {
  const s = await setup();
  try {
    const ui = fakePeer({ clientClass: 'local-ui' });
    await s.call(ui, 'events.subscribe', { scope: { task: s.task } });
    const r = await s.call<{ message: { id: number; role: string }; agent: boolean; note?: { role: string; text: string } }>(ui, 'agent.post', { task: s.task, text: '今晚能跑完吗？' });
    assert.equal(r.agent, false);
    assert.equal(r.message.role, 'user');
    assert.equal(r.note?.role, 'system');
    assert.match(r.note?.text ?? '', /没有启用/);
    assert.equal(s.hub.store.pendingCount(`task:${s.task}`) > 0, true);
    const pushed = ui.notes.filter((n) => n.method === 'agent.message');
    assert.equal(pushed.length, 2);
    assert.equal(pushed[0]!.params['task'], s.task);

    const phoneMsgs: unknown[] = [];
    s.hub.signals.on('agent.message', (m) => phoneMsgs.push(m));
    s.hub.agent = { status: () => ({}), ask: async (_owner, q) => `收到：${q}` };
    const r2 = await s.call<{ agent: boolean }>(ui, 'agent.post', { task: s.task, text: '状态？' });
    assert.equal(r2.agent, true);
    for (let i = 0; i < 50 && phoneMsgs.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
    const h = await s.call<{ messages: { role: string; text: string }[]; more: boolean }>(s.pi, 'agent.history', { task: s.task });
    assert.deepEqual(
      h.messages.map((m) => m.role),
      ['user', 'system', 'user', 'agent'],
    );
    assert.equal(h.messages[3]!.text, '收到：状态？');
    assert.equal(phoneMsgs.length, 2);
    // 分页
    const page = await s.call<{ messages: { id: number }[]; more: boolean }>(s.pi, 'agent.history', { task: s.task, limit: 2 });
    assert.equal(page.messages.length, 2);
    assert.equal(page.more, true);
    const older = await s.call<{ messages: { id: number }[]; more: boolean }>(s.pi, 'agent.history', { task: s.task, before: page.messages[0]!.id, limit: 10 });
    assert.equal(older.messages.length, 2);
    assert.equal(older.more, false);
    await assert.rejects(s.call(s.pi, 'agent.post', { task: s.task, text: '  ' }), /text is required/);
    await assert.rejects(s.call(s.pi, 'agent.history', { task: 't_missing' }), /unknown task/);
  } finally {
    await s.hub.close();
  }
});

test('tasks.away: presence away → events → present; the summary covers what happened while away (done, redo, wait, timer, fail)', async () => {
  const s = await setup();
  try {
    await s.call(s.pi, 'session.presence', { presence: 'away' });
    const duty = await s.call<{ id: string }>(s.pi, 'duties.create', { title: '夜里', fields: { retryInfra: 'ask' } });
    await s.call(s.pi, 'grants.create', { action: 'retry.infra', maxUses: 3 });
    seed(s.jobs, 'j_a', s.task, { brief: duty.id });
    await s.hub.ingest('fake', [s.terminal('j_ok', { state: 'completed', name: 'eval' })]);
    await s.hub.ingest('fake', [s.terminal('j_a', { state: 'failed', failure: 'infra', attempt: 1 }, { brief: duty.id })]);
    await s.hub.ingest('fake', [s.terminal('j_bad', { state: 'failed', failure: 'code', name: 'prep', evidence: 'Traceback' })]);
    const timer = s.hub.timers.create({ owner: s.task, user: 'u', kind: 'followup', in: '1s', text: '看结果' });
    await s.hub.tick(timer.dueAt + 1);
    s.hub.requestApproval({ kind: 'ops', risk: 'spend', title: '提交正式评测', action: { type: 'noop' }, evidence: [], requestedBy: 'test', owner: s.task, user: 'u' });
    await s.call(s.pi, 'session.presence', { input: true, presence: 'present' });

    const away = await s.call<{ since: number; until: number; entries: { icon: string; text: string; ref?: { type: string } }[] }>(s.pi, 'tasks.away', { task: s.task });
    const icons = away.entries.map((e) => e.icon);
    for (const icon of ['done', 'redo', 'wait', 'timer', 'fail']) assert.ok(icons.includes(icon), `${icon} missing: ${JSON.stringify(away.entries)}`);
    assert.ok(away.entries.some((e) => e.text === '作业「eval」完成'));
    assert.ok(away.entries.some((e) => e.icon === 'redo' && /依据授权 g_\w+ 自动原样重跑「train」（第 2 次）（剩 2 次）/.test(e.text)), JSON.stringify(away.entries));
    assert.ok(away.entries.some((e) => e.icon === 'wait' && e.text.startsWith('等你决定：提交正式评测')));
    assert.ok(away.since <= away.until);
    // 对话里记下了离开与回来
    const h = await s.call<{ messages: { role: string; text: string }[] }>(s.pi, 'agent.history', { task: s.task });
    const sys = h.messages.filter((m) => m.role === 'system').map((m) => m.text);
    assert.ok(sys.some((t) => t.startsWith('你离开了')));
    assert.ok(sys.some((t) => t === '你回来了'));
    // since 之后才发生的事才算：给一个未来的 since 时为空（只剩仍在等待的审批）
    const later = await s.call<{ entries: { icon: string }[] }>(s.pi, 'tasks.away', { task: s.task, since: Date.now() + 1_000 });
    assert.deepEqual(later.entries.map((e) => e.icon), ['wait']);
  } finally {
    await s.hub.close();
  }
});

test('stop approvals are withdrawn when the job ends: at once on the terminal event, and by the sweep for ones that ended earlier', async () => {
  const s = await setup();
  try {
    const ask = (job: string) => s.hub.requestApproval({ kind: 'ops', risk: 'irreversible', title: `停止 ${job}`, evidence: ['launcher sbatch'], action: { type: 'stop', exec: 'fake', jobId: job }, owner: s.task, user: 'u', requestedBy: 'session:s_pi' });
    const a1 = ask('j_live');
    const other = ask('j_other');
    // 结束事件到达：只撤回停止这个作业的
    await s.hub.ingest('fake', [s.terminal('j_live', { state: 'killed' })]);
    const status = (id: string) => s.hub.store.approvals().find((a) => a.id === id)?.status;
    assert.equal(status(a1.id), 'expired');
    assert.equal(status(other.id), 'pending');
    const ans = s.events(EventTypes.approvalAnswer).find((e) => e.subject.approval === a1.id);
    assert.match(String(ans?.payload['reason']), /已经结束/);
    // 补扫：作业在 exec 上已经结束（结束事件早于审批）
    s.jobs.set('j_other', { id: 'j_other', state: 'killed', owner: s.task });
    await s.hub.tick(Date.now() + 6 * 60_000);
    assert.equal(status(other.id), 'expired');
    // 还在运行的不动
    s.jobs.set('j_run', { id: 'j_run', state: 'running', owner: s.task });
    const a3 = ask('j_run');
    await s.hub.tick(Date.now() + 20 * 60_000);
    assert.equal(status(a3.id), 'pending');
  } finally {
    await s.hub.close();
  }
});

test('auto-approve rules (hub.autoApprove): stop.own approves stopping a job of the same task only; retry.infra approves at once; others still ask', async () => {
  const s = await setup({ autoApprove: ['stop.own', 'retry.infra'] });
  try {
    seed(s.jobs, 'j_own', s.task, { state: 'running' });
    seed(s.jobs, 'j_other', 't_someone_else', { state: 'running' });
    const stopOwn = s.hub.requestOps({ kind: 'ops', risk: 'irreversible', title: '停止 own', evidence: [], action: { type: 'stop', exec: 'fake', jobId: 'j_own' }, owner: s.task, user: 'u', requestedBy: 'session:s_pi' });
    await stopOwn.done;
    assert.equal(s.hub.store.approval(stopOwn.approval.id)?.status, 'approved');
    assert.ok(s.calls.some((c) => c.method === 'exec.stop' && c.params['id'] === 'j_own'), 'the stop ran');
    assert.ok(!s.events(EventTypes.approvalRequest).some((e) => e.subject.approval === stopOwn.approval.id), 'no approval card for an auto-approved stop');
    const used = s.events(EventTypes.grantUsed).find((e) => e.subject.approval === stopOwn.approval.id);
    assert.equal(used?.payload['label'], '自动审批规则');
    const stopOther = s.hub.requestOps({ kind: 'ops', risk: 'irreversible', title: '停止 other', evidence: [], action: { type: 'stop', exec: 'fake', jobId: 'j_other' }, owner: s.task, user: 'u', requestedBy: 'session:s_pi' });
    await stopOther.done;
    assert.equal(s.hub.store.approval(stopOther.approval.id)?.status, 'pending', "another task's job still needs you");
    assert.ok(s.events(EventTypes.approvalRequest).some((e) => e.subject.approval === stopOther.approval.id));
    const research = s.hub.requestOps({ kind: 'research', risk: 'irreversible', title: '研究决定', evidence: [], action: { type: 'stop', exec: 'fake', jobId: 'j_own' }, owner: s.task, user: 'u', requestedBy: 'session:s_pi' });
    assert.equal(s.hub.store.approval(research.approval.id)?.status, 'pending', 'research decisions are never auto-approved');
  } finally {
    await s.hub.close();
  }
});

test('auto-approve rules: submit.smoke approves short unattended jobs (formal still asks); docs.resume approves resuming a batch but not creating one; pending approvals are swept at start', async () => {
  const s = await setup({ docs: true, autoApprove: ['submit.smoke', 'docs.resume'] });
  try {
    const ask = (title: string, action: Record<string, unknown>) => s.hub.requestOps({ kind: 'ops', risk: 'reversible', title, evidence: [], action, owner: s.task, user: 'u', requestedBy: 'session:s_pi' });
    const smoke = ask('提交 smoke', { type: 'submit', exec: 'fake', request: { name: 'smoke', category: 'smoke', spec: { command: ['true'], cwd: s.dir, launcher: 'local' }, owner: s.task, user: 'u' } });
    await smoke.done;
    assert.equal(s.hub.store.approval(smoke.approval.id)?.status, 'approved');
    assert.ok(s.calls.some((c) => c.method === 'exec.submit' && c.params['name'] === 'smoke'), 'submitted');
    const formal = ask('提交 formal', { type: 'submit', exec: 'fake', request: { name: 'formal', category: 'formal', spec: { command: ['true'], cwd: s.dir, launcher: 'sbatch' }, owner: s.task, user: 'u' } });
    assert.equal(s.hub.store.approval(formal.approval.id)?.status, 'pending', 'formal still asks');
    const resume = ask('续跑批次', { type: 'docs.batch.resume', batchId: 'b_x' });
    await resume.done;
    assert.equal(s.hub.store.approval(resume.approval.id)?.status, 'approved');
    const create = ask('新建批次', { type: 'docs.batch.create', request: {} });
    assert.equal(s.hub.store.approval(create.approval.id)?.status, 'pending', 'creating a batch still asks');
  } finally {
    await s.hub.close();
  }
});

test('job.stop from pi: a job this task submitted stops at once (no approval); another task\'s job asks the owner with the four plain lines, no command on the card', async () => {
  const s = await setup();
  try {
    seed(s.jobs, 'j_own', s.task, { state: 'running' });
    seed(s.jobs, 'j_other', 't_someone_else', { state: 'running' });
    const own = await s.call<{ pendingApproval?: string; ok?: boolean }>(s.pi, 'job.stop', { id: 'j_own' });
    assert.equal(own.pendingApproval, undefined);
    assert.ok(s.calls.some((c) => c.method === 'exec.stop' && c.params['id'] === 'j_own' && c.params['approved'] === true), 'stopped directly');
    assert.equal(s.hub.store.approvals().length, 0, 'no approval record at all');

    const other = await s.call<{ pendingApproval?: string }>(s.pi, 'job.stop', { id: 'j_other' });
    assert.ok(other.pendingApproval !== undefined);
    assert.ok(!s.calls.some((c) => c.method === 'exec.stop' && c.params['id'] === 'j_other'), 'not stopped yet');
    const a = s.hub.store.approval(other.pendingApproval)!;
    assert.match(a.what ?? '', /停止 fake 上正在跑的作业「train」/);
    assert.match(a.why ?? '', /不是这个任务提交的/);
    assert.ok(a.cost !== undefined && a.ifDenied !== undefined);
    assert.ok(a.evidence.some((e) => e.includes('launcher sbatch')), 'evidence stays on the record');
    await s.hub.tick(Date.now());
    const card = s.sent.find((x) => x.title.includes('停止别人的作业'))!;
    assert.ok(card !== undefined, s.sent.map((x) => x.title).join('\n'));
    const lines = card.body.split('\n');
    assert.deepEqual(lines.map((l) => l.split('：')[0]), ['要做什么', '为什么要你批', '代价', '不批会怎样']);
    assert.ok(!card.body.includes('launcher') && !card.body.includes('sbatch'));
    // 批准后才停
    await s.hub.answerApproval(a.id, 'approved', 'pi');
    assert.ok(s.calls.some((c) => c.method === 'exec.stop' && c.params['id'] === 'j_other'));
  } finally {
    await s.hub.close();
  }
});

test('session.requestApproval (ao_request_approval): plain fields are required and bounded; it always asks (no grants or auto rules); approving runs the attached job; without a job the decision itself is the result', async () => {
  const s = await setup({ autoApprove: ['submit.smoke'] });
  try {
    await assert.rejects(s.call(s.pi, 'session.requestApproval', { title: '换方向' }), /missing what, why, ifDenied/);
    await assert.rejects(s.call(s.pi, 'session.requestApproval', { title: '换方向', what: 'a', why: 'b', ifDenied: 'c', cost: 'x'.repeat(201) }), /cost longer than 200/);
    await assert.rejects(s.call(s.pi, 'session.requestApproval', { title: '换方向', what: 'a', why: 'b', ifDenied: 'c', submit: { name: 'x' } }), /submit needs name and spec/);
    const job = { name: 'smoke-run', category: 'smoke', exec: 'fake', spec: { command: ['true'], cwd: s.dir, launcher: 'local' } };
    const r = await s.call<{ pendingApproval: string }>(s.pi, 'session.requestApproval', { title: '试一个新方法', what: '先用小数据试一下新方法', why: '这是新的方向', ifDenied: '按原计划继续', submit: job });
    assert.equal(s.hub.store.approval(r.pendingApproval)?.status, 'pending', 'auto rule submit.smoke does not apply to explicit requests');
    assert.equal(s.calls.filter((c) => c.method === 'exec.submit').length, 0);
    const done = await s.hub.answerApproval(r.pendingApproval, 'approved', 'pi');
    assert.equal((done.result as { id?: string }).id, 'j_1');
    const sub = s.calls.find((c) => c.method === 'exec.submit')!;
    assert.equal(sub.params['name'], 'smoke-run');
    assert.equal(sub.params['owner'], s.task);
    assert.equal(s.hub.store.execForJob('j_1'), 'fake', 'the submitted job is indexed');
    const answer = s.events(EventTypes.approvalAnswer).find((e) => e.subject.approval === r.pendingApproval)!;
    assert.equal(answer.payload['status'], 'approved');
    // 研究类、不带作业：结果就是主人的决定
    const d = await s.call<{ pendingApproval: string }>(s.pi, 'session.requestApproval', { title: '改评测协议', what: '把评测从 5 次平均改成 10 次', why: '会改变结论的可比性', ifDenied: '保持 5 次', research: true });
    assert.equal(s.hub.store.approval(d.pendingApproval)?.kind, 'research');
    const req = s.events(EventTypes.approvalRequest).find((e) => e.subject.approval === d.pendingApproval)!;
    assert.equal(req.payload['what'], '把评测从 5 次平均改成 10 次');
    // 这个 hub 没配渠道：渠道来源的回答要由渠道标明是主人（这里直接给 owner）
    const ok = await s.hub.answerApproval(d.pendingApproval, 'denied', 'feishu', { owner: true });
    assert.equal(ok.status, 'denied');
  } finally {
    await s.hub.close();
  }
});
