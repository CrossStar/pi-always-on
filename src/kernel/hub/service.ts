// hub 角色：事件汇总、路由、会话投递、审批、委托、发件箱（design.md §11、§13、§14）。
// 只含内核逻辑；领域规则通过 HubPack 接入。

import { hostname } from 'node:os';
import { wantsWake, type AoEvent, EventTypes, type Severity } from '../domain/event.ts';
import { RpcError, RpcErrorCode, type Handler, type RpcPeer } from '../rpc/peer.ts';
import { resolveId } from '../common/ids.ts';
import { PeerLink, type PeerOpener } from './peers.ts';
import { HubStore, type Approval, type Duty } from './store.ts';
import type { AdmissionDecision, ApprovalRequest, Card, Channel, HubPack, PackContext, Presence } from './interfaces.ts';

export interface HubConfig {
  dbPath: string;
  /** exec peers：名字 → 打开连接的方式。 */
  execs: Record<string, PeerOpener>;
  defaultExec: string;
  packs?: HubPack[];
  channels?: Channel[];
  /** 后台 agent 是否启用（未启用时，离线会话的事件进入摘要）。 */
  agentEnabled?: boolean;
  /** 会话离线多久后，它负责的事件转给 agent（毫秒）。 */
  handoffGraceMs?: number;
  /** 闲置多久视为离开（毫秒）。 */
  idleAwayMs?: number;
  quietHours?: { start: string; end: string } | undefined;
  tickMs?: number;
  log?: (line: string) => void;
}

interface SessionState {
  peer: RpcPeer;
  user: string;
  presence: Presence;
  manualAway: boolean;
  lastInputAt: number;
  cwd: string | undefined;
}

const CLAIM_RECLAIM_MS = 120_000;

export class HubService {
  readonly store: HubStore;
  readonly config: HubConfig;
  readonly links = new Map<string, PeerLink>();
  readonly #sessions = new Map<string, SessionState>();
  readonly #offlineSince = new Map<string, number>();
  readonly #packs: HubPack[];
  readonly #channels: Channel[];
  #timer: NodeJS.Timeout | undefined;

  constructor(config: HubConfig) {
    this.config = config;
    this.store = new HubStore(config.dbPath);
    this.#packs = config.packs ?? [];
    this.#channels = config.channels ?? [];
    for (const [name, open] of Object.entries(config.execs)) {
      this.links.set(
        name,
        new PeerLink({
          name,
          open,
          cursor: () => this.store.cursor(name),
          onEvents: (events) => void this.ingest(name, events),
          onState: (state, error) => {
            this.store.setPeerState(name, state, error);
            this.#log(`[peer] ${name} ${state}${error === undefined ? '' : ` (${error})`}`);
          },
        }),
      );
    }
    for (const ch of this.#channels) {
      ch.onAction?.(async (value, user) => this.#onChannelAction(value, user));
      ch.onMessage?.(async (user, text) => this.#onChannelMessage(user, text));
    }
  }

  async start(): Promise<void> {
    for (const link of this.links.values()) void link.start();
    for (const ch of this.#channels) await ch.start?.();
    this.#timer ??= setInterval(() => void this.tick(), this.config.tickMs ?? 2_000);
  }

  async close(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    for (const link of this.links.values()) link.close();
    for (const ch of this.#channels) await ch.close?.();
    this.store.close();
  }

  #log(line: string): void {
    this.config.log?.(line);
  }

  // -------------------------------------------------------------------------
  // 事件导入与路由

  async ingest(peer: string, events: readonly AoEvent[]): Promise<void> {
    const imported = this.store.importEvents(peer, events);
    for (const e of imported) await this.#route(e);
  }

  /** hub 本地事件。 */
  emit(e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>): AoEvent | undefined {
    const event = this.store.appendLocalEvent(e);
    if (event !== undefined) void this.#route(event);
    return event;
  }

  presenceOf(owner: string): Presence | 'offline' {
    const s = this.#sessions.get(owner);
    return s === undefined ? 'offline' : s.presence;
  }

  async #route(event: AoEvent): Promise<void> {
    const presence = this.presenceOf(event.owner);
    const consumer = this.#consumerFor(event, presence);
    this.store.addDelivery(event.id, consumer);
    if (consumer.startsWith('session:')) this.#sessions.get(event.owner)?.peer.notify('events.available', { count: this.store.pendingCount(consumer) });
    if ((event.severity === 'error' || event.severity === 'approval') && presence !== 'present') {
      this.#notifyChannels(event);
    }
    for (const pack of this.#packs) {
      try {
        await pack.onEvent?.(event, this.#ctx());
      } catch (error) {
        this.#log(`[pack] ${pack.name} onEvent failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  #consumerFor(event: AoEvent, presence: Presence | 'offline'): string {
    if (presence !== 'offline') return `session:${event.owner}`;
    if (this.config.agentEnabled === true && event.subject.brief !== undefined && wantsWake(event)) return 'agent';
    return `digest:${event.owner}`;
  }

  #notifyChannels(event: AoEvent): void {
    const p = event.payload;
    const title = event.type === EventTypes.jobTerminal ? `${String(p['name'] ?? event.subject.job)} ${String(p['state'] ?? '')}` : event.type;
    const body = [p['failure'] === undefined ? undefined : `类别 ${String(p['failure'])}`, p['evidence'] === undefined ? undefined : `证据 ${String(p['evidence'])}`, p['summary'] === undefined ? undefined : String(p['summary'])]
      .filter((x) => x !== undefined)
      .join('\n');
    this.notify({ severity: event.severity, title, body, dedupeKey: `event:${event.id}`, owner: event.owner });
  }

  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string }): void {
    for (const ch of this.#channels) {
      this.store.enqueueOutgoing({ channel: ch.name, severity: m.severity, title: m.title, body: m.body, dedupeKey: m.dedupeKey, owner: m.owner });
    }
  }

  // -------------------------------------------------------------------------
  // 周期任务：会话离线交接、审批过期、发件箱

  async tick(now = Date.now()): Promise<void> {
    // 会话离线超过宽限期 → 事件转交（有 agent 则给 agent，否则留在摘要）
    for (const [owner, since] of this.#offlineSince) {
      if (now - since < (this.config.handoffGraceMs ?? 600_000)) continue;
      this.#offlineSince.delete(owner);
      const to = this.config.agentEnabled === true ? 'agent' : `digest:${owner}`;
      const moved = this.store.reassign(`session:${owner}`, to);
      if (moved > 0) this.#log(`[route] session ${owner} offline; ${moved} event(s) → ${to}`);
    }
    // 闲置自动离开（D24）
    for (const [, s] of this.#sessions) {
      if (!s.manualAway && s.presence === 'present' && this.config.idleAwayMs !== undefined && now - s.lastInputAt > this.config.idleAwayMs) {
        s.presence = 'away';
        s.peer.notify('session.presence', { presence: 'away', reason: 'idle' });
      }
    }
    for (const a of this.store.expireApprovals(now)) {
      this.emit({ type: EventTypes.approvalAnswer, severity: 'info', dedupeKey: `approval:${a.id}:expired`, subject: { approval: a.id }, payload: { title: a.title, status: 'expired' }, owner: a.owner, user: a.user });
    }
    await this.#dispatch(now);
  }

  #inQuietHours(now: number): boolean {
    const q = this.config.quietHours;
    if (q === undefined) return false;
    const d = new Date(now);
    const minutes = d.getHours() * 60 + d.getMinutes();
    const toMin = (t: string): number => {
      const [h = '0', m = '0'] = t.split(':');
      return Number(h) * 60 + Number(m);
    };
    const start = toMin(q.start);
    const end = toMin(q.end);
    return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  }

  async #dispatch(now: number): Promise<void> {
    const quiet = this.#inQuietHours(now);
    for (const ch of this.#channels) {
      for (const m of this.store.outbox('pending', ch.name)) {
        if (quiet && m.severity !== 'error' && m.severity !== 'approval') {
          this.store.markOutgoing(m.id, 'held');
          continue;
        }
        try {
          const card: Card = { severity: m.severity, title: m.title, body: m.body };
          const ref = await ch.send(card, m);
          this.store.markOutgoing(m.id, 'sent', ref);
        } catch (error) {
          this.#log(`[outbox] ${ch.name} send failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!quiet) {
        const held = this.store.outbox('held', ch.name);
        if (held.length > 0) {
          const card: Card = { severity: 'info', title: `免打扰期间的 ${held.length} 条消息`, body: held.map((m) => `· ${m.title}`).join('\n') };
          try {
            await ch.send(card, held[0]!);
            for (const m of held) this.store.markOutgoing(m.id, 'sent');
          } catch (error) {
            this.#log(`[outbox] ${ch.name} digest send failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 审批

  requestApproval(req: ApprovalRequest): Approval {
    const approval = this.store.createApproval({
      kind: req.kind,
      risk: req.risk,
      title: req.title,
      action: req.action,
      evidence: req.evidence,
      requestedBy: req.requestedBy,
      owner: req.owner,
      user: req.user,
      duty: req.duty,
      expiresAt: Date.now() + (req.ttlMs ?? 24 * 3_600_000),
    });
    const subject: AoEvent['subject'] = { approval: approval.id };
    if (req.duty !== undefined) subject.brief = req.duty;
    this.emit({
      type: EventTypes.approvalRequest,
      severity: 'approval',
      dedupeKey: `approval:${approval.id}:request`,
      subject,
      payload: { title: req.title, kind: req.kind, risk: req.risk, evidence: req.evidence, action: req.action },
      owner: req.owner,
      user: req.user,
    });
    return approval;
  }

  async answerApproval(id: string, decision: 'approved' | 'denied', via: string): Promise<Approval> {
    const a = this.store.approval(id);
    if (a === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown approval ${id}`);
    if (a.kind === 'research' && via !== 'pi') throw new RpcError(RpcErrorCode.denied, 'research decisions can only be answered in pi');
    if (!this.store.answerApproval(id, decision, via)) return this.store.approval(id)!;
    let result: unknown;
    if (decision === 'approved') {
      try {
        result = await this.executeAction(a.action);
      } catch (error) {
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      this.store.setApprovalResult(id, result);
    }
    const subject: AoEvent['subject'] = { approval: id };
    if (a.duty !== undefined) subject.brief = a.duty;
    this.emit({ type: EventTypes.approvalAnswer, severity: 'info', dedupeKey: `approval:${id}:answer`, subject, payload: { title: a.title, status: decision, via, result }, owner: a.owner, user: a.user });
    return this.store.approval(id)!;
  }

  async executeAction(action: Record<string, unknown>): Promise<unknown> {
    for (const pack of this.#packs) {
      const r = pack.executeAction?.(action, this.#ctx());
      if (r !== undefined) return r;
    }
    throw new Error(`no pack handles action ${String(action['type'])}`);
  }

  async #onChannelAction(value: Record<string, unknown>, _user: string): Promise<string | undefined> {
    const id = value['approval'];
    const decision = value['decision'];
    if (typeof id !== 'string' || (decision !== 'approved' && decision !== 'denied')) return undefined;
    const a = await this.answerApproval(id, decision, 'feishu');
    return a.status;
  }

  async #onChannelMessage(user: string, text: string): Promise<void> {
    const t = text.trim();
    if (t === '状态') {
      const pending = this.store.approvals('pending').length;
      this.notify({ severity: 'info', title: '状态', body: `待审批 ${pending} 项`, dedupeKey: `status:${Date.now()}`, owner: user });
      return;
    }
    this.emit({ type: EventTypes.userMessage, severity: 'info', dedupeKey: `msg:${Date.now()}:${Math.random()}`, subject: {}, payload: { text: t, via: 'channel' }, owner: user, user });
  }

  #ctx(): PackContext {
    return {
      store: this.store,
      call: (exec, method, params) => this.callExec(exec, method, params),
      requestApproval: (req) => this.requestApproval(req),
      emit: (e) => this.emit(e),
      notify: (m) => this.notify(m),
      presenceOf: (owner) => this.presenceOf(owner),
      log: (m) => this.#log(m),
    };
  }

  async callExec<T = unknown>(exec: string, method: string, params?: unknown): Promise<T> {
    const link = this.links.get(exec);
    if (link === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown exec ${exec}`);
    return link.call<T>(method, params);
  }

  #admit(method: string, params: Record<string, unknown>, owner: string): AdmissionDecision {
    for (const pack of this.#packs) {
      const d = pack.admit?.({ method, params, presence: this.presenceOf(owner), owner }, this.#ctx());
      if (d !== undefined) return d;
    }
    return { decision: 'allow' };
  }

  // -------------------------------------------------------------------------
  // 会话（客户端）

  #session(peer: RpcPeer): { id: string; state: SessionState } {
    const id = peer.state.get('session') as string | undefined;
    const state = id === undefined ? undefined : this.#sessions.get(id);
    if (id === undefined || state === undefined) throw new RpcError(RpcErrorCode.invalidRequest, 'call session.hello first');
    return { id, state };
  }

  digest(owner: string, sinceSeq: number): Record<string, unknown> {
    const events = this.store.eventsForOwner(owner, sinceSeq, 500);
    const approvals = this.store.approvals('pending').filter((a) => a.owner === owner);
    const terminal = events.filter((e) => e.type === EventTypes.jobTerminal);
    const counts: Record<string, number> = {};
    for (const e of terminal) counts[String(e.payload['state'])] = (counts[String(e.payload['state'])] ?? 0) + 1;
    return {
      since: sinceSeq,
      latest: this.store.latestSeq(),
      pendingApprovals: approvals.map((a) => ({ id: a.id, kind: a.kind, title: a.title, risk: a.risk })),
      terminalCounts: counts,
      failures: terminal
        .filter((e) => e.payload['state'] === 'failed' || e.payload['state'] === 'lost')
        .map((e) => ({ job: e.subject.job, name: e.payload['name'], failure: e.payload['failure'], evidence: e.payload['evidence'] })),
      alerts: events.filter((e) => e.type === EventTypes.jobAlert).map((e) => ({ job: e.subject.job, msg: e.payload['msg'] })),
    };
  }

  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    h.set('hub.info', () => ({
      host: hostname(),
      pid: process.pid,
      execs: [...this.links.keys()],
      defaultExec: this.config.defaultExec,
      agentEnabled: this.config.agentEnabled === true,
      channels: this.#channels.map((c) => c.name),
      fs: this.store.opened.fs,
    }));
    h.set('peers.list', () => this.store.peers().map((p) => ({ ...p, connected: this.links.get(p.name)?.connected ?? false })));

    // 会话
    h.set('session.hello', (p, { peer }) => {
      const { sessionId, user, presence, cwd } = p as { sessionId: string; user?: string; presence?: Presence; cwd?: string };
      const u = user ?? 'user';
      const prev = this.#sessions.get(sessionId);
      if (prev !== undefined && prev.peer !== peer) prev.peer.close();
      this.#sessions.set(sessionId, { peer, user: u, presence: presence ?? 'present', manualAway: presence === 'away', lastInputAt: Date.now(), cwd });
      this.#offlineSince.delete(sessionId);
      peer.state.set('session', sessionId);
      peer.once('close', () => {
        if (this.#sessions.get(sessionId)?.peer === peer) {
          this.#sessions.delete(sessionId);
          this.#offlineSince.set(sessionId, Date.now());
        }
      });
      // 收回：摘要中、以及交给 agent 但尚未处理的事件回到会话
      this.store.reassign(`digest:${sessionId}`, `session:${sessionId}`);
      const { lastDigestSeq } = this.store.touchSession(sessionId, u);
      const digest = this.digest(sessionId, lastDigestSeq);
      this.store.setDigestSeq(sessionId, this.store.latestSeq());
      return { digest, pending: this.store.pendingCount(`session:${sessionId}`) };
    });
    h.set('session.presence', (p, { peer }) => {
      const { state } = this.#session(peer);
      const { presence, input } = p as { presence?: Presence; input?: boolean };
      if (input === true) {
        state.lastInputAt = Date.now();
        if (!state.manualAway) state.presence = 'present';
      }
      if (presence !== undefined) {
        state.presence = presence;
        state.manualAway = presence === 'away';
      }
      return { presence: state.presence };
    });
    h.set('events.claim', (p, { peer }) => {
      const { id } = this.#session(peer);
      const { limit } = (p ?? {}) as { limit?: number };
      return this.store.claim(`session:${id}`, limit ?? 20, CLAIM_RECLAIM_MS);
    });
    h.set('events.ack', (p, { peer }) => {
      const { id } = this.#session(peer);
      return { acked: this.store.ack(`session:${id}`, (p as { ids: string[] }).ids) };
    });
    h.set('digest.get', (p, { peer }) => {
      const { id } = this.#session(peer);
      return this.digest(id, (p as { sinceSeq?: number } | undefined)?.sinceSeq ?? 0);
    });

    // 作业
    h.set('run.submit', async (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const params = p as Record<string, unknown> & { exec?: string };
      const exec = params.exec ?? this.config.defaultExec;
      const request = { ...params, owner: id, user: state.user };
      delete (request as { exec?: string }).exec;
      const decision = this.#admit('run.submit', { ...request, exec }, id);
      if (decision.decision === 'deny') throw new RpcError(RpcErrorCode.denied, decision.reason);
      if (decision.decision === 'ask') {
        const a = this.requestApproval({ ...decision.approval, owner: id, user: state.user, requestedBy: `session:${id}`, action: { type: 'submit', exec, request } });
        return { pendingApproval: a.id };
      }
      const job = await this.callExec<{ id: string }>(exec, 'exec.submit', request);
      this.store.indexJob(job.id, exec);
      return { job, exec };
    });
    h.set('run.attach', async (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const params = p as Record<string, unknown> & { exec?: string };
      const exec = params.exec ?? this.config.defaultExec;
      const job = await this.callExec<{ id: string }>(exec, 'exec.attach', { ...params, owner: id, user: state.user });
      this.store.indexJob(job.id, exec);
      return { job, exec };
    });
    h.set('jobs.list', async (p) => {
      const params = (p ?? {}) as { exec?: string; active?: boolean; limit?: number };
      const execs = params.exec === undefined ? [...this.links.keys()] : [params.exec];
      const out: { exec: string; jobs: unknown[]; error?: string }[] = [];
      for (const exec of execs) {
        try {
          out.push({ exec, jobs: await this.callExec<unknown[]>(exec, 'exec.jobs', { active: params.active, limit: params.limit }) });
        } catch (error) {
          out.push({ exec, jobs: [], error: error instanceof Error ? error.message : String(error) });
        }
      }
      return out;
    });
    const locate = async (rawId: string): Promise<{ exec: string; id: string }> => {
      const known = this.store.execForJob(rawId);
      if (known !== undefined) return { exec: known, id: rawId };
      // 短 ID：在各 exec 的作业列表里解析
      for (const exec of this.links.keys()) {
        try {
          const jobs = await this.callExec<{ id: string }[]>(exec, 'exec.jobs', { limit: 1_000 });
          const id = resolveId(rawId, jobs.map((j) => j.id));
          if (id !== undefined) {
            this.store.indexJob(id, exec);
            return { exec, id };
          }
        } catch {
          // 该 exec 不可达
        }
      }
      throw new RpcError(RpcErrorCode.invalidParams, `unknown job ${rawId}`);
    };
    h.set('jobs.get', async (p) => {
      const { exec, id } = await locate((p as { id: string }).id);
      return { exec, ...(await this.callExec<Record<string, unknown>>(exec, 'exec.job', { id })) };
    });
    h.set('logs.read', async (p) => {
      const params = p as { id: string; source?: string; offset?: number; maxBytes?: number };
      const { exec, id } = await locate(params.id);
      return this.callExec(exec, 'exec.logs', { ...params, id });
    });
    h.set('job.stop', async (p, { peer }) => {
      const { id: session, state } = this.#session(peer);
      const { exec, id } = await locate((p as { id: string }).id);
      const detail = await this.callExec<{ job: { spec: { launcher?: string }; kind: string; name: string; brief?: string } }>(exec, 'exec.job', { id });
      const local = detail.job.kind === 'watch' || detail.job.spec.launcher === 'local';
      if (local) return this.callExec(exec, 'exec.stop', { id, approved: false });
      const req: ApprovalRequest = {
        kind: 'ops',
        risk: 'irreversible',
        title: `停止 ${detail.job.name}（${exec}）`,
        action: { type: 'stop', exec, jobId: id },
        evidence: [`launcher ${detail.job.spec.launcher ?? ''}`],
        requestedBy: `session:${session}`,
        owner: session,
        user: state.user,
      };
      if (detail.job.brief !== undefined) req.duty = detail.job.brief;
      return { pendingApproval: this.requestApproval(req).id };
    });
    h.set('job.forget', async (p) => {
      const { exec, id } = await locate((p as { id: string }).id);
      return this.callExec(exec, 'exec.forget', { id });
    });

    // 审批
    h.set('approvals.list', (p) => this.store.approvals((p as { status?: Approval['status'] } | undefined)?.status));
    h.set('approvals.answer', async (p, { peer }) => {
      this.#session(peer);
      const { id, decision } = p as { id: string; decision: 'approved' | 'denied' };
      const resolved = resolveId(id, this.store.approvals().map((a) => a.id)) ?? id;
      return this.answerApproval(resolved, decision, 'pi');
    });

    // 委托
    h.set('duties.create', (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const { pack, title, fields } = p as { pack?: string; title: string; fields?: Record<string, unknown> };
      const packName = pack ?? 'research';
      const errors = this.#packs.find((x) => x.name === packName)?.validateDuty?.({ fields: fields ?? {} }) ?? [];
      if (errors.length > 0) throw new RpcError(RpcErrorCode.invalidParams, errors.join('; '));
      return this.store.createDuty({ pack: packName, title, owner: id, user: state.user, fields: fields ?? {} });
    });
    h.set('duties.list', (p) => this.store.duties((p as { status?: Duty['status'] } | undefined)?.status));
    h.set('duties.get', (p) => {
      const raw = (p as { id: string }).id;
      const id = resolveId(raw, this.store.duties().map((d) => d.id)) ?? raw;
      const d = this.store.duty(id);
      if (d === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown duty ${raw}`);
      return d;
    });
    h.set('duties.update', (p, { peer }) => {
      const { id: session } = this.#session(peer);
      const { id, title, fields, status, note } = p as { id: string; title?: string; fields?: Record<string, unknown>; status?: Duty['status']; note?: string };
      const patch: Parameters<HubStore['updateDuty']>[1] = {};
      if (title !== undefined) patch.title = title;
      if (fields !== undefined) patch.fields = fields;
      if (status !== undefined) patch.status = status;
      if (note !== undefined) patch.note = { by: `session:${session}`, text: note };
      return this.store.updateDuty(id, patch);
    });
    return h;
  }
}
