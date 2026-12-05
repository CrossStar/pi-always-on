// hub 与各 peer（exec、agent 宿主）之间的连接：断线重连、按游标续传事件（design.md §9.3、§11.1、§16）。

import { spawn, type ChildProcess } from 'node:child_process';
import { Duplex, PassThrough } from 'node:stream';
import { RpcPeer, connectLocal, type Handler } from '../rpc/peer.ts';
import type { AoEvent } from '../domain/event.ts';

export type PeerOpener = () => Promise<RpcPeer>;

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
    child.stderr?.on('data', (d: string) => {
      for (const line of d.split('\n')) if (line.trim().length > 0) onStderr?.(line.trim());
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', () => resolve());
    });
    const stream = Duplex.from({ readable: child.stdout!, writable: child.stdin! });
    const peer = new RpcPeer(stream, handlers, name);
    child.once('exit', () => peer.close());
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

  constructor(opts: PeerLinkOptions) {
    this.name = opts.name;
    this.#opts = opts;
    this.#backoff = opts.minBackoffMs ?? 1_000;
  }

  get connected(): boolean {
    return this.#peer !== undefined && !this.#peer.isClosed;
  }

  start(): Promise<void> {
    this.#connecting ??= this.#connect().finally(() => {
      this.#connecting = undefined;
    });
    return this.#connecting;
  }

  async #connect(): Promise<void> {
    if (this.#closed) return;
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
        this.#opts.onState('disconnected');
        this.#schedule();
      });
      await peer.call('events.subscribe', { sinceSeq: applied }, { timeoutMs: 30_000 });
      this.#backoff = this.#opts.minBackoffMs ?? 1_000;
      this.#opts.onState('connected');
    } catch (error) {
      this.#peer?.close();
      this.#peer = undefined;
      this.#opts.onState('disconnected', error instanceof Error ? error.message : String(error));
      this.#schedule();
    }
  }

  #schedule(): void {
    if (this.#closed || this.#timer !== undefined) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, this.#opts.maxBackoffMs ?? 30_000);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.start();
    }, delay);
    this.#timer.unref();
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (!this.connected) await this.start();
    const peer = this.#peer;
    if (peer === undefined) throw new Error(`peer ${this.name} is not connected`);
    return peer.call<T>(method, params, { timeoutMs });
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#peer?.close();
  }
}
