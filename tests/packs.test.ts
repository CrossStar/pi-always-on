// 领域包可选（config.json 的 packs）：默认 research + docs（与以前相同）；没加载的包的方法返回 -32004 且不在 api.describe 里，
// 它的 agent 工具从工作区 agent 的工具集里去掉；模型设置（docs.models.*）属于内核，任何组合下都可用；
// 内核（src/kernel）不引用 src/packs，领域包只经 packs/registry.ts 接入；产品设置 hub.workspaceDirName。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PACKS, DEFAULT_WORKSPACE_DIR_NAME, loadConfig } from '../src/kernel/common/config.ts';
import { connectLocal, RpcError, RpcErrorCode, socketAddress } from '../src/kernel/rpc/peer.ts';
import type { GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import { METHODS } from '../src/sdk/protocol.ts';
import { BUILTIN_PACKS, selectPacks } from '../src/packs/registry.ts';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { agentOps } from '../src/runtime/agent-hub-api.ts';
import { Ui } from './fixtures/relay-clients.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function homeWith(config: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), 'ao-packs-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'here', roles: ['hub', 'exec'], gateway: { enabled: true }, hub: { channels: { console: false } }, ...config }));
  return home;
}

async function withDaemon(config: Record<string, unknown>, fn: (d: Daemon, ui: Ui, home: string) => Promise<void>): Promise<void> {
  const home = homeWith(config);
  const d = await startDaemon(home, () => {});
  const ui = await Ui.open(JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile, 'packs-test');
  try {
    await ui.call('session.hello', { sessionId: 'ui:packs', kind: 'ui' });
    await fn(d, ui, home);
  } finally {
    ui.close();
    await d.shutdown('test');
  }
}

const schemaMethods = (prefix: string): string[] => Object.keys(METHODS).filter((m) => m.startsWith(prefix));
const MODEL_METHODS = schemaMethods('docs.models.');

test('config: packs default to research + docs; validated; hub.workspaceDirName defaults to ao-desk and must be one folder name', () => {
  assert.deepEqual(DEFAULT_PACKS, ['research', 'docs']);
  assert.deepEqual(loadConfig(homeWith({})).packs, ['research', 'docs']);
  assert.deepEqual(loadConfig(homeWith({ packs: [] })).packs, []);
  assert.deepEqual(loadConfig(homeWith({ packs: ['docs', 'docs'] })).packs, ['docs']);
  assert.throws(() => loadConfig(homeWith({ packs: 'docs' })), /packs must be a list/);
  assert.throws(() => loadConfig(homeWith({ packs: ['Docs!'] })), /packs must be a list/);
  assert.equal(DEFAULT_WORKSPACE_DIR_NAME, 'ao-desk');
  assert.equal(loadConfig(homeWith({})).hub.workspaceDirName, 'ao-desk');
  assert.equal(loadConfig(homeWith({ hub: { workspaceDirName: 'My Agent' } })).hub.workspaceDirName, 'My Agent');
  for (const bad of ['a/b', '..', '', ' x', 'c:\\d']) assert.throws(() => loadConfig(homeWith({ hub: { workspaceDirName: bad } })), /workspaceDirName/, bad);
  assert.throws(() => selectPacks(['nope']), /unknown pack\(s\) nope; available: research, docs/);
  assert.deepEqual(selectPacks(['docs']).disabled.map((d) => d.name), ['research']);
  assert.deepEqual(BUILTIN_PACKS.find((d) => d.name === 'docs')?.agentTools, ['ws_batch']);
});

test('kernel boundary: nothing under src/kernel imports src/packs (packs come in through packs/registry.ts)', () => {
  const offenders: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && /from\s+['"][^'"]*\/packs\//.test(readFileSync(p, 'utf8'))) offenders.push(relative(root, p));
    }
  };
  walk(join(root, 'src', 'kernel'));
  assert.deepEqual(offenders, []);
});

test('default packs: research.* and docs.* are served and described (unchanged behaviour)', async () => {
  await withDaemon({}, async (d, ui) => {
    const described = await ui.call<{ methods: string[] }>('api.describe');
    for (const m of [...schemaMethods('research.'), ...schemaMethods('docs.')]) assert.ok(described.methods.includes(m), m);
    assert.deepEqual(await ui.call('docs.batch.list', {}), []);
    assert.equal(d.hub?.hasPack('docs'), true);
    assert.equal(d.hub?.hasPack('research'), true);
  });
});

test('packs: [] → kernel only: pack methods answer -32004 and are not described; models stay available; ws_batch is hidden from the agent', async () => {
  await withDaemon({ packs: [] }, async (d, ui, home) => {
    const described = await ui.call<{ methods: string[] }>('api.describe');
    const packMethods = [...schemaMethods('research.'), ...schemaMethods('docs.')].filter((m) => !m.startsWith('docs.models.'));
    assert.ok(packMethods.length > 10);
    for (const m of packMethods) assert.ok(!described.methods.includes(m), `${m} must not be described`);
    for (const m of MODEL_METHODS) assert.ok(described.methods.includes(m), `${m} stays available`);
    for (const m of ['tasks.create', 'run.submit', 'jobs.list', 'agent.model.get', 'plugins.list']) assert.ok(described.methods.includes(m), m);
    await assert.rejects(ui.call('docs.batch.list', {}), /包“批量处理”（docs）未启用/);
    await assert.rejects(ui.call('research.matrix.list', {}), /包“科研流水线”（research）未启用/);
    // 本机 socket（pi）：同样的错误码
    const pi = await connectLocal(socketAddress(home, 'hub'));
    try {
      await pi.call('session.hello', { sessionId: 'p', user: 'me' });
      await assert.rejects(pi.call('docs.batch.create', { name: 'x', instruction: 'y', schema: {} }), (e: unknown) => e instanceof RpcError && e.code === RpcErrorCode.notEnabled);
      await assert.rejects(pi.call('research.autonomy.off', {}), (e: unknown) => e instanceof RpcError && e.code === RpcErrorCode.notEnabled);
    } finally {
      pi.close();
    }
    // 模型设置是内核的：设好之后 agent 宿主的配置里带上 hiddenTools
    const providers = await ui.call<{ id: string }[]>('docs.models.providers', {});
    assert.ok(providers.some((p) => p.id === 'deepseek'));
    await ui.call('docs.models.set', { provider: 'custom', model: 'm1', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-packs-test' });
    assert.equal(((await ui.call<{ model?: string }>('docs.models.get', {})) as { model?: string }).model, 'm1');
    const host = d.hub?.config.agentHostConfigFn?.();
    assert.deepEqual(host?.['hiddenTools'], ['ws_batch']);
    assert.equal(d.hub?.hasPack('docs'), false);
    // 旧的 agent 宿主不认 hiddenTools、仍调批量处理：hub 说明包没启用
    const t = await ui.call<{ id: string }>('tasks.create', { title: '无批量处理', project: mkdtempSync(join(tmpdir(), 'ao-packs-ws-')) });
    await assert.rejects(agentOps(d.hub!).wsAct({ task: t.id, action: { kind: 'batch.create', name: 'n', instruction: 'i', schema: { type: 'object', properties: {} }, dir: '.' } as never }), /包“批量处理”（docs）未启用/);
  });
});

test('packs: ["docs"] → research off, docs on; the agent keeps ws_batch', async () => {
  await withDaemon({ packs: ['docs'] }, async (d, ui) => {
    const described = await ui.call<{ methods: string[] }>('api.describe');
    assert.ok(described.methods.includes('docs.batch.create'));
    assert.ok(!described.methods.includes('research.matrix.list'));
    await assert.rejects(ui.call('research.pipeline.status', { brief: 'b' }), /research）未启用/);
    await ui.call('docs.models.set', { provider: 'custom', model: 'm1', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-packs-test' });
    assert.equal(d.hub?.config.agentHostConfigFn?.()?.['hiddenTools'], undefined);
  });
});

test('unknown pack names stop the daemon with the list of available packs', async () => {
  await assert.rejects(startDaemon(homeWith({ packs: ['research', 'meetings'] }), () => {}), /unknown pack\(s\) meetings; available: research, docs/);
});
