// AgentHubApi 的 RPC 实现（design.md §12.4、§16.4）：宿主与 hub 不在同一进程时使用。
// 两种连接模式协议相同，只是谁发起连接不同：
//   B（agent 连 hub）：给出 open()，本端拨号（ssh bridge --role hub 或本机 socket），断线指数退避重连；
//   A（hub 连 agent）：不给 open()，hub 拨到本机 agent socket 后调用 host.bind，本端把这条连接当作到 hub 的连接。
// 每次（重新）连上都会触发 onConnected，runner 据此 hello + attach（带上已有令牌）。所有 agent.* 调用都带令牌。

import { EventEmitter } from 'node:events';
import type { Severity } from '../kernel/domain/event.ts';
import { AGENT_PROTOCOL, type AttachResult } from '../kernel/hub/agent-duty.ts';
import { RpcError, RpcErrorCode, type Handler, type RpcPeer } from '../kernel/rpc/peer.ts';
import type { AgentClaim, Artifact, ApprovalAnswer, DutyHubApi, HelloResult, HostHandler, WorkspaceInfo, WorkspaceMessage, WsAction, WsActResult, WsCite, WsFsParams, WsShareParams, WsShellParams, WsStreamParams, WsThinking, WsWebParams } from './api.ts';

export interface RpcHubApiOptions {
  /** 本宿主在系统中的名字。 */
  host: string;
  /** 模式 B：拨号到 hub；handlers 要装到新建的 RpcPeer 上（hub → 宿主的请求）。省略即模式 A。 */
  open?: (handlers: Map<string, Handler>) => Promise<RpcPeer>;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  callTimeoutMs?: number;
  log?: (line: string) => void;
}

export class RpcHubApi implements DutyHubApi {
  readonly host: string;
  /** 本端处理的 hub → 宿主请求；模式 A 时也作为本机 agent socket 的处理表。 */
  readonly handlers = new Map<string, Handler>();
  readonly #o: RpcHubApiOptions;
  readonly #events = new EventEmitter();
  #peer: RpcPeer | undefined;
  #token: number | undefined;
  #closed = false;
  #started = false;
  #backoff: number;
  #timer: NodeJS.Timeout | undefined;
  #connecting: Promise<void> | undefined;
  lastError: string | undefined;

  constructor(options: RpcHubApiOptions) {
    this.#o = options;
    this.host = options.host;
    this.#backoff = options.minBackoffMs ?? 1_000;
    this.#events.setMaxListeners(100);
    this.handlers.set('host.bind', (_p, ctx) => {
      this.accept(ctx.peer);
      return { ok: true, host: this.host, protocol: AGENT_PROTOCOL };
    });
  }

  get token(): number | undefined {
    return this.#token;
  }

  get connected(): boolean {
    return this.#peer !== undefined && !this.#peer.isClosed;
  }

  /** 模式 B：开始拨号（之后断线自动重连）。 */
  start(): void {
    if (this.#started || this.#o.open === undefined) return;
    this.#started = true;
    this.#dial();
  }

  #dial(): void {
    if (this.#closed || this.#connecting !== undefined || this.#o.open === undefined) return;
    const open = this.#o.open;
    this.#connecting = (async () => {
      try {
        const peer = await open(this.handlers);
        if (this.#closed) {
          peer.close();
          return;
        }
        this.#backoff = this.#o.minBackoffMs ?? 1_000;
        this.lastError = undefined;
        this.accept(peer);
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error);
        this.#o.log?.(`[agent] connect to hub failed: ${this.lastError}`);
        this.#schedule();
      }
    })().finally(() => {
      this.#connecting = undefined;
    });
  }

  #schedule(): void {
    if (this.#closed || this.#o.open === undefined || this.#timer !== undefined) return;
    const delay = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, this.#o.maxBackoffMs ?? 30_000);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#dial();
    }, delay);
    this.#timer.unref?.();
  }

  /** 采用一条到 hub 的连接（模式 B 拨号所得，或模式 A 中 hub 调用 host.bind 的那条）。 */
  accept(peer: RpcPeer): void {
    if (this.#closed) {
      peer.close();
      return;
    }
    if (this.#peer === peer) return;
    const old = this.#peer;
    this.#peer = peer;
    if (old !== undefined && !old.isClosed) old.close();
    peer.onNotification('agent.available', () => this.#events.emit('available'));
    peer.onNotification('agent.approvalAnswered', (p) => this.#events.emit('answered', p as ApprovalAnswer));
    peer.onNotification('agent.revoked', (p) => {
      this.#token = undefined;
      this.#events.emit('revoked', p as { token: number; host: string });
    });
    peer.once('close', () => {
      if (this.#peer !== peer) return;
      this.#peer = undefined;
      this.#o.log?.('[agent] hub connection closed');
      this.#events.emit('disconnected');
      this.#schedule();
    });
    setImmediate(() => {
      if (this.#peer === peer) this.#events.emit('connected');
    });
  }

  async #call<T>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const peer = this.#peer;
    if (peer === undefined || peer.isClosed) throw new RpcError(RpcErrorCode.closed, `hub not connected${this.lastError === undefined ? '' : `: ${this.lastError}`}`);
    return peer.call<T>(method, params, { timeoutMs: timeoutMs ?? this.#o.callTimeoutMs ?? 60_000 });
  }

  #guarded<T>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (this.#token === undefined) return Promise.reject(new RpcError(RpcErrorCode.conflict, 'not attached to the hub (no duty token)'));
    return this.#call<T>(method, { ...params, token: this.#token }, timeoutMs);
  }

  // DutyHubApi ------------------------------------------------------------------

  hello(info: { version: string; durableVersion?: string }): Promise<HelloResult> {
    return this.#call<HelloResult>('agent.hello', { host: this.host, protocol: AGENT_PROTOCOL, ...info });
  }

  async attach(token: number | undefined): Promise<AttachResult> {
    const r = await this.#call<AttachResult>('agent.attach', token === undefined ? {} : { token });
    this.#token = r.token;
    return r;
  }

  readSnapshot(id: string, offset: number, maxBytes: number): Promise<{ data: string; eof: boolean }> {
    return this.#call('agent.snapshotRead', { id, offset, maxBytes }, 120_000);
  }

  serve(method: string, handler: HostHandler): void {
    this.handlers.set(method, (p) => handler(p));
  }

  onConnected(cb: () => void): void {
    this.#events.on('connected', cb);
    if (this.connected) setImmediate(cb);
  }

  onRevoked(cb: (info: { token: number; host: string }) => void): void {
    this.#events.on('revoked', cb);
  }

  onAvailable(cb: () => void): void {
    this.#events.on('available', cb);
  }

  onApprovalAnswered(cb: (answer: ApprovalAnswer) => void): void {
    this.#events.on('answered', cb);
  }

  // AgentHubApi -----------------------------------------------------------------

  claim(limit: number): Promise<AgentClaim> {
    return this.#guarded<AgentClaim>('agent.claim', { limit });
  }
  async ack(eventIds: string[]): Promise<void> {
    await this.#guarded('agent.ack', { ids: eventIds });
  }
  jobsList(params: { owner?: string; active?: boolean; limit?: number }): Promise<{ exec: string; jobs: Record<string, unknown>[] }[]> {
    return this.#guarded('agent.jobsList', params);
  }
  jobGet(id: string): Promise<Record<string, unknown>> {
    return this.#guarded('agent.jobGet', { id });
  }
  logsRead(params: { id: string; source?: string; maxBytes?: number }): Promise<{ source: string; text: string; size: number }> {
    return this.#guarded('agent.logsRead', params);
  }
  fileRead(params: { exec: string; project: string; path: string; maxBytes?: number }): Promise<{ text: string; size: number; truncated: boolean }> {
    return this.#guarded('agent.fileRead', params);
  }
  ledgerAppend(params: { exec: string; project: string; file?: string; text: string; model: string }): Promise<{ path: string }> {
    return this.#guarded('agent.ledgerAppend', params);
  }
  requestApproval(params: { owner: string; title: string; action: Record<string, unknown>; evidence: string[]; duty?: string }): Promise<{ id: string }> {
    return this.#guarded('agent.requestApproval', params);
  }
  async notify(params: { owner: string; severity: Severity; title: string; body: string }): Promise<void> {
    await this.#guarded('agent.notify', params);
  }
  async task(id: string): Promise<{ id: string; title: string; project?: string } | undefined> {
    return (await this.#guarded<{ id: string; title: string; project?: string } | null>('agent.task', { id })) ?? undefined;
  }
  async duty(id: string): Promise<{ id: string; title: string; fields: Record<string, unknown>; notes: { at: number; by: string; text: string }[] } | undefined> {
    return (await this.#guarded<{ id: string; title: string; fields: Record<string, unknown>; notes: { at: number; by: string; text: string }[] } | null>('agent.duty', { id })) ?? undefined;
  }
  async dutyNote(id: string, text: string): Promise<void> {
    await this.#guarded('agent.dutyNote', { id, text });
  }
  wsInfo(task: string): Promise<WorkspaceInfo> {
    return this.#guarded('agent.wsInfo', { task });
  }
  wsMessages(params: { task: string; after?: number; limit?: number }): Promise<WorkspaceMessage[]> {
    return this.#guarded('agent.wsMessages', params);
  }
  async wsSay(params: { task: string; text: string; role?: 'agent' | 'system'; card?: Record<string, unknown>; thinking?: WsThinking }): Promise<void> {
    await this.#guarded('agent.wsSay', params as unknown as Record<string, unknown>);
  }
  async wsStream(params: WsStreamParams): Promise<void> {
    await this.#guarded('agent.wsStream', params as unknown as Record<string, unknown>);
  }
  wsFiles(params: { task: string; op: 'list' | 'read'; path?: string; maxChars?: number }): Promise<Record<string, unknown>> {
    return this.#guarded('agent.wsFiles', params);
  }
  wsAct(params: { task: string; action: WsAction; cite?: WsCite }): Promise<WsActResult> {
    // 批次准备、提交作业可能要一会儿
    // 插件工具（D44）可能跑十几分钟（首次运行还要装依赖）
    return this.#guarded('agent.wsAct', params as unknown as Record<string, unknown>, 3_900_000);
  }
  wsBatch(params: { task: string; batch: string; maxChars?: number }): Promise<Record<string, unknown>> {
    return this.#guarded('agent.wsBatch', params);
  }
  wsArtifacts(params: { task: string; id?: string; version?: number }): Promise<{ artifacts: Artifact[] } | { artifact: Artifact }> {
    return this.#guarded('agent.wsArtifacts', params);
  }
  wsSkill(params: { task: string; plugin: string; file: string }): Promise<{ plugin: string; file: string; title: string; text: string; truncated: boolean }> {
    return this.#guarded('agent.wsSkill', params);
  }
  wsFs(params: WsFsParams): Promise<Record<string, unknown>> {
    return this.#guarded('agent.wsFs', params, 180_000);
  }
  wsShell(params: WsShellParams): Promise<Record<string, unknown>> {
    return this.#guarded('agent.wsShell', params as unknown as Record<string, unknown>, 120_000);
  }
  wsWeb(params: WsWebParams): Promise<Record<string, unknown>> {
    return this.#guarded('agent.wsWeb', params as unknown as Record<string, unknown>, 90_000);
  }
  /** 群成员的 share_file：hub 要有 agent.wsShare（SDK 加上 schema 之后才注册；见 design/patches/always-on-member-controls.patch）。 */
  wsShare(params: WsShareParams): Promise<Record<string, unknown>> {
    return this.#guarded('agent.wsShare', params as unknown as Record<string, unknown>, 120_000);
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#peer?.close();
    this.#peer = undefined;
  }
}

