// hub 端的执行节点会话（T3）：每台主动连出的电脑一个 HubExecEndpoint。
// 电脑每次连上中继发 hello（新会话号）；hub 为该会话建一条 RpcPeer（帧流见 exec-link.ts），组装层把它作为
// 这台 exec 的 PeerLink 传输。hub 定时 ping，超过 deadMs 没有收到任何帧就认为电脑离线（合盖、断网、关机），
// 关闭 RpcPeer：PeerLink 进入 disconnected，之后的查询得到 -32005，派发类工作进入离线队列。

import { RpcPeer } from '../rpc/peer.ts';
import { FrameStream, type ExecFrame } from './exec-link.ts';

export interface HubExecEndpointOptions {
  /** exec 名（配对时定的名字，例如 pc）。 */
  name: string;
  /** 密封并经中继发出一帧（按设备串行）。 */
  send: (frame: ExecFrame) => Promise<void>;
  /** 会话建立（每次 hello 换了会话号）。 */
  onUp: (name: string) => void;
  /** 会话结束（超时、bye、吊销、hub 关闭）。 */
  onDown: (name: string, reason: string) => void;
  log: (line: string) => void;
  now: () => number;
  deadMs: number;
}

interface Session {
  s: string;
  stream: FrameStream;
  peer: RpcPeer;
  lastSeen: number;
}

export class HubExecEndpoint {
  readonly name: string;
  readonly #opts: HubExecEndpointOptions;
  #session: Session | undefined;
  /** 最近一次 hello 里电脑报告的信息。 */
  info: { version?: string; platform?: string } = {};

  constructor(opts: HubExecEndpointOptions) {
    this.name = opts.name;
    this.#opts = opts;
  }

  /** 当前在线会话的 RpcPeer（离线时 undefined）。 */
  peer(): RpcPeer | undefined {
    const s = this.#session;
    return s !== undefined && !s.peer.isClosed ? s.peer : undefined;
  }

  get online(): boolean {
    return this.peer() !== undefined;
  }

  /** 收到这台电脑的一帧（已解密、已验证来源与序号）。 */
  onFrame(frame: ExecFrame): void {
    const now = this.#opts.now();
    switch (frame.x) {
      case 'hello': {
        if (typeof frame.s !== 'string' || frame.s.length === 0 || frame.s.length > 80) return;
        this.info = {
          ...(typeof frame.version === 'string' ? { version: frame.version.slice(0, 40) } : {}),
          ...(typeof frame.platform === 'string' ? { platform: frame.platform.slice(0, 20) } : {}),
        };
        const cur = this.#session;
        if (cur !== undefined && cur.s === frame.s && !cur.peer.isClosed) {
          // 同一会话再次报到（回应 probe 或 exec 久未收到 ping）：只回 welcome
          cur.lastSeen = now;
          void this.#opts.send({ x: 'welcome', s: frame.s });
          return;
        }
        this.#open(frame.s, now);
        return;
      }
      case 'bye':
        if (this.#session?.s === frame.s) this.close('电脑上的执行节点已退出');
        return;
      case 'pong':
      case 'm': {
        const cur = this.#session;
        if (cur === undefined || cur.s !== frame.s || cur.peer.isClosed) return; // 旧会话（例如中继信箱里的）：丢弃
        cur.lastSeen = now;
        if (frame.x === 'm') cur.stream.deliver(frame);
        return;
      }
      default:
        return;
    }
  }

  #open(s: string, now: number): void {
    this.close('replaced by a new session', false);
    const stream = new FrameStream(
      s,
      (f) => void this.#opts.send(f),
      (why) => this.#opts.log(`[relay] exec ${this.name}: ${why}`),
    );
    // exec 不能调用 hub 的任何方法：hub 端的 handler 表为空
    const peer = new RpcPeer(stream, new Map(), `exec:${this.name}`);
    const session: Session = { s, stream, peer, lastSeen: now };
    this.#session = session;
    peer.once('close', () => {
      if (this.#session === session) {
        this.#session = undefined;
        this.#opts.onDown(this.name, peer.closeReason ?? 'session closed');
      }
    });
    void this.#opts.send({ x: 'welcome', s });
    this.#opts.log(`[relay] exec ${this.name} online (session ${s.slice(0, 12)})`);
    this.#opts.onUp(this.name);
  }

  /** 定时调用：在线时发 ping；超过 deadMs 没有任何帧则判定离线。 */
  tick(): void {
    const cur = this.#session;
    if (cur === undefined || cur.peer.isClosed) return;
    if (this.#opts.now() - cur.lastSeen > this.#opts.deadMs) {
      this.close(`电脑 ${Math.round(this.#opts.deadMs / 1000)} 秒没有响应`);
      return;
    }
    void this.#opts.send({ x: 'ping', s: cur.s });
  }

  probe(): void {
    void this.#opts.send({ x: 'probe' });
  }

  close(reason: string, notify = true): void {
    const cur = this.#session;
    if (cur === undefined) return;
    if (!notify) this.#session = undefined;
    cur.peer.close(reason);
  }
}
