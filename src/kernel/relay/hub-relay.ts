// 中继渠道的 hub 端（gateway.md §9；ao-desk design/relay.md）：
// - 一条到中继的出站 WebSocket，断线按指数退避重连，用 hub 身份签名认证；
// - 设备配对（setup.devices.*，只对本人级调用方开放：pi、local-ui、主设备）：一次性密钥 K、确认码、route.add；
// - 每台已配对设备在 hub 内是一条 RpcPeer：设备发来的密封信封解开后是 JSON-RPC 请求，交给 hub 的 handler；
//   回复与通知同样密封后经中继发回。设备角色（T1）：主设备（owner，remote-owner）拿到与 local-ui 相同的
//   方法与通知（只有少数本机专用的方法除外）；普通设备（member，remote-device）只能用白名单；
// - 通知：给每台设备发一条密封的 notification，并发一个只带密封摘要的 wake（APNs/FCM 看不到内容）。
// 内核模块：不依赖任何领域包；hub 的 handler、审批入口由组装层注入。

import { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { describeApi, GATEWAY_API_VERSION, type ProtocolDescription } from '../gateway/server.ts';
import { callerClass, isOwnerLevel, viaOf } from '../common/caller.ts';
import { FEED_SUBSCRIPTIONS } from '../hub/client-feed.ts';
import { availableMethods } from '../hub/packs.ts';
import { RpcError, RpcErrorCode, RpcPeer, type Handler } from '../rpc/peer.ts';
import { b64, deriveSession, idOf, importSessionKey, open, PROTOCOL, randomBytes, seal, type CryptoKey, type Identity, type Sealed, type Session } from './protocol/crypto.ts';
import { inviteUri, openJoin, SecureChannel, type ClientToRelay, type JoinRequest, type RelayToClient } from './protocol/messages.ts';
import { RelayConnection, type SocketLike } from './protocol/connection.ts';
import { DeviceStore, deviceView, isDeviceRole, type DeviceKind, type DeviceRecord, type DeviceRole, type DeviceView } from './devices.ts';
import { loadOrCreateHubIdentity } from './identity.ts';
import { EXEC_INVITE_PARAM, EXEC_INVITE_VALUE, isExecFrame, type ExecFrame } from './exec-link.ts';
import { HubExecEndpoint } from './hub-execs.ts';

/**
 * remote-device（经中继接入的手机）可调用的方法（gateway.md §3.2）：查询、运维类审批、收紧权限、提问。
 * 其余一律 -32003。approvals.answer 另有检查：只接受运维类审批，研究类拒绝。setup.* 永远不在这里。
 * 授权（W2）：手机只能看、撤销与收紧（grants.update 的放宽由 hub 的 handler 按连接类别拒绝）；grants.create 不在这里。
 */
export const REMOTE_DEVICE_METHODS: readonly string[] = [
  // 设备上的 auth.hello（T1）：令牌忽略，只表示客户端新开了一次连接
  'auth.hello',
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
  // 消息附件：手机上点开查看（只读，限工作区文件夹）
  'files.read',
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
  // 插件（D44）：手机只能看；安装、删除、启用、停用只在本人级调用方
  'plugins.list',
  'plugins.get',
  // 规则记忆（P3 C7）：手机可以看、接受 / 拒绝提议、停用（rules.update 里改文字、重新启用在 hub 侧按本人级拒绝）
  'rules.list',
  'rules.answer',
  'rules.update',
  // 监测与触发（P3 C8）：手机可以看、暂停、恢复
  'triggers.list',
  'triggers.pause',
  'triggers.resume',
  // 数据集（P4 C9）：手机只能看与导出；新建、导入、删除只在本人级调用方
  'datasets.list',
  'datasets.get',
  'datasets.export',
];

export const PHONE_DENIED = 'not allowed from a phone';

/** 审批记录里的 via：手机上的回答。 */
export const PHONE_VIA = 'phone';

/** 主设备也不能调用、只能在值守机器上（pi 或本机图形客户端）调用的方法。 */
export const OWNER_DENIED = 'only available on the hub machine (pi or the local desktop client)';

/** 后台 agent 宿主协议里给图形客户端用的方法；其余 agent.* 只给 agent 宿主（值班令牌）用。 */
const UI_AGENT_METHODS = new Set(['agent.status', 'agent.ask', 'agent.history', 'agent.post', 'agent.move', 'agent.model.get', 'agent.model.set']);

/**
 * 主设备（remote-owner）不能调用的方法（T1）：
 * - daemon.shutdown：值守进程停了就无法再远程拉起；
 * - agent 宿主协议（agent.hello / attach / claim / snapshotRead / config / fileRead / ws* …）：这是 agent 宿主进程的通道，
 *   不是界面；其中 agent.config、agent.snapshotRead、agent.fileRead 会读值守机器上的模型配置与任意文件。
 */
export function ownerLocalOnly(method: string): boolean {
  if (method === 'daemon.shutdown') return true;
  return method.startsWith('agent.') && !UI_AGENT_METHODS.has(method);
}

/** 主设备闲置多久（没有收到任何信封）后清掉它的订阅、日志跟随与会话（中继不告诉 hub 设备何时下线）。 */
export const OWNER_IDLE_MS = 10 * 60_000;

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
  /** owner：回答者是主设备（研究类决定也可以回答）。 */
  answer(id: string, decision: 'approved' | 'denied' | `approved:${string}`, via: string, owner: boolean): Promise<unknown>;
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
  /** auth.hello 返回给设备的 hub 信息（与本机网关相同）。 */
  hubInfo?: () => Record<string, unknown>;
  /** 主设备闲置超时（默认 OWNER_IDLE_MS）。 */
  ownerIdleMs?: number;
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
  /** 主动连出的执行节点（T3）：由组装层把它们登记为 hub 的 exec。 */
  execs?: RelayExecHooks;
  /** 执行节点的心跳：每 pingMs 发一次 ping，超过 deadMs 没有任何帧即视为离线。 */
  execLiveness?: { pingMs?: number; deadMs?: number };
}

export interface RelayExecHooks {
  /** 名字已被别的 exec（本机、ssh peer）占用。 */
  nameTaken(name: string): boolean;
  /** 配对确认后（以及 hub 启动时恢复的每一台）：登记为 exec。 */
  onPaired(name: string, opts: { restored: boolean; makeDefault: boolean }): void;
  onRevoked(name: string): void;
  /** 电脑上线（新会话）。 */
  onUp(name: string): void;
  onDown(name: string, reason: string): void;
}

/** 执行节点名：与 peers.add 的规则一致。 */
export const EXEC_NAME_RE = /^[A-Za-z0-9_.-]{1,40}$/;

interface ExecLink {
  record: DeviceRecord;
  channel: SecureChannel;
  endpoint: HubExecEndpoint;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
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

/** 普通设备：白名单以外的方法都返回 -32003（包括 hub 上不存在的方法，手机端不需要区分）。 */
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
  /** 设备会话（RpcPeer）：设备重新 auth.hello、闲置超时或改角色时换一条新的，旧的关闭（订阅随之清理）。 */
  stream: EnvelopeStream;
  peer: RpcPeer;
  /** 当前 peer 还没处理过任何消息。 */
  fresh: boolean;
  lastRecvAt: number;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
}

interface Slot {
  secret: Uint8Array<ArrayBuffer>;
  expiresAt: number;
  role: DeviceRole;
  /** 配对的是客户端还是执行节点（T3）。 */
  kind: DeviceKind;
  /** 执行节点：hub 端指定的名字（优先于电脑报的名字）。 */
  execName?: string;
  makeDefault?: boolean;
  /**
   * 免确认：第一条能用槽密钥解开的配对请求直接接受（托管开通用，配对码经已认证的 HTTPS 交给账号本人）。
   * 只有本机 socket 上的 pi 级调用方能开这种槽。
   */
  autoAccept?: boolean;
  pending?: { join: JoinRequest; session: Session; requestedAt: number };
}

/** 等待配对请求的一方看到的内容（devices.pairing 通知、setup.devices.wait）。 */
export interface PairingRequest {
  slot: string;
  device: string;
  name: string;
  platform: string;
  code: string;
  role: DeviceRole;
  /** device 或 exec（T3）。 */
  kind: DeviceKind;
}

const clean = (v: unknown, fallback: string, max = 80): string => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, max) : fallback);

export class RelayHub {
  readonly #opts: RelayHubOptions;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  readonly store: DeviceStore;
  readonly #links = new Map<string, DeviceLink>();
  readonly #execLinks = new Map<string, ExecLink>();
  #execTimer: NodeJS.Timeout | undefined;
  readonly #slots = new Map<string, Slot>();
  #identity: Identity | undefined;
  #conn: RelayConnection | undefined;
  #ready = false;
  #queue: ClientToRelay[] = [];
  #attempt = 0;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #closed = false;
  #warnedUnknown = new Set<string>();
  readonly #waiters = new Map<string, ((r: PairingRequest | undefined) => void)[]>();
  #idleTimer: NodeJS.Timeout | undefined;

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
        if (d.kind === 'exec') await this.#attachExec(d, true, false);
        else await this.#attach(d);
      } catch (error) {
        this.#log(`[relay] device ${d.id.slice(0, 8)} could not be restored: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.#links.size > 0) this.#log(`[relay] restored ${this.#links.size} paired device(s)`);
    if (this.#execLinks.size > 0) this.#log(`[relay] restored ${this.#execLinks.size} exec node(s): ${[...this.#execLinks.values()].map((l) => l.record.name).join(', ')}`);
    const pingMs = this.#opts.execLiveness?.pingMs ?? 15_000;
    this.#execTimer = setInterval(() => {
      for (const l of this.#execLinks.values()) l.endpoint.tick();
    }, pingMs);
    this.#execTimer.unref();
    this.#connect();
    const idleMs = this.#opts.ownerIdleMs ?? OWNER_IDLE_MS;
    this.#idleTimer = setInterval(() => this.#sweepIdle(idleMs), Math.max(50, Math.min(30_000, Math.floor(idleMs / 4))));
    this.#idleTimer.unref();
  }

  /** 主设备闲置超时：换一条新会话，旧会话上的订阅、日志跟随与在场状态随之清理。 */
  #sweepIdle(idleMs: number): void {
    const now = this.#now();
    for (const link of this.#links.values()) {
      if (link.record.role !== 'owner' || link.fresh || now - link.lastRecvAt < idleMs) continue;
      this.#log(`[relay] owner device ${link.record.id.slice(0, 8)} idle for ${Math.round((now - link.lastRecvAt) / 1000)}s; its session and subscriptions were closed`);
      link.recvChain = link.recvChain.then(() => this.#openPeer(link, 'owner device idle'));
    }
  }

  /** 立即断开并重连（例如代理设置变了）。 */
  reconnectNow(): void {
    this.#conn?.close();
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#reconnectTimer !== undefined) clearTimeout(this.#reconnectTimer);
    if (this.#idleTimer !== undefined) clearInterval(this.#idleTimer);
    if (this.#execTimer !== undefined) clearInterval(this.#execTimer);
    for (const list of this.#waiters.values()) for (const w of list) w(undefined);
    this.#waiters.clear();
    // 等已排队的密封发送完成，再断开
    await Promise.allSettled([...this.#links.values(), ...this.#execLinks.values()].map((l) => l.sendChain));
    for (const link of this.#links.values()) link.peer.close('relay closing');
    this.#links.clear();
    for (const link of this.#execLinks.values()) link.endpoint.close('hub closing', false);
    this.#execLinks.clear();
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
        // 执行节点：请已配对的电脑报到（hub 重启后不知道它们是否在线；离线的电脑上线后自己会报到）
        for (const l of this.#execLinks.values()) if (!l.endpoint.online) l.endpoint.probe();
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

  /** 为一台已配对设备建立会话通道与设备会话。 */
  async #attach(record: DeviceRecord): Promise<DeviceLink> {
    const identity = this.#identity;
    if (identity === undefined) throw new Error('relay identity not loaded');
    const key = await importSessionKey(record.sessionKey);
    const channel = new SecureChannel(key, identity.id, record.id, { sendSeq: record.sendSeq, recvSeq: record.recvSeq });
    let link!: DeviceLink;
    const { stream, peer } = this.#makePeer(() => link, record);
    link = { record, key, channel, stream, peer, fresh: true, lastRecvAt: this.#now(), sendChain: Promise.resolve(), recvChain: Promise.resolve() };
    this.#links.get(record.id)?.peer.close('replaced');
    this.#links.set(record.id, link);
    await this.#sessionHello(link);
    return link;
  }

  /**
   * 换一条新的设备会话（设备重新 auth.hello、主设备闲置超时、改角色）：旧 RpcPeer 关闭，
   * 挂在它上面的事件订阅、日志跟随、会话在场状态都随之清理。
   */
  async #openPeer(link: DeviceLink, reason: string): Promise<void> {
    if (this.#links.get(link.record.id) !== link) return;
    const old = link.peer;
    const { stream, peer } = this.#makePeer(() => link, link.record);
    link.stream = stream;
    link.peer = peer;
    link.fresh = true;
    if (!old.isClosed) old.close(reason);
    await this.#sessionHello(link);
  }

  /** 主设备拿到完整的 handler 表（ownerLocalOnly 除外，返回 -32003），普通设备只有白名单。 */
  #makePeer(linkOf: () => DeviceLink, record: DeviceRecord): { stream: EnvelopeStream; peer: RpcPeer } {
    const owner = record.role === 'owner';
    const full = this.#opts.handlers();
    const handlers: Map<string, Handler> = owner ? new Map() : new DeviceHandlerMap();
    if (owner) {
      for (const [method, h] of full) {
        handlers.set(
          method,
          ownerLocalOnly(method)
            ? () => {
                throw new RpcError(RpcErrorCode.denied, `${method} is ${OWNER_DENIED}`);
              }
            : h,
        );
      }
    } else {
      for (const method of REMOTE_DEVICE_METHODS) {
        const h = full.get(method);
        if (h !== undefined) handlers.set(method, h);
      }
    }
    handlers.set('auth.hello', () => this.#authHello(linkOf()));
    handlers.set('api.describe', () => describeApi(availableMethods(handlers).filter((m) => !(owner && ownerLocalOnly(m))), this.#opts.protocol));
    handlers.set('approvals.answer', (p, ctx) => this.#deviceAnswer(linkOf(), ctx.peer, p));
    const stream = new EnvelopeStream((message) => this.#sealTo(linkOf(), message));
    const peer = new RpcPeer(stream, handlers, `device:${record.id.slice(0, 8)}`);
    peer.state.set('clientClass', owner ? 'remote-owner' : 'remote-device');
    peer.state.set('deviceId', record.id);
    peer.state.set('clientName', record.name);
    peer.state.set('devicePlatform', record.platform);
    return { stream, peer };
  }

  /**
   * 普通设备（手机）：一个观察者会话（kind ui、离开）：查询类 handler 需要 session.hello；
   * 标为离开，手机不会让 hub 以为用户在电脑前而不再推送。主设备自己发 session.hello / session.presence。
   */
  async #sessionHello(link: DeviceLink): Promise<void> {
    if (link.record.role === 'owner') return;
    const hello = this.#opts.handlers().get('session.hello');
    if (hello === undefined) return;
    try {
      await hello({ sessionId: `device:${link.record.id}`, kind: 'ui', presence: 'away', name: `phone · ${link.record.name}` }, { peer: link.peer });
    } catch (error) {
      this.#log(`[relay] device ${link.record.id.slice(0, 8)} session: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 设备上的 auth.hello：中继链路已用设备密钥认证，令牌忽略；返回与本机网关相同的结构。 */
  #authHello(link: DeviceLink): { api: number; client: 'remote-owner' | 'remote-device'; hub: Record<string, unknown> } {
    return { api: GATEWAY_API_VERSION, client: link.record.role === 'owner' ? 'remote-owner' : 'remote-device', hub: this.#opts.hubInfo?.() ?? {} };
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
    const execLink = this.#execLinks.get(m.from);
    if (execLink !== undefined) {
      this.#onExecEnvelope(execLink, m);
      return;
    }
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
      link.lastRecvAt = this.#now();
      const rpc = message as { jsonrpc?: unknown; method?: unknown } | null;
      if (typeof rpc !== 'object' || rpc === null || rpc.jsonrpc !== '2.0') {
        this.#log(`[relay] ignored non-JSON-RPC message from ${m.from.slice(0, 8)}`);
        return;
      }
      // auth.hello 表示客户端新开了一次连接：换一条新会话，上一次连接留下的订阅与日志跟随随旧会话关闭
      if (rpc.method === 'auth.hello' && !link.fresh) await this.#openPeer(link, 'device reconnected');
      link.fresh = false;
      link.stream.deliver(message);
    });
  }

  /** 设备上回答审批：普通设备只能回答运维类；主设备都可以。via 记为 phone 或 desk。 */
  async #deviceAnswer(link: DeviceLink, peer: RpcPeer, p: unknown): Promise<unknown> {
    const { id, decision } = (p ?? {}) as { id?: unknown; decision?: unknown };
    if (typeof id !== 'string' || typeof decision !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'id and decision are required');
    if (decision !== 'approved' && decision !== 'denied' && !decision.startsWith('approved:')) throw new RpcError(RpcErrorCode.invalidParams, `invalid decision ${decision}`);
    const a = this.#opts.approvals.lookup(id);
    if (a === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown approval ${id}`);
    const owner = link.record.role === 'owner' && isOwnerLevel(peer);
    if (a.kind !== 'ops' && !owner) {
      throw new RpcError(RpcErrorCode.denied, 'research decisions are not allowed from a phone; answer them in pi, the desktop client or on an owner device');
    }
    return this.#opts.approvals.answer(a.id, decision as 'approved' | 'denied' | `approved:${string}`, owner ? viaOf(peer) : PHONE_VIA, owner);
  }

  // -------------------------------------------------------------------------
  // 执行节点（T3）

  /** 为一台已配对的执行节点建立会话通道；RpcPeer 要等电脑报到（hello）后才有。 */
  async #attachExec(record: DeviceRecord, restored: boolean, makeDefault: boolean): Promise<ExecLink> {
    const identity = this.#identity;
    if (identity === undefined) throw new Error('relay identity not loaded');
    const key = await importSessionKey(record.sessionKey);
    const channel = new SecureChannel(key, identity.id, record.id, { sendSeq: record.sendSeq, recvSeq: record.recvSeq });
    const hooks = this.#opts.execs;
    let link!: ExecLink;
    const endpoint = new HubExecEndpoint({
      name: record.name,
      send: (frame) => this.#sealExec(link, frame),
      onUp: (name) => hooks?.onUp(name),
      onDown: (name, reason) => hooks?.onDown(name, reason),
      log: this.#log,
      now: this.#now,
      deadMs: this.#opts.execLiveness?.deadMs ?? 45_000,
    });
    link = { record, channel, endpoint, sendChain: Promise.resolve(), recvChain: Promise.resolve() };
    this.#execLinks.get(record.id)?.endpoint.close('replaced', false);
    this.#execLinks.set(record.id, link);
    hooks?.onPaired(record.name, { restored, makeDefault });
    return link;
  }

  #sealExec(link: ExecLink, frame: ExecFrame): Promise<void> {
    link.sendChain = link.sendChain
      .then(async () => {
        if (this.#execLinks.get(link.record.id) !== link) return;
        const env = await link.channel.seal(frame);
        this.store.setSendSeq(link.record.id, link.channel.state.sendSeq);
        this.#send(env);
      })
      .catch((error: unknown) => this.#log(`[relay] seal for exec ${link.record.name} failed: ${error instanceof Error ? error.message : String(error)}`));
    return link.sendChain;
  }

  #onExecEnvelope(link: ExecLink, m: Extract<RelayToClient, { t: 'env' }>): void {
    link.recvChain = link.recvChain.then(async () => {
      if (this.#execLinks.get(m.from) !== link) return;
      let frame: unknown;
      try {
        frame = await link.channel.open(m);
      } catch (error) {
        this.#log(`[relay] rejected envelope from exec ${link.record.name}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      this.store.received(link.record.id, link.channel.state.recvSeq, this.#now());
      if (!isExecFrame(frame)) {
        this.#log(`[relay] ignored a non-exec message from exec ${link.record.name}`);
        return;
      }
      link.endpoint.onFrame(frame);
    });
  }

  /** 执行节点当前在线会话的 RpcPeer（离线或未配对时 undefined）。 */
  execPeer(name: string): RpcPeer | undefined {
    for (const l of this.#execLinks.values()) if (l.record.name === name) return l.endpoint.peer();
    return undefined;
  }

  /** 已配对（未吐销）的执行节点。 */
  execNodes(): { name: string; id: string; online: boolean; lastSeenAt: number | null; platform: string; version?: string }[] {
    return [...this.#execLinks.values()].map((l) => {
      const rec = this.store.get(l.record.id) ?? l.record;
      return {
        name: l.record.name,
        id: l.record.id,
        online: l.endpoint.online,
        lastSeenAt: rec.lastSeenAt ?? null,
        platform: l.endpoint.info.platform ?? l.record.platform,
        ...(l.endpoint.info.version === undefined ? {} : { version: l.endpoint.info.version }),
      };
    });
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
    // 客户端与执行节点的配对码不能互用：执行节点会拿到在这台 hub 上被派活的身份，客户端会拿到 remote-device 权限
    const joinKind: DeviceKind = (join as JoinRequest & { kind?: unknown }).kind === 'exec' ? 'exec' : 'device';
    if (joinKind !== slot.kind) {
      this.#log(`[relay] pairing request from ${m.from.slice(0, 8)} is a ${joinKind} but the code was opened for a ${slot.kind}; ignored`);
      return;
    }
    const finalName = slot.kind === 'exec' ? (slot.execName ?? name) : name;
    if (slot.kind === 'exec' && (!EXEC_NAME_RE.test(finalName) || this.#execNameTaken(finalName, join.deviceId))) {
      this.#log(`[relay] exec pairing request from ${m.from.slice(0, 8)}: name "${finalName}" is invalid or already used; ignored (pair again with --exec <name>)`);
      return;
    }
    slot.pending = { join: { ...join, name: finalName, platform }, session, requestedAt: this.#now() };
    if (slot.autoAccept === true) {
      this.#log(`[relay] pairing request from ${slot.kind === 'exec' ? 'exec node ' : ''}"${finalName}" (${platform}) device ${m.from.slice(0, 8)}${slot.kind === 'exec' ? '' : ` as ${slot.role}`}; accepted without confirmation (auto-accept code)`);
      try {
        await this.confirm(m.slot, true);
      } catch (error) {
        this.#log(`[relay] auto-accept on slot ${m.slot.slice(0, 6)} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    this.#log(`[relay] pairing request from ${slot.kind === 'exec' ? 'exec node ' : ''}"${finalName}" (${platform}) device ${m.from.slice(0, 8)}${slot.kind === 'exec' ? '' : ` as ${slot.role}`}; waiting for confirmation`);
    const request = this.#pendingView(m.slot, slot)!;
    // 本机图形客户端、在线的主设备、等在 setup.devices.wait 上的调用方（例如 CLI）都会看到确认码
    this.#opts.notifyLocal?.('devices.pairing', request);
    for (const link of this.#links.values()) if (link.record.role === 'owner' && !link.peer.isClosed) link.peer.notify('devices.pairing', request);
    const waiters = this.#waiters.get(m.slot) ?? [];
    this.#waiters.delete(m.slot);
    for (const w of waiters) w(request);
  }

  /** 执行节点名是否已被占用（同一台电脑重新配对时不算）。 */
  #execNameTaken(name: string, self?: string): boolean {
    for (const l of this.#execLinks.values()) if (l.record.name === name && l.record.id !== self) return true;
    return this.#execLinks.get(self ?? '')?.record.name !== name && (this.#opts.execs?.nameTaken(name) ?? false);
  }

  #pendingView(slotId: string, slot: Slot): PairingRequest | undefined {
    const p = slot.pending;
    if (p === undefined) return undefined;
    return { slot: slotId, device: p.join.deviceId, name: p.join.name, platform: p.join.platform, code: p.session.confirmCode, role: slot.role, kind: slot.kind };
  }

  /**
   * 等配对槽上的请求（CLI 用；图形客户端用 devices.pairing 通知）：已有请求立即返回；
   * 否则最多等 timeoutMs，超时返回 pending: null；槽不存在或已过期时 expired: true。
   */
  async wait(slotId: string, timeoutMs: number): Promise<{ pending: PairingRequest | null; expired: boolean }> {
    const slot = this.#slots.get(slotId);
    if (slot === undefined) return { pending: null, expired: true };
    const now = this.#pendingView(slotId, slot);
    if (now !== undefined) return { pending: now, expired: false };
    if (slot.expiresAt < this.#now()) return { pending: null, expired: true };
    const r = await new Promise<PairingRequest | undefined>((resolve) => {
      const list = this.#waiters.get(slotId) ?? [];
      const timer = setTimeout(() => {
        const rest = (this.#waiters.get(slotId) ?? []).filter((w) => w !== done);
        if (rest.length === 0) this.#waiters.delete(slotId);
        else this.#waiters.set(slotId, rest);
        resolve(undefined);
      }, Math.max(0, Math.min(timeoutMs, slot.expiresAt - this.#now())));
      timer.unref();
      const done = (v: PairingRequest | undefined): void => {
        clearTimeout(timer);
        resolve(v);
      };
      list.push(done);
      this.#waiters.set(slotId, list);
    });
    return { pending: r ?? null, expired: r === undefined && (this.#slots.get(slotId) === undefined || slot.expiresAt < this.#now()) };
  }

  /**
   * 在中继上开一个 10 分钟的配对槽，返回二维码内容。role 是对方配对成功后的设备角色。
   * kind = 'exec'（T3）时配对的是用户电脑上的执行节点：name 是它的 exec 名，role 不适用（记为 member）。
   */
  async pair(
    role: DeviceRole = 'member',
    opts: { kind?: DeviceKind; name?: string; makeDefault?: boolean; autoAccept?: boolean } = {},
  ): Promise<{ uri: string; slot: string; expiresAt: number; hub: string; relay: string; role: DeviceRole; kind: DeviceKind; name?: string; autoAccept?: boolean }> {
    const kind = opts.kind ?? 'device';
    if (kind === 'exec') {
      if (this.#opts.execs === undefined) throw new RpcError(RpcErrorCode.invalidRequest, 'this hub cannot take exec nodes');
      if (role !== 'member') throw new RpcError(RpcErrorCode.invalidParams, 'an exec node has no device role; omit role');
      if (opts.name !== undefined && !EXEC_NAME_RE.test(opts.name)) throw new RpcError(RpcErrorCode.invalidParams, 'exec name must be 1–40 letters, digits, . _ -');
      if (opts.name !== undefined && this.#execNameTaken(opts.name)) throw new RpcError(RpcErrorCode.conflict, `exec ${opts.name} already exists; revoke it first or choose another name`);
    } else if (opts.name !== undefined || opts.makeDefault !== undefined) {
      throw new RpcError(RpcErrorCode.invalidParams, 'name and makeDefault only apply to kind "exec"');
    }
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
    this.#slots.set(slot, {
      secret,
      expiresAt,
      role,
      kind,
      ...(opts.name === undefined ? {} : { execName: opts.name }),
      ...(opts.makeDefault === undefined ? {} : { makeDefault: opts.makeDefault }),
      ...(opts.autoAccept === true ? { autoAccept: true } : {}),
    });
    const relay = this.#opts.url!;
    this.#log(`[relay] pairing slot ${slot.slice(0, 6)} (${kind === 'exec' ? 'exec node' : role}${opts.autoAccept === true ? ', auto-accept' : ''}) open until ${new Date(expiresAt).toISOString()}`);
    let uri = inviteUri({ relay, hub: identity.id, hubSignPub: identity.signPub, hubDhPub: identity.dhPub, slot, secret: b64(secret) });
    if (kind === 'exec') uri += `&${EXEC_INVITE_PARAM}=${EXEC_INVITE_VALUE}`;
    return { uri, slot, expiresAt, hub: identity.id, relay, role, kind, ...(opts.name === undefined ? {} : { name: opts.name }), ...(opts.autoAccept === true ? { autoAccept: true } : {}) };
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
    if (slot.kind === 'exec' && this.#execNameTaken(join.name, join.deviceId)) {
      this.#slots.delete(slotId);
      throw new RpcError(RpcErrorCode.conflict, `exec ${join.name} already exists; revoke it first or pair again with another name`);
    }
    this.#slots.delete(slotId);
    const record = this.store.add({
      id: join.deviceId,
      kind: slot.kind,
      name: join.name,
      platform: join.platform,
      role: slot.role,
      signPub: join.signPub,
      dhPub: join.dhPub,
      sessionKey: session.raw,
      sendSeq: 1,
      recvSeq: 0,
      pairedAt: this.#now(),
    });
    this.#warnedUnknown.delete(record.id);
    const routed = conn.next((x): x is Extract<RelayToClient, { t: 'routed' }> => x.t === 'routed' && x.device === record.id, this.#opts.replyTimeoutMs ?? 10_000);
    // slot：新版中继只删用掉的这个槽（同一台 hub 同时开着的其他配对码继续有效）；旧版中继忽略它，删掉这台 hub 的全部槽
    conn.send({ t: 'route.add', device: record.id, signPub: record.signPub, slot: slotId });
    try {
      await routed;
    } catch {
      this.store.revoke(record.id, this.#now());
      throw new RpcError(RpcErrorCode.timeout, 'the relay did not confirm the route to the device');
    }
    if (record.kind === 'exec') {
      const link = await this.#attachExec(record, false, slot.makeDefault === true);
      await this.#sealExec(link, { x: 'paired', hub: { id: identity.id, name: this.#opts.hubName }, name: record.name });
      this.#log(`[relay] exec node "${record.name}" (${record.platform}) ${record.id.slice(0, 8)} paired`);
      return { ok: true, accepted: true, device: deviceView(record) };
    }
    const link = await this.#attach(record);
    await this.#sealTo(link, { type: 'paired', hub: { id: identity.id, name: this.#opts.hubName } });
    this.#log(`[relay] device "${record.name}" (${record.platform}) ${record.id.slice(0, 8)} paired as ${record.role}`);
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
    const execLink = this.#execLinks.get(id);
    if (execLink !== undefined) {
      this.#execLinks.delete(id);
      execLink.endpoint.close('exec node revoked', false);
      this.#opts.execs?.onRevoked(record.name);
    }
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

  /** 改设备角色（T1）：设备当前的会话按新角色重建（回复先发出）。 */
  async update(id: string, role: DeviceRole): Promise<{ ok: boolean; device: DeviceView }> {
    const record = this.store.get(id);
    if (record === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown device ${id}`);
    if (record.revokedAt !== undefined) throw new RpcError(RpcErrorCode.conflict, `device ${id} is revoked`);
    if (record.kind === 'exec') throw new RpcError(RpcErrorCode.invalidParams, `${record.name} is an exec node; exec nodes have no device role`);
    if (record.role !== role) {
      this.store.setRole(id, role);
      const link = this.#links.get(id);
      if (link !== undefined) {
        link.record = { ...link.record, role };
        // 调用方可能就是这台设备：等这条回复封好再换会话
        setTimeout(() => {
          link.recvChain = link.recvChain.then(async () => {
            await link.sendChain;
            await this.#openPeer(link, `role changed to ${role}`);
          });
        }, 0);
      }
      this.#log(`[relay] device "${record.name}" ${id.slice(0, 8)} is now ${role}`);
    }
    return { ok: true, device: deviceView(this.store.get(id)!) };
  }

  /** setup.devices.*：只给本人级调用方（pi、local-ui、主设备；不在 remote-device 白名单里）。 */
  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    const roleParam = (raw: unknown, fallback?: DeviceRole): DeviceRole => {
      if (raw === undefined && fallback !== undefined) return fallback;
      if (!isDeviceRole(raw)) throw new RpcError(RpcErrorCode.invalidParams, "role must be 'owner' or 'member'");
      return raw;
    };
    const ownerOnly = (peer: RpcPeer, what: string): void => {
      if (!isOwnerLevel(peer)) throw new RpcError(RpcErrorCode.denied, `${what} is owner-only (pi, the desktop client or an owner device)`);
    };
    h.set('setup.devices.pair', (p, { peer }) => {
      const q = (p ?? {}) as { role?: unknown; kind?: unknown; name?: unknown; makeDefault?: unknown; autoAccept?: unknown };
      const role = roleParam(q.role, 'member');
      if (q.kind !== undefined && q.kind !== 'device' && q.kind !== 'exec') throw new RpcError(RpcErrorCode.invalidParams, 'kind must be "device" or "exec"');
      if (q.name !== undefined && typeof q.name !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'name must be a string');
      if (q.makeDefault !== undefined && typeof q.makeDefault !== 'boolean') throw new RpcError(RpcErrorCode.invalidParams, 'makeDefault must be a boolean');
      ownerOnly(peer, q.kind === 'exec' ? 'pairing an exec node' : 'pairing a device');
      if (q.autoAccept !== undefined && typeof q.autoAccept !== 'boolean') throw new RpcError(RpcErrorCode.invalidParams, 'autoAccept must be a boolean');
      // 免确认的配对码等于一把设备钥匙：只给本机 socket 上的调用方（值守机器上的 CLI、托管开通服务经 docker exec）
      if (q.autoAccept === true && callerClass(peer) !== 'pi') throw new RpcError(RpcErrorCode.denied, 'autoAccept pairing codes can only be opened on the hub machine itself (pi-always-on devices pair --auto)');
      return this.pair(role, {
        ...(q.kind === undefined ? {} : { kind: q.kind }),
        ...(q.name === undefined ? {} : { name: q.name }),
        ...(q.makeDefault === undefined ? {} : { makeDefault: q.makeDefault }),
        ...(q.autoAccept === true ? { autoAccept: true } : {}),
      });
    });
    h.set('setup.devices.wait', (p, { peer }) => {
      ownerOnly(peer, 'waiting for a pairing request');
      const { slot, timeoutMs } = (p ?? {}) as { slot?: unknown; timeoutMs?: unknown };
      if (typeof slot !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'slot is required');
      const t = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? Math.max(0, Math.min(timeoutMs, 120_000)) : 30_000;
      return this.wait(slot, t);
    });
    h.set('setup.devices.update', (p, { peer }) => {
      ownerOnly(peer, 'changing a device role');
      const { id, role } = (p ?? {}) as { id?: unknown; role?: unknown };
      if (typeof id !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      return this.update(id, roleParam(role));
    });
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

  /**
   * 给每台已配对设备发一条密封的 JSON-RPC 通知（例如 agent.message），不发 wake。返回设备数。
   * 已用 events.subscribe 订阅的设备会话（主设备）从订阅收到同一条消息，这里跳过，避免重复。
   */
  broadcast(method: string, params: unknown): number {
    let n = 0;
    for (const link of this.#links.values()) {
      if (link.peer.isClosed) continue;
      if (Number(link.peer.state.get(FEED_SUBSCRIPTIONS) ?? 0) > 0) continue;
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
