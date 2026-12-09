// vendored from always-on 687e1b0b9980 (packages/relay-protocol/src/connection.ts); edit in the SDK, then re-sync.
// 不要在这里修改：先改 always-on SDK，再运行它的 scripts/vendor-into-engine.mjs，引擎提交 vendor/ 的更新（见 vendor/always-on/README.md）。
/**
 * One authenticated connection to the relay, usable from Node (global WebSocket, Node ≥ 22),
 * browsers and mobile WebViews. Handles the challenge/hello handshake; everything else is up to the caller.
 */

import { helloMessage, sign, type Identity } from './crypto.ts';
import type { ClientToRelay, RelayToClient, Role } from './messages.ts';

export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export class RelayConnection {
  readonly role: Role;
  readonly identity: Identity;
  readonly #socket: SocketLike;
  readonly #listeners = new Set<(m: RelayToClient) => void>();
  readonly ready: Promise<{ mailbox: number }>;
  readonly closed: Promise<{ code: number; reason: string }>;
  #isClosed = false;

  private constructor(socket: SocketLike, role: Role, identity: Identity) {
    this.#socket = socket;
    this.role = role;
    this.identity = identity;
    let resolveReady!: (v: { mailbox: number }) => void;
    let rejectReady!: (e: Error) => void;
    this.ready = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    this.ready.catch(() => {});
    let resolveClosed!: (v: { code: number; reason: string }) => void;
    this.closed = new Promise((res) => (resolveClosed = res));
    socket.onmessage = (ev) => {
      let m: RelayToClient;
      try {
        m = JSON.parse(String(ev.data)) as RelayToClient;
      } catch {
        return;
      }
      if (m.t === 'challenge') {
        void sign(identity, helloMessage(role, identity.id, m.nonce)).then((sig) =>
          this.send({ t: 'hello', role, id: identity.id, signPub: identity.signPub, sig }),
        );
        return;
      }
      if (m.t === 'ready') resolveReady({ mailbox: m.mailbox });
      if (m.t === 'error' && (m.code === 'bad_signature' || m.code === 'bad_hello')) rejectReady(new Error(m.message));
      for (const fn of this.#listeners) fn(m);
    };
    socket.onclose = (ev) => {
      this.#isClosed = true;
      rejectReady(new Error(`relay closed (${ev.code} ${ev.reason})`));
      resolveClosed({ code: ev.code, reason: ev.reason });
    };
    socket.onerror = () => {};
  }

  static connect(url: string, role: Role, identity: Identity, createSocket: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike): RelayConnection {
    return new RelayConnection(createSocket(url), role, identity);
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  send(m: ClientToRelay): void {
    if (this.#socket.readyState === 1) this.#socket.send(JSON.stringify(m));
  }

  on(fn: (m: RelayToClient) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Resolves with the next message matching the predicate. */
  next<T extends RelayToClient>(pred: (m: RelayToClient) => m is T, timeoutMs = 5_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error('timed out waiting for relay message'));
      }, timeoutMs);
      const off = this.on((m) => {
        if (pred(m)) {
          clearTimeout(timer);
          off();
          resolve(m);
        }
      });
    });
  }

  close(): void {
    this.#socket.close(1000, 'bye');
  }
}

export const is =
  <K extends RelayToClient['t']>(t: K) =>
  (m: RelayToClient): m is Extract<RelayToClient, { t: K }> =>
    m.t === t;
