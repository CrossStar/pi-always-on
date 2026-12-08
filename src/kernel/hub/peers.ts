// hub 与各 peer（exec、agent 宿主）之间的连接：断线重连、按游标续传事件（design.md §9.3、§11.1、§16）。

import { spawn, type ChildProcess } from 'node:child_process';
import { Duplex, PassThrough } from 'node:stream';
import { RpcPeer, connectLocal, type Handler } from '../rpc/peer.ts';
import type { AoEvent } from '../domain/event.ts';

export type PeerOpener = () => Promise<RpcPeer>;

/**
 * exec 的连接方式：local = hub 同进程；ssh = hub 经 ssh 部署并连过去；socket = 本机另一个 home（测试）；
 * relay = 用户电脑上的执行节点经中继主动连出（T3）。
 */
export type ExecKind = 'local' | 'ssh' | 'socket' | 'relay';

/** 进程内回环：同一个 daemon 同时担任 hub 与 exec 时使用。 */
export function inProcessOpener(handlers: ReadonlyMap<string, Handler>, name: string): PeerOpener {
  return async () => {
    const aToB = new PassThrough();
    const bToA = new PassThrough();
    const clientSide = Duplex.from({ readable: bToA, writable: aToB });
    const serverSide = Duplex.from({ readable: aToB, writable: bToA });
    new RpcPeer(serverSide, handlers, `${name}-server`);
    return new RpcPeer(clientSide, new Map(), name);
  };
}

export function localSocketOpener(address: string, name: string): PeerOpener {
  return () => connectLocal(address, new Map(), name);
}

export interface SshTarget {
  /** ssh 目标（~/.ssh/config 中的别名或 user@host）。 */
  host: string;
  /** 远端要执行的命令（已经过 shell 引用），由它把 stdio 接到远端角色进程。 */
  remoteCommand: string;
  extraArgs?: string[];
}

/** 用系统 ssh 建立 stdio 通道（D13）。stderr 收集用于诊断。 */
export function sshOpener(target: SshTarget, name: string, onStderr?: (line: string) => void, handlers: ReadonlyMap<string, Handler> = new Map()): PeerOpener {
  return async () => {
    const child: ChildProcess = spawn(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', ...(target.extraArgs ?? []), target.host, target.remoteCommand],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    child.stderr?.setEncoding('utf8');
    const tail: string[] = []; // 远端最后几行 stderr：连接失败时作为原因返回，而不是只说“connection closed”
    child.stderr?.on('data', (d: string) => {
      for (const line of d.split('\n')) {
        if (line.trim().length === 0) continue;
        onStderr?.(line.trim());
        tail.push(line.trim());
        if (tail.length > 3) tail.shift();
      }
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => resolve());
    });
    const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
    const peer = new RpcPeer(stream, handlers, name);
    child.once('exit', (code, signal) => {
      // stderr 可能比 exit 晚到一点
      setTimeout(() => peer.close(`ssh ${target.host} exited (${signal ?? `code ${code ?? '?'}`})${tail.length > 0 ? `: ${tail.join(' | ')}` : ''}`), 50);
    });
    peer.once('close', () => {
      if (child.exitCode === null) child.kill();
    });
    return peer;
  };
}

export interface PeerLinkOptions {
  name: string;
  open: PeerOpener;
  /** 当前已导入到的序号。 */
  cursor: () => number;
  onEvents: (events: AoEvent[]) => void;
  onState: (state: 'connected' | 'disconnected', error?: string) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /**
   * 未连上时 call 抛的错误（例如主动连出的电脑离线：-32005）。省略时为通用的 “peer … is not connected”。
   * 设置了它的连接不在 call 里重试打开（对方上线时由组装层调用 start）。
   */
  offlineError?: () => Error;
  /** 时钟（测试注入）。 */
  now?: () => number;
}

/** 维持一条到 peer 的长连接；断线按指数退避重连，并从游标续传。 */
export class PeerLink {
  readonly name: string;
  readonly #opts: PeerLinkOptions;
  #peer: RpcPeer | undefined;
  #closed = false;
  #backoff: number;
  #timer: NodeJS.Timeout | undefined;
  #connecting: Promise<void> | undefined;
  /** 连接失败后，下一次允许重试的时间（按需调用在这之前直接报错，不另起连接）。 */
  #retryAt = 0;
  readonly #now: () => number;

  constructor(opts: PeerLinkOptions) {
    this.name = opts.name;
    this.#opts = opts;
    this.#backoff = opts.minBackoffMs ?? 1_000;
    this.#now = opts.now ?? Date.now;
  }

  /** 最近一次断开或连接失败的原因。 */
  lastError: string | undefined;

  get connected(): boolean {
    return this.#peer !== undefined && !this.#peer.isClosed;
  }

  start(): Promise<void> {
    // 对方主动上线时会提前调用：取消等待中的退避重试
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#connecting ??= this.#connect().finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #connect(): Promise<void> {
    if (this.#closed || this.connected) return;
    try {
      const peer = await this.#opts.open();
      this.#peer = peer;
      let applied = this.#opts.cursor();
      peer.onNotification('events.push', (params) => {
        const batch = (params as AoEvent[]).filter((e) => e.seq > applied);
        if (batch.length === 0) return;
        applied = batch[batch.length - 1]?.seq ?? applied;
        this.#opts.onEvents(batch);
      });
      peer.once('close', () => {
        this.#peer = undefined;
        if (this.#closed) return; // 主动关闭（hub 退出）：不再回调，存储可能已关闭
        if (peer.closeReason !== undefined) this.lastError = peer.closeReason;
        this.#opts.onState('disconnected', peer.closeReason);
        this.#schedule();
      });
      await peer.call('events.subscribe', { sinceSeq: applied }, { timeoutMs: 30_000 });
      this.#backoff = this.#opts.minBackoffMs ?? 1_000;
      this.#retryAt = 0;
      this.lastError = undefined;
      this.#opts.onState('connected');
    } catch (error) {
      this.#peer?.close();
      this.#peer = undefined;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.#opts.onState('disconnected', this.lastError);
      this.#schedule();
    }
  }

  #schedule(): void {
    // 主动连出的对方：不轮询，等它上线时由组装层调用 start
    if (this.#opts.offlineError !== undefined) return;
    if (this.#closed || this.#timer !== undefined) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, this.#opts.maxBackoffMs ?? 300_000);
    this.#retryAt = this.#now() + delay;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.start();
    }, delay);
    this.#timer.unref();
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (!this.connected) {
      if (this.#opts.offlineError !== undefined) throw this.#opts.offlineError();
      // 刚连失败、还在退避：直接报上一次的错，不另起连接（否则每次查询都重连一次，对方故障时成了连接风暴）
      const wait = this.#retryAt - this.#now();
      if (wait > 0) throw new Error(`peer ${this.name} is not connected (next retry in ${Math.ceil(wait / 1000)}s)${this.lastError === undefined ? '' : `: ${this.lastError}`}`);
      await this.start();
    }
    const peer = this.#peer;
    if (peer === undefined) throw new Error(`peer ${this.name} is not connected${this.lastError === undefined ? '' : `: ${this.lastError}`}`);
    return peer.call<T>(method, params, { timeoutMs });
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#peer?.close();
  }
}
