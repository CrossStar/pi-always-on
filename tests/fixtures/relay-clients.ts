// 中继测试用的客户端（T1）：本机图形客户端（local-ui，经本机网关）与经中继接入的设备（只用引擎复制的协议代码，
// 与 ao-desk 的客户端一样）。

import { createIdentity, deriveSession, unb64, type CryptoKey, type Identity } from '../../src/kernel/relay/protocol/crypto.ts';
import { parseInvite, sealJoin, SecureChannel, type ClientToRelay, type PairInvite, type RelayToClient } from '../../src/kernel/relay/protocol/messages.ts';
import { RelayConnection } from '../../src/kernel/relay/protocol/connection.ts';
import type { GatewayInfoFile } from '../../src/kernel/gateway/server.ts';

export const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => T | undefined | false, what: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

export type RpcReply = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number; message: string } };

/** 本机图形客户端（local-ui）。 */
export class Ui {
  readonly ws: WebSocket;
  readonly notes: { method: string; params: Record<string, unknown> }[] = [];
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #id = 1;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as RpcReply & { error?: { message: string } };
      if (m.id !== undefined) {
        const p = this.#pending.get(m.id);
        this.#pending.delete(m.id);
        if (m.error !== undefined) p?.reject(new Error(m.error.message));
        else p?.resolve(m.result);
      } else if (m.method !== undefined) this.notes.push({ method: m.method, params: m.params ?? {} });
    });
  }

  static async open(info: GatewayInfoFile, name = 'relay-test'): Promise<Ui> {
    const ws = new WebSocket(info.url);
    await new Promise<void>((r, j) => {
      ws.addEventListener('open', () => r());
      ws.addEventListener('error', () => j(new Error('ws error')));
    });
    const ui = new Ui(ws);
    await ui.call('auth.hello', { token: info.token, client: 'local-ui', name });
    return ui;
  }

  call<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    const id = this.#id++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  close(): void {
    this.ws.close();
  }
}

/** 经中继接入的设备（手机或电脑客户端）。 */
export class Device {
  readonly identity: Identity;
  readonly name: string;
  readonly platform: string;
  conn: RelayConnection | undefined;
  channel: SecureChannel | undefined;
  key: CryptoKey | undefined;
  invite: PairInvite | undefined;
  code: string | undefined;
  /** 解开的全部消息（按到达顺序）。 */
  readonly inbox: unknown[] = [];
  readonly relayErrors: Extract<RelayToClient, { t: 'error' }>[] = [];
  lastSent: Extract<ClientToRelay, { t: 'env' }> | undefined;
  #id = 1;

  constructor(identity: Identity, name = '测试设备', platform = 'android') {
    this.identity = identity;
    this.name = name;
    this.platform = platform;
  }

  static async create(name?: string, platform?: string): Promise<Device> {
    return new Device((await createIdentity()).identity, name, platform);
  }

  async connect(url: string): Promise<void> {
    const conn = RelayConnection.connect(url, 'device', this.identity);
    this.conn = conn;
    conn.on((m) => {
      if (m.t === 'error') this.relayErrors.push(m);
      if (m.t === 'env' && this.channel !== undefined) void this.channel.open(m).then((v) => this.inbox.push(v), () => {});
    });
    await conn.ready;
  }

  /** 扫码：发出密封的 join，算出确认码。 */
  async join(uri: string): Promise<string> {
    const invite = parseInvite(uri);
    this.invite = invite;
    await this.connect(invite.relay);
    const session = await deriveSession(this.identity, invite.hubDhPub, invite.hub, this.identity.id, unb64(invite.secret));
    this.key = session.key;
    this.code = session.confirmCode;
    this.channel = new SecureChannel(session.key, this.identity.id, invite.hub);
    this.conn!.send({
      t: 'pair.join',
      slot: invite.slot,
      body: await sealJoin(invite.secret, invite.slot, { deviceId: this.identity.id, signPub: this.identity.signPub, dhPub: this.identity.dhPub, name: this.name, platform: this.platform }),
    });
    return session.confirmCode;
  }

  async send(message: unknown): Promise<void> {
    const env = await this.channel!.seal(message);
    this.lastSent = env;
    this.conn!.send(env);
  }

  async call(method: string, params: unknown = {}, timeoutMs = 8_000): Promise<RpcReply> {
    const id = this.#id++;
    await this.send({ jsonrpc: '2.0', id, method, params });
    return until(() => this.inbox.find((m) => (m as RpcReply).id === id && (m as RpcReply).method === undefined) as RpcReply | undefined, `reply to ${method}`, timeoutMs);
  }

  /** 收到的 JSON-RPC 通知。 */
  notes(method: string): RpcReply[] {
    return this.inbox.filter((m) => (m as RpcReply).method === method && (m as RpcReply).id === undefined) as RpcReply[];
  }

  close(): void {
    this.conn?.close();
  }
}
