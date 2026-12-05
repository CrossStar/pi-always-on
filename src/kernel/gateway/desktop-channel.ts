// 桌面通知渠道（gateway.md §7）：把发件箱消息推给已连接的图形客户端，由客户端弹系统通知。
// 没有客户端连着时，在内存里保留最近 BACKLOG 条，下一个客户端连上时补发（更早的合并成一条计数）。
// 安静时段、在场判断、合并规则都在发件箱里完成，这里只负责投递。

import type { Card, Channel } from '../hub/interfaces.ts';
import type { Outgoing } from '../hub/store.ts';
import type { RpcPeer } from '../rpc/peer.ts';

const BACKLOG = 20;

interface DesktopNotification {
  id: string;
  severity: string;
  kind: string | null;
  title: string;
  body: string;
  task: string | null;
  approval: Card['approval'] | null;
  createdAt: number;
}

export class DesktopChannel implements Channel {
  readonly name = 'desktop';
  readonly #peers: () => Iterable<RpcPeer>;
  #backlog: DesktopNotification[] = [];
  #dropped = 0;

  constructor(peers: () => Iterable<RpcPeer>) {
    this.#peers = peers;
  }

  async send(card: Card, message: Outgoing): Promise<string | undefined> {
    const n: DesktopNotification = {
      id: message.id,
      severity: card.severity,
      kind: card.kind ?? null,
      title: card.title,
      body: card.body,
      task: card.taskKey ?? null,
      approval: card.approval ?? null,
      createdAt: Date.now(),
    };
    let delivered = 0;
    for (const peer of this.#peers()) {
      if (peer.isClosed) continue;
      peer.notify('notification', n);
      delivered += 1;
    }
    if (delivered === 0) {
      this.#backlog.push(n);
      if (this.#backlog.length > BACKLOG) {
        this.#dropped += this.#backlog.length - BACKLOG;
        this.#backlog = this.#backlog.slice(-BACKLOG);
      }
    }
    return `desktop:${message.id}`;
  }

  /** 新客户端认证后调用：补发积压的通知。 */
  flush(peer: RpcPeer): void {
    if (this.#backlog.length === 0 && this.#dropped === 0) return;
    if (this.#dropped > 0) {
      peer.notify('notification', {
        id: `backlog-${Date.now()}`,
        severity: 'info',
        kind: null,
        title: `另有 ${this.#dropped} 条较早的通知`,
        body: '在客户端里查看完整记录',
        task: null,
        approval: null,
        createdAt: Date.now(),
      } satisfies DesktopNotification);
    }
    for (const n of this.#backlog) peer.notify('notification', { ...n, backlog: true });
    this.#backlog = [];
    this.#dropped = 0;
  }
}
