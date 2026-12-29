// 扩展使用的 hub 客户端（design.md §3.2、§11.3）：本机 hub（必要时拉起 daemon）或经 ssh 连远端 hub。
// 断线自动重连，并重新 session.hello。

import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { connectLocal, socketAddress, type RpcPeer } from '../kernel/rpc/peer.ts';
import { loadClientConfig } from '../kernel/common/config.ts';
import { ensureRemoteBundle, remoteBridgeCommand } from '../kernel/common/deploy.ts';
import { sshOpener } from '../kernel/hub/peers.ts';
import { currentBundleSha, runtimePaths } from '../runtime/paths.ts';
import { findNode } from '../runtime/node-path.ts';

export interface HelloParams {
  sessionId: string;
  user: string;
  presence: 'present' | 'away';
  cwd: string;
  name?: string | undefined;
  /** 助手会话（pi 派出去的子 agent）：主会话的 ID，hub 把它挂在主会话的任务下。 */
  parentSession?: string | undefined;
  /** 接替会话（/fork、/clone、搬到别的目录）：被接替的会话 ID，hub 把它的任务绑定交给本会话。 */
  continues?: string | undefined;
  host?: string;
}

export type ClientState = 'connecting' | 'connected' | 'disconnected';

export class HubClient extends EventEmitter {
  readonly home: string;
  #peer: RpcPeer | undefined;
  #hello: HelloParams | undefined;
  #state: ClientState = 'disconnected';
  #closed = false;
  #backoff = 1_000;
  #timer: NodeJS.Timeout | undefined;
  #connecting: Promise<void> | undefined;
  lastError: string | undefined;
  target = 'local';

  constructor(home: string) {
    super();
    this.home = home;
  }

  get state(): ClientState {
    return this.#state;
  }

  async #open(): Promise<RpcPeer> {
    // 只读 client 段：hub 段的内容（包括较新版本才认识的值）不影响连接
    const remote = loadClientConfig(this.home).hub;
    if (remote !== undefined) {
      this.target = remote.ssh;
      const spec = { host: remote.ssh, home: remote.home ?? '~/.pi/always-on', node: remote.node ?? 'auto' };
      const cli = await ensureRemoteBundle(spec, dirname(dirname(runtimePaths().aoExec)));
      return sshOpener({ host: spec.host, remoteCommand: remoteBridgeCommand(spec, cli, 'hub') }, 'hub', (line) => this.emit('log', line))();
    }
    this.target = 'local';
    try {
      const peer = await connectLocal(socketAddress(this.home, 'hub'), new Map(), 'hub');
      return await this.#upgradeIfStale(peer);
    } catch {
      startLocalDaemon(this.home);
      const deadline = Date.now() + 15_000;
      let lastError: unknown;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          return await connectLocal(socketAddress(this.home, 'hub'), new Map(), 'hub');
        } catch (error) {
          lastError = error;
        }
      }
      throw new Error(`hub did not start: ${lastError instanceof Error ? lastError.message : String(lastError)}; see ${join(this.home, 'logs', 'daemon.log')}`);
    }
  }

  #upgradeChecked = false;

  /**
   * pi update 之后本机 daemon 仍在跑旧代码：发现版本不一致就让它退出并换成当前安装的版本（每个客户端只检查一次）。
   * 作业由独立的 ao-exec 进程托管，重启 daemon 不影响正在运行的作业。
   */
  async #upgradeIfStale(peer: RpcPeer): Promise<RpcPeer> {
    if (this.#upgradeChecked) return peer;
    this.#upgradeChecked = true;
    const mine = currentBundleSha();
    const info = await peer.call<{ bundle?: string; pid: number }>('daemon.info', {}, { timeoutMs: 5_000 }).catch(() => undefined);
    if (mine === undefined || info === undefined || info.bundle === mine) return peer;
    this.emit('warning', { message: `检测到引擎已更新，正在重启 daemon（${String(info.bundle ?? '旧版本').slice(0, 8)} → ${mine.slice(0, 8)}），正在运行的作业不受影响` });
    await peer.call('daemon.shutdown', {}, { timeoutMs: 5_000 }).catch(() => undefined);
    peer.close();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && pidAlive(info.pid)) await new Promise((r) => setTimeout(r, 100));
    throw new Error('restarting daemon'); // 交给 #open 的启动分支
  }

  /** 连接并登记会话；返回 hello 的结果（含离线摘要）。 */
  async connect(hello: HelloParams): Promise<unknown> {
    this.#hello = hello;
    this.#closed = false;
    return this.#connect();
  }

  async #connect(): Promise<unknown> {
    if (this.#closed || this.#hello === undefined) return undefined;
    this.#setState('connecting');
    try {
      const peer = await this.#open();
      this.#peer = peer;
      peer.onNotification('events.available', (p) => this.emit('events', p));
      peer.onNotification('session.presence', (p) => this.emit('presence', p));
      peer.onNotification('task.observer', (p) => this.emit('observer', p));
      peer.onNotification('session.warning', (p) => this.emit('warning', p));
      peer.onNotification('question.answer', (p) => this.emit('question-answer', p));
      peer.once('close', () => {
        if (this.#peer === peer) this.#peer = undefined;
        this.#setState('disconnected');
        this.#schedule();
      });
      const result = await peer.call('session.hello', this.#hello, { timeoutMs: 30_000 });
      this.#backoff = 1_000;
      this.lastError = undefined;
      this.#setState('connected');
      this.emit('hello', result);
      return result;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.#peer?.close();
      this.#peer = undefined;
      this.#setState('disconnected');
      this.#schedule();
      return undefined;
    }
  }

  #setState(state: ClientState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.emit('state', state);
  }

  #schedule(): void {
    if (this.#closed || this.#timer !== undefined) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, 30_000);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#connecting ??= this.#connect().then(
        () => undefined,
        () => undefined,
      ).finally(() => {
        this.#connecting = undefined;
      });
    }, delay);
    this.#timer.unref();
  }

  async call<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    const peer = this.#peer;
    if (peer === undefined || peer.isClosed) throw new Error(`hub not connected${this.lastError === undefined ? '' : `: ${this.lastError}`}`);
    return peer.call<T>(method, params, { timeoutMs });
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#peer?.close();
    this.#peer = undefined;
  }
}

/** 以分离进程启动本机 daemon（日志写到 <home>/logs/daemon.log）。 */
export function startLocalDaemon(home: string): void {
  mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 });
  const out = openSync(join(home, 'logs', 'daemon.log'), 'a', 0o600);
  const child = spawn(findNode(), ['--disable-warning=ExperimentalWarning', runtimePaths().cli, 'daemon', '--home', home], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  closeSync(out); // 子进程已持有自己的副本
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
