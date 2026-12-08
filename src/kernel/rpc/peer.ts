// 角色之间、扩展与 hub 之间的 JSON-RPC 2.0（按行分隔的 JSON），运行在任意 Duplex 上：
// 本地 Unix socket / Windows 命名管道，或 SSH 子进程的 stdio（design.md §3.2）。

import { createServer, connect, type Server, type Socket } from 'node:net';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

export const PROTOCOL_VERSION = 1;
/** 单条消息的上限：要容纳 ao_share 的 20 MB 文件（base64 后约 27 MB）加 JSON。 */
const MAX_LINE_BYTES = 40 * 1024 * 1024;

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const RpcErrorCode = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  closed: -32000,
  timeout: -32001,
  denied: -32003,
  /** 功能所属的扩展未启用（V4）。 */
  notEnabled: -32004,
  /** 执行端是主动连出的电脑（T3），此刻离线；结果在电脑上，电脑开机后可查看。 */
  execOffline: -32005,
  conflict: -32009,
} as const;

export interface CallContext {
  peer: RpcPeer;
}

export type Handler = (params: unknown, ctx: CallContext) => unknown;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
}

type Message = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

/** 一条连接的一端。双方都可以发请求、发通知。 */
export class RpcPeer extends EventEmitter {
  readonly name: string;
  readonly #stream: Duplex;
  readonly #handlers: ReadonlyMap<string, Handler>;
  readonly #pending = new Map<number, PendingCall>();
  readonly #notificationHandlers = new Map<string, Set<(params: unknown) => void>>();
  #nextId = 1;
  #buffer = '';
  #closed = false;
  /** 连接上挂的任意状态（例如订阅、会话标识）。 */
  readonly state = new Map<string, unknown>();
  readonly closed: Promise<void>;

  constructor(stream: Duplex, handlers: ReadonlyMap<string, Handler> = new Map(), name = 'peer') {
    super();
    this.name = name;
    this.#stream = stream;
    this.#handlers = handlers;
    stream.setEncoding?.('utf8');
    let resolveClosed!: () => void;
    this.closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    stream.on('data', (chunk: string | Buffer) => this.#onData(typeof chunk === 'string' ? chunk : chunk.toString('utf8')));
    const onEnd = (): void => {
      this.#shutdown(new RpcError(RpcErrorCode.closed, `connection ${this.name} closed`));
      resolveClosed();
    };
    stream.on('end', onEnd);
    stream.on('close', onEnd);
    stream.on('error', (error: Error) => {
      this.emit('transportError', error);
      onEnd();
    });
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  call<T = unknown>(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<T> {
    if (this.#closed) return Promise.reject(new RpcError(RpcErrorCode.closed, `connection ${this.name} closed`));
    const id = this.#nextId++;
    // 超过单条消息上限的请求不发出去（对方会断开连接）：直接报清楚的错
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    if (line.length > MAX_LINE_BYTES) return Promise.reject(new RpcError(RpcErrorCode.invalidParams, `${method}: message too large (${(line.length / 1_048_576).toFixed(1)} MB; at most ${MAX_LINE_BYTES / 1_048_576} MB per message)`));
    return new Promise<T>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 60_000;
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.#pending.delete(id);
              reject(new RpcError(RpcErrorCode.timeout, `${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      timer?.unref();
      this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.#writeLine(line);
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed) return;
    this.#send({ jsonrpc: '2.0', method, params });
  }

  onNotification(method: string, handler: (params: unknown) => void): () => void {
    let set = this.#notificationHandlers.get(method);
    if (set === undefined) {
      set = new Set();
      this.#notificationHandlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  /** 关闭原因（例如 ssh 退出时远端的最后几行 stderr），供上层展示。 */
  closeReason: string | undefined;

  close(reason?: string): void {
    if (!this.#closed && reason !== undefined) this.closeReason = reason;
    this.#shutdown(new RpcError(RpcErrorCode.closed, reason ?? `connection ${this.name} closed`));
    this.#stream.end();
    this.#stream.destroy();
  }

  #send(message: Message): void {
    this.#writeLine(`${JSON.stringify(message)}\n`);
  }

  #writeLine(line: string): void {
    try {
      this.#stream.write(line);
    } catch (error) {
      this.emit('transportError', error);
    }
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    if (this.#buffer.length > MAX_LINE_BYTES && !this.#buffer.includes('\n')) {
      this.emit('transportError', new Error(`rpc message too large (over ${MAX_LINE_BYTES / 1_048_576} MB); connection closed`));
      this.close();
      return;
    }
    let newline = this.#buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.#buffer.slice(0, newline).trim();
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.length > 0) this.#onLine(line);
      newline = this.#buffer.indexOf('\n');
    }
  }

  #onLine(line: string): void {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      // SSH 横幅等非 JSON 行忽略
      this.emit('noise', line);
      return;
    }
    if (message.method !== undefined) {
      if (message.id === undefined || message.id === null) {
        for (const handler of this.#notificationHandlers.get(message.method) ?? []) {
          try {
            handler(message.params);
          } catch (error) {
            this.emit('handlerError', error);
          }
        }
        return;
      }
      void this.#handleRequest(message.id, message.method, message.params);
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.#pending.get(message.id);
      if (pending === undefined) return;
      this.#pending.delete(message.id);
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      if (message.error !== undefined) {
        pending.reject(new RpcError(message.error.code, message.error.message, message.error.data));
      } else {
        pending.resolve(message.result);
      }
    }
  }

  async #handleRequest(id: number | string, method: string, params: unknown): Promise<void> {
    const handler = this.#handlers.get(method);
    if (handler === undefined) {
      this.#send({ jsonrpc: '2.0', id, error: { code: RpcErrorCode.methodNotFound, message: `unknown method ${method}` } });
      return;
    }
    try {
      const result = await handler(params, { peer: this });
      this.#send({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (error) {
      const rpc =
        error instanceof RpcError
          ? error
          : new RpcError(RpcErrorCode.internal, error instanceof Error ? error.message : String(error));
      this.#send({ jsonrpc: '2.0', id, error: { code: rpc.code, message: rpc.message, data: rpc.data } });
    }
  }

  #shutdown(error: RpcError): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.emit('close');
  }
}

/**
 * 角色进程的本地监听地址：POSIX 为 service root 下的 socket，Windows 为命名管道。
 * sockaddr_un 的路径上限在 Linux 为 108 字节、macOS 为 104 字节；service root 很深时（例如 macOS 的
 * /var/folders/…/T/ 临时目录）退回到 /tmp 下由 uid + service root 哈希命名的短路径。
 */
export function socketAddress(serviceRoot: string, role: string): string {
  if (process.platform === 'win32') {
    // Windows 路径不区分大小写：同一个 home 写成 C:\Users\… 与 c:\users\… 必须得到同一条命名管道
    const hash = createHash('sha256').update(serviceRoot.toLowerCase()).digest('hex').slice(0, 12);
    return `\\\\.\\pipe\\pi-ao-${hash}-${role}`;
  }
  const hash = createHash('sha256').update(serviceRoot).digest('hex').slice(0, 12);
  const preferred = `${serviceRoot}/${role}.sock`;
  if (Buffer.byteLength(preferred) <= MAX_SOCKET_PATH_BYTES) return preferred;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `${SHORT_SOCKET_PREFIX}${uid}-${hash}-${role}.sock`;
}

/** 留出余量：macOS 的 sun_path 为 104 字节（含结尾 NUL）。 */
export const MAX_SOCKET_PATH_BYTES = 100;
const SHORT_SOCKET_PREFIX = '/tmp/pi-ao-';

/** /tmp 下的短 socket 是共享目录：只接受属于当前用户的 socket，避免连到他人抢先创建的监听者。 */
function checkSharedSocketOwner(address: string): void {
  if (process.platform === 'win32' || !address.startsWith(SHORT_SOCKET_PREFIX) || typeof process.getuid !== 'function') return;
  let uid: number;
  try {
    uid = lstatSync(address).uid;
  } catch {
    return; // 不存在：交给 connect/listen 报错或创建
  }
  if (uid !== process.getuid()) throw new Error(`refusing socket ${address}: owned by uid ${uid}, not ${process.getuid()}`);
}

export interface RpcServer {
  server: Server;
  peers: Set<RpcPeer>;
  close(): Promise<void>;
}

/** 在本地地址上监听。调用前应已持有单实例锁，因此可以安全删除残留的 socket 文件。 */
export function listen(address: string, handlers: ReadonlyMap<string, Handler>, onPeer?: (peer: RpcPeer) => void): Promise<RpcServer> {
  if (process.platform !== 'win32' && existsSync(address)) {
    checkSharedSocketOwner(address);
    unlinkSync(address);
  }
  const peers = new Set<RpcPeer>();
  const server = createServer((socket: Socket) => {
    const peer = new RpcPeer(socket, handlers, 'client');
    peers.add(peer);
    peer.once('close', () => peers.delete(peer));
    onPeer?.(peer);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.off('error', reject);
      if (process.platform !== 'win32' && address.startsWith(SHORT_SOCKET_PREFIX)) {
        try {
          chmodSync(address, 0o600);
        } catch {
          // 尽力而为
        }
      }
      resolve({
        server,
        peers,
        close: () =>
          new Promise<void>((done) => {
            for (const peer of peers) peer.close();
            server.close(() => done());
          }),
      });
    });
  });
}

/** 连接本地角色进程。 */
export function connectLocal(address: string, handlers: ReadonlyMap<string, Handler> = new Map(), name = 'local'): Promise<RpcPeer> {
  return new Promise((resolve, reject) => {
    try {
      checkSharedSocketOwner(address);
    } catch (error) {
      reject(error);
      return;
    }
    const socket = connect(address);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(new RpcPeer(socket, handlers, name));
    });
  });
}
