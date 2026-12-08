// 没加载的领域包的 agent 工具（hub 下发 hiddenTools）：工作区 agent 的工具集里没有它们，系统提示里说明（faux 模型看到的请求）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { createAgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function fakePeer(state: Record<string, unknown> = {}): { peer: RpcPeer } {
  const peer = { state: new Map<string, unknown>(Object.entries(state)), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return { peer };
}

async function until(fn: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('hiddenTools: the workspace agent does not get the tools of packs that are not loaded', async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  const hubHome = mkdtempSync(join(tmpdir(), 'ao-hidden-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-hidden-exec-'));
  const exec = new ExecService({ origin: 'local', dbPath: join(execHome, 'exec.db'), runsRoot: join(execHome, 'runs'), aoExec: { node: process.execPath, script: join(root, 'dist/runtime/ao-exec.mjs') }, logLibDir: join(root, 'lib'), tickMs: 100, settleMs: 50 });
  exec.start();
  const hub = new HubService({
    dbPath: join(hubHome, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...agentToolHandlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
    agentEnabled: true,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
    packs: [],
  });
  await hub.start();
  const faux = fauxProvider({ models: [{ id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const host = createAgentHost({ storageDir: join(hubHome, 'agent'), models: { default: { model: 'faux/chat-1' } }, hiddenTools: ['ws_batch'] }, inProcessAgentHubApi(hub), { models, storage: 'memory', retry: { maxRetries: 0 } });
  await host.start();
  hub.agent = hub.agentDuty.port();
  try {
    const handlers = hub.handlers();
    const call = async <T>(fp: { peer: RpcPeer }, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
    const pi = fakePeer();
    const ui = fakePeer({ clientClass: 'local-ui' });
    await call(pi, 'session.hello', { sessionId: 's_pi', user: 'owner', presence: 'away', cwd: hubHome });
    await call(ui, 'session.hello', { sessionId: 'ui:main', kind: 'ui', presence: 'away' });
    const task = (await call<{ id: string }>(pi, 'tasks.create', { title: '没有批量处理', project: mkdtempSync(join(tmpdir(), 'ao-hidden-proj-')) })).id;
    // 提供方收到的请求：工具声明在系统消息的 toolsAdded 里
    type Seen = { messages: { role: string; toolsAdded?: { name: string }[] }[] };
    let seen: Seen | undefined;
    faux.setResponses(
      Array.from({ length: 4 }, () => (context: unknown) => {
        const ctx = context as Seen;
        if (JSON.stringify(ctx).includes(`task=\\"${task}\\"`)) seen = ctx;
        return fauxAssistantMessage('好的。');
      }),
    );
    await call(ui, 'agent.post', { task, text: '你好' });
    await until(() => hub.conversation.history(task, undefined, 50).messages.some((m) => m.role === 'agent'), 'agent reply');
    const names = (seen?.messages ?? []).flatMap((m) => (m.role === 'system' ? (m.toolsAdded ?? []).map((t) => t.name) : []));
    assert.ok(names.includes('ws_run') && names.includes('ws_timer'), names.join(','));
    assert.ok(!names.includes('ws_batch'), 'ws_batch is hidden');
    assert.match(JSON.stringify(seen), /这个部署没有启用以下工具，忽略上文对它们的说明：ws_batch/);
    await host.whenSettled();
  } finally {
    await host.close();
    await new Promise((r) => setTimeout(r, 100));
    await hub.close();
    exec.close();
  }
});
