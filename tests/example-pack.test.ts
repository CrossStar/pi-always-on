// 示例包 examples/packs/coop（骨架）：经注册表接入真实 daemon，走网关调用每个方法并按它自己的 schema 校验结果，
// 事件进 hub 的事件流、有中文描述，hub 经 ctx.call 调执行端方法写文件；config.json 没写 coop 时方法返回 -32004。
// 这也是 ao-desk 仓库 docs/new-pack.md 里代码的出处。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import type { TSchema } from 'typebox';
import type { GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { COOP_PACK } from '../examples/packs/coop/pack.ts';
import { COOP_METHODS, CoopEvents } from '../examples/packs/coop/schema.ts';
import { Ui } from './fixtures/relay-clients.ts';

const schemas = COOP_METHODS as Record<string, { params: TSchema; result: TSchema }>;

function check(schema: TSchema, value: unknown, what: string): void {
  if (Value.Check(schema, value)) return;
  assert.fail(`${what} does not match its schema: ${[...Value.Errors(schema, value)].slice(0, 3).map((e) => `${e.instancePath} ${e.message}`).join('; ')}\n${JSON.stringify(value)}`);
}

async function open(packs: string[] | undefined): Promise<{ d: Daemon; ui: Ui; home: string }> {
  const home = mkdtempSync(join(tmpdir(), 'ao-coop-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'here', roles: ['hub', 'exec'], gateway: { enabled: true }, hub: { channels: { console: false } }, ...(packs === undefined ? {} : { packs }) }));
  const d = await startDaemon(home, () => {}, { extraPacks: [COOP_PACK] });
  const ui = await Ui.open(JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile, 'coop-test');
  await ui.call('session.hello', { sessionId: 'ui:coop', kind: 'ui' });
  return { d, ui, home };
}

test('example pack coop: registered, enabled by config, every method answers per its schema; events and exec calls work', async () => {
  const { d, ui } = await open(['research', 'docs', 'coop']);
  const covered = new Set<string>();
  const call = async <T>(method: string, params: unknown): Promise<T> => {
    const s = schemas[method];
    assert.ok(s !== undefined, `${method} has a schema`);
    check(s.params, params, `params of ${method}`);
    const r = await ui.call<T>(method, params);
    check(s.result, r, `result of ${method}`);
    covered.add(method);
    return r;
  };
  try {
    const described = await ui.call<{ methods: string[] }>('api.describe');
    for (const m of Object.keys(COOP_METHODS)) assert.ok(described.methods.includes(m), m);

    const task = await ui.call<{ id: string; project: string }>('tasks.create', { title: '月度协调会', project: mkdtempSync(join(tmpdir(), 'ao-coop-ws-')) });
    await ui.call('tasks.use', { task: task.id });
    const m = await call<{ id: string; owner: string; round: number }>('coop.meetings.create', { title: '月度协调会', participants: [{ name: '张三' }, { name: '李四', contact: 'lisi@example.com' }] });
    assert.equal(m.owner, task.id, 'a meeting belongs to the caller’s workspace');
    assert.equal(m.round, 0);
    await call('coop.questions.add', { meeting: m.id, text: '下月预算怎么分？' });
    const listed = await call<{ id: string }[]>('coop.meetings.list', {});
    assert.deepEqual(listed.map((x) => x.id), [m.id]);
    const got = await call<{ questions: { text: string }[] }>('coop.meetings.get', { id: m.id });
    assert.deepEqual(got.questions.map((q) => q.text), ['下月预算怎么分？']);
    const r = await call<{ round: number; questions: number }>('coop.rounds.open', { meeting: m.id });
    assert.deepEqual([r.round, r.questions], [1, 1]);

    // 事件进 hub 的事件流（owner 为工作区），包给出中文描述
    const events = d.hub!.store.eventsForOwner(task.id, 0, 100).filter((e) => e.type === CoopEvents.roundOpened);
    assert.equal(events.length, 1);
    assert.deepEqual(COOP_PACK.hub!({} as never).describeEvent?.(events[0]!, {} as never), { icon: 'wait', text: '「月度协调会」开始第 1 轮（1 个问题）', ref: { type: 'meeting', id: m.id } });

    // hub → 执行端：纪要写在工作区所在的机器上
    const w = await call<{ path: string; bytes: number }>('coop.minutes.write', { meeting: m.id, dir: task.project });
    assert.equal(w.path, join(task.project, `${m.id}.md`));
    assert.match(readFileSync(w.path, 'utf8'), /^# 月度协调会\n\n参与者：张三、李四\n轮次：1\n\n## 问题\n1\. 下月预算怎么分？\n$/);
    await assert.rejects(ui.call('coop.minutes.write', { meeting: m.id, dir: 'relative/dir' }), /existing absolute folder/);
    await assert.rejects(ui.call('coop.meetings.get', { id: 'mtg_nope' }), /unknown meeting/);

    assert.deepEqual([...covered].sort(), Object.keys(COOP_METHODS).sort(), 'every coop method covered');
  } finally {
    ui.close();
    await d.shutdown('test');
  }
});

test('example pack coop: registered but not in config.packs → -32004, not described; its exec method is still served', async () => {
  const { d, ui, home } = await open(undefined);
  try {
    const described = await ui.call<{ methods: string[] }>('api.describe');
    for (const m of Object.keys(COOP_METHODS)) assert.ok(!described.methods.includes(m), m);
    await assert.rejects(ui.call('coop.meetings.list', {}), /包“协作”（coop）未启用/);
    // 执行端总是注册全部包的方法（执行节点不知道 hub 启用了哪些包）
    const r = await d.hub!.callExec<{ path: string }>('here', 'exec.coop.minutes.write', { dir: home, name: 'x.md', text: 'hi' });
    assert.ok(existsSync(r.path));
  } finally {
    ui.close();
    await d.shutdown('test');
  }
});
