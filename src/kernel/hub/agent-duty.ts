// 后台 agent 的值班令牌、宿主在线状态、离线提醒与迁移（design.md §12.4、§16.4、D21、D22）。
// 内核模块：不依赖 agent-host；宿主连接被抽象为 AgentConn（RPC 或同进程）。
// 表 agent_duty 只有一行：当前宿主、单调递增的令牌编号、状态。只有持有最新令牌、且连接仍在的宿主能调用 agent.*。

import type { DatabaseSync } from 'node:sqlite';
import type { EventEmitter } from 'node:events';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { RpcError, RpcErrorCode, type RpcPeer } from '../rpc/peer.ts';
import type { Severity } from '../domain/event.ts';
import type { AgentPort, AskUsage } from './interfaces.ts';
import type { Approval } from './store.ts';

/** agent 宿主与 hub 之间的协议版本；不一致的宿主被拒绝（§16.4）。 */
export const AGENT_PROTOCOL = 1;
/** 宿主离线多久后提醒并改走摘要（默认 15 分钟，§16.4）。 */
export const DEFAULT_OFFLINE_REMINDER_MS = 15 * 60_000;
const SNAPSHOT_CHUNK = 1024 * 1024;
const KEEP_SNAPSHOTS = 3;

/** hub 看到的一个宿主连接。 */
export interface AgentConn {
  readonly host: string;
  readonly kind: 'rpc' | 'in-process';
  /** hub → 宿主的请求（host.status、host.ask、host.doctor、host.checkpoint、host.snapshot…）。 */
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: unknown): void;
  readonly isClosed: boolean;
  onClose(cb: () => void): void;
}

export function rpcAgentConn(peer: RpcPeer, host: string): AgentConn {
  return {
    host,
    kind: 'rpc',
    call: <T>(method: string, params?: unknown, timeoutMs = 60_000) => peer.call<T>(method, params, { timeoutMs }),
    notify: (method, params) => peer.notify(method, params),
    get isClosed() {
      return peer.isClosed;
    },
    onClose: (cb) => {
      if (peer.isClosed) cb();
      else peer.once('close', cb);
    },
  };
}

export type DutyState = 'active' | 'granted' | 'moving';

export interface DutyRow {
  host: string | undefined;
  token: number;
  state: DutyState;
  /** 迁移时目标宿主要恢复的快照 ID。 */
  snapshot: string | undefined;
  /** 迁移选择了 --fresh（目标开新对话）。 */
  fresh: boolean;
  updatedAt: number;
}

export interface AttachResult {
  token: number;
  host: string;
  /** hub 下发的宿主配置（模型、预算、限额）。 */
  config?: Record<string, unknown>;
  /** 新令牌且需要恢复快照时给出。 */
  snapshot?: { id: string; sha256: string; size: number };
  fresh?: boolean;
}

export interface DoctorCheckLike {
  name: string;
  ok: boolean;
  detail: string;
  skipped?: boolean;
}

export interface DoctorReportLike {
  ok: boolean;
  host: string;
  time: number;
  checks: DoctorCheckLike[];
}

export interface MoveResult {
  ok: boolean;
  /** 失败的步骤。 */
  stage?: 'precheck' | 'doctor' | 'checkpoint' | 'snapshot' | 'transfer' | 'verify' | 'takeover';
  error?: string;
  from: string | undefined;
  to: string;
  token: number;
  fresh: boolean;
  snapshot?: { id: string; sha256: string; size: number };
  doctor?: DoctorReportLike;
  rolledBack?: boolean;
  /** 令牌递增之后目标是否已接任。 */
  takenOver?: boolean;
}

export interface AgentDutyOptions {
  db: DatabaseSync;
  signals: EventEmitter;
  notify: (m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string }) => void;
  /** 交给 agent、尚未确认的事件数。 */
  pendingCount: () => number;
  /** 近期已答复的审批（宿主重连后补发答复）。 */
  approvals: () => Approval[];
  /** 是否启用了后台 agent。 */
  enabled: () => boolean;
  offlineReminderMs?: number;
  /** 迁移快照目录（`<home>/agent-snapshots`）。 */
  snapshotDir?: string;
  /** 接任时下发给宿主的配置。 */
  hostConfig?: () => Record<string, unknown> | undefined;
  now?: () => number;
  log?: (line: string) => void;
}

/** hub 侧的值班管理。 */
export class AgentDuty {
  readonly #o: AgentDutyOptions;
  readonly #db: DatabaseSync;
  readonly #candidates = new Map<string, AgentConn>();
  #attached: AgentConn | undefined;
  #offlineSince: number;
  #reminded = false;
  /** 离线提醒已发出：之后交给 agent 的事件改进摘要，直到宿主回来。 */
  digestMode = false;
  #moving = false;
  #lastMove: MoveResult | undefined;
  #hostStatus: Record<string, unknown> | undefined;
  #hostStatusAt = 0;
  readonly #onAvailable = (): void => this.#attachedLive()?.notify('agent.available');
  readonly #onAnswered = (a: unknown): void => this.#attachedLive()?.notify('agent.approvalAnswered', a);

  constructor(options: AgentDutyOptions) {
    this.#o = options;
    this.#db = options.db;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS agent_duty(id INTEGER PRIMARY KEY CHECK (id = 1), host TEXT, token INTEGER NOT NULL,
      state TEXT NOT NULL, snapshot TEXT, fresh INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`);
    this.#db.prepare("INSERT OR IGNORE INTO agent_duty(id, host, token, state, updated_at) VALUES (1, NULL, 0, 'active', ?)").run(this.#now());
    // 迁移中途 hub 重启：令牌未递增，回到原宿主
    if (this.row().state === 'moving') this.#save({ state: 'active' });
    this.#offlineSince = this.#now();
    options.signals.on('agent.available', this.#onAvailable);
    options.signals.on('approval.answered', this.#onAnswered);
  }

  close(): void {
    this.#o.signals.off('agent.available', this.#onAvailable);
    this.#o.signals.off('approval.answered', this.#onAnswered);
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  #log(line: string): void {
    this.#o.log?.(line);
  }

  row(): DutyRow {
    const r = this.#db.prepare('SELECT * FROM agent_duty WHERE id = 1').get() as Record<string, string | number | null>;
    return {
      host: r['host'] === null || r['host'] === undefined ? undefined : String(r['host']),
      token: Number(r['token']),
      state: String(r['state']) as DutyState,
      snapshot: r['snapshot'] === null || r['snapshot'] === undefined ? undefined : String(r['snapshot']),
      fresh: Number(r['fresh']) === 1,
      updatedAt: Number(r['updated_at']),
    };
  }

  #save(patch: Partial<Omit<DutyRow, 'updatedAt'>>): DutyRow {
    const cur = this.row();
    const next = { ...cur, ...patch };
    this.#db
      .prepare('UPDATE agent_duty SET host = ?, token = ?, state = ?, snapshot = ?, fresh = ?, updated_at = ? WHERE id = 1')
      .run(next.host ?? null, next.token, next.state, next.snapshot ?? null, next.fresh ? 1 : 0, this.#now());
    return this.row();
  }

  /** 宿主配置变了（例如 agent.model.set，D46）：把新配置交给在线的宿主，宿主用它重启。 */
  async reconfigure(): Promise<{ applied: boolean; error?: string }> {
    const conn = this.#attachedLive();
    const cfg = this.#o.hostConfig?.();
    if (conn === undefined || cfg === undefined) return { applied: false };
    try {
      await conn.call('host.reconfigure', { config: cfg }, 120_000);
      return { applied: true };
    } catch (error) {
      return { applied: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  #attachedLive(): AgentConn | undefined {
    const c = this.#attached;
    return c !== undefined && !c.isClosed ? c : undefined;
  }

  /** 当前宿主在线：连接仍在且已用最新令牌接任。 */
  get online(): boolean {
    return this.#attachedLive() !== undefined && this.row().state === 'active';
  }

  info(): Record<string, unknown> {
    const r = this.row();
    return {
      host: r.host ?? null,
      token: r.token,
      state: r.state,
      online: this.online,
      offlineSince: this.online ? null : this.#offlineSince,
      digestMode: this.digestMode,
      candidates: [...this.#candidates].filter(([, c]) => !c.isClosed).map(([h]) => h),
      moving: this.#moving,
      lastMove: this.#lastMove ?? null,
    };
  }

  // -------------------------------------------------------------------------
  // 宿主登记与接任

  /** 宿主连上后先登记（成为可迁移的目标）；返回当前值班情况与 hub 时间。 */
  hello(conn: AgentConn): { protocol: number; time: number; duty: Record<string, unknown> } {
    this.#register(conn);
    return { protocol: AGENT_PROTOCOL, time: this.#now(), duty: this.info() };
  }

  #register(conn: AgentConn): void {
    const prev = this.#candidates.get(conn.host);
    if (prev === conn) return;
    this.#candidates.set(conn.host, conn);
    if (prev !== undefined) this.#log(`[agent] host ${conn.host} reconnected`);
    conn.onClose(() => {
      if (this.#candidates.get(conn.host) === conn) this.#candidates.delete(conn.host);
    });
  }

  /**
   * 用令牌换取值班（§12.4）：
   * - 持有当前令牌的同一宿主重连：沿用令牌；
   * - 迁移后被指定（granted）的宿主：接任；
   * - 令牌过期：拒绝；
   * - 没有宿主在线（或从未有过宿主）：发新令牌（编号加 1）。
   */
  attach(conn: AgentConn, token: number | undefined): AttachResult {
    this.#register(conn);
    const r = this.row();
    if (r.state === 'moving') throw new RpcError(RpcErrorCode.conflict, `agent duty is moving away from ${r.host ?? '(none)'}; try again later`);
    // 迁移指定的目标接任；交接（快照 / --fresh）信息保留到目标第一次用新令牌调用 agent.*，中途失败可重来
    const handover = r.state === 'granted' || (r.host === conn.host && token !== r.token && (r.snapshot !== undefined || r.fresh));
    if (handover) {
      if (r.host !== conn.host) throw new RpcError(RpcErrorCode.conflict, `agent duty is granted to ${r.host ?? '(none)'}`);
      const out: AttachResult = { token: r.token, host: conn.host };
      if (token !== r.token) {
        if (r.snapshot !== undefined) {
          const meta = this.#snapshotMeta(r.snapshot);
          if (meta !== undefined) out.snapshot = meta;
        }
        if (r.fresh) out.fresh = true;
      }
      this.#save({ state: 'active' });
      return this.#activate(conn, out, 'took over');
    }
    if (token !== undefined && token === r.token && r.host === conn.host) {
      return this.#activate(conn, { token: r.token, host: conn.host }, 're-attached');
    }
    if (token !== undefined && token < r.token) {
      throw new RpcError(RpcErrorCode.conflict, `stale agent duty token ${token} (current ${r.token} held by ${r.host ?? '(none)'})`, { stale: true, current: r.token });
    }
    const live = this.#attachedLive();
    if (live !== undefined && live !== conn && r.host !== undefined) {
      throw new RpcError(RpcErrorCode.conflict, `agent duty is held by ${r.host} (online, token ${r.token})`);
    }
    // 没有宿主在线：发新令牌
    const next = Math.max(r.token, token ?? 0) + 1;
    const previous = r.host;
    this.#save({ host: conn.host, token: next, state: 'active', snapshot: undefined, fresh: false });
    if (previous !== undefined && previous !== conn.host) {
      this.#o.notify({
        severity: 'warn',
        title: '后台 agent 宿主已切换',
        body: `原宿主 ${previous} 不在线，${conn.host} 以令牌 #${next} 接任（未迁移对话数据）。`,
        dedupeKey: `agent-duty:${next}`,
        owner: 'system',
      });
    }
    return this.#activate(conn, { token: next, host: conn.host }, `granted token #${next}`);
  }

  #activate(conn: AgentConn, out: AttachResult, what: string): AttachResult {
    const prev = this.#attached;
    this.#attached = conn;
    if (prev !== undefined && prev !== conn && !prev.isClosed && prev.host !== conn.host) prev.notify('agent.revoked', { token: out.token, host: conn.host });
    conn.onClose(() => {
      if (this.#attached === conn) {
        this.#attached = undefined;
        this.#offlineSince = this.#now();
        this.#log(`[agent] host ${conn.host} offline`);
      }
    });
    const cfg = this.#o.hostConfig?.();
    if (cfg !== undefined) out.config = cfg;
    const wasReminded = this.#reminded;
    this.#reminded = false;
    this.digestMode = false;
    this.#hostStatus = undefined;
    this.#log(`[agent] host ${conn.host} ${what} (token #${out.token})${wasReminded ? '; back online, agent routing resumed' : ''}`);
    // 接任后：补发离线期间的审批答复、提醒宿主拉取积压事件
    setImmediate(() => {
      if (this.#attached !== conn || conn.isClosed) return;
      const since = this.#now() - 24 * 3_600_000;
      for (const a of this.#o.approvals()) {
        if (a.requestedBy !== 'agent' || a.status === 'pending' || (a.answeredAt ?? a.expiresAt) < since) continue;
        conn.notify('agent.approvalAnswered', { id: a.id, status: a.status, result: a.result });
      }
      conn.notify('agent.available');
    });
    return out;
  }

  /** 每个 agent.* 调用前检查：令牌最新、宿主一致、状态为 active。 */
  check(conn: AgentConn, token: number | undefined): void {
    const r = this.row();
    if (token === undefined) throw new RpcError(RpcErrorCode.conflict, 'agent duty token missing; call agent.attach first');
    if (token !== r.token || r.host !== conn.host) {
      throw new RpcError(RpcErrorCode.conflict, `stale agent duty token ${token} (current ${r.token} held by ${r.host ?? '(none)'})`, { stale: true, current: r.token });
    }
    if (r.state !== 'active') throw new RpcError(RpcErrorCode.conflict, `agent duty is ${r.state}`);
    if (this.#attached !== conn) throw new RpcError(RpcErrorCode.conflict, 'this connection has not attached; call agent.attach');
    // 目标已用新令牌开始工作：交接完成
    if (r.snapshot !== undefined || r.fresh) this.#save({ snapshot: undefined, fresh: false });
  }

  // -------------------------------------------------------------------------
  // 离线提醒（§16.4）

  tick(now: number): void {
    if (!this.#o.enabled() || this.online || this.#reminded || this.#moving) return;
    if (now - this.#offlineSince < (this.#o.offlineReminderMs ?? DEFAULT_OFFLINE_REMINDER_MS)) return;
    if (this.#o.pendingCount() === 0) return;
    this.#reminded = true;
    this.digestMode = true;
    const r = this.row();
    const minutes = Math.round((now - this.#offlineSince) / 60_000);
    this.#o.notify({
      severity: 'warn',
      title: '后台 agent 离线',
      body: `宿主 ${r.host ?? '(未接任)'} 已离线约 ${minutes} 分钟，${this.#o.pendingCount()} 个事件等待处理；之后需要诊断的事件改进摘要，宿主恢复后按游标补拉。`,
      dedupeKey: `agent-offline:${this.#offlineSince}`,
      owner: 'system',
    });
    this.#log(`[agent] host ${r.host ?? '(none)'} offline for ${minutes}m with pending events; reminder sent, routing to digests`);
  }

  // -------------------------------------------------------------------------
  // 宿主视图（hub.agent）

  port(): AgentPort & { refresh(): Promise<void> } {
    return {
      workspace: true,
      status: () => ({ ...(this.#hostStatus ?? {}), duty: this.info() }),
      refresh: async () => {
        const c = this.#attachedLive();
        if (c === undefined) {
          this.#hostStatus = undefined;
          return;
        }
        if (this.#now() - this.#hostStatusAt < 1_000 && this.#hostStatus !== undefined) return;
        try {
          this.#hostStatus = await c.call<Record<string, unknown>>('host.status', {}, 10_000);
          this.#hostStatusAt = this.#now();
        } catch (error) {
          this.#hostStatus = { statusError: error instanceof Error ? error.message : String(error) };
        }
      },
      ask: async (owner, question, opts) => {
        const c = this.#attachedLive();
        if (c === undefined) throw new Error(`background agent host ${this.row().host ?? '(none)'} is offline`);
        const r = await c.call<{ answer: string; usage?: AskUsage }>('host.ask', { owner, question, ...(opts?.guest === undefined ? {} : { guest: opts.guest }), ...(opts?.member === undefined ? {} : { member: opts.member }) }, 600_000);
        if (r.usage !== undefined && typeof r.usage === 'object') opts?.onUsage?.(r.usage);
        return r.answer;
      },
      complete: async (req) => {
        const c = this.#attachedLive();
        if (c === undefined) throw new Error(`background agent host ${this.row().host ?? '(none)'} is offline`);
        return (await c.call<{ text: string }>('host.complete', req, 300_000)).text;
      },
    };
  }

  // -------------------------------------------------------------------------
  // 迁移（§12.4、§16.4）

  #snapshotDir(): string {
    const dir = this.#o.snapshotDir;
    if (dir === undefined) throw new Error('agent snapshots are not configured on this hub');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  #snapshotMeta(id: string): { id: string; sha256: string; size: number } | undefined {
    if (this.#o.snapshotDir === undefined || !/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const file = join(this.#o.snapshotDir, `${id}.sqlite`);
    if (!existsSync(file)) return undefined;
    return { id, sha256: sha256File(file), size: statSync(file).size };
  }

  /** 目标宿主下载快照（只有被指定的宿主可读）。 */
  readSnapshot(conn: AgentConn, id: string, offset: number, maxBytes: number): { data: string; eof: boolean } {
    const r = this.row();
    const allowed = r.state !== 'moving' && r.host === conn.host && r.snapshot === id;
    if (!allowed || !/^[A-Za-z0-9_-]+$/.test(id)) throw new RpcError(RpcErrorCode.denied, `snapshot ${id} is not available to ${conn.host}`);
    const file = join(this.#snapshotDir(), `${id}.sqlite`);
    if (!existsSync(file)) throw new RpcError(RpcErrorCode.invalidParams, `snapshot ${id} not found`);
    return readChunk(file, offset, Math.min(Math.max(1, maxBytes), SNAPSHOT_CHUNK * 4));
  }

  /**
   * `/ao agent move <to> [--fresh]`：
   * 1. 对目标运行 doctor；2. 旧宿主 checkpoint 后停下；3. 导出一致性快照并传到 hub、校验 sha256；
   * 4. 令牌加 1、指定目标；5. 目标接任并恢复快照。第 1–3 步失败时回滚，旧宿主继续值班。
   */
  async move(to: string, opts: { fresh?: boolean; probe?: boolean; models?: string[] } = {}): Promise<MoveResult> {
    const fresh = opts.fresh === true;
    const start = this.row();
    const base = { from: start.host, to, token: start.token, fresh };
    if (this.#moving) return { ...base, ok: false, stage: 'precheck', error: 'another move is in progress' };
    this.#moving = true;
    try {
      const result = await this.#move(to, fresh, opts);
      this.#lastMove = result;
      this.#log(`[agent] move ${result.from ?? '(none)'} → ${to}: ${result.ok ? `ok (token #${result.token})` : `FAILED at ${result.stage}: ${result.error}`}`);
      return result;
    } finally {
      this.#moving = false;
    }
  }

  async #move(to: string, fresh: boolean, opts: { probe?: boolean; models?: string[] }): Promise<MoveResult> {
    const r = this.row();
    const out: MoveResult = { ok: false, from: r.host, to, token: r.token, fresh };
    const fail = (stage: NonNullable<MoveResult['stage']>, error: unknown): MoveResult => ({ ...out, ok: false, stage, error: error instanceof Error ? error.message : String(error) });
    if (r.state !== 'active') return fail('precheck', `agent duty is ${r.state}`);
    if (r.host === to && this.online) return fail('precheck', `${to} already holds the duty`);
    const target = this.#candidates.get(to);
    if (target === undefined || target.isClosed) return fail('precheck', `target host ${to} is not connected to the hub (start its agent role first)`);
    const old = this.#attachedLive();
    if (!fresh && r.host !== undefined && r.host !== to && old === undefined) {
      return fail('precheck', `current host ${r.host} is offline, its conversation database cannot be snapshotted; use --fresh to start a new conversation on ${to}`);
    }

    // 1. doctor
    try {
      const hubTime = this.#now();
      const report = await target.call<DoctorReportLike>('host.doctor', { hubTime, probe: opts.probe !== false, models: opts.models ?? modelSpecs(this.#o.hostConfig?.()) }, 300_000);
      out.doctor = report;
      if (!report.ok) {
        const failed = report.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
        return fail('doctor', failed.length > 0 ? failed.join('; ') : 'doctor failed');
      }
    } catch (error) {
      return fail('doctor', error);
    }

    // 2–3. 旧宿主停下、导出快照（令牌未递增，失败可回滚）
    this.#save({ state: 'moving' });
    const sameHost = r.host === to;
    let snapshot: { id: string; sha256: string; size: number } | undefined;
    let stage: NonNullable<MoveResult['stage']> = 'checkpoint';
    try {
      if (old !== undefined && !sameHost) {
        await old.call('host.checkpoint', {}, 300_000);
        if (!fresh) {
          stage = 'snapshot';
          const meta = await old.call<{ id: string; sha256: string; size: number }>('host.snapshot', {}, 600_000);
          stage = 'transfer';
          snapshot = await this.#pullSnapshot(old, meta);
          stage = 'verify';
          if (snapshot.sha256 !== meta.sha256) throw new Error(`snapshot sha256 mismatch (host ${meta.sha256.slice(0, 12)}, hub ${snapshot.sha256.slice(0, 12)})`);
        }
      }
    } catch (error) {
      // 回滚：旧宿主恢复值班
      this.#save({ state: 'active' });
      if (old !== undefined && !old.isClosed) {
        try {
          await old.call('host.resume', {}, 120_000);
        } catch (e) {
          this.#log(`[agent] rollback: ${r.host ?? '(none)'} host.resume failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return { ...fail(stage, error), rolledBack: true };
    }

    // 4. 令牌加 1，指定目标
    const next = this.#save({ host: to, token: r.token + 1, state: 'granted', snapshot: snapshot?.id, fresh });
    out.token = next.token;
    if (snapshot !== undefined) out.snapshot = snapshot;
    if (old !== undefined && !sameHost) {
      old.notify('agent.revoked', { token: next.token, host: to });
      if (this.#attached === old) this.#attached = undefined;
    }
    this.#offlineSince = this.#now();
    this.#pruneSnapshots();

    // 5. 目标接任
    try {
      const t = await target.call<{ ok: boolean; error?: string }>('host.takeover', { token: next.token }, 600_000);
      out.takenOver = t.ok && this.online && this.row().host === to;
      if (!t.ok) out.error = `target did not start: ${t.error ?? 'unknown'}; it will retry when it reconnects`;
    } catch (error) {
      out.takenOver = false;
      out.error = `takeover request failed: ${error instanceof Error ? error.message : String(error)}; it will retry when it reconnects`;
    }
    out.ok = true;
    if (out.takenOver !== true) out.stage = 'takeover';
    return out;
  }

  async #pullSnapshot(from: AgentConn, meta: { id: string; sha256: string; size: number }): Promise<{ id: string; sha256: string; size: number }> {
    const dir = this.#snapshotDir();
    const id = `snap-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const part = join(dir, `${id}.sqlite.part`);
    const fd = openSync(part, 'w', 0o600);
    const hash = createHash('sha256');
    let offset = 0;
    try {
      for (;;) {
        const chunk = await from.call<{ data: string; eof: boolean }>('host.snapshotRead', { id: meta.id, offset, maxBytes: SNAPSHOT_CHUNK }, 120_000);
        const buf = Buffer.from(chunk.data, 'base64');
        if (buf.length > 0) {
          writeSync(fd, buf);
          hash.update(buf);
          offset += buf.length;
        }
        if (chunk.eof) break;
        if (buf.length === 0) throw new Error('snapshot transfer stalled');
      }
    } catch (error) {
      closeSync(fd);
      rmSync(part, { force: true });
      throw error;
    }
    closeSync(fd);
    if (offset !== meta.size) {
      rmSync(part, { force: true });
      throw new Error(`snapshot size mismatch (host ${meta.size}, received ${offset})`);
    }
    renameSync(part, join(dir, `${id}.sqlite`));
    return { id, sha256: hash.digest('hex'), size: offset };
  }

  #pruneSnapshots(): void {
    const dir = this.#o.snapshotDir;
    if (dir === undefined || !existsSync(dir)) return;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sqlite') || f.endsWith('.part'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(KEEP_SNAPSHOTS)) rmSync(join(dir, f), { force: true });
  }
}

function modelSpecs(cfg: Record<string, unknown> | undefined): string[] {
  const models = cfg?.['models'] as { default?: { model?: string }; roles?: Record<string, { model?: string }> } | undefined;
  const out = new Set<string>();
  if (typeof models?.default?.model === 'string') out.add(models.default.model);
  for (const c of Object.values(models?.roles ?? {})) if (typeof c.model === 'string') out.add(c.model);
  return [...out];
}

export function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** 读文件的一段，base64 编码（快照分块传输）。 */
export function readChunk(path: string, offset: number, maxBytes: number): { data: string; eof: boolean } {
  const size = statSync(path).size;
  const start = Math.max(0, Math.min(offset, size));
  const len = Math.min(maxBytes, size - start);
  const buf = Buffer.alloc(len);
  const fd = openSync(path, 'r');
  try {
    let read = 0;
    while (read < len) {
      const n = readSync(fd, buf, read, len - read, start + read);
      if (n <= 0) break;
      read += n;
    }
  } finally {
    closeSync(fd);
  }
  return { data: buf.toString('base64'), eof: start + len >= size };
}
