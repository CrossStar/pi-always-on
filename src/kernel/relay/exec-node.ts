// 执行节点（T3）的电脑端：用户电脑上的 exec 主动连出到中继，与配对的 hub 之间跑一条密封的帧链路（exec-link.ts）。
// - `exec join '<alwayson://pair?…&x=exec>'`（旧的 aodesk:// 同样接受）：扫码配对（与手机同一流程，join 里带 kind = 'exec'），显示确认码，等 hub 确认；
//   成功后把本机身份、hub 公钥、会话密钥与序号写进 <home>/relay/exec-node.json（权限 600）。
// - daemon（exec 角色）发现该文件就启动 ExecNode：保持到中继的出站连接（断线指数退避重连），每次连上换一个新会话号并 hello；
//   hub 的 JSON-RPC 请求按 exec 的 handler 表处理（与 ssh bridge 暴露的相同，去掉 daemon.shutdown）。
// - 只接受来自已配对 hub 的信封（中继按 hubId 转发，SecureChannel 校验来源、序号与密文）；其他会话号的帧（中继信箱里的旧请求）丢弃。
// 内核模块：handler 表由组装层注入。

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../common/atomic-file.ts';
import { RpcPeer, type Handler } from '../rpc/peer.ts';
import { createIdentity, deriveSession, importSessionKey, loadIdentity, unb64, type Identity, type StoredIdentity } from './protocol/crypto.ts';
import { parseInvite, sealJoin, SecureChannel, type JoinRequest, type RelayToClient } from './protocol/messages.ts';
import { RelayConnection, type SocketLike } from './protocol/connection.ts';
import { RELAY_DIR } from './identity.ts';
import { EXEC_INVITE_PARAM, EXEC_INVITE_VALUE, FrameStream, isExecFrame, newSessionId, type ExecFrame } from './exec-link.ts';

export const EXEC_NODE_FILE = 'exec-node.json';

export function execNodePath(home: string): string {
  return join(home, RELAY_DIR, EXEC_NODE_FILE);
}

/** <home>/relay/exec-node.json：执行节点与 hub 的配对状态。 */
export interface ExecNodeState {
  v: 1;
  relay: string;
  hub: { id: string; name: string; signPub: string; dhPub: string };
  /** 在 hub 上的 exec 名。 */
  name: string;
  identity: StoredIdentity;
  /** 会话密钥原文（base64url）。 */
  sessionKey: string;
  /** 下一个可用的发送序号的上界（预留，见 SEQ_RESERVE）。 */
  sendSeq: number;
  recvSeq: number;
  pairedAt: number;
}

/** 发送序号按块预留后落盘：进程意外退出后从预留的上界继续，hub 不会把新信封当作重放。 */
const SEQ_RESERVE = 1_000;

export function loadExecNodeState(home: string): ExecNodeState | undefined {
  const file = execNodePath(home);
  if (!existsSync(file)) return undefined;
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<ExecNodeState>;
  if (raw.v !== 1 || typeof raw.relay !== 'string' || typeof raw.sessionKey !== 'string' || raw.hub === undefined || raw.identity === undefined || typeof raw.name !== 'string') {
    throw new Error(`${file} is not an exec node pairing file; pair again with \`exec join\``);
  }
  if (process.platform !== 'win32') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // 尽力而为
    }
  }
  return raw as ExecNodeState;
}

export function saveExecNodeState(home: string, state: ExecNodeState): void {
  mkdirSync(join(home, RELAY_DIR), { recursive: true, mode: 0o700 });
  writeFileAtomic(execNodePath(home), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// 配对

export interface JoinOptions {
  home: string;
  uri: string;
  /** 电脑报给 hub 的名字（hub 端 `--exec <名字>` 指定了就以 hub 端为准）。 */
  name: string;
  platform?: string;
  /** 显示确认码（用户与 hub 上显示的核对）。 */
  onCode: (code: string, hub: string) => void;
  log?: (line: string) => void;
  createSocket?: (url: string) => SocketLike;
  /** 等 hub 确认的时长（默认 10 分钟）。 */
  timeoutMs?: number;
}

export async function joinHub(o: JoinOptions): Promise<ExecNodeState> {
  const log = o.log ?? (() => {});
  let url: URL;
  try {
    url = new URL(o.uri);
  } catch {
    throw new Error('not a pairing code (expected alwayson://pair?… or aodesk://pair?…)');
  }
  const invite = parseInvite(o.uri);
  if (url.searchParams.get(EXEC_INVITE_PARAM) !== EXEC_INVITE_VALUE) {
    throw new Error('this pairing code is for a phone or desktop client; on the hub run `devices pair --exec <name>` to get a code for an exec node');
  }
  // 重新配对时沿用本机身份（hub 上同一 deviceId 的记录被替换）
  const previous = (() => {
    try {
      return loadExecNodeState(o.home);
    } catch {
      return undefined;
    }
  })();
  let identity: Identity;
  let stored: StoredIdentity;
  if (previous !== undefined) {
    stored = previous.identity;
    identity = await loadIdentity(stored);
  } else {
    ({ identity, stored } = await createIdentity());
  }
  const conn = RelayConnection.connect(invite.relay, 'device', identity, o.createSocket);
  try {
    await Promise.race([
      conn.ready,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`could not reach the relay ${invite.relay}`)), 20_000).unref()),
    ]);
    log(`connected to relay ${invite.relay} as ${identity.id.slice(0, 8)}`);
    const session = await deriveSession(identity, invite.hubDhPub, invite.hub, identity.id, unb64(invite.secret));
    const channel = new SecureChannel(session.key, identity.id, invite.hub);
    const join: JoinRequest & { kind: 'exec' } = { deviceId: identity.id, signPub: identity.signPub, dhPub: identity.dhPub, name: o.name, platform: o.platform ?? process.platform, kind: 'exec' };
    const paired = new Promise<Extract<ExecFrame, { x: 'paired' }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the hub did not confirm within the time limit; run devices pair --exec again')), o.timeoutMs ?? 10 * 60_000);
      timer.unref();
      conn.on((m: RelayToClient) => {
        if (m.t === 'error' && (m.code === 'no_slot' || m.code === 'hub_offline' || m.code === 'bad_body')) {
          clearTimeout(timer);
          reject(new Error(m.code === 'hub_offline' ? 'the hub is not connected to the relay right now' : m.code === 'no_slot' ? 'the pairing code expired or was already used; get a new one on the hub' : m.message));
        }
        if (m.t === 'env' && m.from === invite.hub) {
          void channel.open(m).then(
            (f) => {
              if (isExecFrame(f) && f.x === 'paired') {
                clearTimeout(timer);
                resolve(f);
              }
            },
            () => {},
          );
        }
      });
      void conn.closed.then(({ code, reason }) => {
        clearTimeout(timer);
        reject(new Error(`relay connection closed (${code} ${reason})`));
      });
    });
    conn.send({ t: 'pair.join', slot: invite.slot, body: await sealJoin(invite.secret, invite.slot, join) });
    o.onCode(session.confirmCode, invite.hub);
    const f = await paired;
    const state: ExecNodeState = {
      v: 1,
      relay: invite.relay,
      hub: { id: invite.hub, name: typeof f.hub?.name === 'string' ? f.hub.name : invite.hub.slice(0, 8), signPub: invite.hubSignPub, dhPub: invite.hubDhPub },
      name: typeof f.name === 'string' ? f.name : o.name,
      identity: stored,
      sessionKey: session.raw,
      sendSeq: channel.state.sendSeq,
      recvSeq: channel.state.recvSeq,
      pairedAt: Date.now(),
    };
    saveExecNodeState(o.home, state);
    return state;
  } finally {
    conn.close();
  }
}

// ---------------------------------------------------------------------------
// 运行

export interface ExecNodeOptions {
  home: string;
  state: ExecNodeState;
  /** exec 的 handler 表（hub 能调的方法）。 */
  handlers: ReadonlyMap<string, Handler>;
  version: string;
  log?: (line: string) => void;
  createSocket?: (url: string) => SocketLike;
  reconnect?: { minMs?: number; maxMs?: number };
  /** 已连上中继但这么久没收到 hub 的任何帧时重新报到（默认 60 秒；hub 每 15 秒 ping 一次）。 */
  silenceMs?: number;
}

interface NodeSession {
  s: string;
  stream: FrameStream;
  peer: RpcPeer;
}

export class ExecNode {
  readonly #opts: ExecNodeOptions;
  readonly #log: (line: string) => void;
  readonly #state: ExecNodeState;
  #identity: Identity | undefined;
  #channel: SecureChannel | undefined;
  #conn: RelayConnection | undefined;
  #ready = false;
  #session: NodeSession | undefined;
  #welcomed = false;
  #closed = false;
  #revoked = false;
  #attempt = 0;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #watchdog: NodeJS.Timeout | undefined;
  #lastFromHub = 0;
  #sendChain: Promise<void> = Promise.resolve();
  #recvChain: Promise<void> = Promise.resolve();
  #savedRecv = 0;
  #warnedNoRoute = false;

  constructor(opts: ExecNodeOptions) {
    this.#opts = opts;
    this.#log = opts.log ?? (() => {});
    this.#state = { ...opts.state };
  }

  /** hub 已接受当前会话。 */
  get online(): boolean {
    return this.#ready && this.#welcomed;
  }

  get name(): string {
    return this.#state.name;
  }

  async start(): Promise<void> {
    this.#identity = await loadIdentity(this.#state.identity);
    const key = await importSessionKey(this.#state.sessionKey);
    this.#channel = new SecureChannel(key, this.#identity.id, this.#state.hub.id, { sendSeq: this.#state.sendSeq, recvSeq: this.#state.recvSeq });
    this.#savedRecv = this.#state.recvSeq;
    this.#reserve();
    const silence = this.#opts.silenceMs ?? 60_000;
    this.#watchdog = setInterval(() => {
      if (this.#recvSeqDirty()) this.#persist();
      if (!this.#ready || this.#session === undefined) return;
      if (Date.now() - this.#lastFromHub > silence) {
        this.#lastFromHub = Date.now();
        this.#log(`[exec-node] no word from hub ${this.#state.hub.name} for ${Math.round(silence / 1000)}s; reporting again`);
        this.#hello();
      }
    }, Math.max(200, Math.floor(silence / 3)));
    this.#watchdog.unref();
    this.#log(`[exec-node] "${this.#state.name}" → hub ${this.#state.hub.name} (${this.#state.hub.id.slice(0, 8)}) via ${this.#state.relay}`);
    this.#connect();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    const s = this.#session;
    if (s !== undefined && this.#ready) await this.#sendFrame({ x: 'bye', s: s.s });
    this.#closed = true;
    if (this.#reconnectTimer !== undefined) clearTimeout(this.#reconnectTimer);
    if (this.#watchdog !== undefined) clearInterval(this.#watchdog);
    await this.#sendChain;
    this.#endSession('exec node stopping');
    this.#conn?.close();
    this.#conn = undefined;
    this.#ready = false;
    this.#persist();
  }

  /** 断开中继连接（测试：模拟电脑断网后重连）。 */
  dropConnection(): void {
    this.#conn?.close();
  }

  #reserve(): void {
    const ch = this.#channel;
    if (ch === undefined) return;
    if (ch.state.sendSeq + 10 < this.#state.sendSeq) return;
    this.#state.sendSeq = ch.state.sendSeq + SEQ_RESERVE;
    this.#persist();
  }

  #recvSeqDirty(): boolean {
    return (this.#channel?.state.recvSeq ?? 0) > this.#savedRecv;
  }

  #persist(): void {
    const ch = this.#channel;
    if (ch !== undefined) this.#state.recvSeq = Math.max(this.#state.recvSeq, ch.state.recvSeq);
    this.#savedRecv = this.#state.recvSeq;
    try {
      saveExecNodeState(this.#opts.home, this.#state);
    } catch (error) {
      this.#log(`[exec-node] could not save ${execNodePath(this.#opts.home)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #connect(): void {
    const identity = this.#identity;
    if (this.#closed || this.#revoked || identity === undefined) return;
    let conn: RelayConnection;
    try {
      conn = RelayConnection.connect(this.#state.relay, 'device', identity, this.#opts.createSocket);
    } catch (error) {
      this.#log(`[exec-node] cannot connect to ${this.#state.relay}: ${error instanceof Error ? error.message : String(error)}`);
      this.#scheduleReconnect();
      return;
    }
    this.#conn = conn;
    conn.on((m) => {
      if (this.#conn === conn) this.#onRelay(m);
    });
    conn.ready.then(
      () => {
        if (this.#conn !== conn || this.#closed) return;
        this.#ready = true;
        this.#attempt = 0;
        this.#warnedNoRoute = false;
        this.#lastFromHub = Date.now();
        // 每次连上中继换一个新会话：中继信箱里发给旧会话的请求一律丢弃，不会在电脑重新上线后被执行
        this.#endSession('reconnected');
        const s = newSessionId();
        const stream = new FrameStream(
          s,
          (f) => void this.#sendFrame(f),
          (why) => this.#log(`[exec-node] ${why}`),
        );
        const peer = new RpcPeer(stream, this.#opts.handlers, `hub:${this.#state.hub.id.slice(0, 8)}`);
        peer.state.set('clientClass', 'relay-hub');
        this.#session = { s, stream, peer };
        this.#welcomed = false;
        this.#log(`[exec-node] connected to relay; reporting to hub ${this.#state.hub.name} (session ${s.slice(0, 12)})`);
        this.#hello();
      },
      () => {},
    );
    void conn.closed.then(({ code, reason }) => {
      if (this.#conn !== conn) return;
      const was = this.#ready;
      this.#ready = false;
      this.#welcomed = false;
      this.#conn = undefined;
      this.#endSession('relay connection lost');
      if (this.#closed) return;
      this.#log(`[exec-node] ${was ? 'disconnected from' : 'could not connect to'} relay (${code}${reason.length > 0 ? ` ${reason}` : ''})`);
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#revoked) return;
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

  #endSession(reason: string): void {
    const s = this.#session;
    this.#session = undefined;
    this.#welcomed = false;
    s?.peer.close(reason);
  }

  #hello(): void {
    const s = this.#session;
    if (s === undefined) return;
    void this.#sendFrame({ x: 'hello', s: s.s, name: this.#state.name, version: this.#opts.version, platform: process.platform });
  }

  /** 密封并发出（串行，保证序号与发送顺序一致）。没连上中继时丢弃：会话随连接一起结束。 */
  #sendFrame(frame: ExecFrame): Promise<void> {
    this.#sendChain = this.#sendChain
      .then(async () => {
        const ch = this.#channel;
        const conn = this.#conn;
        if (ch === undefined || conn === undefined || !this.#ready) return;
        const env = await ch.seal(frame);
        this.#reserve();
        conn.send(env);
      })
      .catch((error: unknown) => this.#log(`[exec-node] seal failed: ${error instanceof Error ? error.message : String(error)}`));
    return this.#sendChain;
  }

  #onRelay(m: RelayToClient): void {
    switch (m.t) {
      case 'env': {
        // 只认配对的 hub：中继按路由转发，这里再核对来源；SecureChannel 校验序号与密文
        if (m.from !== this.#state.hub.id) {
          this.#log(`[exec-node] ignored an envelope from ${m.from.slice(0, 8)} (not the paired hub)`);
          return;
        }
        this.#recvChain = this.#recvChain.then(async () => {
          let frame: unknown;
          try {
            frame = await this.#channel!.open(m);
          } catch (error) {
            this.#log(`[exec-node] rejected envelope from the hub: ${error instanceof Error ? error.message : String(error)}`);
            return;
          }
          this.#lastFromHub = Date.now();
          if (isExecFrame(frame)) this.#onFrame(frame);
        });
        return;
      }
      case 'unrouted':
        this.#revoked = true;
        this.#log(`[exec-node] this computer was revoked on hub ${this.#state.hub.name}; pair again with \`exec join\``);
        this.#conn?.close();
        return;
      case 'error':
        if (m.code === 'no_route') {
          // 每条连接只记一次：电脑离线期间被吐销时收不到 unrouted，之后的每次报到都会得到 no_route
          if (!this.#warnedNoRoute) this.#log(`[exec-node] the relay has no route to hub ${this.#state.hub.name} (revoked?): ${m.message}; pair again with \`exec join\` if it was revoked`);
          this.#warnedNoRoute = true;
        } else this.#log(`[exec-node] relay error ${m.code}: ${m.message}`);
        return;
      default:
        return;
    }
  }

  #onFrame(f: ExecFrame): void {
    const cur = this.#session;
    switch (f.x) {
      case 'welcome':
        if (cur !== undefined && f.s === cur.s && !this.#welcomed) {
          this.#welcomed = true;
          this.#log(`[exec-node] online as "${this.#state.name}" on hub ${this.#state.hub.name}`);
        }
        return;
      case 'probe':
        this.#hello();
        return;
      case 'ping':
        if (cur === undefined) return;
        // hub 还在 ping 旧会话：说明它没收到新会话的 hello，重新报到
        if (f.s === cur.s) void this.#sendFrame({ x: 'pong', s: cur.s });
        else this.#hello();
        return;
      case 'm':
        if (cur !== undefined && f.s === cur.s) cur.stream.deliver(f);
        return;
      default:
        return;
    }
  }
}
