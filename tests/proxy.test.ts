// 出站代理：HTTP CONNECT 与 SOCKS5 隧道上跑 fetch 和 WebSocket；环境变量与 NO_PROXY；错误信息。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseProxy, proxiedWebSocket, proxyFetch, resolveProxy, testProxy, type ProxyConfig } from '../src/kernel/net/proxy.ts';
import { startGateway } from '../src/kernel/gateway/server.ts';
import type { Handler } from '../src/kernel/rpc/peer.ts';

const servers: { close(cb?: () => void): unknown }[] = [];
after(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as { port: number }).port)));
}

/** 最小 HTTP CONNECT 代理：可选要求 Basic 认证；记录连过的目标。 */
async function httpProxy(auth?: string): Promise<{ port: number; targets: string[] }> {
  const targets: string[] = [];
  const server = createServer((client: Socket) => {
    let head = Buffer.alloc(0);
    const onData = (c: Buffer): void => {
      head = Buffer.concat([head, c]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      client.off('data', onData);
      const text = head.subarray(0, end).toString();
      const m = /^CONNECT (\S+):(\d+) HTTP/.exec(text);
      if (m === null) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      if (auth !== undefined && !text.includes(`Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}`)) return void client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      if (m[1] === 'blocked.example') return void client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      targets.push(`${m[1]}:${m[2]}`);
      const upstream = connect(Number(m[2]), m[1]!, () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        const rest = head.subarray(end + 4);
        if (rest.length > 0) upstream.write(rest);
        client.pipe(upstream).pipe(client);
      });
      upstream.on('error', () => client.destroy());
    };
    client.on('data', onData);
    client.on('error', () => {});
  });
  return { port: await listen(server), targets };
}

/** 最小 SOCKS5 代理：无认证或用户名密码；支持 IPv4 与域名。 */
async function socksProxy(user?: string, pass?: string): Promise<{ port: number; targets: string[] }> {
  const targets: string[] = [];
  const server = createServer((client: Socket) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    const onData = (c: Buffer): void => {
      buf = Buffer.concat([buf, c]);
      if (stage === 0 && buf.length >= 2 && buf.length >= 2 + (buf[1] ?? 0)) {
        const methods = [...buf.subarray(2, 2 + (buf[1] ?? 0))];
        buf = buf.subarray(2 + (buf[1] ?? 0));
        if (user !== undefined) {
          if (!methods.includes(2)) return void client.end(Buffer.from([5, 0xff]));
          client.write(Buffer.from([5, 2]));
          stage = 1;
        } else {
          client.write(Buffer.from([5, 0]));
          stage = 2;
        }
      }
      if (stage === 1 && buf.length >= 2) {
        const ul = buf[1] ?? 0;
        if (buf.length < 3 + ul) return;
        const pl = buf[2 + ul] ?? 0;
        if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString();
        const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (u !== user || p !== pass) return void client.end(Buffer.from([1, 1]));
        client.write(Buffer.from([1, 0]));
        stage = 2;
      }
      if (stage === 2 && buf.length >= 5) {
        const atyp = buf[3];
        let host: string;
        let off: number;
        if (atyp === 1) {
          if (buf.length < 10) return;
          host = [...buf.subarray(4, 8)].join('.');
          off = 8;
        } else if (atyp === 3) {
          const n = buf[4] ?? 0;
          if (buf.length < 5 + n + 2) return;
          host = buf.subarray(5, 5 + n).toString();
          off = 5 + n;
        } else return void client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
        const port = buf.readUInt16BE(off);
        const rest = buf.subarray(off + 2);
        client.off('data', onData);
        targets.push(`${host}:${port}`);
        const upstream = connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (rest.length > 0) upstream.write(rest);
          client.pipe(upstream).pipe(client);
        });
        upstream.on('error', () => client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
      }
    };
    client.on('data', onData);
    client.on('error', () => {});
  });
  return { port: await listen(server), targets };
}

async function echoServer(): Promise<number> {
  const s = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      res.writeHead(201, { 'content-type': 'application/json', 'x-seen-host': req.headers.host ?? '' });
      res.end(JSON.stringify({ method: req.method, path: req.url, body, auth: req.headers.authorization ?? null }));
    });
  });
  servers.push(s);
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
}

async function gateway(): Promise<{ url: string; token: string }> {
  const home = mkdtempSync(join(tmpdir(), 'ao-proxy-gw-'));
  const gw = await startGateway({ home, handlers: new Map<string, Handler>([['echo', (p) => p]]), token: 'tok', websocket: { pingIntervalMs: 0 } });
  servers.push({ close: (cb?: () => void) => void gw.close().then(() => cb?.()) });
  return { url: gw.url, token: 'tok' };
}

async function wsRoundTrip(url: string, proxy: ProxyConfig): Promise<unknown> {
  const ws = proxiedWebSocket(url, proxy);
  const replies: unknown[] = [];
  await new Promise<void>((resolve, reject) => {
    ws.onerror = (e) => reject(e instanceof Error ? e : new Error(String(e)));
    ws.onclose = (e) => reject(new Error(`closed ${e.code} ${e.reason}`));
    ws.onopen = () => {
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'auth.hello', params: { token: 'tok' } }));
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'echo', params: { 中文: '经代理', big: 'x'.repeat(70_000) } }));
    };
    ws.onmessage = (ev) => {
      replies.push(JSON.parse(String(ev.data)));
      if (replies.length === 2) resolve();
    };
  });
  ws.close();
  return (replies[1] as { result: unknown }).result;
}

test('parseProxy and resolveProxy: schemes, credentials, env, NO_PROXY, loopback, direct', () => {
  const p = parseProxy('socks5h://u%40x:p%3Aw@127.0.0.1:7891');
  assert.deepEqual([p.kind, p.host, p.port, p.username, p.password, p.display], ['socks5', '127.0.0.1', 7891, 'u@x', 'p:w', 'socks5h://127.0.0.1:7891']);
  assert.equal(parseProxy('http://proxy.local').port, 80);
  assert.throws(() => parseProxy('ftp://x:1'), /unsupported proxy scheme/);
  const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: 'http://127.0.0.1:8080', NO_PROXY: 'internal.example,.corp' };
  assert.equal(resolveProxy('wss://relay.example.com/v1', undefined, env)?.port, 7890);
  assert.equal(resolveProxy('ws://relay.example.com/v1', undefined, env)?.port, 8080);
  assert.equal(resolveProxy('https://api.internal.example/v1', undefined, env), undefined);
  assert.equal(resolveProxy('https://a.b.corp/v1', undefined, env), undefined);
  assert.equal(resolveProxy('wss://127.0.0.1:9/v1', 'http://127.0.0.1:1', env), undefined, 'loopback is always direct');
  assert.equal(resolveProxy('wss://relay.example.com/v1', 'direct', env), undefined);
  assert.equal(resolveProxy('wss://relay.example.com/v1', 'socks5://127.0.0.1:1080', env)?.kind, 'socks5', 'explicit beats env');
  assert.equal(resolveProxy('https://x.example', undefined, { ALL_PROXY: 'socks5://127.0.0.1:1080' })?.kind, 'socks5');
  assert.equal(resolveProxy('https://x.example', undefined, {}), undefined);
});

test('fetch through an HTTP CONNECT proxy (with auth) and through SOCKS5 (with auth, domain names)', async () => {
  const port = await echoServer();
  const hp = await httpProxy('alice:s3cret');
  const r = await proxyFetch(parseProxy(`http://alice:s3cret@127.0.0.1:${hp.port}`))(`http://127.0.0.1:${port}/v1/chat?x=1`, {
    method: 'POST',
    headers: { authorization: 'Bearer sk-test', 'content-type': 'application/json' },
    body: JSON.stringify({ q: '你好' }),
  });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { method: 'POST', path: '/v1/chat?x=1', body: '{"q":"你好"}', auth: 'Bearer sk-test' });
  assert.deepEqual(hp.targets, [`127.0.0.1:${port}`]);

  const sp = await socksProxy('bob', 'pw');
  const r2 = await proxyFetch(parseProxy(`socks5h://bob:pw@127.0.0.1:${sp.port}`))(`http://localhost:${port}/ping`);
  assert.equal(r2.status, 201);
  assert.equal(((await r2.json()) as { path: string }).path, '/ping');
  assert.deepEqual(sp.targets, [`localhost:${port}`], 'the domain name is resolved by the proxy');
});

test('WebSocket through HTTP and SOCKS5 proxies: handshake, unicode, 64-bit length frames', async () => {
  const gw = await gateway();
  const hp = await httpProxy();
  const sp = await socksProxy();
  for (const proxy of [parseProxy(`http://127.0.0.1:${hp.port}`), parseProxy(`socks5://127.0.0.1:${sp.port}`)]) {
    const result = (await wsRoundTrip(gw.url, proxy)) as { 中文: string; big: string };
    assert.equal(result.中文, '经代理');
    assert.equal(result.big.length, 70_000);
  }
});

test('clear errors: proxy unreachable, CONNECT refused, wrong SOCKS credentials', async () => {
  const hp = await httpProxy();
  const sp = await socksProxy('bob', 'pw');
  const dead = await testProxy(parseProxy('http://127.0.0.1:1'), 'https://relay.example.com/v1', 3_000);
  assert.equal(dead.ok, false);
  assert.match(dead.error ?? '', /cannot reach proxy http:\/\/127\.0\.0\.1:1/);
  const refused = await testProxy(parseProxy(`http://127.0.0.1:${hp.port}`), 'https://blocked.example/v1');
  assert.match(refused.error ?? '', /refused CONNECT blocked\.example:443.*403/);
  const badAuth = await testProxy(parseProxy(`socks5://bob:nope@127.0.0.1:${sp.port}`), 'http://127.0.0.1:9/');
  assert.match(badAuth.error ?? '', /username or password rejected/);
  const ws = proxiedWebSocket('wss://blocked.example/v1', parseProxy(`http://127.0.0.1:${hp.port}`));
  const closed = await new Promise<{ code: number; reason: string }>((r) => (ws.onclose = r));
  assert.equal(closed.code, 1006);
  assert.match(closed.reason, /403/);
});
