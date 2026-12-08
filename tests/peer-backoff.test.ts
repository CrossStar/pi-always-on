import assert from 'node:assert/strict';
import test from 'node:test';
import { PeerLink } from '../src/kernel/hub/peers.ts';

test('peer link: after a failed connect, calls during the backoff fail fast instead of opening new connections (no reconnect storm when the peer is broken)', async () => {
  let clock = 1_000_000;
  let opens = 0;
  const link = new PeerLink({
    name: 'moon',
    open: async () => {
      opens += 1;
      throw new Error('bundle install on moon failed: Communication error on send');
    },
    cursor: () => 0,
    onEvents: () => undefined,
    onState: () => undefined,
    minBackoffMs: 1_000,
    now: () => clock,
  });
  try {
    await link.start();
    assert.equal(opens, 1);
    // 退避期间：status 刷新等按需调用不另起连接，直接报上一次的错
    for (let i = 0; i < 20; i++) await assert.rejects(link.call('exec.jobs'), /not connected \(next retry in 1s\): bundle install on moon failed/);
    assert.equal(opens, 1, 'no new connection attempts during the backoff');
    // 退避时间过了：按需调用可以再试一次
    clock += 1_500;
    await assert.rejects(link.call('exec.jobs'), /not connected/);
    assert.equal(opens, 2);
    // 再失败：退避翻倍
    clock += 1_500;
    await assert.rejects(link.call('exec.jobs'), /next retry in 1s|next retry in 2s/);
    assert.equal(opens, 2);
  } finally {
    link.close();
  }
});

test('rpc: an 18 MB request (a 13 MB video for ao_share, base64) goes through; an oversized one is refused before sending and the connection stays up', async () => {
  const { RpcPeer } = await import('../src/kernel/rpc/peer.ts');
  const { Duplex } = await import('node:stream');
  // 一对互相连着的流
  let aSide: InstanceType<typeof Duplex>;
  let bSide: InstanceType<typeof Duplex>;
  aSide = new Duplex({ read() {}, write(chunk, _e, cb) { bSide.push(chunk); cb(); } });
  bSide = new Duplex({ read() {}, write(chunk, _e, cb) { aSide.push(chunk); cb(); } });
  const server = new RpcPeer(bSide, new Map([['echo.size', (p: unknown) => ({ n: String((p as { data: string }).data).length })]]), 'server');
  const client = new RpcPeer(aSide, new Map(), 'hub');
  try {
    const big = 'x'.repeat(18 * 1024 * 1024);
    assert.deepEqual(await client.call('echo.size', { data: big }, { timeoutMs: 30_000 }), { n: big.length });
    await assert.rejects(client.call('echo.size', { data: 'x'.repeat(41 * 1024 * 1024) }), /message too large \(41\.0 MB; at most 40 MB/);
    assert.equal(client.isClosed, false, 'still connected');
    assert.deepEqual(await client.call('echo.size', { data: 'ok' }), { n: 2 });
  } finally {
    client.close();
    server.close();
  }
});
