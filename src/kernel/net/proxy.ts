// 出站代理（HTTP CONNECT 与 SOCKS5）：hub 连中继的 WebSocket、调用模型接口的 HTTPS 请求都可以经代理。
// Node 自带的 fetch 和 WebSocket 不支持代理，这里自己建隧道：先连代理、打通到目标的 TCP 通道，
// 需要 TLS 时在通道上再握手，然后在上面跑 HTTP/1.1 或 WebSocket。不引入依赖。

import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { encodeClientFrame } from '../gateway/websocket.ts';

export interface ProxyConfig {
  kind: 'http' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
  /** 原样保留的地址（日志里去掉了密码）。 */
  display: string;
}

/** 解析 http://[user:pass@]host:port、socks5://…、socks5h://…（socks5h 与 socks5 相同：域名都交给代理解析）。 */
export function parseProxy(url: string): ProxyConfig {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`invalid proxy URL: ${url}`);
  }
  const scheme = u.protocol.replace(/:$/, '');
  const kind = scheme === 'http' ? 'http' : scheme === 'socks5' || scheme === 'socks5h' || scheme === 'socks' ? 'socks5' : undefined;
  if (kind === undefined) throw new Error(`unsupported proxy scheme ${scheme}: use http://, socks5:// or socks5h://`);
  const port = Number(u.port || (kind === 'http' ? 80 : 1080));
  if (u.hostname.length === 0 || !Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error(`invalid proxy address: ${url}`);
  const cfg: ProxyConfig = { kind, host: u.hostname.replace(/^\[|\]$/g, ''), port, display: `${scheme}://${u.hostname}:${port}` };
  if (u.username !== '') cfg.username = decodeURIComponent(u.username);
  if (u.password !== '') cfg.password = decodeURIComponent(u.password);
  return cfg;
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i;

/** 目标是否绕过代理：本机地址始终直连；NO_PROXY 支持 *、域名后缀（.example.com / example.com）。 */
export function bypassProxy(host: string, noProxy: string | undefined): boolean {
  if (LOOPBACK.test(host)) return true;
  if (noProxy === undefined || noProxy.trim() === '') return false;
  const h = host.toLowerCase();
  return noProxy
    .split(/[,\s]+/)
    .map((x) => x.trim().toLowerCase().replace(/:\d+$/, ''))
    .filter((x) => x.length > 0)
    .some((x) => x === '*' || h === x.replace(/^\./, '') || h.endsWith(x.startsWith('.') ? x : `.${x}`));
}

/**
 * 某个目标该用的代理：显式配置优先（'direct' 表示不用），否则看环境变量（HTTPS_PROXY / ALL_PROXY；
 * ws:// 与 http:// 目标也看 HTTP_PROXY），并遵守 NO_PROXY。
 */
export function resolveProxy(target: string, explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): ProxyConfig | undefined {
  const u = new URL(target);
  if (explicit === 'direct') return undefined;
  const noProxy = env['NO_PROXY'] ?? env['no_proxy'];
  if (bypassProxy(u.hostname, noProxy)) return undefined;
  if (explicit !== undefined && explicit !== '') return parseProxy(explicit);
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  const fromEnv = secure
    ? (env['HTTPS_PROXY'] ?? env['https_proxy'] ?? env['ALL_PROXY'] ?? env['all_proxy'])
    : (env['HTTP_PROXY'] ?? env['http_proxy'] ?? env['ALL_PROXY'] ?? env['all_proxy']);
  return fromEnv === undefined || fromEnv === '' ? undefined : parseProxy(fromEnv);
}

// ---------------------------------------------------------------------------
// 隧道

/** 从 socket 上按需读取字节（握手阶段用），读完后把多余的字节退回 socket。 */
class Reader {
  readonly #socket: Socket;
  #buf = Buffer.alloc(0);
  #waiters: (() => void)[] = [];
  #error: Error | undefined;
  readonly #onData = (chunk: Buffer): void => {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    this.#wake();
  };
  readonly #onEnd = (): void => {
    this.#error ??= new Error('proxy closed the connection');
    this.#wake();
  };
  readonly #onErr = (e: Error): void => {
    this.#error ??= e;
    this.#wake();
  };

  constructor(socket: Socket) {
    this.#socket = socket;
    socket.on('data', this.#onData);
    socket.on('end', this.#onEnd);
    socket.on('close', this.#onEnd);
    socket.on('error', this.#onErr);
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w();
  }

  async #wait(cond: () => boolean): Promise<void> {
    while (!cond()) {
      if (this.#error !== undefined) throw this.#error;
      await new Promise<void>((r) => this.#waiters.push(r));
    }
  }

  async bytes(n: number): Promise<Buffer> {
    await this.#wait(() => this.#buf.length >= n);
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return Buffer.from(out);
  }

  /** 读到 \r\n\r\n 为止（HTTP 响应头）。 */
  async headers(max = 16 * 1024): Promise<string> {
    await this.#wait(() => this.#buf.includes('\r\n\r\n') || this.#buf.length > max);
    const end = this.#buf.indexOf('\r\n\r\n');
    if (end < 0) throw new Error('response headers too large');
    const head = this.#buf.subarray(0, end).toString('latin1');
    this.#buf = this.#buf.subarray(end + 4);
    return head;
  }

  /** 交还 socket：卸掉监听，把已读但没用掉的字节推回去。 */
  release(): Socket {
    this.#socket.off('data', this.#onData);
    this.#socket.off('end', this.#onEnd);
    this.#socket.off('close', this.#onEnd);
    this.#socket.off('error', this.#onErr);
    if (this.#buf.length > 0) this.#socket.unshift(this.#buf);
    return this.#socket;
  }
}

/** 经代理打通到 host:port 的 TCP 通道。 */
export async function openTunnel(proxy: ProxyConfig, host: string, port: number, timeoutMs = 15_000): Promise<Socket> {
  const socket = netConnect(proxy.port, proxy.host);
  socket.setNoDelay(true);
  const timer = setTimeout(() => socket.destroy(new Error(`proxy ${proxy.display} timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', (e) => reject(new Error(`cannot reach proxy ${proxy.display}: ${e.message}`)));
    });
    const reader = new Reader(socket);
    if (proxy.kind === 'http') await httpConnect(socket, reader, proxy, host, port);
    else await socks5Connect(socket, reader, proxy, host, port);
    return reader.release();
  } catch (e) {
    socket.destroy();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function httpConnect(socket: Socket, reader: Reader, proxy: ProxyConfig, host: string, port: number): Promise<void> {
  const target = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  const lines = [`CONNECT ${target} HTTP/1.1`, `Host: ${target}`];
  if (proxy.username !== undefined) lines.push(`Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}`);
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  const head = await reader.headers();
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
  if (status !== 200) throw new Error(`proxy ${proxy.display} refused CONNECT ${target}: ${head.split('\r\n')[0] ?? 'no status'}`);
}

const SOCKS_REPLY: Record<number, string> = {
  1: 'general failure',
  2: 'not allowed by ruleset',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
};

async function socks5Connect(socket: Socket, reader: Reader, proxy: ProxyConfig, host: string, port: number): Promise<void> {
  const auth = proxy.username !== undefined;
  socket.write(Buffer.from(auth ? [5, 2, 0, 2] : [5, 1, 0]));
  const [ver, method] = await reader.bytes(2);
  if (ver !== 5) throw new Error(`proxy ${proxy.display} is not a SOCKS5 proxy`);
  if (method === 2) {
    const u = Buffer.from(proxy.username ?? '');
    const p = Buffer.from(proxy.password ?? '');
    socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const [, status] = await reader.bytes(2);
    if (status !== 0) throw new Error(`proxy ${proxy.display}: username or password rejected`);
  } else if (method !== 0) {
    throw new Error(`proxy ${proxy.display} requires an authentication method we do not support`);
  }
  let addr: Buffer;
  if (isIP(host) === 4) addr = Buffer.from([1, ...host.split('.').map(Number)]);
  else if (isIP(host) === 6) {
    const full = host.includes('::') ? expandV6(host) : host;
    addr = Buffer.concat([Buffer.from([4]), Buffer.from(full.split(':').flatMap((g) => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; }))]);
  } else {
    // 域名交给代理解析（防止本地 DNS 被污染或泄露）
    const d = Buffer.from(host);
    addr = Buffer.concat([Buffer.from([3, d.length]), d]);
  }
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, Buffer.from([port >> 8, port & 0xff])]));
  const [, rep, , atyp] = await reader.bytes(4);
  if (rep !== 0) throw new Error(`proxy ${proxy.display}: ${SOCKS_REPLY[rep ?? 1] ?? `error ${rep}`} (${host}:${port})`);
  const len = atyp === 1 ? 4 : atyp === 4 ? 16 : ((await reader.bytes(1))[0] ?? 0);
  await reader.bytes(len + 2);
}

function expandV6(host: string): string {
  const [a = '', b = ''] = host.split('::');
  const left = a === '' ? [] : a.split(':');
  const right = b === '' ? [] : b.split(':');
  return [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].join(':');
}

async function secure(socket: Socket, servername: string, alpn?: string[]): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: isIP(servername) === 0 ? servername : undefined, ...(alpn === undefined ? {} : { ALPNProtocols: alpn }) });
    tls.once('secureConnect', () => resolve(tls));
    tls.once('error', reject);
  });
}

/** 经代理连到 URL 的主机；https/wss 时完成 TLS 握手。 */
export async function connectVia(proxy: ProxyConfig, target: URL, timeoutMs?: number): Promise<Socket> {
  const tlsNeeded = target.protocol === 'https:' || target.protocol === 'wss:';
  const port = Number(target.port || (tlsNeeded ? 443 : 80));
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const raw = await openTunnel(proxy, host, port, timeoutMs);
  return tlsNeeded ? secure(raw, host, ['http/1.1']) : raw;
}

// ---------------------------------------------------------------------------
// fetch

/** 与 fetch 同形的函数：每个请求单独建一条隧道（模型调用频率低，不值得做连接池）。 */
export function proxyFetch(proxy: ProxyConfig): typeof fetch {
  const f = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const socket = await connectVia(proxy, url);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const body = init.body === undefined || init.body === null ? undefined : typeof init.body === 'string' ? init.body : Buffer.from(await new Response(init.body).arrayBuffer());
    if (body !== undefined) headers['content-length'] = String(Buffer.byteLength(body));
    headers['host'] ??= url.host;
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest({
        method: init.method ?? 'GET',
        path: `${url.pathname}${url.search}`,
        headers,
        // 不传 agent：只有这样 Node 才会用 createConnection 给出的（已经打通的）socket
        createConnection: () => socket,
      });
      const signal = init.signal;
      const onAbort = (): void => {
        req.destroy(new Error('aborted'));
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('aborted', 'AbortError'));
      };
      if (signal?.aborted === true) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      req.on('response', (res: IncomingMessage) => {
        // 响应体按流交出（模型的 SSE 流式输出要边到边读）；结束或出错时关掉隧道
        const done = (): void => {
          signal?.removeEventListener('abort', onAbort);
          socket.destroy();
        };
        res.on('end', done);
        res.on('close', done);
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : v);
        const status = res.statusCode ?? 0;
        const empty = status === 204 || status === 304 || (init.method ?? 'GET').toUpperCase() === 'HEAD';
        // 与内置 fetch 一致：解开 gzip / deflate / br
        const enc = (res.headers['content-encoding'] ?? '').toLowerCase().trim();
        const decoder = enc === 'gzip' || enc === 'x-gzip' ? createGunzip() : enc === 'deflate' ? createInflate() : enc === 'br' ? createBrotliDecompress() : undefined;
        let stream: Readable = res;
        if (decoder !== undefined && !empty) {
          h.delete('content-encoding');
          h.delete('content-length');
          res.on('error', (e) => decoder.destroy(e));
          stream = res.pipe(decoder);
        }
        if (empty) res.resume();
        const body = empty ? null : (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>);
        resolve(new Response(body, { status, statusText: res.statusMessage ?? '', headers: h }));
      });
      req.on('error', (e) => {
        signal?.removeEventListener('abort', onAbort);
        reject(e);
      });
      req.end(body);
    });
  };
  return f as typeof fetch;
}

// ---------------------------------------------------------------------------
// WebSocket 客户端（与 RelayConnection 用的 SocketLike 同形）

export interface ClientSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

/** 经代理打开的 WebSocket（只处理文本帧；服务器帧不加掩码，客户端帧加掩码）。 */
export function proxiedWebSocket(url: string, proxy: ProxyConfig): ClientSocketLike {
  const target = new URL(url);
  let socket: Socket | undefined;
  let buf = Buffer.alloc(0);
  let frags: Buffer[] = [];
  let closed = false;
  const ws: ClientSocketLike & { readyState: number } = {
    readyState: 0,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    send(data: string) {
      if (ws.readyState === 1 && socket !== undefined) socket.write(encodeClientFrame(0x1, Buffer.from(data, 'utf8'), randomBytes(4)));
    },
    close(code = 1000, reason = '') {
      if (ws.readyState >= 2) return;
      ws.readyState = 2;
      if (socket !== undefined) {
        const r = Buffer.from(reason.slice(0, 100));
        const payload = Buffer.alloc(2 + r.length);
        payload.writeUInt16BE(code, 0);
        r.copy(payload, 2);
        socket.write(encodeClientFrame(0x8, payload, randomBytes(4)));
        setTimeout(() => socket?.destroy(), 1_000).unref();
      } else {
        finish(code, reason);
      }
    },
  };
  const finish = (code: number, reason: string): void => {
    if (closed) return;
    closed = true;
    ws.readyState = 3;
    socket?.destroy();
    ws.onclose?.({ code, reason });
  };
  const onData = (chunk: Buffer): void => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const b0 = buf[0] ?? 0;
      const b1 = buf[1] ?? 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const masked = (b1 & 0x80) !== 0;
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        payload = Buffer.from(payload.map((x, i) => x ^ (mask[i % 4] ?? 0)));
      }
      buf = buf.subarray(off + maskLen + len);
      const op = b0 & 0x0f;
      const fin = (b0 & 0x80) !== 0;
      if (op === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        if (ws.readyState === 1) socket?.write(encodeClientFrame(0x8, payload.subarray(0, 2), randomBytes(4)));
        finish(code, payload.subarray(2).toString('utf8'));
        return;
      }
      if (op === 0x9) {
        socket?.write(encodeClientFrame(0xa, payload, randomBytes(4)));
        continue;
      }
      if (op === 0xa) continue;
      if (op === 0x1 || op === 0x0) {
        frags.push(payload);
        if (fin) {
          const text = Buffer.concat(frags).toString('utf8');
          frags = [];
          ws.onmessage?.({ data: text });
        }
      }
    }
  };
  void (async () => {
    try {
      socket = await connectVia(proxy, target);
      const key = randomBytes(16).toString('base64');
      const path = `${target.pathname || '/'}${target.search}`;
      socket.write(
        [`GET ${path} HTTP/1.1`, `Host: ${target.host}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', '', ''].join('\r\n'),
      );
      const reader = new Reader(socket);
      const head = await reader.headers();
      const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
      const accept = /sec-websocket-accept:\s*(\S+)/i.exec(head)?.[1];
      const expected = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (status !== 101 || accept !== expected) throw new Error(`websocket handshake failed (${head.split('\r\n')[0] ?? 'no status'})`);
      const s = reader.release();
      s.on('data', onData);
      s.on('close', () => finish(1006, 'connection closed'));
      s.on('error', (e) => {
        ws.onerror?.(e);
        finish(1006, e.message);
      });
      if (closed) {
        s.destroy();
        return;
      }
      ws.readyState = 1;
      ws.onopen?.({});
    } catch (e) {
      ws.onerror?.(e);
      finish(1006, e instanceof Error ? e.message : String(e));
    }
  })();
  return ws;
}

/** 测一下经代理能否连到目标（设置页的“测试”）：返回耗时或错误。 */
export async function testProxy(proxy: ProxyConfig, target: string, timeoutMs = 10_000): Promise<{ ok: boolean; ms: number; error?: string }> {
  const t0 = Date.now();
  try {
    const s = await connectVia(proxy, new URL(target), timeoutMs);
    s.destroy();
    return { ok: true, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// 按当前设置选择直连或代理（设置可以在运行中修改，所以传入取值函数）

/** 代理设置：undefined = 看环境变量；'direct' = 不用代理；其余为代理地址。 */
export type ProxySetting = () => string | undefined;

export function fetchVia(setting: ProxySetting, env: NodeJS.ProcessEnv = process.env, direct: typeof fetch = fetch): typeof fetch {
  const f = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const proxy = resolveProxy(url, setting(), env);
    return proxy === undefined ? direct(input, init) : proxyFetch(proxy)(input, init);
  };
  return f as typeof fetch;
}

export function webSocketVia(setting: ProxySetting, env: NodeJS.ProcessEnv = process.env): (url: string) => ClientSocketLike {
  return (url) => {
    const proxy = resolveProxy(url, setting(), env);
    return proxy === undefined ? (new WebSocket(url) as unknown as ClientSocketLike) : proxiedWebSocket(url, proxy);
  };
}

/** 显示用：去掉密码。 */
export function redactProxy(url: string | undefined): string | undefined {
  if (url === undefined || url === '' || url === 'direct') return url;
  try {
    return parseProxy(url).display + (new URL(url).username === '' ? '' : '（带认证）');
  } catch {
    return '（无效地址）';
  }
}
