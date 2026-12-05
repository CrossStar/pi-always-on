// 本机网关（gateway.md §2–§3，里程碑 G1）：握手校验、令牌、信任等级、帧协议、gateway.json、daemon 接线。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { request } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway, type Gateway, type GatewayInfoFile } from '../src/kernel/gateway/server.ts';
import { encodeClientFrame } from '../src/kernel/gateway/websocket.ts';
import { RpcErrorCode, type Handler } from '../src/kernel/rpc/peer.ts';
import { startDaemon } from '../src/runtime/daemon.ts';

const TOKEN = 'test-token-0123456789';

function handlers(): Map<string, Handler> {
  return new Map<string, Handler>([
    ['echo', (p) => p],
    ['whoami', (_p, { peer }) => ({ cls: peer.state.get('clientClass') ?? null })],
  ]);
}

async function withGateway(fn: (gw: Gateway, home: string) => Promise<void>, extra: Partial<Parameters<typeof startGateway>[0]> = {}): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'ao-gw-'));
  const gw = await startGateway({ home, handlers: handlers(), token: TOKEN, websocket: { pingIntervalMs: 0 }, ...extra });
  try {
    await fn(gw, home);
  } finally {
    await gw.close();
  }
}

/** 原始 WebSocket 客户端：可以自定义所有握手头，并直接收发帧。 */
class RawClient {
  readonly socket: Socket;
  status = 0;
  #buf = Buffer.alloc(0);
  #upgraded = false;
  readonly frames: { opcode: number; payload: Buffer }[] = [];
  #waiters: (() => void)[] = [];
  closed = false;

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (c: Buffer) => this.#onData(c));
    socket.on('close', () => {
      this.closed = true;
      this.#wake();
    });
  }

  static async open(port: number, headers: Record<string, string | undefined> = {}): Promise<RawClient> {
    const socket = connect(port, '127.0.0.1');
    await new Promise<void>((r, j) => {
      socket.once('connect', () => r());
      socket.once('error', j);
    });
    const client = new RawClient(socket);
    const h: Record<string, string | undefined> = {
      Host: `127.0.0.1:${port}`,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      ...headers,
    };
    const lines = ['GET /v1 HTTP/1.1', ...Object.entries(h).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`), '', ''];
    socket.write(lines.join('\r\n'));
    await client.until(() => client.status !== 0 || client.closed);
    return client;
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w();
  }

  async until(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!cond()) {
      if (Date.now() > deadline) throw new Error('timeout');
      await new Promise<void>((r) => {
        this.#waiters.push(r);
        setTimeout(r, 50).unref();
      });
    }
  }

  #onData(chunk: Buffer): void {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    if (!this.#upgraded) {
      const end = this.#buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = this.#buf.subarray(0, end).toString('utf8');
      this.status = Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0);
      this.#buf = this.#buf.subarray(end + 4);
      this.#upgraded = this.status === 101;
      if (!this.#upgraded) {
        this.#wake();
        return;
      }
    }
    for (;;) {
      if (this.#buf.length < 2) break;
      const b1 = this.#buf[1] ?? 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.#buf.length < 4) break;
        len = this.#buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.#buf.length < 10) break;
        len = Number(this.#buf.readBigUInt64BE(2));
        off = 10;
      }
      if (this.#buf.length < off + len) break;
      this.frames.push({ opcode: (this.#buf[0] ?? 0) & 0x0f, payload: Buffer.from(this.#buf.subarray(off, off + len)) });
      this.#buf = this.#buf.subarray(off + len);
    }
    this.#wake();
  }

  sendText(text: string): void {
    this.socket.write(encodeClientFrame(0x1, Buffer.from(text)));
  }

  #id = 1;
  async call(method: string, params?: unknown): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
    const id = this.#id++;
    this.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    let found: { result?: unknown; error?: { code: number; message: string } } | undefined;
    await this.until(() => {
      for (const f of this.frames) {
        if (f.opcode !== 1) continue;
        const m = JSON.parse(f.payload.toString('utf8')) as { id?: number; result?: unknown; error?: { code: number; message: string } };
        if (m.id === id) found = m;
      }
      return found !== undefined;
    });
    return found ?? {};
  }

  close(): void {
    this.socket.destroy();
  }
}

function httpGet(port: number, path: string, host = `127.0.0.1:${port}`): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { Host: host } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('gateway.json is written with mode 600 and removed on close', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-gw-'));
  const gw = await startGateway({ home, handlers: handlers() });
  const info = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile;
  assert.equal(info.url, `ws://127.0.0.1:${gw.port}/v1`);
  assert.equal(info.api, 1);
  assert.equal(info.pid, process.pid);
  assert.ok(info.token.length >= 40, 'token is 32 random bytes');
  if (process.platform !== 'win32') assert.equal(statSync(join(home, 'gateway.json')).mode & 0o777, 0o600);
  await gw.close();
  assert.equal(existsSync(join(home, 'gateway.json')), false);
});

test('gateway.json written by a newer daemon is left alone on close', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-gw-'));
  const gw = await startGateway({ home, handlers: handlers() });
  writeFileSync(join(home, 'gateway.json'), JSON.stringify({ url: 'ws://127.0.0.1:1/v1', token: 'other', pid: 1, api: 1 }));
  await gw.close();
  assert.equal(existsSync(join(home, 'gateway.json')), true);
});

test('healthz answers only for loopback Host', async () => {
  await withGateway(async (gw) => {
    const ok = await httpGet(gw.port, '/healthz');
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { ok: true, api: 1 });
    assert.equal((await httpGet(gw.port, '/healthz', `localhost:${gw.port}`)).status, 200);
    assert.equal((await httpGet(gw.port, '/healthz', `evil.example:${gw.port}`)).status, 421);
    assert.equal((await httpGet(gw.port, '/other')).status, 404);
    const demo = await httpGet(gw.port, '/demo');
    assert.equal(demo.status, 200);
    assert.match(demo.body, /auth\.hello/);
    assert.doesNotMatch(demo.body, new RegExp(TOKEN), 'the page never embeds the token');
  });
});

test('handshake rejects bad Host, foreign Origin, wrong path, wrong bearer', async () => {
  await withGateway(async (gw) => {
    assert.equal((await RawClient.open(gw.port, { Host: `attacker.example:${gw.port}` })).status, 421, 'DNS rebinding');
    assert.equal((await RawClient.open(gw.port, { Origin: 'https://evil.example' })).status, 403, 'cross-site page');
    assert.equal((await RawClient.open(gw.port, { Authorization: 'Bearer nope' })).status, 401);
    assert.equal((await RawClient.open(gw.port, { 'Sec-WebSocket-Version': '8' })).status, 400);
    for (const origin of ['tauri://localhost', 'http://tauri.localhost', 'http://localhost:1420']) {
      const c = await RawClient.open(gw.port, { Origin: origin });
      assert.equal(c.status, origin === 'http://localhost:1420' ? 403 : 101, origin);
      c.close();
    }
    const self = await RawClient.open(gw.port, { Origin: `http://127.0.0.1:${gw.port}` });
    assert.equal(self.status, 101, 'the demo page served by the gateway itself');
    self.close();
  });
  await withGateway(
    async (gw) => {
      const c = await RawClient.open(gw.port, { Origin: 'http://localhost:1420' });
      assert.equal(c.status, 101, 'dev origin from config');
      c.close();
    },
    { allowedOrigins: ['http://localhost:1420'] },
  );
});

test('only auth.hello works before authentication; bad token closes the connection', async () => {
  await withGateway(async (gw) => {
    const c = await RawClient.open(gw.port);
    assert.equal(c.status, 101);
    assert.equal((await c.call('echo', { a: 1 })).error?.code, RpcErrorCode.methodNotFound);
    const bad = await c.call('auth.hello', { token: 'wrong' });
    assert.equal(bad.error?.code, RpcErrorCode.denied);
    await c.until(() => c.closed || c.frames.some((f) => f.opcode === 0x8));
    const close = c.frames.find((f) => f.opcode === 0x8);
    assert.equal(close?.payload.readUInt16BE(0), 1008);
  });
});

test('auth.hello with token unlocks hub handlers as local-ui; remote-device is refused', async () => {
  await withGateway(async (gw) => {
    const c = await RawClient.open(gw.port, { Origin: 'tauri://localhost' });
    const refused = await c.call('auth.hello', { token: TOKEN, client: 'remote-device' });
    assert.equal(refused.error?.code, RpcErrorCode.denied);
    const hello = await c.call('auth.hello', { token: TOKEN, client: 'local-ui', name: 'ao-desk' });
    assert.deepEqual(hello.result, { api: 1, client: 'local-ui', hub: {} });
    assert.deepEqual((await c.call('echo', { a: 1 })).result, { a: 1 });
    assert.deepEqual((await c.call('whoami')).result, { cls: 'local-ui' });
    const described = (await c.call('api.describe')).result as { api: number; methods: string[]; schemaHash: string };
    assert.equal(described.api, 1);
    assert.deepEqual(described.methods, ['api.describe', 'auth.hello', 'echo', 'whoami']);
    assert.match(described.schemaHash, /^[0-9a-f]{16}$/);
    assert.equal((await c.call('auth.hello', { token: TOKEN })).error?.code, RpcErrorCode.conflict);
    c.close();
  });
});

test('a bearer header authenticates the connection; auth.hello then needs no token', async () => {
  await withGateway(async (gw) => {
    const c = await RawClient.open(gw.port, { Authorization: `Bearer ${TOKEN}` });
    assert.equal(c.status, 101);
    assert.equal((await c.call('auth.hello', {})).result !== undefined, true);
    assert.deepEqual((await c.call('echo', 'x')).result, 'x');
    c.close();
  });
});

test('unauthenticated connections are closed after the auth timeout', async () => {
  await withGateway(
    async (gw) => {
      const c = await RawClient.open(gw.port);
      await c.until(() => c.frames.some((f) => f.opcode === 0x8), 2_000);
      assert.equal(c.frames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1008);
    },
    { authTimeoutMs: 150 },
  );
});

test('frames: fragmentation, ping/pong, large messages, binary and unmasked frames', async () => {
  await withGateway(async (gw) => {
    const c = await RawClient.open(gw.port);
    await c.call('auth.hello', { token: TOKEN });
    // 分片的文本消息
    const msg = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'echo', params: '分片' }));
    c.socket.write(encodeClientFrame(0x1, msg.subarray(0, 10), undefined, false));
    c.socket.write(encodeClientFrame(0x9, Buffer.from('hi'))); // 控制帧可以插在分片之间
    c.socket.write(encodeClientFrame(0x0, msg.subarray(10), undefined, true));
    await c.until(() => c.frames.some((f) => f.opcode === 0x1 && f.payload.toString().includes('"id":900')));
    assert.ok(c.frames.some((f) => f.opcode === 0xa && f.payload.toString() === 'hi'), 'pong echoes ping payload');
    // 16 位与 64 位长度
    for (const size of [300, 70_000]) {
      const big = 'x'.repeat(size);
      assert.equal((await c.call('echo', big)).result, big);
    }
    // 二进制帧 → 1003
    c.socket.write(encodeClientFrame(0x2, Buffer.from([1, 2, 3])));
    await c.until(() => c.frames.some((f) => f.opcode === 0x8));
    assert.equal(c.frames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1003);
  });
  await withGateway(async (gw) => {
    const c = await RawClient.open(gw.port);
    const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69]);
    c.socket.write(unmasked);
    await c.until(() => c.frames.some((f) => f.opcode === 0x8));
    assert.equal(c.frames.find((f) => f.opcode === 0x8)?.payload.readUInt16BE(0), 1002);
  });
});

test('works with the platform WebSocket client (first-message auth, as in a browser)', async () => {
  await withGateway(async (gw) => {
    const ws = new WebSocket(gw.url);
    const replies = new Map<number, unknown>();
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as { id: number; result?: unknown; error?: unknown };
      replies.set(m.id, m.result ?? m.error);
    });
    await new Promise<void>((r, j) => {
      ws.addEventListener('open', () => r());
      ws.addEventListener('error', () => j(new Error('ws error')));
    });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'auth.hello', params: { token: TOKEN, client: 'local-ui' } }));
    ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'echo', params: { ok: true } }));
    const deadline = Date.now() + 3_000;
    while (replies.size < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(replies.get(2), { ok: true });
    ws.close();
  });
});

test('daemon starts the gateway when config.gateway.enabled is set', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-gw-daemon-'));
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 }, hub: { channels: { console: false } }, gateway: { enabled: true } }),
  );
  const daemon = await startDaemon(home, () => {});
  try {
    const info = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8')) as GatewayInfoFile;
    const port = Number(new URL(info.url).port);
    const c = await RawClient.open(port);
    const hello = (await c.call('auth.hello', { token: info.token, name: 'test' })).result as { hub: { origin: string } };
    assert.equal(hello.hub.origin, 'local');
    const d = (await c.call('daemon.info')).result as { role: string };
    assert.equal(d.role, 'hub');
    assert.equal((await c.call('session.hello', { sessionId: 'ui:test', name: '桌面客户端' })).error, undefined);
    const jobs = await c.call('jobs.list', {});
    assert.equal(jobs.error, undefined);
    assert.ok(Array.isArray(jobs.result));
    assert.ok(Array.isArray((await c.call('approvals.list', { status: 'pending' })).result));
    c.close();
  } finally {
    await daemon.shutdown('test');
  }
  assert.equal(existsSync(join(home, 'gateway.json')), false);
});
