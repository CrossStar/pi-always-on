// 图形客户端的实时通道（gateway.md §4.3–§4.4，里程碑 G2）：
// - 事件订阅：按范围推送原始事件（'event'）和“哪个对象变了”（'changed'）；sinceSeq 断线补发。
// - 日志跟随：hub 端按偏移量轮询有界读取，分块推送（'logs.chunk'）。
// 订阅者是观察者：不认领事件队列，不影响投递。

import type { AoEvent } from '../domain/event.ts';
import { RpcError, RpcErrorCode, type RpcPeer } from '../rpc/peer.ts';
import { isTaskId } from './store.ts';

export type SubscriptionScope = 'all' | { task: string } | { job: string };
export type ChangedKind = 'job' | 'task' | 'approval' | 'matrix' | 'agent' | 'peer' | 'grant' | 'extension' | 'artifact' | 'plugin' | 'rule' | 'trigger' | 'dataset';

interface Subscription {
  id: string;
  peer: RpcPeer;
  scope: SubscriptionScope;
  /** 已推送给该订阅的最大 seq：补发与实时推送重叠时去重。 */
  cursor: number;
}

const REPLAY_LIMIT = 500;
const MAX_REPLAY = 5_000;

export function parseScope(raw: unknown): SubscriptionScope {
  if (raw === undefined || raw === 'all') return 'all';
  if (typeof raw === 'object' && raw !== null) {
    const r = raw as { task?: unknown; job?: unknown };
    if (typeof r.task === 'string' && r.task.length > 0) return { task: r.task };
    if (typeof r.job === 'string' && r.job.length > 0) return { job: r.job };
  }
  throw new RpcError(RpcErrorCode.invalidParams, "scope must be 'all', { task } or { job }");
}

function matches(scope: SubscriptionScope, e: AoEvent): boolean {
  if (scope === 'all') return true;
  if ('task' in scope) return e.owner === scope.task;
  return e.subject.job === scope.job;
}

/** 事件涉及的对象；客户端据此重新拉取对应的 *.get。 */
export function changedOf(e: AoEvent): { kind: ChangedKind; id: string }[] {
  const out: { kind: ChangedKind; id: string }[] = [];
  if (e.subject.job !== undefined) out.push({ kind: 'job', id: e.subject.job });
  if (e.subject.matrix !== undefined) out.push({ kind: 'matrix', id: e.subject.matrix });
  if (e.subject.approval !== undefined) out.push({ kind: 'approval', id: e.subject.approval });
  if (isTaskId(e.owner)) out.push({ kind: 'task', id: e.owner });
  return out;
}

/** 连接上的订阅数（peer.state）：中继渠道据此不再给已订阅的设备重复广播 agent.message。 */
export const FEED_SUBSCRIPTIONS = 'feedSubscriptions';

function markSubscribed(peer: RpcPeer, delta: number): void {
  const n = Number(peer.state.get(FEED_SUBSCRIPTIONS) ?? 0) + delta;
  peer.state.set(FEED_SUBSCRIPTIONS, Math.max(0, n));
}

export class ClientFeed {
  readonly #subs = new Map<string, Subscription>();
  readonly #store: { eventsSince(seq: number, limit?: number): AoEvent[]; latestSeq(): number };
  #next = 1;

  constructor(store: { eventsSince(seq: number, limit?: number): AoEvent[]; latestSeq(): number }) {
    this.#store = store;
  }

  get size(): number {
    return this.#subs.size;
  }

  subscribe(peer: RpcPeer, scope: SubscriptionScope, sinceSeq: number | undefined): { subscription: string; seq: number } {
    const id = `sub_${this.#next++}`;
    const latest = this.#store.latestSeq();
    const sub: Subscription = { id, peer, scope, cursor: sinceSeq ?? latest };
    // 补发：最多 MAX_REPLAY 条；更早的由客户端通过列表接口重新拉取
    if (sinceSeq !== undefined && sinceSeq < latest) {
      let cursor = Math.max(sinceSeq, latest - MAX_REPLAY);
      for (;;) {
        const batch = this.#store.eventsSince(cursor, REPLAY_LIMIT);
        if (batch.length === 0) break;
        for (const e of batch) this.#deliver(sub, e);
        cursor = batch[batch.length - 1]?.seq ?? cursor;
        if (batch.length < REPLAY_LIMIT) break;
      }
      sub.cursor = Math.max(sub.cursor, latest);
    }
    this.#subs.set(id, sub);
    markSubscribed(peer, 1);
    peer.once('close', () => this.#subs.delete(id));
    return { subscription: id, seq: latest };
  }

  unsubscribe(peer: RpcPeer, id: string): { ok: boolean } {
    const sub = this.#subs.get(id);
    if (sub === undefined || sub.peer !== peer) return { ok: false };
    this.#subs.delete(id);
    markSubscribed(peer, -1);
    return { ok: true };
  }

  /** hub 每存下一条事件就调用一次（同步）。 */
  publish(e: AoEvent): void {
    for (const sub of this.#subs.values()) this.#deliver(sub, e);
  }

  /** 不经事件表的变化（例如任务新建、审批被回答后状态变化）。 */
  changed(kind: ChangedKind, id: string): void {
    const seen = new Set<RpcPeer>();
    for (const sub of this.#subs.values()) {
      if (seen.has(sub.peer) || sub.peer.isClosed) continue;
      seen.add(sub.peer);
      sub.peer.notify('changed', { subscription: sub.id, kind, id });
    }
  }

  /** 任务对话的新消息（W2）：推给订阅了全部或该任务的连接，每条连接一次。 */
  message(task: string, message: unknown): void {
    const seen = new Set<RpcPeer>();
    for (const sub of this.#subs.values()) {
      if (seen.has(sub.peer) || sub.peer.isClosed) continue;
      if (sub.scope !== 'all' && !('task' in sub.scope && sub.scope.task === task)) continue;
      seen.add(sub.peer);
      sub.peer.notify('agent.message', { task, message });
    }
  }

  /** agent 一轮的实时片段（agent.stream）：同 message 的范围，每条连接一次。 */
  stream(task: string, params: Record<string, unknown> & { task: string }): void {
    const seen = new Set<RpcPeer>();
    for (const sub of this.#subs.values()) {
      if (seen.has(sub.peer) || sub.peer.isClosed) continue;
      if (sub.scope !== 'all' && !('task' in sub.scope && sub.scope.task === task)) continue;
      seen.add(sub.peer);
      sub.peer.notify('agent.stream', params);
    }
  }

  #deliver(sub: Subscription, e: AoEvent): void {
    if (e.seq <= sub.cursor || sub.peer.isClosed) return;
    sub.cursor = e.seq;
    if (!matches(sub.scope, e)) return;
    sub.peer.notify('event', { subscription: sub.id, event: e });
    for (const c of changedOf(e)) sub.peer.notify('changed', { subscription: sub.id, ...c });
  }
}

// ---------------------------------------------------------------------------
// 日志跟随

export interface LogReadResult {
  text: string;
  nextOffset: number;
  size?: number;
  eof?: boolean;
  source?: string;
}

export type LogReader = (params: { id: string; source?: string; offset?: number; maxBytes: number }) => Promise<LogReadResult>;

export interface LogFollowOptions {
  intervalMs?: number;
  chunkBytes?: number;
  /** 每条连接最多同时跟随的日志数。 */
  maxPerPeer?: number;
}

interface Stream {
  id: string;
  peer: RpcPeer;
  timer: NodeJS.Timeout;
  busy: boolean;
}

export class LogFollower {
  readonly #streams = new Map<string, Stream>();
  readonly #read: LogReader;
  readonly #intervalMs: number;
  readonly #chunkBytes: number;
  readonly #maxPerPeer: number;
  #next = 1;

  constructor(read: LogReader, options: LogFollowOptions = {}) {
    this.#read = read;
    this.#intervalMs = options.intervalMs ?? 500;
    this.#chunkBytes = options.chunkBytes ?? 16_384;
    this.#maxPerPeer = options.maxPerPeer ?? 8;
  }

  async follow(peer: RpcPeer, params: { job: string; source?: string; fromOffset?: number }): Promise<{ stream: string; offset: number; source?: string }> {
    const mine = [...this.#streams.values()].filter((s) => s.peer === peer).length;
    if (mine >= this.#maxPerPeer) throw new RpcError(RpcErrorCode.conflict, `at most ${this.#maxPerPeer} log streams per connection`);
    // 先读一次：确认作业和日志源存在；默认从末尾 16 KB 开始
    const first = await this.#read({
      id: params.job,
      ...(params.source === undefined ? {} : { source: params.source }),
      offset: params.fromOffset ?? -this.#chunkBytes,
      maxBytes: this.#chunkBytes,
    });
    const id = `log_${this.#next++}`;
    let offset = first.nextOffset;
    const source = params.source ?? first.source;
    const startOffset = first.nextOffset - Buffer.byteLength(first.text, 'utf8');
    const stream: Stream = {
      id,
      peer,
      busy: false,
      timer: setInterval(() => {
        if (stream.busy) return;
        stream.busy = true;
        void (async () => {
          try {
            // 一次 tick 里追到末尾，但每块单独推送
            for (let i = 0; i < 16; i++) {
              const r = await this.#read({ id: params.job, ...(source === undefined ? {} : { source }), offset, maxBytes: this.#chunkBytes });
              if (r.nextOffset < offset) {
                // 文件被截断或轮转：从头开始
                peer.notify('logs.chunk', { stream: id, offset: 0, text: '', reset: true });
              }
              if (r.text.length === 0) {
                offset = r.nextOffset;
                break;
              }
              peer.notify('logs.chunk', { stream: id, offset: r.nextOffset - Buffer.byteLength(r.text, 'utf8'), text: r.text });
              offset = r.nextOffset;
              if (r.eof !== false) break;
            }
          } catch (error) {
            peer.notify('logs.error', { stream: id, message: error instanceof Error ? error.message : String(error) });
          } finally {
            stream.busy = false;
          }
        })();
      }, this.#intervalMs),
    };
    stream.timer.unref();
    this.#streams.set(id, stream);
    peer.once('close', () => this.#stop(id));
    // 先让调用方拿到 stream id，再推第一块
    if (first.text.length > 0) setImmediate(() => peer.notify('logs.chunk', { stream: id, offset: startOffset, text: first.text }));
    return { stream: id, offset: startOffset, ...(source === undefined ? {} : { source }) };
  }

  unfollow(peer: RpcPeer, id: string): { ok: boolean } {
    const s = this.#streams.get(id);
    if (s === undefined || s.peer !== peer) return { ok: false };
    this.#stop(id);
    return { ok: true };
  }

  get size(): number {
    return this.#streams.size;
  }

  close(): void {
    for (const id of [...this.#streams.keys()]) this.#stop(id);
  }

  #stop(id: string): void {
    const s = this.#streams.get(id);
    if (s === undefined) return;
    clearInterval(s.timer);
    this.#streams.delete(id);
  }
}
