// 进程内的假中继：与 ao-desk relay/src/server.ts 相同的线上协议（challenge → hello 签名；hub：pair.open、
// route.add/remove、env、wake；device：pair.join、env、push.register），用引擎自己的最小 WebSocket 服务端实现。
// 记录所有经过的帧和 wake，测试据此检查中继只看到密文。

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { handshakeResponse, rejectUpgrade, WebSocketConnection } from '../../src/kernel/gateway/websocket.ts';
import { helloMessage, idOf, verify, type Sealed } from '../../src/kernel/relay/protocol/crypto.ts';
import type { ClientToRelay, RelayToClient, Role } from '../../src/kernel/relay/protocol/messages.ts';

interface Conn {
  ws: WebSocketConnection;
  role?: Role;
  id?: string;
  signPub?: string;
  nonce: string;
}

export interface WakeRecord {
  hub: string;
  to: string;
  badge?: number;
  preview?: Sealed;
}

const isSealed = (v: unknown): v is Sealed => typeof v === 'object' && v !== null && typeof (v as Sealed).iv === 'string' && typeof (v as Sealed).ct === 'string';
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

export class FakeRelay {
  server: Server | undefined;
  url = '';
  readonly hubs = new Map<string, Conn>();
  readonly devices = new Map<string, Conn>();
  readonly slots = new Map<string, { hub: string; expiresAt: number }>();
  /** hub → device 集合。 */
  readonly routes = new Map<string, Set<string>>();
  readonly mailbox = new Map<string, { from: string; seq: number; body: Sealed }[]>();
  readonly pushTokens = new Map<string, string>();
  readonly wakes: WakeRecord[] = [];
  /** 中继收到的每一帧原文（测试检查明文是否泄漏）。 */
  readonly frames: string[] = [];
  readonly #sockets = new Set<Socket>();

  async start(): Promise<this> {
    const server = createServer((_req, res) => res.writeHead(404).end());
    server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      socket.on('error', () => socket.destroy());
      const key = req.headers['sec-websocket-key'];
      if ((req.url ?? '').split('?')[0] !== '/v1' || typeof key !== 'string') return rejectUpgrade(socket, 404, 'Not Found');
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
      socket.write(handshakeResponse(key));
      const ws = new WebSocketConnection(socket, head, { pingIntervalMs: 0 });
      this.#accept(ws);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    this.server = server;
    this.url = `ws://127.0.0.1:${port}/v1`;
    return this;
  }

  /** 断开所有连接（模拟中继重启或网络中断），不停止监听。 */
  dropAll(): void {
    for (const s of this.#sockets) s.destroy();
  }

  async close(): Promise<void> {
    this.dropAll();
    await new Promise<void>((r) => this.server?.close(() => r()) ?? r());
  }

  routed(hub: string, device: string): boolean {
    return this.routes.get(hub)?.has(device) === true;
  }

  #send(c: Conn, m: RelayToClient): void {
    c.ws.send(JSON.stringify(m));
  }

  #fail(c: Conn, code: string, message: string, ref?: string): void {
    this.#send(c, { t: 'error', code, message, ...(ref === undefined ? {} : { ref }) });
  }

  #accept(ws: WebSocketConnection): void {
    const c: Conn = { ws, nonce: randomBytes(18).toString('base64url') };
    this.#send(c, { t: 'challenge', nonce: c.nonce });
    ws.on('close', () => {
      if (c.role === 'hub' && c.id !== undefined && this.hubs.get(c.id) === c) this.hubs.delete(c.id);
      if (c.role === 'device' && c.id !== undefined && this.devices.get(c.id) === c) this.devices.delete(c.id);
    });
    ws.on('message', (text: string) => {
      this.frames.push(text);
      let m: ClientToRelay;
      try {
        m = JSON.parse(text) as ClientToRelay;
      } catch {
        return this.#fail(c, 'bad_json', 'invalid JSON');
      }
      void this.#handle(c, m).catch((e: unknown) => this.#fail(c, 'internal', e instanceof Error ? e.message : String(e)));
    });
  }

  async #handle(c: Conn, m: ClientToRelay): Promise<void> {
    if (m.t === 'hello') {
      if (c.id !== undefined) return this.#fail(c, 'already', 'already authenticated');
      if ((await idOf(m.signPub)) !== m.id) return this.#fail(c, 'bad_hello', 'id does not match key');
      if (!(await verify(m.signPub, helloMessage(m.role, m.id, c.nonce), m.sig))) {
        this.#fail(c, 'bad_signature', 'signature check failed');
        c.ws.close(4003, 'bad signature');
        return;
      }
      c.role = m.role;
      c.id = m.id;
      c.signPub = m.signPub;
      const table = m.role === 'hub' ? this.hubs : this.devices;
      const prev = table.get(m.id);
      if (prev !== undefined && prev !== c) prev.ws.close(4009, 'replaced');
      table.set(m.id, c);
      const mail = this.mailbox.get(m.id) ?? [];
      this.mailbox.delete(m.id);
      this.#send(c, { t: 'ready', id: m.id, role: m.role, mailbox: mail.length });
      for (const it of mail) this.#send(c, { t: 'env', from: it.from, seq: it.seq, body: it.body });
      return;
    }
    if (c.id === undefined || c.role === undefined) return this.#fail(c, 'unauthenticated', 'send hello first');
    const me = c.id;
    switch (m.t) {
      case 'pair.open': {
        if (c.role !== 'hub') return this.#fail(c, 'forbidden', 'only hubs open pairing slots');
        const expiresAt = Date.now() + 10 * 60_000;
        this.slots.set(m.slot, { hub: me, expiresAt });
        this.#send(c, { t: 'pair.opened', slot: m.slot, expiresAt });
        return;
      }
      case 'pair.join': {
        if (c.role !== 'device') return this.#fail(c, 'forbidden', 'only devices join');
        const slot = this.slots.get(m.slot);
        if (slot === undefined || slot.expiresAt < Date.now()) return this.#fail(c, 'no_slot', 'pairing code expired or unknown', m.slot);
        if (!isSealed(m.body)) return this.#fail(c, 'bad_body', 'sealed body required');
        const hub = this.hubs.get(slot.hub);
        if (hub === undefined) return this.#fail(c, 'hub_offline', 'the computer is not connected right now', m.slot);
        this.#send(hub, { t: 'pair.request', slot: m.slot, from: me, signPub: c.signPub ?? '', body: m.body });
        return;
      }
      case 'route.add': {
        if (c.role !== 'hub') return this.#fail(c, 'forbidden', 'only hubs add routes');
        if (!isId(m.device) || (await idOf(m.signPub)) !== m.device) return this.#fail(c, 'bad_route', 'device id does not match key');
        let set = this.routes.get(me);
        if (set === undefined) this.routes.set(me, (set = new Set()));
        set.add(m.device);
        // 带 slot：只删用掉的槽；不带（旧版 hub）：删这台 hub 的全部槽（与 ao-desk relay 一致）
        if (typeof m.slot === 'string') this.slots.delete(m.slot);
        else for (const [k, v] of this.slots) if (v.hub === me) this.slots.delete(k);
        this.#send(c, { t: 'routed', device: m.device });
        return;
      }
      case 'route.remove': {
        if (c.role !== 'hub') return this.#fail(c, 'forbidden', 'only hubs remove routes');
        this.routes.get(me)?.delete(m.device);
        this.mailbox.delete(m.device);
        this.pushTokens.delete(m.device);
        const d = this.devices.get(m.device);
        if (d !== undefined) this.#send(d, { t: 'unrouted', device: m.device });
        this.#send(c, { t: 'unrouted', device: m.device });
        return;
      }
      case 'env': {
        if (!isId(m.to) || !Number.isInteger(m.seq) || m.seq < 1 || !isSealed(m.body)) return this.#fail(c, 'bad_env', 'malformed envelope');
        const ok = c.role === 'hub' ? this.routed(me, m.to) : this.routed(m.to, me);
        if (!ok) return this.#fail(c, 'no_route', 'not paired', m.to);
        const target = c.role === 'hub' ? this.devices.get(m.to) : this.hubs.get(m.to);
        if (target !== undefined) this.#send(target, { t: 'env', from: me, seq: m.seq, body: m.body });
        else {
          const box = this.mailbox.get(m.to) ?? [];
          box.push({ from: me, seq: m.seq, body: m.body });
          this.mailbox.set(m.to, box);
        }
        return;
      }
      case 'push.register': {
        if (c.role !== 'device') return this.#fail(c, 'forbidden', 'only devices register push tokens');
        this.pushTokens.set(me, m.token);
        return;
      }
      case 'wake': {
        if (c.role !== 'hub') return this.#fail(c, 'forbidden', 'only hubs wake devices');
        if (!this.routed(me, m.to)) return this.#fail(c, 'no_route', 'not paired', m.to);
        this.wakes.push({ hub: me, to: m.to, ...(m.badge === undefined ? {} : { badge: m.badge }), ...(m.preview === undefined ? {} : { preview: m.preview }) });
        return;
      }
      default:
        return this.#fail(c, 'unknown', 'unknown message type');
    }
  }
}
