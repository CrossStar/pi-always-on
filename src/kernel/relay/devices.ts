// 已配对设备（手机）登记在 hub 数据库的 relay_devices 表里。
// 会话密钥原文也存在这里，hub 重启后才能继续和手机通信；hub.db 位于权限 700 的 <home> 下，
// 与 secrets.env、relay/identity.json 同等对待（gateway.md §9.2）。吊销时清空密钥。

import type { DatabaseSync } from 'node:sqlite';

export interface DeviceRecord {
  /** deviceId：设备签名公钥哈希的前 16 字节（hex）。 */
  id: string;
  name: string;
  platform: string;
  signPub: string;
  dhPub: string;
  /** AES-256-GCM 会话密钥原文（base64url）；吊销后为空串。 */
  sessionKey: string;
  /** 下一个要发的序号。 */
  sendSeq: number;
  /** 已接受的对方最大序号。 */
  recvSeq: number;
  pairedAt: number;
  lastSeenAt: number | undefined;
  revokedAt: number | undefined;
  /** 吊销后中继是否已确认删除路由。 */
  unrouted: boolean;
}

/** setup.devices.list 返回的视图：不含密钥。 */
export interface DeviceView {
  id: string;
  name: string;
  platform: string;
  pairedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

type Row = {
  id: string;
  name: string;
  platform: string;
  sign_pub: string;
  dh_pub: string;
  session_key: string;
  send_seq: number;
  recv_seq: number;
  paired_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
  unrouted: number;
};

function fromRow(r: Row): DeviceRecord {
  return {
    id: r.id,
    name: r.name,
    platform: r.platform,
    signPub: r.sign_pub,
    dhPub: r.dh_pub,
    sessionKey: r.session_key,
    sendSeq: r.send_seq,
    recvSeq: r.recv_seq,
    pairedAt: r.paired_at,
    lastSeenAt: r.last_seen_at ?? undefined,
    revokedAt: r.revoked_at ?? undefined,
    unrouted: r.unrouted === 1,
  };
}

export function deviceView(d: DeviceRecord): DeviceView {
  return { id: d.id, name: d.name, platform: d.platform, pairedAt: d.pairedAt, lastSeenAt: d.lastSeenAt ?? null, revokedAt: d.revokedAt ?? null };
}

/** 表由本模块自建（IF NOT EXISTS），不占 hub 的迁移序号。 */
export class DeviceStore {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS relay_devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL,
      sign_pub TEXT NOT NULL, dh_pub TEXT NOT NULL, session_key TEXT NOT NULL, send_seq INTEGER NOT NULL, recv_seq INTEGER NOT NULL,
      paired_at INTEGER NOT NULL, last_seen_at INTEGER, revoked_at INTEGER, unrouted INTEGER NOT NULL DEFAULT 0)`);
  }

  /** 新配对（同一设备重新配对时覆盖旧记录）。 */
  add(d: Omit<DeviceRecord, 'lastSeenAt' | 'revokedAt' | 'unrouted'>): DeviceRecord {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO relay_devices(id, name, platform, sign_pub, dh_pub, session_key, send_seq, recv_seq, paired_at, last_seen_at, revoked_at, unrouted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0)`,
      )
      .run(d.id, d.name, d.platform, d.signPub, d.dhPub, d.sessionKey, d.sendSeq, d.recvSeq, d.pairedAt);
    return this.get(d.id)!;
  }

  get(id: string): DeviceRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM relay_devices WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : fromRow(r);
  }

  list(): DeviceRecord[] {
    return (this.#db.prepare('SELECT * FROM relay_devices ORDER BY paired_at').all() as Row[]).map(fromRow);
  }

  active(): DeviceRecord[] {
    return this.list().filter((d) => d.revokedAt === undefined);
  }

  setSendSeq(id: string, sendSeq: number): void {
    this.#db.prepare('UPDATE relay_devices SET send_seq = MAX(send_seq, ?) WHERE id = ?').run(sendSeq, id);
  }

  /** 收到并解开一条信封：记下序号和最近在线时间。 */
  received(id: string, recvSeq: number, at: number): void {
    this.#db.prepare('UPDATE relay_devices SET recv_seq = MAX(recv_seq, ?), last_seen_at = ? WHERE id = ?').run(recvSeq, at, id);
  }

  revoke(id: string, at: number): void {
    this.#db.prepare("UPDATE relay_devices SET revoked_at = ?, session_key = '', unrouted = 0 WHERE id = ? AND revoked_at IS NULL").run(at, id);
  }

  setUnrouted(id: string): void {
    this.#db.prepare('UPDATE relay_devices SET unrouted = 1 WHERE id = ? AND revoked_at IS NOT NULL').run(id);
  }
}
