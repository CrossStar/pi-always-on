// hub 侧的 agent 操作（design.md §12、§16.4）：同进程宿主直接调用，异机宿主经 RPC（agent-rpc.ts）调用同一组操作。
// 所有有副作用的调用都经过 hub（审批、策略、底线），宿主不直接接触 exec；每个调用先核对值班令牌（§12.4）。

import { hostname } from 'node:os';
import type { AgentHubApi, ApprovalAnswer, AttachResult, DutyHubApi, HelloResult, HostHandler } from '../agent-host/api.ts';
import type { HubService } from '../kernel/hub/service.ts';
import type { AgentConn } from '../kernel/hub/agent-duty.ts';
import { RpcError, RpcErrorCode } from '../kernel/rpc/peer.ts';
import { resolveId } from '../kernel/common/ids.ts';
import { EventTypes } from '../kernel/domain/event.ts';
import { isMemberWorkspaceId } from '../kernel/hub/member-workspaces.ts';
import { MEMBER_WS_DENIED } from '../kernel/hub/agent-tools.ts';

const AGENT = 'agent';

/** 宿主可调用的 hub 操作（不含回调注册）。 */
export type AgentOps = Omit<AgentHubApi, 'onAvailable' | 'onApprovalAnswered'> & Required<Pick<AgentHubApi, 'wsStream' | 'wsShare'>>;

export function agentOps(hub: HubService): AgentOps {
  // 群成员的开发工作区（mw_…）只能用 pi 的文件与命令工具（agent.wsFs / wsShell，策略在 hub.tools）；其余工作区操作一律拒绝
  const noMember = (task: string): void => {
    if (isMemberWorkspaceId(task)) throw new RpcError(RpcErrorCode.invalidParams, MEMBER_WS_DENIED);
  };
  const execOf = async (jobId: string): Promise<{ exec: string; id: string }> => {
    const known = hub.store.execForJob(jobId);
    if (known !== undefined) return { exec: known, id: jobId };
    for (const exec of hub.links.keys()) {
      try {
        const jobs = await hub.callExec<{ id: string }[]>(exec, 'exec.jobs', { limit: 1_000 });
        const id = resolveId(jobId, jobs.map((j) => j.id));
        if (id !== undefined) return { exec, id };
      } catch {
        // 不可达
      }
    }
    throw new Error(`unknown job ${jobId}`);
  };
  return {
    claim: async (limit) => {
      const c = hub.store.claim(AGENT, limit, 600_000);
      // 已经作为结果通知交给工作区 agent 的事件（V2）：值班对话不再处理，直接确认
      const covered = c.events.filter((e) => e.type !== EventTypes.agentPost && hub.agentWake.covered(e));
      if (covered.length === 0) return c;
      hub.store.ack(AGENT, covered.map((e) => e.id));
      const skip = new Set(covered.map((e) => e.id));
      return { ...c, events: c.events.filter((e) => !skip.has(e.id)) };
    },
    ack: async (ids) => {
      hub.store.ack(AGENT, ids);
    },
    jobsList: async ({ owner, active, limit }) => {
      const out: { exec: string; jobs: Record<string, unknown>[] }[] = [];
      for (const exec of hub.links.keys()) {
        try {
          const jobs = await hub.callExec<Record<string, unknown>[]>(exec, 'exec.jobs', { active, limit: limit ?? 50 });
          out.push({ exec, jobs: owner === undefined ? jobs : jobs.filter((j) => j['owner'] === owner) });
        } catch {
          out.push({ exec, jobs: [] });
        }
      }
      return out;
    },
    jobGet: async (id) => {
      const { exec, id: full } = await execOf(id);
      return { exec, ...(await hub.callExec<Record<string, unknown>>(exec, 'exec.job', { id: full })) };
    },
    logsRead: async ({ id, source, maxBytes }) => {
      const { exec, id: full } = await execOf(id);
      return hub.callExec(exec, 'exec.logs', { id: full, source, maxBytes: Math.min(maxBytes ?? 8_192, 65_536) });
    },
    fileRead: async ({ exec, project, path, maxBytes }) => hub.callExec(exec, 'exec.fileRead', { project, path, maxBytes }),
    ledgerAppend: async ({ exec, project, file, text, model }) => hub.callExec(exec, 'exec.ledgerAppend', { project, file, text, model }),
    requestApproval: async ({ owner, title, action, evidence, duty }) => {
      const task = owner.startsWith('t_') ? hub.store.task(owner) : undefined;
      const req: Parameters<HubService['requestApproval']>[0] = {
        kind: 'ops',
        risk: 'spend',
        title,
        action,
        evidence,
        requestedBy: 'agent',
        owner,
        user: task?.user ?? 'agent',
      };
      if (duty !== undefined) req.duty = duty;
      return { id: hub.requestApproval(req).id };
    },
    notify: async ({ owner, severity, title, body }) => {
      hub.notify({ owner, severity, title, body, dedupeKey: `agent:${owner}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}` });
    },
    task: async (id) => {
      const t = hub.store.task(id);
      if (t === undefined) return undefined;
      const out: { id: string; title: string; project?: string } = { id: t.id, title: t.title };
      if (t.project !== undefined) out.project = t.project;
      return out;
    },
    duty: async (id) => {
      const d = hub.store.duty(id);
      return d === undefined ? undefined : { id: d.id, title: d.title, fields: d.fields, notes: d.notes };
    },
    dutyNote: async (id, text) => {
      hub.store.updateDuty(id, { note: { by: 'agent', text } });
    },
    // 工作区（W3）：风险判定在 hub.workspace
    // shell：bash 工具在工作区所在机器上实际用的 shell（Windows 上可能是 PowerShell），写进 agent 的输入
    wsInfo: async (task) => {
      noMember(task);
      const info = hub.workspace.info(task);
      if (info.project === undefined) return info;
      const shell = await hub.tools.shellOf(task).catch(() => undefined);
      return shell === undefined || shell.guessed === true ? info : { ...info, shell: { kind: shell.kind, label: shell.label } };
    },
    wsMessages: async ({ task, after, limit }) => (noMember(task), hub.workspace.messages(task, after, limit)),
    wsSay: async ({ task, text, role, card, thinking }) => {
      noMember(task);
      if (hub.store.task(task) === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown task ${task}`);
      const t = String(text ?? '').trim();
      if (t.length === 0) return;
      const think = typeof thinking?.text === 'string' ? thinking.text.trim() : '';
      const ms = typeof thinking?.ms === 'number' && Number.isFinite(thinking.ms) && thinking.ms >= 0 ? Math.round(thinking.ms) : undefined;
      // 思考文字最多存 20k 字（超出时留开头与结尾）
      const kept = think.length <= 20_000 ? think : `${think.slice(0, 12_000)}\n\n…\n\n${think.slice(-8_000)}`;
      hub.say(task, role === 'system' ? 'system' : 'agent', t.slice(0, 20_000), card, undefined, kept.length === 0 ? undefined : { text: kept, ...(ms === undefined ? {} : { ms }) });
    },
    wsStream: async ({ task, turn, parts, done }) => {
      noMember(task);
      if (hub.store.task(task) === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown task ${task}`);
      const clean = (Array.isArray(parts) ? parts : []).slice(0, 64).flatMap((p) => {
        if (typeof p !== 'object' || p === null || !Number.isInteger(p.i) || p.i < 0 || p.i > 10_000) return [];
        if (p.kind !== 'thinking' && p.kind !== 'text' && p.kind !== 'tool') return [];
        return [
          {
            i: p.i,
            kind: p.kind,
            ...(typeof p.delta === 'string' && p.delta.length > 0 ? { delta: p.delta.slice(0, 16_000) } : {}),
            ...(typeof p.title === 'string' ? { title: p.title.slice(0, 300) } : {}),
            ...(p.reset === true ? { reset: true } : {}),
          },
        ];
      });
      hub.streamAgent({ task, turn: String(turn).slice(0, 80), parts: clean, ...(done === true ? { done: true } : {}) });
    },
    wsFiles: async ({ task, op, path, maxChars }) => (noMember(task), hub.workspace.files(task, op === 'read' ? 'read' : 'list', path, maxChars)),
    wsAct: async ({ task, action, cite }) => (noMember(task), hub.workspace.act(task, action, cite)),
    wsBatch: async ({ task, batch, maxChars }) => (noMember(task), hub.workspace.batch(task, batch, maxChars)),
    wsArtifacts: async ({ task, id, version }) => (noMember(task), hub.workspace.artifacts(task, id, version)),
    wsSkill: async ({ task, plugin, file }) => (noMember(task), hub.workspace.skill(task, plugin, file)),
    // pi 工具集（D46）：策略在 hub.tools
    wsFs: async ({ task, ...req }) => hub.tools.fs(task, req),
    wsShell: async ({ task, ...req }) => hub.tools.shell(task, req as Record<string, unknown>),
    wsWeb: async ({ task, ...req }) => hub.tools.web(task, req as Record<string, unknown>),
    // 群成员开发对话的 share_file：只认成员工作区（mw_…），hub 自己核对路径、读文件，发到任务绑定的群
    wsShare: async ({ task, path, as, caption }) => hub.memberShare(task, { path, ...(as === undefined ? {} : { as }), ...(caption === undefined ? {} : { caption }) }),
  };
}

/**
 * 同进程的 DutyHubApi：宿主与 hub 在同一个 daemon 时使用，与 RPC 宿主走同一套值班令牌。
 * 直接拿它构造 createAgentHost（不经 runner）也能用：第一次调用时自动 attach。
 */
export function inProcessAgentHubApi(hub: HubService, opts: { host?: string } = {}): DutyHubApi {
  const host = opts.host ?? `${hostname().split('.')[0] ?? 'local'}`;
  const ops = agentOps(hub);
  const handlers = new Map<string, HostHandler>();
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  const closeCbs: (() => void)[] = [];
  let closed = false;
  let token: number | undefined;
  const on = (method: string, cb: (p: unknown) => void): void => {
    let set = listeners.get(method);
    if (set === undefined) listeners.set(method, (set = new Set()));
    set.add(cb);
  };
  const conn: AgentConn = {
    host,
    kind: 'in-process',
    call: async <T>(method: string, params?: unknown): Promise<T> => {
      const h = handlers.get(method);
      if (h === undefined) throw new RpcError(RpcErrorCode.methodNotFound, `unknown method ${method}`);
      return (await h(params)) as T;
    },
    notify: (method, params) => {
      // 异步投递，与 RPC 通知的时序一致
      setImmediate(() => {
        for (const cb of listeners.get(method) ?? []) cb(params);
      });
    },
    get isClosed() {
      return closed;
    },
    onClose: (cb) => {
      if (closed) cb();
      else closeCbs.push(cb);
    },
  };
  on('agent.revoked', () => {
    token = undefined;
  });
  const attach = async (t: number | undefined): Promise<AttachResult> => {
    const r = hub.agentDuty.attach(conn, t);
    token = r.token;
    return r;
  };
  const guard = async (): Promise<void> => {
    if (closed) throw new RpcError(RpcErrorCode.closed, 'in-process agent connection closed');
    if (token === undefined) await attach(undefined);
    hub.agentDuty.check(conn, token);
  };
  const g =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await guard();
      return fn(...args);
    };
  return {
    host,
    get token() {
      return token;
    },
    claim: g(ops.claim),
    ack: g(ops.ack),
    jobsList: g(ops.jobsList),
    jobGet: g(ops.jobGet),
    logsRead: g(ops.logsRead),
    fileRead: g(ops.fileRead),
    ledgerAppend: g(ops.ledgerAppend),
    requestApproval: g(ops.requestApproval),
    notify: g(ops.notify),
    task: g(ops.task),
    duty: g(ops.duty),
    dutyNote: g(ops.dutyNote),
    wsInfo: g(ops.wsInfo),
    wsMessages: g(ops.wsMessages),
    wsSay: g(ops.wsSay),
    wsStream: g(ops.wsStream),
    wsFiles: g(ops.wsFiles),
    wsAct: g(ops.wsAct),
    wsBatch: g(ops.wsBatch),
    wsArtifacts: g(ops.wsArtifacts),
    wsSkill: g(ops.wsSkill),
    wsFs: g(ops.wsFs),
    wsShell: g(ops.wsShell),
    wsWeb: g(ops.wsWeb),
    wsShare: g(ops.wsShare),
    onAvailable: (cb) => on('agent.available', () => cb()),
    onApprovalAnswered: (cb) => on('agent.approvalAnswered', (a) => cb(a as ApprovalAnswer)),
    onRevoked: (cb) => on('agent.revoked', (p) => cb(p as { token: number; host: string })),
    onConnected: (cb) => {
      setImmediate(() => {
        if (!closed) cb();
      });
    },
    hello: async (): Promise<HelloResult> => hub.agentDuty.hello(conn),
    attach,
    readSnapshot: async (id, offset, maxBytes) => hub.agentDuty.readSnapshot(conn, id, offset, maxBytes),
    serve: (method, handler) => {
      handlers.set(method, handler);
    },
    close: () => {
      if (closed) return;
      closed = true;
      for (const cb of closeCbs.splice(0)) cb();
    },
  };
}
