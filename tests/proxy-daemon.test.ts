// daemon 经代理连中继：配置 proxy 后 hub 的出站连接走代理；setup.proxy.set 改成直连后立即重连且不再经过代理。
// 中继地址用一个不存在的域名（relay.test），只有代理知道它指向本机——证明连接确实经过代理。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect, type Socket } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress } from '../src/kernel/rpc/peer.ts';
import { FakeRelay } from './fixtures/fake-relay.ts';

async function mappingProxy(hosts: Record<string, string>): Promise<{ port: number; targets: string[]; close(): void }> {
  const targets: string[] = [];
  const server = createServer((client: Socket) => {
    let head = Buffer.alloc(0);
    const onData = (c: Buffer): void => {
      head = Buffer.concat([head, c]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const m = /^CONNECT (\S+):(\d+) HTTP/.exec(head.subarray(0, end).toString());
      if (m === null) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      targets.push(`${m[1]}:${m[2]}`);
      const upstream = connect(Number(m[2]), hosts[m[1]!] ?? m[1]!, () => {
        client.write('HTTP/1.1 200 OK\r\n\r\n');
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
    client.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { port: (server.address() as { port: number }).port, targets, close: () => server.close() };
}

async function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('hub reaches the relay through the configured proxy; switching to direct reconnects without it', async () => {
  const relay = await new FakeRelay().start();
  const relayPort = Number(new URL(relay.url).port);
  const proxy = await mappingProxy({ 'relay.test': '127.0.0.1' });
  const home = mkdtempSync(join(tmpdir(), 'ao-proxy-daemon-'));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ origin: 'local', roles: ['hub'], hub: { channels: { console: false } }, relay: { url: `ws://relay.test:${relayPort}/v1` }, proxy: `http://127.0.0.1:${proxy.port}` }),
  );
  const daemon = await startDaemon(home, () => {});
  try {
    await waitFor(() => relay.hubs.size === 1);
    assert.deepEqual(proxy.targets, [`relay.test:${relayPort}`]);
    const pi = await connectLocal(socketAddress(home, 'hub'));
    await pi.call('session.hello', { sessionId: 'p', user: 'me' });
    const status = (await pi.call('setup.proxy.get', {})) as { proxy: string; source: string; effectiveForRelay: string };
    assert.equal(status.source, 'config');
    assert.equal(status.effectiveForRelay, `http://127.0.0.1:${proxy.port}`);
    assert.equal(process.env['AO_PROXY'], `http://127.0.0.1:${proxy.port}`, 'batch jobs inherit the proxy');
    const t = (await pi.call('setup.proxy.test', {})) as { ok: boolean; proxy: string };
    assert.equal(t.ok, true);

    // 改为直连：配置写回，立即重连（relay.test 直连解析不到 → 连不上，证明不再走代理）
    const before = proxy.targets.length;
    await pi.call('setup.proxy.set', { proxy: 'direct' });
    assert.equal((JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as { proxy: string }).proxy, 'direct');
    await waitFor(() => relay.hubs.size === 0);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(proxy.targets.length, before, 'nothing goes through the proxy after switching to direct');
    assert.equal(process.env['AO_PROXY'], 'direct');
    pi.close();
  } finally {
    await daemon.shutdown('test');
    await relay.close();
    proxy.close();
    delete process.env['AO_PROXY'];
  }
});
