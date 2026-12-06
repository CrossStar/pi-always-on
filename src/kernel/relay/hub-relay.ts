// 中继渠道的 hub 端（gateway.md §9；ao-desk design/relay.md）：
// - 一条到中继的出站 WebSocket，断线按指数退避重连，用 hub 身份签名认证；
// - 设备配对（setup.devices.*，只对 pi 与 local-ui 开放）：一次性密钥 K、确认码、route.add；
// - 每台已配对设备在 hub 内是一条 RpcPeer：设备发来的密封信封解开后是 JSON-RPC 请求，
//   按 remote-device 信任等级（白名单）交给 hub 的 handler；回复与通知同样密封后经中继发回；
// - 通知：给每台设备发一条密封的 notification，并发一个只带密封摘要的 wake（APNs/FCM 看不到内容）。
// 内核模块：不依赖任何领域包；hub 的 handler、审批入口由组装层注入。

import { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { describeApi, type ProtocolDescription } from '../gateway/server.ts';
import { RpcError, RpcErrorCode, RpcPeer, type Handler } from '../rpc/peer.ts';
import { b64, deriveSession, idOf, importSessionKey, open, PROTOCOL, randomBytes, seal, type CryptoKey, type Identity, type Sealed, type Session } from './protocol/crypto.ts';
import { inviteUri, openJoin, SecureChannel, type ClientToRelay, type JoinRequest, type RelayToClient } from './protocol/messages.ts';
import { RelayConnection, type SocketLike } from './protocol/connection.ts';
import { DeviceStore, deviceView, type DeviceRecord, type DeviceView } from './devices.ts';
import { loadOrCreateHubIdentity } from './identity.ts';

/**
 * remote-device（经中继接入的手机）可调用的方法（gateway.md §3.2）：查询、运维类审批、收紧权限、提问。
 * 其余一律 -32003。approvals.answer 另有检查：只接受运维类审批，研究类拒绝。setup.* 永远不在这里。
 * 授权（W2）：手机只能看、撤销与收紧（grants.update 的放宽由 hub 的 handler 按连接类别拒绝）；grants.create 不在这里。
 */
export const REMOTE_DEVICE_METHODS: readonly string[] = [
  'hub.info',
  'api.describe',
  'jobs.list',
  'jobs.get',
  'logs.read',
  'tasks.list',
  'approvals.list',
  'approvals.answer',
  'docs.batch.list',
  'docs.batch.get',
  'docs.files.read',
  'docs.review.set',
  'digest.get',
  'research.autonomy.status',
  'research.autonomy.off',
  'agent.ask',
  'tasks.watch',
  'tasks.away',
  'agent.history',
  'agent.post',
  'grants.list',
  'grants.actions',
  'grants.revoke',
  'grants.update',
  'extensions.list',
  // 产出（V3）：手机只读查看；创建与更新只有工作区 agent 能做（ws_artifact）
  'artifacts.list',
  'artifacts.get',
];

export const PHONE_DENIED = 'not allowed from a phone';

/** 审批记录里的 via：手机上的回答。 */
export const PHONE_VIA = 'phone';

// ---------------------------------------------------------------------------
// 推送摘要：wake 里的 preview 用设备会话密钥加密，附加数据不含序号（推送通道不保证顺序，
// 也不占用信封序号）；与信封的附加数据不同，所以摘要不能被当作信封重放，反之亦然。
// 手机端（ao-desk）用同样的 AAD 解密；这部分约定以后并入 relay-protocol。

export function previewAad(to: string, from: string): string {
  return `${PROTOCOL}|preview|${to}|${from}`;
}

export interface WakePreview {
  title: string;
  severity: string;
}

export async function sealPreview(key: CryptoKey, to: string, from: string, preview: WakePreview): Promise<Sealed> {
  return seal(key, JSON.stringify(preview), previewAad(to, from));
}

/** 设备端解密（self = deviceId，from = hubId）。 */
export async function openPreview(key: CryptoKey, self: string, from: string, sealed: Sealed): Promise<WakePreview> {
  return JSON.parse(await open(key, sealed, previewAad(self, from))) as WakePreview;
}

// ---------------------------------------------------------------------------

export interface ApprovalPort {
  /** 按 ID 或前缀找审批。 */
  lookup(idOrPrefix: string): { id: string; kind: 'ops' | 'research' } | undefined;
  answer(id: string, decision: 'approved' | 'denied' | `approved:${string}`, via: string): Promise<unknown>;
}

export interface RelayHubOptions {
  home: string;
  /** hub 数据库（设备表建在这里）。 */
  db: DatabaseSync;
  /** 中继地址（ws:// 或 wss://，含路径 /v1）；省略表示未配置，只能列出与吊销设备。 */
  url?: string;
  /** 配对成功后告诉手机的 hub 名称（主机名）。 */
  hubName: string;
  /** hub 的完整 handler 表（延迟取：组装层先建 RelayHub 再建表）。 */
  handlers: () => ReadonlyMap<string, Handler>;
  approvals: ApprovalPort;
  /** 推给本机图形客户端的通知（devices.pairing）。 */
  notifyLocal?: (method: string, params: unknown) => void;
  protocol?: ProtocolDescription;
  log?: (line: string) => void;
  /** 测试注入。 */
  createSocket?: (url: string) => SocketLike;
  reconnect?: { minMs?: number; maxMs?: number };
  /** 等待中继回复（pair.opened、routed）的超时。 */
  replyTimeoutMs?: number;
  /** 收到配对请求后等待用户确认的时长。 */
  confirmTtlMs?: number;
  now?: () => number;
}

/** 断线期间暂存的出站帧上限（超过后丢弃最早的）。 */
const MAX_QUEUED = 500;

/** RpcPeer 按行读写 JSON；这里一行对应一条密封信封里的消息。 */
class EnvelopeStream extends Duplex {
  readonly #onMessage: (message: unknown) => void;
  #pending = '';

  constructor(onMessage: (message: unknown) => void) {
    super({ decodeStrings: false });
    this.#onMessage = onMessage;
  }

  deliver(message: unknown): void {
    this.push(`${JSON.stringify(message)}\n`);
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
      if (line.length > 0) {
        try {
          this.#onMessage(JSON.parse(line) as unknown);
        } catch {
          // RpcPeer 只写 JSON
        }
      }
      newline = this.#pending.indexOf('\n');
    }
    callback();
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.push(null);
    callback();
  }
}

/** 白名单以外的方法都返回 -32003（包括 hub 上不存在的方法，手机端不需要区分）。 */
class DeviceHandlerMap extends Map<string, Handler> {
  override get(method: string): Handler | undefined {
    return (
      super.get(method) ??
      (() => {
        throw new RpcError(RpcErrorCode.denied, `${method} is ${PHONE_DENIED}`);
      })
    );
  }
}

interface DeviceLink {
  record: DeviceRecord;
  key: CryptoKey;
  channel: SecureChannel;
  stream: EnvelopeStream;
  peer: RpcPeer;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
}

interface Slot {
  secret: Uint8Array<ArrayBuffer>;
  expiresAt: number;
  pending?: { join: JoinRequest; session: Session; requestedAt: number };
}

const clean = (v: unknown, fallback: string, max = 80): string => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, max) : fallback);

export class RelayHub {
  readonly #opts: RelayHubOptions;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly store: DeviceStore;
  readonly #links = new Map<string, DeviceLink>();
  readonly #slots = new Map<string, Slot>();
  #identity: Identity | undefined;
  #conn: RelayConnection | undefined;
  #ready = false;
  #queue: ClientToRelay[] = [];
  #attempt = 0;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #closed = false;
  #warnedUnknown = new Set<string>();

  constructor(options: RelayHubOptions) {
    this.#opts = options;
    this.#log = options.log ?? (() => {});
    this.#now = options.now ?? Date.now;
    this.store = new DeviceStore(options.db);
  }

  get configured(): boolean {
    return this.#opts.url !== undefined;
  }

  get connected(): boolean {
    return this.#ready;
  }

  get hubId(): string | undefined {
    return this.#identity?.id;
  }

  /** 加载身份、恢复已配对设备的会话，开始连接中继。未配置中继时什么都不做。 */
  async start(): Promise<void> {
    if (this.#opts.url === undefined) return;
    const { identity, created, file } = await loadOrCreateHubIdentity(this.#opts.home);
    this.#identity = identity;
    this.#log(`[relay] hub id ${identity.id}${created ? ` (new identity written to ${file})` : ''}`);
    for (const d of this.store.active()) {
      if (d.sessionKey.length === 0) continue;
      try {
        await this.#attach(d);
      } catch (error) {
        this.#log(`[relay] device ${d.id.slice(0, 8)} could not be restored: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.#links.size > 0) this.#log(`[relay] restored ${this.#links.size} paired device(s)`);
    this.#connect();
  }

  /** 立即断开并重连（例如代理设置变了）。 */
  reconnectNow(): void {
    this.#conn?.close();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#reconnectTimer !== undefined) clearTimeout(this.#reconnectTimer);
    // 等已排队的密封发送完成，再断开
    await Promise.allSettled([...this.#links.values()].map((l) => l.sendChain));
    for (const link of this.#links.values()) link.peer.close('relay closing');
    this.#links.clear();
    this.#ready = false;
    this.#conn?.close();
    this.#conn = undefined;
  }

  // -------------------------------------------------------------------------
  // 连接

  #connect(): void {
    const url = this.#opts.url;
    const identity = this.#identity;
    if (this.#closed || url === undefined || identity === undefined) return;
    let conn: RelayConnection;
    try {
      conn = RelayConnection.connect(url, 'hub', identity, this.#opts.createSocket);
    } catch (error) {
      this.#log(`[relay] cannot connect to ${url}: ${error instanceof Error ? error.message : String(error)}`);
      this.#scheduleReconnect();
      return;
    }
    this.#conn = conn;
    conn.on((m) => {
      if (this.#conn === conn) void this.#onMessage(m);
    });
    conn.ready.then(
      ({ mailbox }) => {
        if (this.#conn !== conn || this.#closed) return;
        this.#ready = true;
        this.#attempt = 0;
        this.#log(`[relay] connected to ${url} as hub ${identity.id.slice(0, 8)}${mailbox > 0 ? ` (${mailbox} queued envelope(s))` : ''}`);
        const queued = this.#queue;
        this.#queue = [];
        for (const m of queued) conn.send(m);
        // 吊销后中继还没确认删除的路由
        for (const d of this.store.list()) if (d.revokedAt !== undefined && !d.unrouted) conn.send({ t: 'route.remove', device: d.id });
      },
      () => {},
    );
    void conn.closed.then(({ code, reason }) => {
      if (this.#conn !== conn) return;
      const wasReady = this.#ready;
      this.#ready = false;
      this.#conn = undefined;
      if (this.#closed) return;
      this.#log(`[relay] ${wasReady ? 'disconnected' : 'connection failed'} (${code}${reason.length > 0 ? ` ${reason}` : ''})`);
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (this.#closed) return;
    const min = this.#opts.reconnect?.minMs ?? 1_000;
    const max = this.#opts.reconnect?.maxMs ?? 60_000;
    const base = Math.min(max, min * 2 ** this.#attempt);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.#attempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.#connect();
    }, delay);
    this.#reconnectTimer.unref();
  }

  /** 发给中继；未连上时暂存，连上后补发。 */
  #send(m: ClientToRelay): void {
    if (this.#ready && this.#conn !== undefined) {
      this.#conn.send(m);
      return;
    }
    this.#queue.push(m);
    if (this.#queue.length > MAX_QUEUED) {
      const dropped = this.#queue.length - MAX_QUEUED;
      this.#queue = this.#queue.slice(-MAX_QUEUED);
      this.#log(`[relay] offline queue full: dropped ${dropped} oldest frame(s)`);
    }
  }

  #requireReady(): RelayConnection {
    if (this.#opts.url === undefined) throw new RpcError(RpcErrorCode.invalidRequest, 'relay is not configured (set relay.url in config.json)');
    if (!this.#ready || this.#conn === undefined) throw new RpcError(RpcErrorCode.invalidRequest, `not connected to the relay ${this.#opts.url}; try again shortly`);
    return this.#conn;
  }

  async #onMessage(m: RelayToClient): Promise<void> {
    switch (m.t) {
      case 'env':
        this.#onEnvelope(m);
        return;
      case 'pair.request':
        await this.#onPairRequest(m);
        return;
      case 'routed':
        this.#log(`[relay] route to device ${m.device.slice(0, 8)} added`);
        return;
      case 'unrouted':
        this.store.setUnrouted(m.device);
        this.#log(`[relay] route to device ${m.device.slice(0, 8)} removed`);
        return;
      case 'error':
        this.#log(`[relay] error ${m.code}: ${m.message}${m.ref === undefined ? '' : ` (${m.ref.slice(0, 16)})`}`);
        return;
      default:
        return;
    }
  }

  // -------------------------------------------------------------------------
  // 设备

  /** 为一台已配对设备建立会话通道与 RpcPeer（remote-device）。 */
  async #attach(record: DeviceRecord): Promise<DeviceLink> {
    const identity = this.#identity;
    if (identity === undefined) throw new Error('relay identity not loaded');
    const key = await importSessionKey(record.sessionKey);
    const channel = new SecureChannel(key, identity.id, record.id, { sendSeq: record.sendSeq, recvSeq: record.recvSeq });
    const handlers = new DeviceHandlerMap();
    const full = this.#opts.handlers();
    for (const method of REMOTE_DEVICE_METHODS) {
      const h = full.get(method);
      if (h !== undefined) handlers.set(method, h);
    }
    handlers.set('api.describe', () => describeApi([...handlers.keys()], this.#opts.protocol));
    handlers.set('approvals.answer', (p) => this.#phoneAnswer(p));
    let link!: DeviceLink;
    const stream = new EnvelopeStream((message) => this.#sealTo(link, message));
    const peer = new RpcPeer(stream, handlers, `device:${record.id.slice(0, 8)}`);
    link = { record, key, channel, stream, peer, sendChain: Promise.resolve(), recvChain: Promise.resolve() };
    peer.state.set('clientClass', 'remote-device');
    peer.state.set('deviceId', record.id);
    peer.state.set('clientName', record.name);
    this.#links.get(record.id)?.peer.close('replaced');
    this.#links.set(record.id, link);
    // 每台设备一个观察者会话（kind ui、离开）：查询类 handler 需要 session.hello；
    // 标为离开，手机不会让 hub 以为用户在电脑前而不再推送。
    const hello = full.get('session.hello');
    if (hello !== undefined) {
      try {
        await hello({ sessionId: `device:${record.id}`, kind: 'ui', presence: 'away', name: `phone · ${record.name}` }, { peer });
      } catch (error) {
        this.#log(`[relay] device ${record.id.slice(0, 8)} session: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return link;
  }

  /** 密封并发出（按设备串行，保证序号与发送顺序一致）。 */
  #sealTo(link: DeviceLink, message: unknown): Promise<void> {
    link.sendChain = link.sendChain
      .then(async () => {
        if (this.#links.get(link.record.id) !== link) return;
        const env = await link.channel.seal(message);
        this.store.setSendSeq(link.record.id, link.channel.state.sendSeq);
        this.#send(env);
      })
      .catch((error: unknown) => this.#log(`[relay] seal for ${link.record.id.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`));
    return link.sendChain;
  }

  #onEnvelope(m: Extract<RelayToClient, { t: 'env' }>): void {
    const link = this.#links.get(m.from);
    if (link === undefined) {
      if (!this.#warnedUnknown.has(m.from)) {
        this.#warnedUnknown.add(m.from);
        this.#log(`[relay] ignored envelope from unpaired or revoked device ${m.from.slice(0, 8)}`);
      }
      return;
    }
    link.recvChain = link.recvChain.then(async () => {
      if (this.#links.get(m.from) !== link) return;
      let message: unknown;
      try {
        message = await link.channel.open(m);
      } catch (error) {
        this.#log(`[relay] rejected envelope from ${m.from.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      this.store.received(link.record.id, link.channel.state.recvSeq, this.#now());
      const rpc = message as { jsonrpc?: unknown } | null;
      if (typeof rpc !== 'object' || rpc === null || rpc.jsonrpc !== '2.0') {
        this.#log(`[relay] ignored non-JSON-RPC message from ${m.from.slice(0, 8)}`);
        return;
      }
      link.stream.deliver(message);
    });
  }

  async #phoneAnswer(p: unknown): Promise<unknown> {
    const { id, decision } = (p ?? {}) as { id?: unknown; decision?: unknown };
    if (typeof id !== 'string' || typeof decision !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'id and decision are required');
    if (decision !== 'approved' && decision !== 'denied' && !decision.startsWith('approved:')) throw new RpcError(RpcErrorCode.invalidParams, `invalid decision ${decision}`);
    const a = this.#opts.approvals.lookup(id);
    if (a === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown approval ${id}`);
    if (a.kind !== 'ops') throw new RpcError(RpcErrorCode.denied, 'research decisions are not allowed from a phone; answer them in pi or the desktop client');
    return this.#opts.approvals.answer(a.id, decision as 'approved' | 'denied' | `approved:${string}`, PHONE_VIA);
  }

  // -------------------------------------------------------------------------
  // 配对

  async #onPairRequest(m: Extract<RelayToClient, { t: 'pair.request' }>): Promise<void> {
    const slot = this.#slots.get(m.slot);
    const identity = this.#identity;
    if (slot === undefined || identity === undefined || slot.expiresAt < this.#now()) {
      this.#log(`[relay] pairing request for an unknown or expired slot from ${m.from.slice(0, 8)}; ignored`);
      return;
    }
    if (slot.pending !== undefined) {
      this.#log(`[relay] second pairing request on slot ${m.slot.slice(0, 6)} from ${m.from.slice(0, 8)}; ignored (the first one is waiting for confirmation)`);
      return;
    }
    let join: JoinRequest;
    try {
      join = await openJoin(slot.secret, m.slot, m.body);
    } catch {
      this.#log(`[relay] pairing request from ${m.from.slice(0, 8)} could not be decrypted with the slot secret; ignored`);
      return;
    }
    // 中继只担保设备的签名公钥；密封的 join 必须与之一致
    if (join.deviceId !== m.from || join.signPub !== m.signPub || (await idOf(join.signPub)) !== m.from || typeof join.dhPub !== 'string') {
      this.#log(`[relay] pairing request from ${m.from.slice(0, 8)} does not match the authenticated device key; ignored`);
      return;
    }
    let session: Session;
    try {
      session = await deriveSession(identity, join.dhPub, identity.id, join.deviceId, slot.secret);
    } catch (error) {
      this.#log(`[relay] pairing request from ${m.from.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const name = clean(join.name, 'phone');
    const platform = clean(join.platform, 'unknown', 20);
    slot.pending = { join: { ...join, name, platform }, session, requestedAt: this.#now() };
    this.#log(`[relay] pairing request from "${name}" (${platform}) device ${m.from.slice(0, 8)}; waiting for confirmation on the desktop`);
    this.#opts.notifyLocal?.('devices.pairing', { slot: m.slot, device: join.deviceId, name, platform, code: session.confirmCode });
  }

  /** 在中继上开一个 10 分钟的配对槽，返回二维码内容。 */
  async pair(): Promise<{ uri: string; slot: string; expiresAt: number; hub: string; relay: string }> {
    const conn = this.#requireReady();
    const identity = this.#identity!;
    const now = this.#now();
    for (const [k, v] of this.#slots) if (v.expiresAt < now && (v.pending === undefined || v.pending.requestedAt + this.#confirmTtl() < now)) this.#slots.delete(k);
    const slot = b64(randomBytes(12));
    const secret = randomBytes(32);
    const opened = conn.next((x): x is Extract<RelayToClient, { t: 'pair.opened' }> => x.t === 'pair.opened' && x.slot === slot, this.#opts.replyTimeoutMs ?? 10_000);
    conn.send({ t: 'pair.open', slot });
    let expiresAt: number;
    try {
      expiresAt = (await opened).expiresAt;
    } catch {
      throw new RpcError(RpcErrorCode.timeout, 'the relay did not open a pairing slot in time');
    }
    this.#slots.set(slot, { secret, expiresAt });
    const relay = this.#opts.url!;
    this.#log(`[relay] pairing slot ${slot.slice(0, 6)} open until ${new Date(expiresAt).toISOString()}`);
    return { uri: inviteUri({ relay, hub: identity.id, hubSignPub: identity.signPub, hubDhPub: identity.dhPub, slot, secret: b64(secret) }), slot, expiresAt, hub: identity.id, relay };
  }

  #confirmTtl(): number {
    return this.#opts.confirmTtlMs ?? 10 * 60_000;
  }

  /** 用户核对确认码后：接受则登记设备、开路由、发首条密封消息；拒绝则丢弃。 */
  async confirm(slotId: string, accept: boolean): Promise<{ ok: boolean; accepted: boolean; device?: DeviceView }> {
    const slot = this.#slots.get(slotId);
    const pending = slot?.pending;
    if (slot === undefined || pending === undefined) throw new RpcError(RpcErrorCode.invalidParams, `no pairing request is waiting on slot ${slotId}`);
    if (pending.requestedAt + this.#confirmTtl() < this.#now()) {
      this.#slots.delete(slotId);
      throw new RpcError(RpcErrorCode.invalidParams, 'the pairing request expired; show a new code');
    }
    if (!accept) {
      this.#slots.delete(slotId);
      this.#log(`[relay] pairing with "${pending.join.name}" rejected`);
      return { ok: true, accepted: false };
    }
    const conn = this.#requireReady();
    const identity = this.#identity!;
    const { join, session } = pending;
    this.#slots.delete(slotId);
    const record = this.store.add({
      id: join.deviceId,
      name: join.name,
      platform: join.platform,
      signPub: join.signPub,
      dhPub: join.dhPub,
      sessionKey: session.raw,
      sendSeq: 1,
      recvSeq: 0,
      pairedAt: this.#now(),
    });
    this.#warnedUnknown.delete(record.id);
    const routed = conn.next((x): x is Extract<RelayToClient, { t: 'routed' }> => x.t === 'routed' && x.device === record.id, this.#opts.replyTimeoutMs ?? 10_000);
    conn.send({ t: 'route.add', device: record.id, signPub: record.signPub });
    try {
      await routed;
    } catch {
      this.store.revoke(record.id, this.#now());
      throw new RpcError(RpcErrorCode.timeout, 'the relay did not confirm the route to the device');
    }
    const link = await this.#attach(record);
    await this.#sealTo(link, { type: 'paired', hub: { id: identity.id, name: this.#opts.hubName } });
    this.#log(`[relay] device "${record.name}" (${record.platform}) ${record.id.slice(0, 8)} paired`);
    return { ok: true, accepted: true, device: deviceView(record) };
  }

  list(): { relay: { url: string | null; connected: boolean; hub: string | null }; devices: DeviceView[] } {
    return {
      relay: { url: this.#opts.url ?? null, connected: this.#ready, hub: this.#identity?.id ?? null },
      devices: this.store.list().map(deviceView),
    };
  }

  /** 吊销：关闭设备会话，清空密钥，请中继删除路由与信箱。 */
  async revoke(id: string): Promise<{ ok: boolean; device: DeviceView }> {
    const record = this.store.get(id);
    if (record === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown device ${id}`);
    const link = this.#links.get(id);
    if (link !== undefined) {
      this.#links.delete(id);
      link.peer.close('device revoked');
    }
    this.store.revoke(id, this.#now());
    if (this.#opts.url !== undefined) this.#send({ t: 'route.remove', device: id });
    this.#log(`[relay] device "${record.name}" ${id.slice(0, 8)} revoked`);
    return { ok: true, device: deviceView(this.store.get(id)!) };
  }

  /** setup.devices.*：只给 pi 与 local-ui（不在 remote-device 白名单里）。 */
  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    h.set('setup.devices.pair', () => this.pair());
    h.set('setup.devices.confirm', (p) => {
      const { slot, accept } = (p ?? {}) as { slot?: unknown; accept?: unknown };
      if (typeof slot !== 'string' || typeof accept !== 'boolean') throw new RpcError(RpcErrorCode.invalidParams, 'slot and accept are required');
      return this.confirm(slot, accept);
    });
    h.set('setup.devices.list', () => this.list());
    h.set('setup.devices.revoke', (p) => {
      const { id } = (p ?? {}) as { id?: unknown };
      if (typeof id !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      return this.revoke(id);
    });
    return h;
  }

  // -------------------------------------------------------------------------
  // 通知

  /**
   * 给每台已配对设备发一条密封通知（JSON-RPC 通知 `notification`，与桌面渠道同一结构），
   * 再发一个 wake：推送里只有角标和用设备密钥密封的短标题。返回投递的设备数。
   */
  notifyDevices(notification: { title: string; severity: string } & Record<string, unknown>, options: { badge?: number } = {}): number {
    const identity = this.#identity;
    if (identity === undefined) return 0;
    let n = 0;
    for (const link of this.#links.values()) {
      if (link.peer.isClosed) continue;
      link.peer.notify('notification', notification);
      const to = link.record.id;
      link.sendChain = link.sendChain
        .then(async () => {
          const preview = await sealPreview(link.key, to, identity.id, { title: notification.title.slice(0, 120), severity: notification.severity });
          this.#send({ t: 'wake', to, ...(options.badge === undefined ? {} : { badge: options.badge }), preview });
        })
        .catch((error: unknown) => this.#log(`[relay] wake for ${to.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`));
      n += 1;
    }
    return n;
  }

  /** 给每台已配对设备发一条密封的 JSON-RPC 通知（例如 agent.message），不发 wake。返回设备数。 */
  broadcast(method: string, params: unknown): number {
    let n = 0;
    for (const link of this.#links.values()) {
      if (link.peer.isClosed) continue;
      link.peer.notify(method, params);
      n += 1;
    }
    return n;
  }

  /** 等所有设备的待发消息封好（测试与关闭时用）。 */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.#links.values()].map((l) => l.sendChain));
  }
}
