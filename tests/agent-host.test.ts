// 后台 agent 宿主（src/agent-host/）：faux provider 驱动，不调用真实 LLM。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux';

import type { AgentClaim, AgentHostConfig, AgentHubApi, ApprovalAnswer, WorkspaceInfo, WorkspaceMessage, WsActResult } from '../src/agent-host/api.ts';
import { createAgentHost, projectRelativePath } from '../src/agent-host/host.ts';
import { NETWORK_FS_MAGIC, networkFsName } from '../src/agent-host/fs-check.ts';
import type { AoEvent, Severity } from '../src/kernel/domain/event.ts';

// ---------------------------------------------------------------------------------------------

class FakeAgentHubApi implements AgentHubApi {
  queue: AoEvent[] = [];
  acked: string[] = [];
  ackFailuresLeft = 0;
  claims = 0;
  ledger: { exec: string; project: string; file?: string; text: string; model: string }[] = [];
  notes: { id: string; text: string }[] = [];
  notifications: { owner: string; severity: Severity; title: string; body: string }[] = [];
  approvals: { id: string; owner: string; title: string; action: Record<string, unknown>; evidence: string[] }[] = [];
  logReads: { id: string; maxBytes?: number }[] = [];
  private availableCbs: (() => void)[] = [];
  private answerCbs: ((a: ApprovalAnswer) => void)[] = [];
  private nextApproval = 1;

  push(...events: AoEvent[]): void {
    this.queue.push(...events);
  }

  async claim(limit: number): Promise<AgentClaim> {
    this.claims++;
    // 未 ack 的事件每次认领都会再给（至少一次投递）。
    return { batchId: `b${this.claims}`, events: this.queue.filter((e) => !this.acked.includes(e.id)).slice(0, limit) };
  }
  async ack(eventIds: string[]): Promise<void> {
    if (this.ackFailuresLeft > 0) {
      this.ackFailuresLeft--;
      throw new Error('ack lost');
    }
    this.acked.push(...eventIds);
  }
  onAvailable(cb: () => void): void {
    this.availableCbs.push(cb);
  }
  onApprovalAnswered(cb: (answer: ApprovalAnswer) => void): void {
    this.answerCbs.push(cb);
  }
  answer(a: ApprovalAnswer): void {
    for (const cb of this.answerCbs) cb(a);
  }
  async jobsList(): Promise<{ exec: string; jobs: Record<string, unknown>[] }[]> {
    return [{ exec: 'moon', jobs: [{ id: 'j1', name: 'train', state: 'failed' }] }];
  }
  async jobGet(id: string): Promise<Record<string, unknown>> {
    return { id, name: 'train', state: 'failed', exitCode: 1, failure: 'unknown' };
  }
  async logsRead(params: { id: string; source?: string; maxBytes?: number }): Promise<{ source: string; text: string; size: number }> {
    this.logReads.push(params.maxBytes === undefined ? { id: params.id } : { id: params.id, maxBytes: params.maxBytes });
    return { source: 'stderr', text: 'RuntimeError: CUDA out of memory (line 4012)', size: 52000 };
  }
  async fileRead(params: { exec: string; project: string; path: string; maxBytes?: number }): Promise<{ text: string; size: number; truncated: boolean }> {
    return { text: `content of ${params.path}`, size: 20, truncated: false };
  }
  async ledgerAppend(params: { exec: string; project: string; file?: string; text: string; model: string }): Promise<{ path: string }> {
    this.ledger.push(params);
    return { path: `${params.project}/${params.file ?? 'EXPERIMENTS.md'}` };
  }
  async requestApproval(params: { owner: string; title: string; action: Record<string, unknown>; evidence: string[]; duty?: string }): Promise<{ id: string }> {
    const id = `ap_${this.nextApproval++}`;
    this.approvals.push({ id, owner: params.owner, title: params.title, action: params.action, evidence: params.evidence });
    return { id };
  }
  async notify(params: { owner: string; severity: Severity; title: string; body: string }): Promise<void> {
    this.notifications.push(params);
  }
  async task(id: string): Promise<{ id: string; title: string; project?: string } | undefined> {
    return id.startsWith('t_') ? { id, title: '复现 GRPO', project: '/work/grpo' } : undefined;
  }
  async duty(id: string): Promise<{ id: string; title: string; fields: Record<string, unknown>; notes: { at: number; by: string; text: string }[] } | undefined> {
    return { id, title: '第一轮 4×4 评测', fields: { goal: '复现论文表 2 的 GSM8K 准确率', targets: { gsm8k: 0.72 }, onFailure: '先诊断，基础设施失败可申请重跑' }, notes: [] };
  }
  async dutyNote(id: string, text: string): Promise<void> {
    this.notes.push({ id, text });
  }
  // 工作区（W3）：值班测试用不到
  async wsInfo(task: string): Promise<WorkspaceInfo> {
    return { task, title: '复现 GRPO', exec: 'moon', present: false, grants: [], duties: [], requestWindowMinutes: 30, outputDirs: ['输出', 'outputs'] };
  }
  async wsMessages(): Promise<WorkspaceMessage[]> {
    return [];
  }
  async wsSay(): Promise<void> {}
  async wsFiles(): Promise<Record<string, unknown>> {
    return {};
  }
  async wsAct(): Promise<WsActResult> {
    return { status: 'denied', text: 'not in this test' };
  }
  async wsBatch(): Promise<Record<string, unknown>> {
    return {};
  }
  async wsArtifacts(): Promise<{ artifacts: never[] }> {
    return { artifacts: [] };
  }
  async wsSkill(): Promise<never> {
    throw new Error('not used');
  }
  async wsFs(): Promise<never> {
    throw new Error('not used');
  }
  async wsShell(): Promise<never> {
    throw new Error('not used');
  }
  async wsWeb(): Promise<never> {
    throw new Error('not used');
  }
}

let seq = 0;
function event(id: string, owner = 't_grpo', extra: Partial<AoEvent> = {}): AoEvent {
  return {
    seq: ++seq,
    id,
    origin: 'moon',
    dedupeKey: id,
    type: 'research.job.terminal',
    severity: 'error',
    subject: { job: 'j1', brief: 'd1' },
    payload: { name: 'train', state: 'failed', exitCode: 1, failure: 'unknown', evidence: 'CUDA out of memory' },
    owner,
    user: 'u',
    createdAt: Date.now(),
    ...extra,
  };
}

function setup(configOverrides: Partial<AgentHostConfig> = {}, cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }, retry?: { maxRetries: number }) {
  const faux = fauxProvider({
    models: [
      { id: 'triage-1', ...(cost === undefined ? {} : { cost }) },
      { id: 'chat-1' },
      { id: 'fallback-1' },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new FakeAgentHubApi();
  const config: AgentHostConfig = {
    storageDir: join(tmpdir(), 'ao-agent-unused'),
    models: { default: { model: 'faux/triage-1', thinking: 'medium' }, roles: { chat: { model: 'faux/chat-1' } } },
    ...configOverrides,
  };
  const host = createAgentHost(config, hub, { models, storage: 'memory', ...(retry === undefined ? {} : { retry }) });
  return { faux, hub, host };
}

const toolUse = { stopReason: 'toolUse' as const };

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ---------------------------------------------------------------------------------------------

test('event batch: inspect + ledger with model name, ack after admission, redelivery processed once', async () => {
  const { faux, hub, host } = setup();
  let firstPrompt = '';
  const steps: FauxResponseStep[] = [
    (context) => {
      firstPrompt = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('ao_inspect', { id: 'j1', log: 'tail', maxBytes: 4000 }), toolUse);
    },
    fauxAssistantMessage(fauxToolCall('ao_ledger_append', { text: '## train 失败\n证据：stderr `CUDA out of memory`（j1）' }), toolUse),
    fauxAssistantMessage('已诊断：显存不足，已写入实验记录。'),
  ];
  faux.setResponses(steps);
  hub.ackFailuresLeft = 1; // 第一次 ack 丢失 → hub 会重投同一事件
  hub.push(event('ev1'));
  await host.start(); // start 会 pump 一次
  await host.whenSettled();

  assert.equal(hub.acked.length, 0, 'first ack was lost');
  assert.equal(hub.ledger.length, 1);
  assert.equal(hub.ledger[0]!.model, 'faux/triage-1');
  assert.equal(hub.ledger[0]!.exec, 'moon');
  assert.equal(hub.ledger[0]!.project, '/work/grpo');
  assert.deepEqual(hub.logReads, [{ id: 'j1', maxBytes: 4000 }]);
  assert.match(firstPrompt, /复现 GRPO/);
  assert.match(firstPrompt, /复现论文表 2 的 GSM8K 准确率/, 'duty brief is in the input');
  assert.match(firstPrompt, /值班研究助理/, 'system prompt section');
  assert.match(firstPrompt, /research\.job\.terminal/);

  // 重投：同一事件再次被认领，不再提交、不再调模型，但会被 ack。
  const callsBefore = faux.state.callCount;
  await host.pump();
  await host.whenSettled();
  assert.deepEqual(hub.acked, ['ev1']);
  assert.equal(faux.state.callCount, callsBefore);
  assert.equal(hub.ledger.length, 1);
  const st = host.status() as { counters: { submitted: number; duplicates: number }; today: { wakes: Record<string, number> }; conversations: Record<string, unknown> };
  assert.equal(st.counters.submitted, 1);
  assert.equal(st.counters.duplicates, 1);
  assert.equal(st.today.wakes['t_grpo'], 1);
  assert.ok(st.conversations['t_grpo'] !== undefined);
  await host.close();
});

test('ao_request parks until the approval answer arrives, then the run finishes with the decision', async () => {
  const { faux, hub, host } = setup();
  let finalContext = '';
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('ao_request', { title: '重跑 train（显存不足，基础设施类）', action: { type: 'retry', jobId: 'j1' }, evidence: ['stderr: CUDA out of memory'] }),
      toolUse,
    ),
    (context) => {
      finalContext = JSON.stringify(context);
      return fauxAssistantMessage('审批已通过，重跑已提交。');
    },
  ]);
  hub.push(event('ev1'));
  await host.start();
  await until(() => hub.approvals.length === 1, 'approval request');
  await until(() => (host.status() as { pendingApprovals: unknown[] }).pendingApprovals.length === 1, 'approval registered');
  assert.equal(hub.approvals[0]!.owner, 't_grpo');
  assert.equal(hub.approvals[0]!.action['requestedByModel'], 'faux/triage-1');
  assert.equal(finalContext, '', 'run is parked, not finished');

  hub.answer({ id: 'ap_999', status: 'approved' }); // 不认识的审批：忽略
  hub.answer({ id: hub.approvals[0]!.id, status: 'approved', result: { job: 'j2' } });
  await host.whenSettled();
  assert.match(finalContext, /ap_1: approved/);
  assert.match(finalContext, /j2/);
  assert.equal((host.status() as { pendingApprovals: unknown[] }).pendingApprovals.length, 0);
  assert.deepEqual(hub.acked, ['ev1']);
  await host.close();
});

test('ask() uses the separate chat conversation and model', async () => {
  const { faux, hub, host } = setup();
  await host.start();
  let usedModel = '';
  faux.setResponses([
    (_context, _options, _state, model) => {
      usedModel = model.id;
      return fauxAssistantMessage('目前 train 失败一次，原因是显存不足。');
    },
  ]);
  const answer = await host.ask('t_grpo', 'train 现在怎么样？');
  assert.equal(answer, '目前 train 失败一次，原因是显存不足。');
  assert.equal(usedModel, 'chat-1');
  const st = host.status() as { conversations: Record<string, unknown> };
  assert.deepEqual(Object.keys(st.conversations), [], 'no duty conversation created by ask');
  assert.equal(hub.claims, 1);
  await host.close();
});

test('wake limit per task stops submissions and notifies once', async () => {
  const { faux, hub, host } = setup({ maxWakesPerTaskPerDay: 1 });
  faux.setResponses([fauxAssistantMessage('已记录。')]);
  hub.push(event('ev1'));
  await host.start();
  await host.whenSettled();
  const calls = faux.state.callCount;

  hub.push(event('ev2'));
  await host.pump();
  hub.push(event('ev3'));
  await host.pump();
  await host.whenSettled();
  assert.equal(faux.state.callCount, calls, 'no model call after the limit');
  assert.deepEqual(hub.acked, ['ev1', 'ev2', 'ev3']);
  const limitNotes = hub.notifications.filter((n) => n.title.includes('唤醒次数'));
  assert.equal(limitNotes.length, 1);

  // 其他任务不受影响
  faux.setResponses([fauxAssistantMessage('已记录。')]);
  hub.push(event('ev4', 't_other'));
  await host.pump();
  await host.whenSettled();
  assert.equal(faux.state.callCount, calls + 1);
  await host.close();
});

test('daily budget exhausted: events acked, no model call, notified once', async () => {
  // faux provider 报告的花费恒为 0；宿主按模型目录单价估算（每百万 token 1000 美元，一轮就超过 0.0001 美元）。
  const { faux, hub, host } = setup({ dailyBudgetUsd: 0.0001 }, { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 });
  faux.setResponses([fauxAssistantMessage('已记录。')]);
  hub.push(event('ev1'));
  await host.start();
  await host.whenSettled();
  assert.equal(faux.state.callCount, 1);

  hub.push(event('ev2'), event('ev3', 't_other'));
  await host.pump();
  await host.whenSettled();
  assert.equal(faux.state.callCount, 1);
  assert.deepEqual(hub.acked, ['ev1', 'ev2', 'ev3']);
  assert.equal(hub.notifications.filter((n) => n.title.includes('预算')).length, 1);
  const st = host.status() as { today: { costUsd: number }; counters: { skippedBudget: number } };
  assert.ok(st.today.costUsd >= 0.0001);
  assert.equal(st.counters.skippedBudget, 2);
  await host.close();
});

test('model error on the triage model falls back for this run, then restores the primary model', async () => {
  const { faux, hub, host } = setup({ models: { default: { model: 'faux/triage-1' }, fallback: ['faux/triage-1', 'faux/fallback-1'] } }, undefined, { maxRetries: 0 });
  const used: string[] = [];
  faux.setResponses([
    (_c, _o, _s, model) => {
      used.push(model.id);
      return fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'overloaded' });
    },
    (_c, _o, _s, model) => {
      used.push(model.id);
      return fauxAssistantMessage(fauxToolCall('ao_ledger_append', { text: '记录' }), toolUse);
    },
    (_c, _o, _s, model) => {
      used.push(model.id);
      return fauxAssistantMessage('完成');
    },
    (_c, _o, _s, model) => {
      used.push(model.id);
      return fauxAssistantMessage('第二批完成');
    },
  ]);
  hub.push(event('ev1'));
  await host.start();
  await host.whenSettled();
  assert.deepEqual(used, ['triage-1', 'fallback-1', 'fallback-1']);
  assert.equal(hub.ledger[0]!.model, 'faux/fallback-1', 'ledger records the model actually used');
  const st = host.status() as { lastFallback: { to: string; ok: boolean }; counters: { runsDone: number } };
  assert.deepEqual([st.lastFallback.to, st.lastFallback.ok], ['faux/fallback-1', true]);
  assert.equal(st.counters.runsDone, 1);

  hub.push(event('ev2'));
  await host.pump();
  await host.whenSettled();
  assert.equal(used[3], 'triage-1', 'primary model restored for the next run');
  await host.close();
});

test('parked approval survives a host restart on SQLite storage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-agent-restart-'));
  const config: AgentHostConfig = { storageDir: dir, models: { default: { model: 'faux/triage-1' } } };
  const hub = new FakeAgentHubApi();

  const faux1 = fauxProvider({ models: [{ id: 'triage-1' }] });
  const models1 = createModels();
  models1.setProvider(faux1.provider);
  faux1.setResponses([
    fauxAssistantMessage(fauxToolCall('ao_request', { title: '停止 j1', action: { type: 'stop', jobId: 'j1' }, evidence: ['loss=nan at step 120'] }), toolUse),
  ]);
  const host1 = createAgentHost(config, hub, { models: models1, fsType: async () => 0xef53 });
  hub.push(event('ev1'));
  await host1.start();
  await until(() => (host1.status() as { pendingApprovals: unknown[] }).pendingApprovals.length === 1, 'approval registered');
  await host1.close();

  const faux2 = fauxProvider({ models: [{ id: 'triage-1' }] });
  const models2 = createModels();
  models2.setProvider(faux2.provider);
  let finalContext = '';
  faux2.setResponses([
    (context) => {
      finalContext = JSON.stringify(context);
      return fauxAssistantMessage('用户拒绝停止，继续观察。');
    },
  ]);
  const hub2 = new FakeAgentHubApi();
  hub2.acked = [...hub.acked];
  const host2 = createAgentHost(config, hub2, { models: models2, fsType: async () => 0xef53 });
  await host2.start();
  const st = host2.status() as { pendingApprovals: { id: string }[]; conversations: Record<string, unknown> };
  assert.deepEqual(st.pendingApprovals.map((a) => a.id), ['ap_1']);
  assert.ok(st.conversations['t_grpo'] !== undefined, 'owner → conversation map persisted');
  hub2.answer({ id: 'ap_1', status: 'denied' });
  await until(() => finalContext !== '', 'resumed run');
  await host2.whenSettled();
  assert.match(finalContext, /ap_1: denied/);
  assert.equal((host2.status() as { counters: { runsDone: number } }).counters.runsDone, 1, 'resumed run is supervised after restart');
  await until(() => (host2.status() as { pendingApprovals: unknown[] }).pendingApprovals.length === 0, 'approval cleared');
  await host2.close();
});

test('events that do not need a wake are acked without a run', async () => {
  const { faux, hub, host } = setup();
  hub.push(event('ev1', 't_grpo', { type: 'research.matrix.progress', severity: 'info' }));
  await host.start();
  await host.whenSettled();
  assert.equal(faux.state.callCount, 0);
  assert.deepEqual(hub.acked, ['ev1']);
  await host.close();
});

test('refuses storage on a network filesystem; opens SQLite on a local one', async () => {
  const faux = fauxProvider({ models: [{ id: 'triage-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const dir = mkdtempSync(join(tmpdir(), 'ao-agent-'));
  const config: AgentHostConfig = { storageDir: join(dir, 'agent'), models: { default: { model: 'faux/triage-1' } } };

  const onBeegfs = createAgentHost(config, new FakeAgentHubApi(), { models, fsType: async () => NETWORK_FS_MAGIC['beegfs']! });
  await assert.rejects(onBeegfs.start(), /network filesystem \(beegfs/);
  await onBeegfs.close();

  const local = createAgentHost(config, new FakeAgentHubApi(), { models, fsType: async () => 0xef53 });
  await local.start();
  assert.match(String((local.status() as { storage: string }).storage), /durable\.sqlite$/);
  await local.close();

  assert.equal(networkFsName(0x6969), 'nfs');
  assert.equal(networkFsName(BigInt(0xfe534d42)), 'smb2');
  assert.equal(networkFsName(0xef53), undefined);
});

test('project paths: relative only, no .., absolute only inside the root', () => {
  assert.equal(projectRelativePath('EXPERIMENTS.md', '/work/grpo'), 'EXPERIMENTS.md');
  assert.equal(projectRelativePath('./core/a.py', '/work/grpo'), 'core/a.py');
  assert.equal(projectRelativePath('/work/grpo/core/a.py', '/work/grpo'), 'core/a.py');
  assert.throws(() => projectRelativePath('/etc/passwd', '/work/grpo'), /outside/);
  assert.throws(() => projectRelativePath('/work/grpo2/x', '/work/grpo'), /outside/);
  assert.throws(() => projectRelativePath('core/../../x', '/work/grpo'), /\.\./);
  assert.throws(() => projectRelativePath('~/.ssh/id_rsa', '/work/grpo'), /outside/);
});

test('guest ask (shared-group Q&A member): own conversation per task, tools locked to that task', async () => {
  const { faux, hub, host } = setup();
  await host.start();
  const listedOwners: unknown[] = [];
  const origList = hub.jobsList.bind(hub);
  (hub as unknown as { jobsList: (p: unknown) => Promise<unknown> }).jobsList = async (p: unknown) => {
    listedOwners.push((p as { owner?: unknown }).owner);
    return origList();
  };
  let inspectById = '';
  let guestContext = '';
  faux.setResponses([
    // 模型试图借 owner 参数看别的任务
    fauxAssistantMessage(fauxToolCall('ao_inspect', { owner: 't_secret' }), toolUse),
    // 按作业 ID 看一个不属于本任务的作业（假 hub 返回的作业没有 owner）
    fauxAssistantMessage(fauxToolCall('ao_inspect', { id: 'j1' }), toolUse),
    (context) => {
      inspectById = JSON.stringify(context.messages.at(-1));
      return fauxAssistantMessage('训练失败过一次。');
    },
    // 之后主人自己的提问：不应看到来宾对话的内容
    (context) => {
      guestContext = JSON.stringify(context);
      return fauxAssistantMessage('好的。');
    },
  ]);
  const answer = await host.ask('t_grpo', '训练怎么样了？', { guest: '张三' });
  assert.equal(answer, '训练失败过一次。');
  assert.deepEqual(listedOwners, ['t_grpo'], 'owner forced to the task, the model-supplied owner is ignored');
  assert.match(inspectById, /只能查看本任务的作业/);
  await host.ask('t_grpo', '我自己问一句');
  assert.doesNotMatch(guestContext, /训练怎么样了|张三/, "the owner's chat does not see the guest conversation");
  await host.close();
});

test('ao_read falls back to the task registration (folder + exec) when no duty run recorded them', async () => {
  const { faux, hub, host } = setup();
  await host.start();
  const reads: { exec: string; project: string; path: string }[] = [];
  hub.fileRead = async (p) => (reads.push({ exec: p.exec, project: p.project, path: p.path }), { text: 'h ∈ {0,1}', size: 9, truncated: false });
  hub.wsInfo = async (task) => ({ task, title: '论文', project: '/work/paper', exec: 'local-pc', present: false, grants: [], duties: [], requestWindowMinutes: 30, outputDirs: [] });
  let readResult = '';
  faux.setResponses([
    // 主人的问答对话：模型按提问头部给出任务 ID
    fauxAssistantMessage(fauxToolCall('ao_read', { path: 'idea.md', owner: 't_paper' }), toolUse),
    (context) => {
      readResult = JSON.stringify(context.messages.at(-1));
      return fauxAssistantMessage('h 只取 0 和 1。');
    },
  ]);
  // 只问过问题、从没值过班的任务（对话里没有项目根记录；以前报“没有已知的项目根”）
  assert.equal(await host.ask('t_paper', 'h 取值？'), 'h 只取 0 和 1。');
  assert.deepEqual(reads, [{ exec: 'local-pc', project: '/work/paper', path: 'idea.md' }]);
  assert.match(readResult, /h ∈ \{0,1\}/);
  assert.doesNotMatch(readResult, /没有已知的项目根/);
  await host.close();
});
