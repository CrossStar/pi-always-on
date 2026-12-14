// 本机网关（gateway.md §2–§3）：127.0.0.1 上的 HTTP 服务，/v1 升级为 WebSocket，
// 每条连接是一个 RpcPeer，复用 hub 的 handler。鉴权：令牌（Authorization 头或首条 auth.hello）、
// Host 校验（防 DNS 重绑定）、Origin 白名单（防网页跨站）。启动后写 <home>/gateway.json（600）。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { writeFileAtomic } from '../common/atomic-file.ts';
import { schemaHash } from '../../sdk/canonical-json.ts';
import { RpcError, RpcErrorCode, RpcPeer, type Handler } from '../rpc/peer.ts';
import { DEMO_PAGE } from './demo-page.ts';
import { availableMethods } from '../hub/packs.ts';
import { CloseCode, handshakeResponse, rejectUpgrade, WebSocketConnection, WsLineDuplex, type WebSocketOptions } from './websocket.ts';

export const GATEWAY_API_VERSION = 1;
export const GATEWAY_FILE = 'gateway.json';

/** Tauri 2 的 WebView 来源：macOS/Linux 为 tauri://localhost，Windows 为 http(s)://tauri.localhost。 */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = ['tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost'];

import type { ClientClass } from '../common/caller.ts';
export type { ClientClass } from '../common/caller.ts';

export interface GatewayInfoFile {
  url: string;
  token: string;
  pid: number;
  api: number;
}

export interface GatewayOptions {
  home: string;
  /** local-ui 连接可调用的全部方法（与 pi 终端相同）。 */
  handlers: ReadonlyMap<string, Handler>;
  /** 不在网关上提供的方法（只给 pi 终端经本机 socket 用，例如 session.requestApproval）。 */
  exclude?: readonly string[];
  allowedOrigins?: readonly string[];
  /** 0 或不填：随机空闲端口。 */
  port?: number;
  log?: (line: string) => void;
  /** 未认证连接的存活时间。 */
  authTimeoutMs?: number;
  /** 测试注入。 */
  token?: string;
  websocket?: WebSocketOptions;
  /** 连接通过 auth.hello 之后（例如补发桌面通知）。 */
  onAuthenticated?: (peer: RpcPeer, cls: ClientClass) => void;
  /** auth.hello 返回给客户端的 hub 信息。 */
  hubInfo?: () => Record<string, unknown>;
  /**
   * 协议 schema（gateway.md §5.2，由组装层注入 src/sdk/protocol.ts 的 PROTOCOL_V1；内核不依赖具体方法清单）。
   * api.describe 的 schemaHash 由它的规范 JSON 计算；省略时退回按方法名计算。
   */
  protocol?: ProtocolDescription;
}

/** 协议文档中参与哈希的部分：{ api, methods, notifications }。 */
export interface ProtocolDescription {
  api: number;
  methods: Record<string, unknown>;
  notifications: Record<string, unknown>;
}

export interface Gateway {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  readonly file: string;
  readonly server: Server;
  readonly peers: Set<RpcPeer>;
  close(): Promise<void>;
}

function tokensEqual(a: string, b: string): boolean {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

function hostAllowed(host: string | undefined, port: number): boolean {
  if (host === undefined) return false;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return undefined;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m?.[1];
}

/**
 * 方法清单与 schema 哈希。哈希取协议 schema（{ api, methods, notifications }）规范 JSON 的 sha256，
 * 与构建导出的 gateway.v1.schema.json 中的 schemaHash 相同；没有 schema 时按方法名计算。
 */
export function describeApi(methods: Iterable<string>, protocol?: ProtocolDescription): { api: number; methods: string[]; schemaHash: string } {
  const list = [...new Set(methods)].sort();
  if (protocol !== undefined) {
    const plain = JSON.parse(JSON.stringify({ api: protocol.api, methods: protocol.methods, notifications: protocol.notifications })) as unknown;
    return { api: GATEWAY_API_VERSION, methods: list, schemaHash: schemaHash(plain) };
  }
  return { api: GATEWAY_API_VERSION, methods: list, schemaHash: createHash('sha256').update(list.join('\n')).digest('hex').slice(0, 16) };
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const log = options.log ?? (() => {});
  const token = options.token ?? randomBytes(32).toString('base64url');
  const allowedOrigins = new Set([...DEFAULT_ALLOWED_ORIGINS, ...(options.allowedOrigins ?? [])]);
  const authTimeoutMs = options.authTimeoutMs ?? 5_000;
  const peers = new Set<RpcPeer>();
  const sockets = new Set<Socket>();
  const file = join(options.home, GATEWAY_FILE);
  let port = 0;

  const fullHandlers = (): Map<string, Handler> => {
    const m = new Map(options.handlers);
    for (const x of options.exclude ?? []) m.delete(x);
    // 没启用的包的占位方法（返回 -32004）不列出
    m.set('api.describe', () => describeApi([...availableMethods(m), 'auth.hello'], options.protocol));
    return m;
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!hostAllowed(req.headers.host, port)) {
      res.writeHead(421, { 'Content-Type': 'text/plain' }).end('misdirected request\n');
      return;
    }
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(`${JSON.stringify({ ok: true, api: GATEWAY_API_VERSION })}\n`);
      return;
    }
    if (req.method === 'GET' && req.url === '/demo') {
      // 调试页（G1 验收用）：不含令牌，需要手动粘贴 gateway.json 里的 token
      res
        .writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src ws://127.0.0.1:* ws://localhost:*",
          'X-Frame-Options': 'DENY',
        })
        .end(DEMO_PAGE);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found\n');
  });

  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const path = (req.url ?? '').split('?')[0];
    if (path !== `/v${GATEWAY_API_VERSION}`) return rejectUpgrade(socket, 404, 'Not Found');
    if (!hostAllowed(req.headers.host, port)) {
      log(`[gateway] rejected: bad Host ${String(req.headers.host)}`);
      return rejectUpgrade(socket, 421, 'Misdirected Request');
    }
    const origin = req.headers.origin;
    // 浏览器一定带 Origin；原生客户端（Node、Rust）可以不带，但仍需令牌。
    // 网关自己的来源（/demo 页）也允许：这个来源上只有网关自己提供的内容。
    const selfOrigin = origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;
    if (typeof origin === 'string' && !allowedOrigins.has(origin) && !selfOrigin) {
      log(`[gateway] rejected: origin ${origin} not allowed`);
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    const key = req.headers['sec-websocket-key'];
    if (String(req.headers.upgrade).toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' || key.length === 0) {
      return rejectUpgrade(socket, 400, 'Bad Request');
    }
    const headerToken = bearer(req);
    if (headerToken !== undefined && !tokensEqual(headerToken, token)) {
      log('[gateway] rejected: bad bearer token');
      return rejectUpgrade(socket, 401, 'Unauthorized');
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.write(handshakeResponse(key));
    const ws = new WebSocketConnection(socket, head, options.websocket);
    const handlers = new Map<string, Handler>();
    const peer = new RpcPeer(new WsLineDuplex(ws), handlers, 'gateway');
    peers.add(peer);
    let authed = false;
    const timer = setTimeout(() => {
      if (!authed) ws.close(CloseCode.policyViolation, 'auth.hello required');
    }, authTimeoutMs);
    timer.unref();
    peer.once('close', () => {
      clearTimeout(timer);
      peers.delete(peer);
    });

    handlers.set('auth.hello', (p) => {
      const q = (p ?? {}) as { token?: unknown; client?: unknown; name?: unknown };
      if (authed) throw new RpcError(RpcErrorCode.conflict, 'already authenticated');
      if (headerToken === undefined && (typeof q.token !== 'string' || !tokensEqual(q.token, token))) {
        setImmediate(() => ws.close(CloseCode.policyViolation, 'bad token'));
        throw new RpcError(RpcErrorCode.denied, 'bad token');
      }
      const client = q.client ?? 'local-ui';
      // remote-device 只能经中继渠道接入（§9，G6），本机网关不接受。
      if (client !== 'local-ui') throw new RpcError(RpcErrorCode.denied, `client class ${String(client)} is not accepted on the local gateway`);
      authed = true;
      clearTimeout(timer);
      const cls: ClientClass = 'local-ui';
      peer.state.set('clientClass', cls);
      if (typeof q.name === 'string') peer.state.set('clientName', q.name.slice(0, 80));
      for (const [method, handler] of fullHandlers()) handlers.set(method, handler);
      handlers.set('auth.hello', () => {
        throw new RpcError(RpcErrorCode.conflict, 'already authenticated');
      });
      log(`[gateway] client connected class=${cls}${typeof q.name === 'string' ? ` name=${q.name.slice(0, 80)}` : ''}`);
      if (options.onAuthenticated !== undefined) setImmediate(() => options.onAuthenticated?.(peer, cls));
      return { api: GATEWAY_API_VERSION, client: cls, hub: options.hubInfo?.() ?? {} };
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('gateway: unexpected listen address');
  port = address.port;
  const url = `ws://127.0.0.1:${port}/v${GATEWAY_API_VERSION}`;
  const info: GatewayInfoFile = { url, token, pid: process.pid, api: GATEWAY_API_VERSION };
  writeFileAtomic(file, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  log(`[gateway] listening ${url} (origins: ${[...allowedOrigins].join(', ')})`);

  let closed = false;
  return {
    url,
    port,
    token,
    file,
    server,
    peers,
    async close() {
      if (closed) return;
      closed = true;
      for (const peer of peers) peer.close('gateway closing');
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) => server.close(() => done()));
      server.closeAllConnections?.();
      // 只删自己写的文件：新的 daemon 可能已经接管
      try {
        if (existsSync(file) && (JSON.parse(readFileSync(file, 'utf8')) as Partial<GatewayInfoFile>).token === token) unlinkSync(file);
      } catch {
        // 尽力而为
      }
    },
  };
}
