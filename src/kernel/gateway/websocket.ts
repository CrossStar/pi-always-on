// 最小 WebSocket 服务端（RFC 6455），只为本机网关服务（gateway.md §2）：
// 握手、文本帧、分片、ping/pong、关闭。不支持扩展（压缩）和子协议；二进制帧按 1003 关闭。
// WsLineDuplex 把“一帧一条 JSON”适配成 RpcPeer 使用的“按行分隔的 JSON”流，从而复用 RpcPeer。

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

export const CloseCode = {
  normal: 1000,
  goingAway: 1001,
  protocolError: 1002,
  unsupportedData: 1003,
  invalidPayload: 1007,
  policyViolation: 1008,
  tooBig: 1009,
  internal: 1011,
} as const;

/** Sec-WebSocket-Accept 的值。 */
export function acceptKey(key: string): string {
  return createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

/** 握手响应（101）。调用方已完成所有校验。 */
export function handshakeResponse(key: string): string {
  return [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    '',
  ].join('\r\n');
}

/** 拒绝握手：写一个普通 HTTP 响应并关闭。 */
export function rejectUpgrade(socket: Socket, status: number, reason: string): void {
  const body = `${reason}\n`;
  socket.end(
    [`HTTP/1.1 ${status} ${reason}`, 'Content-Type: text/plain; charset=utf-8', `Content-Length: ${Buffer.byteLength(body)}`, 'Connection: close', '', body].join('\r\n'),
  );
}

/** 编码一个服务端帧（服务端到客户端不加掩码）。 */
export function encodeFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

/** 编码一个客户端帧（带掩码），测试与本机工具用。 */
export function encodeClientFrame(opcode: number, payload: Buffer, mask: Buffer = Buffer.from([0x12, 0x34, 0x56, 0x78]), fin = true): Buffer {
  const server = encodeFrame(opcode, payload, fin);
  const headerLen = server.length - payload.length;
  const header = Buffer.from(server.subarray(0, headerLen));
  header[1] = (header[1] ?? 0) | 0x80;
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

export interface WebSocketOptions {
  maxMessageBytes?: number;
  /** 心跳间隔；两个间隔内没有 pong 就断开。0 表示不发心跳。 */
  pingIntervalMs?: number;
}

/**
 * 一条已完成握手的服务端连接。事件：'message' (text)、'close' (code, reason)。
 */
export class WebSocketConnection extends EventEmitter {
  readonly #socket: Socket;
  readonly #maxMessageBytes: number;
  #buffer: Buffer = Buffer.alloc(0);
  #fragments: Buffer[] = [];
  #fragmentBytes = 0;
  #fragmentOpcode = 0;
  #closed = false;
  #closeSent = false;
  #awaitingPong = false;
  #pingTimer: NodeJS.Timeout | undefined;

  constructor(socket: Socket, head: Buffer = Buffer.alloc(0), options: WebSocketOptions = {}) {
    super();
    this.#socket = socket;
    this.#maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.#onData(chunk));
    socket.on('close', () => this.#finish(CloseCode.goingAway, 'socket closed'));
    socket.on('error', () => this.#finish(CloseCode.goingAway, 'socket error'));
    const interval = options.pingIntervalMs ?? 30_000;
    if (interval > 0) {
      this.#pingTimer = setInterval(() => {
        if (this.#awaitingPong) {
          this.terminate('ping timeout');
          return;
        }
        this.#awaitingPong = true;
        this.#write(encodeFrame(0x9, Buffer.alloc(0)));
      }, interval);
      this.#pingTimer.unref();
    }
    if (head.length > 0) this.#onData(head);
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  send(text: string): void {
    if (this.#closed || this.#closeSent) return;
    this.#write(encodeFrame(0x1, Buffer.from(text, 'utf8')));
  }

  /** 正常关闭：发送 close 帧，等对方回 close 或超时后断开。 */
  close(code: number = CloseCode.normal, reason = ''): void {
    if (this.#closed) return;
    this.#sendClose(code, reason);
    const timer = setTimeout(() => this.terminate('close timeout'), 2_000);
    timer.unref();
  }

  terminate(reason = 'terminated'): void {
    this.#socket.destroy();
    this.#finish(CloseCode.goingAway, reason);
  }

  #sendClose(code: number, reason: string): void {
    if (this.#closeSent) return;
    this.#closeSent = true;
    const r = Buffer.from(reason.slice(0, 100), 'utf8');
    const payload = Buffer.alloc(2 + r.length);
    payload.writeUInt16BE(code, 0);
    r.copy(payload, 2);
    this.#write(encodeFrame(0x8, payload));
  }

  #fail(code: number, reason: string): void {
    this.#sendClose(code, reason);
    this.#socket.end();
    this.#finish(code, reason);
  }

  #write(frame: Buffer): void {
    if (this.#socket.destroyed) return;
    this.#socket.write(frame);
  }

  #finish(code: number, reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#pingTimer !== undefined) clearInterval(this.#pingTimer);
    this.#buffer = Buffer.alloc(0);
    this.#fragments = [];
    this.emit('close', code, reason);
  }

  #onData(chunk: Buffer): void {
    if (this.#closed) return;
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    while (!this.#closed) {
      const frame = this.#parseFrame();
      if (frame === undefined) return;
      this.#onFrame(frame.fin, frame.opcode, frame.payload);
    }
  }

  #parseFrame(): { fin: boolean; opcode: number; payload: Buffer } | undefined {
    const b = this.#buffer;
    if (b.length < 2) return undefined;
    const b0 = b[0] ?? 0;
    const b1 = b[1] ?? 0;
    const fin = (b0 & 0x80) !== 0;
    if ((b0 & 0x70) !== 0) {
      this.#fail(CloseCode.protocolError, 'reserved bits set');
      return undefined;
    }
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    if (!masked) {
      this.#fail(CloseCode.protocolError, 'client frames must be masked');
      return undefined;
    }
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return undefined;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) return undefined;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(this.#maxMessageBytes)) {
        this.#fail(CloseCode.tooBig, 'message too big');
        return undefined;
      }
      len = Number(big);
      offset = 10;
    }
    if (len > this.#maxMessageBytes) {
      this.#fail(CloseCode.tooBig, 'message too big');
      return undefined;
    }
    if (b.length < offset + 4 + len) return undefined;
    const mask = b.subarray(offset, offset + 4);
    const payload = Buffer.alloc(len);
    const start = offset + 4;
    for (let i = 0; i < len; i++) payload[i] = (b[start + i] ?? 0) ^ (mask[i % 4] ?? 0);
    this.#buffer = b.subarray(start + len);
    return { fin, opcode, payload };
  }

  #onFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        this.#fail(CloseCode.protocolError, 'invalid control frame');
        return;
      }
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : CloseCode.normal;
        this.#sendClose(code === 1005 || code === 1006 || code === 1015 ? CloseCode.normal : code, '');
        this.#socket.end();
        this.#finish(code, payload.subarray(2).toString('utf8'));
      } else if (opcode === 0x9) {
        this.#write(encodeFrame(0xa, payload));
      } else if (opcode === 0xa) {
        this.#awaitingPong = false;
      } else {
        this.#fail(CloseCode.protocolError, `unknown control opcode ${opcode}`);
      }
      return;
    }
    if (opcode === 0x0) {
      if (this.#fragmentOpcode === 0) {
        this.#fail(CloseCode.protocolError, 'unexpected continuation');
        return;
      }
    } else if (opcode === 0x1 || opcode === 0x2) {
      if (this.#fragmentOpcode !== 0) {
        this.#fail(CloseCode.protocolError, 'expected continuation');
        return;
      }
      if (opcode === 0x2) {
        this.#fail(CloseCode.unsupportedData, 'binary frames are not supported');
        return;
      }
      this.#fragmentOpcode = opcode;
    } else {
      this.#fail(CloseCode.protocolError, `unknown opcode ${opcode}`);
      return;
    }
    this.#fragmentBytes += payload.length;
    if (this.#fragmentBytes > this.#maxMessageBytes) {
      this.#fail(CloseCode.tooBig, 'message too big');
      return;
    }
    this.#fragments.push(payload);
    if (!fin) return;
    const whole = this.#fragments.length === 1 ? (this.#fragments[0] ?? Buffer.alloc(0)) : Buffer.concat(this.#fragments);
    this.#fragments = [];
    this.#fragmentBytes = 0;
    this.#fragmentOpcode = 0;
    let text: string;
    try {
      text = utf8.decode(whole);
    } catch {
      this.#fail(CloseCode.invalidPayload, 'invalid utf-8');
      return;
    }
    this.emit('message', text);
  }
}

/**
 * RpcPeer 读写的是按行分隔的 JSON；WebSocket 一帧一条消息。
 * 入站：每条消息去掉内部换行后加 '\n' 推给 RpcPeer。出站：按 '\n' 切开，每行发一帧。
 */
export class WsLineDuplex extends Duplex {
  readonly ws: WebSocketConnection;
  #pending = '';

  constructor(ws: WebSocketConnection) {
    super({ decodeStrings: false });
    this.ws = ws;
    ws.on('message', (text: string) => {
      // JSON 本身不会含未转义的换行；多余空白行由 RpcPeer 忽略。
      this.push(`${text.replace(/[\r\n]+/g, ' ')}\n`);
    });
    ws.once('close', () => {
      this.push(null);
      this.destroy();
    });
  }

  override _read(): void {
    // 推送式：数据到达时直接 push
  }

  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#pending += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    let newline = this.#pending.indexOf('\n');
    while (newline >= 0) {
      const line = this.#pending.slice(0, newline);
      this.#pending = this.#pending.slice(newline + 1);
      if (line.trim().length > 0) this.ws.send(line);
      newline = this.#pending.indexOf('\n');
    }
    callback();
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.ws.close(CloseCode.normal, '');
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!this.ws.isClosed) this.ws.close(CloseCode.normal, '');
    callback(error);
  }
}
