// 手机通知渠道 relay（gateway.md §9）：把发件箱消息密封后经中继发给每台已配对设备，
// 并发一个只带角标和密封短标题的 wake（APNs/FCM 看不到内容）。
// 安静时段、在场判断、合并规则都在发件箱里完成（与飞书、桌面相同），这里只负责投递。

import type { Card, Channel } from '../hub/interfaces.ts';
import type { Outgoing } from '../hub/store.ts';

export interface DeviceNotifier {
  notifyDevices(notification: { title: string; severity: string } & Record<string, unknown>, options?: { badge?: number }): number;
}

export class RelayChannel implements Channel {
  readonly name = 'relay';
  readonly remote = true;
  readonly #relay: DeviceNotifier;
  readonly #badge: (() => number) | undefined;

  /** badge：推送角标（例如待处理审批数）。 */
  constructor(relay: DeviceNotifier, badge?: () => number) {
    this.#relay = relay;
    this.#badge = badge;
  }

  async send(card: Card, message: Outgoing): Promise<string | undefined> {
    const badge = this.#badge?.();
    const delivered = this.#relay.notifyDevices(
      {
        id: message.id,
        severity: card.severity,
        kind: card.kind ?? null,
        title: card.title,
        body: card.body,
        task: card.taskKey ?? null,
        approval: card.approval ?? null,
        createdAt: Date.now(),
      },
      badge === undefined ? {} : { badge },
    );
    return delivered > 0 ? `relay:${message.id}` : undefined;
  }
}
