// agent 宿主的值班运行器（design.md §12.4、§16.4）：连上 hub → 登记 → 用令牌接任 →（迁移时）恢复快照 → 启动宿主。
// 也处理 hub → 宿主的请求：状态、提问、体检、checkpoint、导出快照、回滚恢复、接任、令牌收回。
// 同进程与 RPC 两种 DutyHubApi 共用这一套逻辑。

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { readChunk } from '../kernel/hub/agent-duty.ts';
import { RpcErrorCode } from '../kernel/rpc/peer.ts';
import type { AgentHostConfig, AgentHubApi, ApprovalAnswer, AttachResult, DutyHubApi } from './api.ts';
import type { AskUsage, MemberAsk } from '../kernel/hub/interfaces.ts';
import { createAgentHost, type AgentHost, type AgentHostDeps } from './host.ts';
import { installedDurableVersion, runDoctor, type DoctorProbes } from './doctor.ts';
import { installSnapshot, moveDatabaseAside, snapshotStorage } from './snapshot.ts';

const DB_FILE = 'durable.sqlite';
const DUTY_FILE = 'duty.json';
const CHUNK = 1024 * 1024;

export type RunnerState = 'idle' | 'standby' | 'starting' | 'running' | 'checkpointed' | 'failed' | 'closed';

export interface AgentRunnerOptions {
  api: DutyHubApi;
  storageDir: string;
  /** hub 未下发配置时使用的本地配置。 */
  config?: Omit<AgentHostConfig, 'storageDir'>;
  deps?: AgentHostDeps;
  doctor?: DoctorProbes;
  version: string;
  log?: (line: string) => void;
}

export interface AgentRunner {
  start(): Promise<void>;
  readonly state: RunnerState;
  readonly token: number | undefined;
  readonly host: AgentHost | undefined;
  status(): Record<string, unknown>;
  /** 等待当前的接任 / 恢复流程结束。 */
  whenIdle(): Promise<void>;
  close(): Promise<void>;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isConflict(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: number }).code === RpcErrorCode.conflict;
}

export function createAgentRunner(o: AgentRunnerOptions): AgentRunner {
  const api = o.api;
  const log = o.log ?? (() => {});
  const dbPath = join(o.storageDir, DB_FILE);
  const dutyPath = join(o.storageDir, DUTY_FILE);
  let state: RunnerState = 'idle';
  let token: number | undefined;
  let host: AgentHost | undefined;
  let lastConfig: Record<string, unknown> | undefined;
  let lastError: string | undefined;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  const snapshots = new Map<string, string>();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  // 宿主只看到一个稳定的 AgentHubApi 视图：回调只转给当前宿主（宿主可能被重建）。
  let availableCb: (() => void) | undefined;
  let answeredCb: ((a: ApprovalAnswer) => void) | undefined;
  api.onAvailable(() => availableCb?.());
  api.onApprovalAnswered((a) => answeredCb?.(a));
  const view: AgentHubApi = {
    claim: (l) => api.claim(l),
    ack: (ids) => api.ack(ids),
    onAvailable: (cb) => {
      availableCb = cb;
    },
    onApprovalAnswered: (cb) => {
      answeredCb = cb;
    },
    jobsList: (p) => api.jobsList(p),
    jobGet: (id) => api.jobGet(id),
    logsRead: (p) => api.logsRead(p),
    fileRead: (p) => api.fileRead(p),
    ledgerAppend: (p) => api.ledgerAppend(p),
    requestApproval: (p) => api.requestApproval(p),
    notify: (p) => api.notify(p),
    task: (id) => api.task(id),
    duty: (id) => api.duty(id),
    dutyNote: (id, text) => api.dutyNote(id, text),
    wsInfo: (task) => api.wsInfo(task),
    wsMessages: (p) => api.wsMessages(p),
    wsSay: (p) => api.wsSay(p),
    wsStream: (p) => api.wsStream?.(p) ?? Promise.resolve(),
    wsFiles: (p) => api.wsFiles(p),
    wsAct: (p) => api.wsAct(p),
    wsBatch: (p) => api.wsBatch(p),
    wsArtifacts: (p) => api.wsArtifacts(p),
    wsSkill: (p) => api.wsSkill(p),
    wsFs: (p) => api.wsFs(p),
    wsShell: (p) => api.wsShell(p),
    wsWeb: (p) => api.wsWeb(p),
    ...(api.wsShare === undefined ? {} : { wsShare: (p: Parameters<NonNullable<typeof api.wsShare>>[0]) => api.wsShare!(p) }),
  };

  function serial(fn: () => Promise<void>): Promise<void> {
    const next = chain.then(fn, fn);
    chain = next.catch((e: unknown) => {
      lastError = errText(e);
    });
    return next;
  }

  function loadToken(): number | undefined {
    try {
      const t = (JSON.parse(readFileSync(dutyPath, 'utf8')) as { token?: unknown }).token;
      return typeof t === 'number' ? t : undefined;
    } catch {
      return undefined;
    }
  }

  function saveToken(t: number | undefined): void {
    token = t;
    writeFileSync(dutyPath, `${JSON.stringify({ token: t ?? null, host: api.host, at: Date.now() })}\n`, { mode: 0o600 });
  }

  async function stopHost(): Promise<void> {
    const h = host;
    host = undefined;
    availableCb = undefined;
    answeredCb = undefined;
    if (h !== undefined) await h.close();
  }

  async function startHost(config: Record<string, unknown> | undefined): Promise<void> {
    const merged = { ...(o.config ?? {}), ...(config ?? {}) } as Omit<AgentHostConfig, 'storageDir'>;
    if (merged.models?.default?.model === undefined) throw new Error('no agent models configured (hub.agent.models.default, or a model chosen with docs.models.set)');
    lastConfig = config;
    state = 'starting';
    const h = createAgentHost({ ...merged, storageDir: o.storageDir }, view, o.deps ?? {});
    await h.start();
    host = h;
    state = 'running';
    log(`[agent] host running (token #${token ?? '?'}, model ${merged.models.default.model})`);
  }

  async function downloadSnapshot(meta: NonNullable<AttachResult['snapshot']>): Promise<string> {
    const part = join(o.storageDir, `${DB_FILE}.incoming`);
    rmSync(part, { force: true });
    const fd = openSync(part, 'w', 0o600);
    const hash = createHash('sha256');
    let offset = 0;
    try {
      for (;;) {
        const c = await api.readSnapshot(meta.id, offset, CHUNK);
        const buf = Buffer.from(c.data, 'base64');
        if (buf.length > 0) {
          writeSync(fd, buf);
          hash.update(buf);
          offset += buf.length;
        }
        if (c.eof) break;
        if (buf.length === 0) throw new Error('snapshot download stalled');
      }
    } finally {
      closeSync(fd);
    }
    const sha = hash.digest('hex');
    if (offset !== meta.size || sha !== meta.sha256) {
      rmSync(part, { force: true });
      throw new Error(`snapshot ${meta.id} failed verification (size ${offset}/${meta.size}, sha256 ${sha.slice(0, 12)} vs ${meta.sha256.slice(0, 12)})`);
    }
    return part;
  }

  /** 用令牌换取值班；新令牌时按需恢复快照或开新对话，然后启动宿主。 */
  function tryAttach(): Promise<void> {
    return serial(async () => {
      if (closed) return;
      let r: AttachResult;
      try {
        r = await api.attach(token);
      } catch (error) {
        lastError = errText(error);
        if (isConflict(error)) {
          const stale = /stale/.test(lastError);
          if (stale) {
            log(`[agent] duty token #${token ?? '?'} is stale: ${lastError}; standing by`);
            await stopHost();
            saveToken(undefined);
          }
          if (host === undefined) state = 'standby';
          return;
        }
        throw error;
      }
      const fresh = r.token !== token;
      if (fresh && (r.snapshot !== undefined || r.fresh === true)) {
        const backup = join(o.storageDir, 'backup', new Date().toISOString().replace(/[:.]/g, '-'));
        let incoming: string | undefined;
        if (r.snapshot !== undefined) incoming = await downloadSnapshot(r.snapshot);
        await stopHost();
        if (incoming !== undefined) {
          installSnapshot(incoming, dbPath, backup);
          log(`[agent] restored snapshot ${r.snapshot?.id} (${r.snapshot?.size} bytes, sha256 ${r.snapshot?.sha256.slice(0, 12)})`);
        } else if (moveDatabaseAside(dbPath, backup)) {
          log(`[agent] --fresh: previous conversation database moved to ${backup}`);
        }
      }
      saveToken(r.token);
      lastError = undefined;
      if (host === undefined) await startHost(r.config);
      else void host.pump().catch((e: unknown) => (lastError = errText(e)));
    });
  }

  async function onConnected(): Promise<void> {
    await started;
    try {
      const durableVersion = await installedDurableVersion();
      await api.hello({ version: o.version, ...(durableVersion === undefined ? {} : { durableVersion }) });
    } catch (error) {
      lastError = errText(error);
      log(`[agent] hello failed: ${lastError}`);
      return;
    }
    // checkpoint 后停下的宿主不自己抢回值班：等 hub 的 resume / takeover
    if (state === 'checkpointed') return;
    await tryAttach().catch((e: unknown) => {
      lastError = errText(e);
      state = host === undefined ? 'failed' : state;
      log(`[agent] attach failed: ${lastError}`);
    });
  }

  // hub → 宿主 ---------------------------------------------------------------------
  api.serve('host.status', () => ({
    runner: state,
    token: token ?? null,
    hostName: api.host,
    storageDir: o.storageDir,
    runnerError: lastError ?? null,
    ...(host?.status() ?? {}),
  }));
  api.serve('host.ask', async (p) => {
    const q = (p ?? {}) as { owner?: string; question?: string; guest?: string; member?: MemberAsk };
    if (host === undefined) throw new Error(`agent host ${api.host} is not running (${state})`);
    const m = q.member;
    const member =
      typeof m === 'object' && m !== null && typeof m.id === 'string' && typeof m.name === 'string' && typeof m.workspace?.id === 'string' && typeof m.workspace.folder === 'string' && typeof m.workspace.branch === 'string' && typeof m.workspace.exec === 'string'
        ? m
        : undefined;
    const opts = member !== undefined ? { member } : typeof q.guest === 'string' ? { guest: q.guest } : undefined;
    // 成员对话的用量随回答一起带回 hub（群成员的每日额度）
    let usage: AskUsage | undefined;
    const answer = await host.ask(String(q.owner ?? 'agent'), String(q.question ?? ''), opts === undefined ? undefined : { ...opts, onUsage: (u) => void (usage = u) });
    return usage === undefined ? { answer } : { answer, usage };
  });
  // 交付关卡的清单检查（P3 C6）：用 agent 的模型做一次性补全
  api.serve('host.complete', async (p) => {
    const q = (p ?? {}) as { system?: string; user?: string };
    if (host === undefined) throw new Error(`agent host ${api.host} is not running (${state})`);
    return { text: await host.complete({ system: String(q.system ?? ''), user: String(q.user ?? '') }) };
  });
  api.serve('host.doctor', async (p) => {
    const q = (p ?? {}) as { hubTime?: number; probe?: boolean; models?: string[] };
    const models = q.models ?? [o.config?.models.default.model, ...Object.values(o.config?.models.roles ?? {}).map((c) => c?.model)].filter((m): m is string => typeof m === 'string');
    return runDoctor({ storageDir: o.storageDir, models: [...new Set(models)], probe: q.probe === true, ...(q.hubTime === undefined ? {} : { hubTime: q.hubTime }) }, { host: api.host, ...(o.doctor ?? {}) });
  });
  api.serve('host.checkpoint', () =>
    serial(async () => {
      await stopHost();
      state = 'checkpointed';
      log('[agent] checkpointed and stopped (move in progress)');
    }).then(() => ({ ok: true })),
  );
  api.serve('host.snapshot', () => {
    if (o.deps?.storage === 'memory') throw new Error('memory storage cannot be snapshotted');
    for (const f of readdirSync(o.storageDir)) if (f.startsWith('snapshot-')) rmSync(join(o.storageDir, f), { force: true });
    snapshots.clear();
    const id = `s${Date.now().toString(36)}`;
    const dest = join(o.storageDir, `snapshot-${id}.sqlite`);
    const r = snapshotStorage(dbPath, dest);
    snapshots.set(id, dest);
    log(`[agent] snapshot ${id}: ${r.size} bytes sha256 ${r.sha256.slice(0, 12)}`);
    return { id, ...r };
  });
  api.serve('host.snapshotRead', (p) => {
    const q = (p ?? {}) as { id?: string; offset?: number; maxBytes?: number };
    const file = snapshots.get(String(q.id));
    if (file === undefined || !existsSync(file)) throw new Error(`unknown snapshot ${String(q.id)}`);
    // 读完后保留文件到下一次快照（hub 校验失败时可重读）
    return readChunk(file, Number(q.offset ?? 0), Math.min(Number(q.maxBytes ?? CHUNK), 4 * CHUNK));
  });
  api.serve('host.resume', () =>
    serial(async () => {
      if (host === undefined && token !== undefined) await startHost(lastConfig);
      log('[agent] move rolled back; resumed duty');
    }).then(() => ({ ok: host !== undefined })),
  );
  // 配置变了（agent.model.set 等，D46）：用新配置重启宿主；对话与挂起的调用在 pi-durable 里，重启后继续
  api.serve('host.reconfigure', (p) =>
    serial(async () => {
      const cfg = (p as { config?: Record<string, unknown> } | undefined)?.config;
      if (cfg === undefined) return;
      if (host === undefined) {
        lastConfig = cfg;
        // 启动时没有模型 → 宿主没起来（attach failed）。现在有配置了：直接接班启动，否则用户的消息永远没人回
        // tryAttach 自己走 serial 队列：这里不能等它（会排在本任务之后，互相等待），放到队列后面执行
        if (state !== 'checkpointed') {
          queueMicrotask(() => {
            void tryAttach()
              .then(() => host !== undefined && log('[agent] host started with the new configuration'))
              .catch((e: unknown) => {
                lastError = errText(e);
                log(`[agent] attach after reconfigure failed: ${lastError}`);
              });
          });
        }
        return;
      }
      await stopHost();
      await startHost(cfg);
      log('[agent] host restarted with the new configuration');
    }).then(() => ({ ok: true, running: host !== undefined })),
  );
  api.serve('host.takeover', async () => {
    try {
      if (state === 'checkpointed') state = 'standby';
      await tryAttach();
      return host !== undefined ? { ok: true } : { ok: false, error: lastError ?? state };
    } catch (error) {
      return { ok: false, error: errText(error) };
    }
  });
  api.onRevoked((info) => {
    void serial(async () => {
      log(`[agent] duty revoked (now #${info.token} on ${info.host}); standing by`);
      await stopHost();
      saveToken(undefined);
      state = 'standby';
    });
  });
  api.onConnected(() => void onConnected());

  return {
    async start() {
      mkdirSync(o.storageDir, { recursive: true, mode: 0o700 });
      token = loadToken();
      if (state === 'idle') state = 'standby';
      markStarted();
    },
    get state() {
      return state;
    },
    get token() {
      return token;
    },
    get host() {
      return host;
    },
    status() {
      return { runner: state, token: token ?? null, hostName: api.host, storageDir: o.storageDir, lastError: lastError ?? null, ...(host?.status() ?? {}) };
    },
    async whenIdle() {
      let c: Promise<void>;
      do {
        c = chain;
        await c.catch(() => undefined);
      } while (c !== chain);
    },
    async close() {
      closed = true;
      await chain.catch(() => undefined);
      await stopHost();
      state = 'closed';
    },
  };
}
