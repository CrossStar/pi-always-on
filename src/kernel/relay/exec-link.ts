// 执行节点链路（T3）：用户电脑上的 exec 经中继主动连出到 hub，复用设备配对的会话密钥与密封信封。
// 信封里装的不是裸 JSON-RPC，而是下面的帧：带会话号 s（防止中继信箱里上一次连接的旧请求在电脑重新上线后被执行），
// 大消息切成多段（中继单帧与离线信箱都有上限；批次结果、文件内容可能有几 MB）。
// hub 端与 exec 端共用本文件；双方各在帧流上跑一个 RpcPeer：hub 调 exec 的方法（events.subscribe、exec.*），
// exec 推 events.push。内核模块，不依赖领域包。

import { Duplex } from 'node:stream';

/** 帧（信封解开后的明文）。 */
export type ExecFrame =
  /** exec → hub：上线（每次连上中继换一个新会话号），或回应 probe（沿用当前会话号）。 */
  | { x: 'hello'; s: string; name: string; version?: string; platform?: string }
  /** hub → exec：接受会话 s。 */
  | { x: 'welcome'; s: string }
  /** hub → exec：hub 重启或重连中继后请 exec 报到。 */
  | { x: 'probe' }
  | { x: 'ping'; s: string }
  | { x: 'pong'; s: string }
  /** exec → hub：正常退出。 */
  | { x: 'bye'; s: string }
  /** JSON-RPC 消息（一行 JSON 的文本）；n > 1 时是第 i 段（从 0 起），id 区分同时在传的多段消息。 */
  | { x: 'm'; s: string; d: string; id?: number; i?: number; n?: number }
  /** hub → exec：配对确认后的第一条消息。 */
  | { x: 'paired'; hub: { id: string; name: string }; name: string };

/** 配对码里标记“执行节点”的参数（手机扫到它会拒绝，执行节点只接受带它的码）。 */
export const EXEC_INVITE_PARAM = 'x';
export const EXEC_INVITE_VALUE = 'exec';

/** 每段的字符数：中文按 UTF-8 三字节、再经 JSON 转义与 base64 后仍远低于中继离线信箱的 256 KB。 */
export const CHUNK_CHARS = 32_000;
/** 重组后单条消息的上限（字符）。 */
export const MAX_MESSAGE_CHARS = 64 * 1024 * 1024;
/** 同时在重组的消息数上限。 */
const MAX_PARTIALS = 32;

export function isExecFrame(v: unknown): v is ExecFrame {
  const f = v as { x?: unknown } | null;
  return typeof f === 'object' && f !== null && typeof f.x === 'string' && ['hello', 'welcome', 'probe', 'ping', 'pong', 'bye', 'm', 'paired'].includes(f.x);
}

export function newSessionId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * RpcPeer 的底层流：RpcPeer 写出的每一行变成一个或多个 'm' 帧；收到的 'm' 帧重组后推给 RpcPeer。
 * 只处理本会话（s）的帧，其他会话的帧由调用方丢弃。
 */
export class FrameStream extends Duplex {
  readonly session: string;
  readonly #send: (frame: ExecFrame) => void;
  readonly #onDrop: (why: string) => void;
  #pending = '';
  #nextId = 1;
  readonly #partials = new Map<number, { n: number; parts: string[]; got: number; size: number }>();

  constructor(session: string, send: (frame: ExecFrame) => void, onDrop: (why: string) => void = () => {}) {
    super({ decodeStrings: false });
    this.session = session;
    this.#send = send;
    this.#onDrop = onDrop;
  }

  /** 收到本会话的 'm' 帧。 */
  deliver(frame: Extract<ExecFrame, { x: 'm' }>): void {
    if (typeof frame.d !== 'string') return;
    const n = frame.n ?? 1;
    if (n <= 1) {
      this.push(`${frame.d}\n`);
      return;
    }
    const id = frame.id;
    const i = frame.i;
    if (typeof id !== 'number' || typeof i !== 'number' || !Number.isInteger(n) || i < 0 || i >= n || n * CHUNK_CHARS > MAX_MESSAGE_CHARS * 2) {
      this.#onDrop('malformed chunk');
      return;
    }
    let p = this.#partials.get(id);
    if (p === undefined) {
      if (this.#partials.size >= MAX_PARTIALS) {
        const oldest = this.#partials.keys().next().value;
        if (oldest !== undefined) this.#partials.delete(oldest);
        this.#onDrop('too many partial messages; dropped the oldest');
      }
      p = { n, parts: new Array<string>(n).fill(''), got: 0, size: 0 };
      this.#partials.set(id, p);
    }
    if (p.n !== n || p.parts[i] !== '') return; // 重复段或不一致：忽略
    p.parts[i] = frame.d;
    p.got += 1;
    p.size += frame.d.length;
    if (p.size > MAX_MESSAGE_CHARS) {
      this.#partials.delete(id);
      this.#onDrop(`message larger than ${MAX_MESSAGE_CHARS} chars`);
      return;
    }
    if (p.got < p.n) return;
    this.#partials.delete(id);
    this.push(`${p.parts.join('')}\n`);
  }

  override _read(): void {
    // 推送式
  }

  override _write(chunk: unknown, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.#pending += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
    let newline = this.#pending.indexOf('\n');
    while (newline >= 0) {
      const line = this.#pending.slice(0, newline).trim();
      this.#pending = this.#pending.slice(newline + 1);
      if (line.length > 0) this.#sendLine(line);
      newline = this.#pending.indexOf('\n');
    }
    callback();
  }

  #sendLine(line: string): void {
    if (line.length <= CHUNK_CHARS) {
      this.#send({ x: 'm', s: this.session, d: line });
      return;
    }
    const n = Math.ceil(line.length / CHUNK_CHARS);
    const id = this.#nextId++;
    for (let i = 0; i < n; i += 1) this.#send({ x: 'm', s: this.session, id, i, n, d: line.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.push(null);
    callback();
  }
}
