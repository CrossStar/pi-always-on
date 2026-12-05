// 端到端：任务的会话离线 → 作业失败 → hub 把事件交给后台 agent → agent（faux 模型）查看作业、
// 往项目 EXPERIMENTS.md 追加记录。exec、hub、agent 宿主都是真实实现，只有模型是 faux。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { connectLocal, listen, socketAddress } from '../src/kernel/rpc/peer.ts';
import { createAgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('offline task: failure is diagnosed by the background agent and recorded in EXPERIMENTS.md', async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  const home = mkdtempSync(join(tmpdir(), 'ao-agent-e2e-'));
  const project = mkdtempSync(join(tmpdir(), 'ao-agent-proj-'));
  writeFileSync(join(project, 'EXPERIMENTS.md'), '# 实验记录\n');

  const exec = new ExecService({
    origin: 'local',
    dbPath: join(home, 'exec.db'),
    runsRoot: join(home, 'runs'),
    aoExec: { node: process.execPath, script: join(root, 'dist/runtime/ao-exec.mjs') },
    logLibDir: join(root, 'lib'),
    tickMs: 100,
    settleMs: 50,
  });
  exec.start();
  cleanups.push(() => exec.close());
  const hub = new HubService({
    dbPath: join(home, 'hub.db'),
    execs: { local: inProcessOpener(exec.handlers(), 'local') },
    defaultExec: 'local',
    packs: [new ResearchHubPack()],
    agentEnabled: true,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
  });
  await hub.start();
  cleanups.push(() => hub.close());
  const server = await listen(socketAddress(home, 'hub'), hub.handlers());
  cleanups.push(() => server.close());

  const faux = fauxProvider({ models: [{ id: 'triage-1' }, { id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const toolUse = { stopReason: 'toolUse' as const };
  let inspected = '';
  faux.setResponses([
    (context) => {
      inspected = JSON.stringify(context);
      return fauxAssistantMessage(fauxToolCall('ao_inspect', { id: jobId, log: 'tail', maxBytes: 4000 }), toolUse);
    },
    fauxAssistantMessage(fauxToolCall('ao_ledger_append', { text: '## train 失败（代码错误）\n证据：stderr `KeyError: lr`。按交代单只记录，不重跑。' }), toolUse),
    fauxAssistantMessage('已记录。'),
  ]);
  const host = createAgentHost(
    { storageDir: join(home, 'agent'), models: { default: { model: 'faux/triage-1' }, roles: { chat: { model: 'faux/chat-1' } } } },
    inProcessAgentHubApi(hub),
    { models, storage: 'memory' },
  );
  await host.start();
  cleanups.push(() => host.close());

  // 会话：建任务、交代单，提交一个会失败的作业，然后离线
  const session = await connectLocal(socketAddress(home, 'hub'));
  await session.call('session.hello', { sessionId: 's-offline', user: 'me', cwd: project, name: '复现' });
  const task = (await session.call('tasks.create', { title: '复现 GRPO' })) as { id: string };
  const brief = (await session.call('duties.create', { title: '第一轮', fields: { goal: '复现 Table 2', onFailure: { code: '只记录，不重跑' } } })) as { id: string };
  let jobId = '';
  const sub = (await session.call('run.submit', {
    name: 'train',
    category: 'analysis',
    brief: brief.id,
    spec: { command: [process.execPath, '-e', 'process.stderr.write("KeyError: lr\\n"); process.exit(1)'], cwd: project, launcher: 'local' },
  })) as { job: { id: string; owner: string } };
  jobId = sub.job.id;
  assert.equal(sub.job.owner, task.id);
  session.close();

  const ticker = setInterval(() => void hub.tick(), 100);
  cleanups.push(() => clearInterval(ticker));
  await until(() => readFileSync(join(project, 'EXPERIMENTS.md'), 'utf8').includes('ao-agent'), 'ledger entry from the agent');
  const ledger = readFileSync(join(project, 'EXPERIMENTS.md'), 'utf8');
  assert.match(ledger, /model=faux\/triage-1/);
  assert.match(ledger, /KeyError: lr/);
  assert.match(inspected, /复现 Table 2/, 'duty brief is in the agent input');
  // 事件已确认：agent 队列为空
  await until(() => hub.store.pendingCount('agent') === 0, 'agent queue drained');

  // 从会话向后台 agent 提问（/ao agent ask）
  hub.agent = host;
  faux.setResponses([fauxAssistantMessage('train 因为配置里缺少 lr 键而失败（KeyError: lr）。')]);
  const asker = await connectLocal(socketAddress(home, 'hub'));
  await asker.call('session.hello', { sessionId: 's-ask', user: 'me', cwd: project });
  const r = (await asker.call('agent.ask', { question: 'train 为什么失败？' }, { timeoutMs: 30_000 })) as { answer: string };
  assert.match(r.answer, /KeyError: lr/);
  const st = (await asker.call('agent.status')) as { enabled: boolean };
  assert.equal(st.enabled, true);
  asker.close();
});
