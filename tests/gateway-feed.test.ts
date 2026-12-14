// G2 端到端（gateway.md §10）：pi 会话提交作业 → 图形客户端经网关实时收到事件、changed、日志块 → 失败时收到桌面通知。
// 需要 dist/（ao-exec.mjs），测试开始时自动构建。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import type { GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let daemon: Daemon;
let pi: RpcPeer;
let home: string;
let info: GatewayInfoFile;

/** 用平台自带的 WebSocket，与浏览器/WebView 中的客户端相同的方式连接。 */
class GwClient {
  readonly ws: WebSocket;
  readonly notes: { method: string; params: Record<string, unknown> }[] = [];
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #id = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
      if (m.id !== undefined && this.#pending.has(m.id)) {
        const p = this.#pending.get(m.id)!;
        this.#pending.delete(m.id);
        if (m.error !== undefined) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      } else if (m.method !== undefined) {
        this.notes.push({ method: m.method, params: m.params ?? {} });
      }
    });
  }

  static async open(url: string): Promise<GwClient> {
    const ws = new WebSocket(url);
    await new Promise<void>((r, j) => {
      ws.addEventListener('open', () => r());
      ws.addEventListener('error', () => j(new Error('ws error')));
    });
    return new GwClient(ws);
  }

  call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.#id++;
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  async waitNote(pred: (n: { method: string; params: Record<string, unknown> }) => boolean, timeoutMs = 20_000): Promise<{ method: string; params: Record<string, unknown> }> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = this.notes.find(pred);
      if (hit !== undefined) return hit;
      if (Date.now() > deadline) throw new Error(`timeout; got ${this.notes.map((n) => n.method).join(',')}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  close(): void {
    this.ws.close();
  }
}

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  home = mkdtempSync(join(tmpdir(), 'ao-gw-feed-'));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 }, hub: { channels: { console: false }, notify: { whenPresent: false } }, gateway: { enabled: true } }),
  );
  daemon = await startDaemon(home, () => {});
  info = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile;
  pi = await connectLocal(socketAddress(home, 'hub'));
  await pi.call('session.hello', { sessionId: 'pi1', user: 'me', presence: 'away' });
});

after(async () => {
  pi.close();
  await daemon.shutdown('test');
});

async function uiClient(name: string): Promise<GwClient> {
  const c = await GwClient.open(info.url);
  await c.call('auth.hello', { token: info.token, client: 'local-ui', name });
  return c;
}

test('subscribe → live events and changed notifications for a job submitted from pi; logs.follow streams chunks', async () => {
  const ui = await uiClient('feed');
  const sub = await ui.call<{ subscription: string; seq: number }>('events.subscribe', { scope: 'all' });
  assert.match(sub.subscription, /^sub_/);
  const cwd = mkdtempSync(join(tmpdir(), 'ao-gw-cwd-'));
  const script = 'for (let i = 0; i < 6; i++) { console.log("line " + i); await new Promise((r) => setTimeout(r, 150)); }';
  const r = (await pi.call('run.submit', { name: 'stream', category: 'analysis', spec: { command: [process.execPath, '--input-type=module', '-e', script], cwd, launcher: 'local' } })) as { job: { id: string } };
  const job = r.job.id;

  const started = await ui.waitNote((n) => n.method === 'event' && (n.params['event'] as AoEvent).type === 'research.job.started' && (n.params['event'] as AoEvent).subject.job === job);
  assert.equal(started.params['subscription'], sub.subscription);
  await ui.waitNote((n) => n.method === 'changed' && n.params['kind'] === 'job' && n.params['id'] === job);

  const follow = await ui.call<{ stream: string; offset: number }>('logs.follow', { job, source: 'stdout', fromOffset: 0 });
  await ui.waitNote((n) => n.method === 'logs.chunk' && n.params['stream'] === follow.stream && String(n.params['text']).includes('line 5'));
  const text = ui.notes.filter((n) => n.method === 'logs.chunk' && n.params['stream'] === follow.stream).map((n) => String(n.params['text'])).join('');
  for (let i = 0; i < 6; i++) assert.equal(text.split(`line ${i}\n`).length - 1, 1, `line ${i} exactly once`);
  assert.deepEqual(await ui.call('logs.unfollow', { stream: follow.stream }), { ok: true });

  const terminal = await ui.waitNote((n) => n.method === 'event' && (n.params['event'] as AoEvent).type === 'research.job.terminal' && (n.params['event'] as AoEvent).subject.job === job);
  assert.equal((terminal.params['event'] as AoEvent).payload['state'], 'completed');
  ui.close();
});

test('sinceSeq replays missed events after a reconnect, without duplicates; scoped subscriptions filter', async () => {
  const first = await uiClient('replay-a');
  const s1 = await first.call<{ seq: number }>('events.subscribe', {});
  first.close();
  const cwd = mkdtempSync(join(tmpdir(), 'ao-gw-cwd-'));
  const r = (await pi.call('run.submit', { name: 'missed', category: 'analysis', spec: { command: [process.execPath, '-e', ''], cwd, launcher: 'local' } })) as { job: { id: string } };
  // 等它在 hub 落地（pi 会话离开：事件进摘要，仍然有 seq）
  const deadline = Date.now() + 20_000;
  for (;;) {
    const d = (await pi.call('events.claim', { limit: 100 })) as { events: AoEvent[] };
    await pi.call('events.ack', { ids: d.events.map((e) => e.id) });
    const list = (await pi.call('jobs.list', { limit: 20 })) as { jobs: { id: string; state: string }[] }[];
    if (list.flatMap((x) => x.jobs).some((j) => j.id === r.job.id && j.state === 'completed')) break;
    if (Date.now() > deadline) throw new Error('job did not finish');
    await new Promise((res) => setTimeout(res, 100));
  }
  await new Promise((res) => setTimeout(res, 500));

  const second = await uiClient('replay-b');
  const other = await second.call<{ subscription: string }>('events.subscribe', { scope: { job: 'j_does_not_exist' } });
  const s2 = await second.call<{ subscription: string; seq: number }>('events.subscribe', { scope: { job: r.job.id }, sinceSeq: s1.seq });
  await second.waitNote((n) => n.method === 'event' && (n.params['event'] as AoEvent).type === 'research.job.terminal');
  const mine = second.notes.filter((n) => n.method === 'event' && n.params['subscription'] === s2.subscription).map((n) => n.params['event'] as AoEvent);
  assert.ok(mine.every((e) => e.subject.job === r.job.id), 'job scope');
  assert.equal(new Set(mine.map((e) => e.seq)).size, mine.length, 'no duplicates');
  assert.ok(mine.every((e) => e.seq > s1.seq));
  assert.equal(second.notes.filter((n) => n.params['subscription'] === other.subscription).length, 0);
  await assert.rejects(second.call('events.subscribe', { scope: { nope: 1 } }), /scope must be/);
  second.close();
});

test('desktop channel: notifications sent while no client is connected are replayed to the next one', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'ao-gw-cwd-'));
  await pi.call('run.submit', { name: 'offline-fail', category: 'analysis', spec: { command: [process.execPath, '-e', 'process.exit(6)'], cwd, launcher: 'local' } });
  // 没有客户端连着：等它失败并经过发件箱
  await new Promise((r) => setTimeout(r, 3_000));
  const ui = await uiClient('late');
  const n = await ui.waitNote((x) => x.method === 'notification' && String(x.params['title']).includes('offline-fail'));
  assert.equal(n.params['backlog'], true);
  ui.close();
});

test('desktop channel: a failure while the UI is in the tray becomes a notification; a present UI suppresses phone pushes', async () => {
  const ui = await uiClient('tray');
  await ui.call('session.hello', { sessionId: 'ui:tray', kind: 'ui', presence: 'away', name: '桌面客户端' });
  const cwd = mkdtempSync(join(tmpdir(), 'ao-gw-cwd-'));
  await pi.call('run.submit', { name: 'will-fail', category: 'analysis', spec: { command: [process.execPath, '-e', 'process.exit(4)'], cwd, launcher: 'local' } });
  const n = await ui.waitNote((x) => x.method === 'notification' && String(x.params['title']).includes('will-fail'));
  assert.equal(n.params['severity'], 'error');

  // 客户端回到前台：同一用户在电脑前，失败不再推送到任何渠道
  await ui.call('session.presence', { presence: 'present' });
  const before = ui.notes.filter((x) => x.method === 'notification').length;
  await pi.call('run.submit', { name: 'quiet-fail', category: 'analysis', spec: { command: [process.execPath, '-e', 'process.exit(5)'], cwd, launcher: 'local' } });
  await ui.call('events.subscribe', { sinceSeq: 0 });
  await ui.waitNote((x) => x.method === 'event' && (x.params['event'] as AoEvent).type === 'research.job.terminal' && (x.params['event'] as AoEvent).payload['name'] === 'quiet-fail');
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(ui.notes.filter((x) => x.method === 'notification').length, before);
  ui.close();
});
