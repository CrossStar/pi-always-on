// ao_timer command：到点在 exec 上运行命令（替代旧插件的 bg_schedule）。
// 覆盖：提交为普通作业、上一次未结束时跳过、成功结束不叫醒、失败叫醒、提交失败时报错事件。

import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { ResearchHubPack } from '../src/packs/research/hub-pack.ts';
import { EventTypes, wantsWake } from '../src/kernel/domain/event.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

before(() => {
  if (!existsSync(join(ROOT, 'dist', 'BUNDLE_SHA256'))) execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
});

async function until<T>(f: () => T | undefined, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('command timers run as jobs, skip overlaps, stay silent on success and wake on failure', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-cmd-timer-'));
  const exec = new ExecService({
    origin: 'local',
    dbPath: join(dir, 'exec.db'),
    runsRoot: join(dir, 'runs'),
    aoExec: { node: process.execPath, script: join(ROOT, 'dist', 'runtime', 'ao-exec.mjs') },
    logLibDir: join(ROOT, 'lib', 'bash'),
    settleMs: 50,
    tickMs: 50,
    probeIntervalMs: 0,
  });
  const pushed: string[] = [];
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { local: inProcessOpener(exec.handlers(), 'local') },
    defaultExec: 'local',
    channels: [{ name: 'feishu', remote: true, send: async (c) => void pushed.push(c.title) }],
    packs: [new ResearchHubPack()],
    reports: { daily: null, weekly: null },
    notify: { level: 'all', whenPresent: true },
  });
  try {
    exec.start();
    await hub.start();
    // 在线的会话：用来检查例行运行不进它的队列、失败才进
    const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
    await hub.handlers().get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
    const t0 = Date.now();
    // 每分钟运行一次、每次 1.5 秒
    const slow = hub.timers.create({ owner: 's1', user: 'u', kind: 'command', cron: '* * * * *', text: 'slow ping', command: { command: [process.execPath, '-e', 'setTimeout(() => {}, 1500)'], cwd: dir } }, t0);
    await hub.tick(slow.dueAt + 1);
    const first = hub.timers.get(slow.id)!.lastJob!;
    assert.equal(first.exec, 'local');
    // 下一次到点时上一次还在跑：跳过，不提交新作业
    await hub.tick(slow.dueAt + 60_001);
    assert.equal(hub.timers.get(slow.id)!.lastJob!.id, first.id);
    // 例行运行不进会话：开始和成功结束都只记进摘要（会话 s1 在线，但它的队列里没有这些事件）
    const startEv = await until(() => hub.store.eventsSinceTime(0).find((e) => e.type === EventTypes.jobStarted && e.subject.job === first.id));
    assert.equal(startEv.payload['timer'], slow.id);
    // 成功结束：结束事件带定时器 ID，且不叫醒
    const done = await until(() => hub.store.eventsSinceTime(0).find((e) => e.type === EventTypes.jobTerminal && e.subject.job === first.id));
    assert.equal(done.payload['timer'], slow.id);
    assert.equal(done.payload['state'], 'completed');
    assert.equal(wantsWake(done), false);
    assert.equal(hub.store.pendingCount('session:s1'), 0, 'routine runs stay out of the session');
    // 也不推送到渠道，哪怕通知层级是 all、在场也推
    assert.equal(pushed.filter((t) => t.includes('slow ping')).length, 0);

    // 失败：叫醒
    const bad = hub.timers.create({ owner: 's1', user: 'u', kind: 'command', in: '1s', text: 'bad', command: { command: [process.execPath, '-e', 'process.exit(3)'], cwd: dir } }, t0);
    await hub.tick(bad.dueAt + 1);
    const badJob = hub.timers.get(bad.id)!.lastJob!.id;
    const failed = await until(() => hub.store.eventsSinceTime(0).find((e) => e.type === EventTypes.jobTerminal && e.subject.job === badJob));
    assert.equal(failed.payload['state'], 'failed');
    assert.equal(wantsWake(failed), true);
    await until(() => (hub.store.pendingCount('session:s1') > 0 ? true : undefined));
    // 失败照常推送（对照：例行成功一条都没推）
    await hub.tick(Date.now());
    assert.ok(pushed.some((t) => t.includes('bad')), `failure pushed: ${pushed.join(' | ')}`);
    assert.equal(pushed.filter((t) => t.includes('slow ping')).length, 0);

    // 提交失败（exec 不存在）：发出错误事件
    const lost = hub.timers.create({ owner: 's1', user: 'u', kind: 'command', in: '1s', text: 'nowhere', command: { exec: 'mars', command: 'true', cwd: dir } }, t0);
    await hub.tick(lost.dueAt + 1);
    const err = hub.store.eventsSinceTime(0).find((e) => e.type === EventTypes.timerDue && e.subject.timer === lost.id);
    assert.equal(err?.severity, 'error');
    assert.match(String(err?.payload['error']), /unknown exec "mars"/);
  } finally {
    await hub.close();
    exec.close();
  }
});
