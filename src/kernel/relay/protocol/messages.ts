// 从 ao-desk 复制（packages/relay-protocol/src/messages.ts），线上格式必须与 ao-desk 的中继和手机 App 保持逐字节兼容：
// 修改请先改 ao-desk 再同步过来，不要只改这里。复制自 ao-desk 8036201。
// 引擎侧唯一的改动：CryptoKey 类型从 ./crypto.ts 导入（tsconfig 的 lib 不含 DOM）。

/**
 * Relay wire protocol (JSON text frames over WSS) and the end-to-end layer on top of it.
 * The relay sees only the envelope header (to, from, seq) and opaque sealed bodies.
 */

import { envelopeAad, keyFromSecret, open, seal, unb64, type CryptoKey, type Sealed } from './crypto.ts';

export type Role = 'hub' | 'device';

/** relay → client */
export type RelayToClient =
  | { t: 'challenge'; nonce: string }
  | { t: 'ready'; id: string; role: Role; mailbox: number }
  | { t: 'env'; from: string; seq: number; body: Sealed }
  | { t: 'pair.request'; slot: string; from: string; signPub: string; body: Sealed }
  | { t: 'pair.opened'; slot: string; expiresAt: number }
  | { t: 'routed'; device: string }
  | { t: 'unrouted'; device: string }
  | { t: 'error'; code: string; message: string; ref?: string };

/** client → relay */
export type ClientToRelay =
  | { t: 'hello'; role: Role; id: string; signPub: string; sig: string }
  /** hub: open a pairing slot (10 minutes). */
  | { t: 'pair.open'; slot: string }
  /** device: send the sealed join message into a hub's pairing slot. */
  | { t: 'pair.join'; slot: string; body: Sealed }
  /** hub: allow traffic between itself and a device (after the user confirmed the code). slot: the pairing slot used (newer relays drop only that slot). */
  | { t: 'route.add'; device: string; signPub: string; slot?: string }
  | { t: 'route.remove'; device: string }
  | { t: 'env'; to: string; seq: number; body: Sealed }
  /** device: where to send content-free wake-ups. */
  | { t: 'push.register'; platform: 'apns' | 'fcm'; token: string }
  /** hub: wake a device (content-free push; optional sealed preview the app decrypts locally). */
  | { t: 'wake'; to: string; badge?: number; preview?: Sealed };

// ---------------------------------------------------------------------------
// Pairing QR code

export interface PairInvite {
  relay: string;
  hub: string;
  /** Hub signing key (to verify the hub after pairing). */
  hubSignPub: string;
  hubDhPub: string;
  slot: string;
  /** One-time secret K, base64url (32 bytes). */
  secret: string;
}

export function inviteUri(i: PairInvite): string {
  const q = new URLSearchParams({ r: i.relay, h: i.hub, s: i.slot, k: i.secret, sp: i.hubSignPub, dp: i.hubDhPub });
  return `aodesk://pair?${q.toString()}`;
}

export function parseInvite(uri: string): PairInvite {
  const u = new URL(uri);
  if (u.protocol !== 'aodesk:' || (u.host !== 'pair' && u.pathname.replace(/^\/+/, '') !== 'pair')) throw new Error('not an ao-desk pairing code');
  const g = (k: string) => {
    const v = u.searchParams.get(k);
    if (v === null || v.length === 0) throw new Error(`pairing code is missing ${k}`);
    return v;
  };
  const invite = { relay: g('r'), hub: g('h'), slot: g('s'), secret: g('k'), hubSignPub: g('sp'), hubDhPub: g('dp') };
  if (unb64(invite.secret).length !== 32) throw new Error('pairing secret must be 32 bytes');
  if (!/^wss?:\/\//.test(invite.relay)) throw new Error('relay must be a ws:// or wss:// URL');
  return invite;
}

/** What the device sends (sealed with K) when joining. */
export interface JoinRequest {
  deviceId: string;
  signPub: string;
  dhPub: string;
  name: string;
  platform: string;
}

export async function sealJoin(secret: string, slot: string, join: JoinRequest): Promise<Sealed> {
  return seal(await keyFromSecret(unb64(secret)), JSON.stringify(join), `aodesk-relay-v1|join|${slot}`);
}

export async function openJoin(secret: Uint8Array<ArrayBuffer>, slot: string, body: Sealed): Promise<JoinRequest> {
  return JSON.parse(await open(await keyFromSecret(secret), body, `aodesk-relay-v1|join|${slot}`)) as JoinRequest;
}

// ---------------------------------------------------------------------------
// A secure channel between one hub and one device

export interface ChannelState {
  /** Next sequence number to send. */
  sendSeq: number;
  /** Highest sequence number accepted from the peer. */
  recvSeq: number;
}

export class SecureChannel {
  readonly self: string;
  readonly peer: string;
  readonly #key: CryptoKey;
  state: ChannelState;

  constructor(key: CryptoKey, self: string, peer: string, state: ChannelState = { sendSeq: 1, recvSeq: 0 }) {
    this.#key = key;
    this.self = self;
    this.peer = peer;
    this.state = { ...state };
  }

  async seal(message: unknown): Promise<Extract<ClientToRelay, { t: 'env' }>> {
    const seq = this.state.sendSeq++;
    return { t: 'env', to: this.peer, seq, body: await seal(this.#key, JSON.stringify(message), envelopeAad(this.peer, this.self, seq)) };
  }

  #queue: Promise<unknown> = Promise.resolve();

  /**
   * Decrypts an envelope from the peer; throws on tampering or replay. Calls are processed one at a time in
   * call order: decryption is async, and concurrent opens could otherwise finish out of order and move the
   * replay window backwards.
   */
  open(env: Extract<RelayToClient, { t: 'env' }>): Promise<unknown> {
    const run = this.#queue.then(() => this.#openOne(env));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #openOne(env: Extract<RelayToClient, { t: 'env' }>): Promise<unknown> {
    if (env.from !== this.peer) throw new Error(`envelope from ${env.from}, expected ${this.peer}`);
    if (env.seq <= this.state.recvSeq) throw new Error(`replayed or stale envelope seq ${env.seq} ≤ ${this.state.recvSeq}`);
    const text = await open(this.#key, env.body, envelopeAad(this.self, env.from, env.seq));
    this.state.recvSeq = Math.max(this.state.recvSeq, env.seq);
    return JSON.parse(text) as unknown;
  }
}
