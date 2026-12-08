// hub 上的 agent.* RPC（design.md §12.4、§16.4）：异机宿主经它调用与同进程宿主相同的操作。
// 每个调用都核对值班令牌；权限的最终判定仍在 hub / exec 的策略里（agentOps 与同进程完全一致）。

import type { HubService } from '../kernel/hub/service.ts';
import { AGENT_PROTOCOL, rpcAgentConn, type AgentConn } from '../kernel/hub/agent-duty.ts';
import { RpcError, RpcErrorCode, type CallContext, type Handler } from '../kernel/rpc/peer.ts';
import { agentOps, type AgentOps } from './agent-hub-api.ts';
import type { WsFsParams, WsShellParams, WsWebParams } from '../agent-host/api.ts';
import { METHODS } from '../sdk/protocol.ts';

const CONN = 'agentConn';

type P = Record<string, unknown> & { token?: number };

function connOf(ctx: CallContext): AgentConn {
  const conn = ctx.peer.state.get(CONN) as AgentConn | undefined;
  if (conn === undefined) throw new RpcError(RpcErrorCode.invalidRequest, 'call agent.hello first');
  return conn;
}

/** 返回要合并进 hub 监听 socket 的 agent.* 方法。 */
export function agentRpcHandlers(hub: HubService): Map<string, Handler> {
  const ops: AgentOps = agentOps(hub);
  const h = new Map<string, Handler>();
  const guarded = (name: string, fn: (p: P) => unknown): void => {
    h.set(name, (params, ctx) => {
      const p = (params ?? {}) as P;
      const conn = connOf(ctx);
      hub.agentDuty.check(conn, typeof p.token === 'number' ? p.token : (ctx.peer.state.get('agentToken') as number | undefined));
      return fn(p);
    });
  };

  h.set('agent.hello', (params, ctx) => {
    const p = (params ?? {}) as { host?: string; protocol?: number; version?: string };
    if (typeof p.host !== 'string' || p.host.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'host is required');
    if (p.protocol !== AGENT_PROTOCOL) throw new RpcError(RpcErrorCode.invalidRequest, `agent protocol ${String(p.protocol)} is not supported (hub speaks ${AGENT_PROTOCOL})`);
    const prev = ctx.peer.state.get(CONN) as AgentConn | undefined;
    const conn = prev !== undefined && prev.host === p.host ? prev : rpcAgentConn(ctx.peer, p.host);
    ctx.peer.state.set(CONN, conn);
    return hub.agentDuty.hello(conn);
  });
  h.set('agent.attach', (params, ctx) => {
    const p = (params ?? {}) as { token?: number };
    const r = hub.agentDuty.attach(connOf(ctx), typeof p.token === 'number' ? p.token : undefined);
    ctx.peer.state.set('agentToken', r.token);
    return r;
  });
  h.set('agent.snapshotRead', (params, ctx) => {
    const p = (params ?? {}) as { id: string; offset?: number; maxBytes?: number };
    return hub.agentDuty.readSnapshot(connOf(ctx), String(p.id), Number(p.offset ?? 0), Number(p.maxBytes ?? 1024 * 1024));
  });
  /** 只读：宿主配置中的模型列表（`agent doctor` 用）与 hub 时间。 */
  h.set('agent.config', () => {
    const cfg = (hub.config.agentHostConfigFn?.() ?? hub.config.agentHostConfig) as { models?: { default?: { model?: string }; roles?: Record<string, { model?: string }>; fallback?: string[] } } | undefined;
    const models = new Set<string>();
    if (cfg?.models?.default?.model !== undefined) models.add(cfg.models.default.model);
    for (const r of Object.values(cfg?.models?.roles ?? {})) if (r.model !== undefined) models.add(r.model);
    return { models: [...models], fallback: cfg?.models?.fallback ?? [], time: Date.now(), protocol: AGENT_PROTOCOL };
  });

  guarded('agent.claim', (p) => ops.claim(Number(p['limit'] ?? 20)));
  guarded('agent.ack', async (p) => {
    await ops.ack(Array.isArray(p['ids']) ? (p['ids'] as unknown[]).map(String) : []);
    return { ok: true };
  });
  guarded('agent.jobsList', (p) => ops.jobsList(p as Parameters<AgentOps['jobsList']>[0]));
  guarded('agent.jobGet', (p) => ops.jobGet(String(p['id'])));
  guarded('agent.logsRead', (p) => ops.logsRead(p as unknown as Parameters<AgentOps['logsRead']>[0]));
  guarded('agent.fileRead', (p) => ops.fileRead(p as unknown as Parameters<AgentOps['fileRead']>[0]));
  guarded('agent.ledgerAppend', (p) => ops.ledgerAppend(p as unknown as Parameters<AgentOps['ledgerAppend']>[0]));
  guarded('agent.requestApproval', (p) => ops.requestApproval(p as unknown as Parameters<AgentOps['requestApproval']>[0]));
  guarded('agent.notify', async (p) => {
    await ops.notify(p as unknown as Parameters<AgentOps['notify']>[0]);
    return { ok: true };
  });
  guarded('agent.task', async (p) => (await ops.task(String(p['id']))) ?? null);
  guarded('agent.duty', async (p) => (await ops.duty(String(p['id']))) ?? null);
  guarded('agent.dutyNote', async (p) => {
    await ops.dutyNote(String(p['id']), String(p['text']));
    return { ok: true };
  });
  // 工作区（W3）
  guarded('agent.wsInfo', (p) => ops.wsInfo(String(p['task'])));
  guarded('agent.wsMessages', (p) => ops.wsMessages({ task: String(p['task']), ...(typeof p['after'] === 'number' ? { after: p['after'] } : {}), ...(typeof p['limit'] === 'number' ? { limit: p['limit'] } : {}) }));
  guarded('agent.wsSay', async (p) => {
    await ops.wsSay(p as unknown as Parameters<AgentOps['wsSay']>[0]);
    return { ok: true };
  });
  guarded('agent.wsStream', async (p) => {
    await ops.wsStream(p as unknown as Parameters<AgentOps['wsStream']>[0]);
    return { ok: true };
  });
  guarded('agent.wsFiles', (p) => ops.wsFiles(p as unknown as Parameters<AgentOps['wsFiles']>[0]));
  guarded('agent.wsAct', (p) => ops.wsAct(p as unknown as Parameters<AgentOps['wsAct']>[0]));
  guarded('agent.wsArtifacts', (p) =>
    ops.wsArtifacts({ task: String(p['task']), ...(typeof p['id'] === 'string' ? { id: p['id'] } : {}), ...(typeof p['version'] === 'number' ? { version: p['version'] } : {}) }),
  );
  // pi 工具集（D46）
  const strip = (p: P): Record<string, unknown> => {
    const { token: _t, task: _k, ...rest } = p;
    return rest;
  };
  guarded('agent.wsFs', (p) => ops.wsFs({ ...strip(p), task: String(p['task']), op: String(p['op']) as WsFsParams['op'] }));
  guarded('agent.wsShell', (p) => ops.wsShell({ ...strip(p), task: String(p['task']), op: String(p['op']) as WsShellParams['op'] }));
  guarded('agent.wsWeb', (p) => ops.wsWeb({ ...strip(p), task: String(p['task']), op: String(p['op']) as WsWebParams['op'] }));
  // 群成员的 share_file：网关协议里有它的 schema 时才注册（协议在 always-on SDK，补丁见 design/patches/always-on-member-controls.patch）
  if ('agent.wsShare' in METHODS) {
    guarded('agent.wsShare', (p) => ops.wsShare({ task: String(p['task']), path: String(p['path'] ?? ''), ...(p['as'] === 'doc' || p['as'] === 'file' ? { as: p['as'] } : {}), ...(typeof p['caption'] === 'string' ? { caption: p['caption'] } : {}) }));
  }
  guarded('agent.wsSkill', (p) => ops.wsSkill({ task: String(p['task']), plugin: String(p['plugin'] ?? ''), file: String(p['file'] ?? '') }));
  guarded('agent.wsBatch', (p) => ops.wsBatch({ task: String(p['task']), batch: String(p['batch'] ?? ''), ...(typeof p['maxChars'] === 'number' ? { maxChars: p['maxChars'] } : {}) }));

  // 会话侧：迁移宿主（/ao agent move）。宿主连接不能调用。
  h.set('agent.move', async (params, ctx) => {
    if (ctx.peer.state.has(CONN)) throw new RpcError(RpcErrorCode.denied, 'agent hosts cannot move the duty');
    const p = (params ?? {}) as { to?: string; fresh?: boolean; probe?: boolean };
    if (typeof p.to !== 'string' || p.to.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'target host is required');
    const opts: { fresh?: boolean; probe?: boolean } = { fresh: p.fresh === true };
    if (p.probe === false) opts.probe = false;
    return hub.agentDuty.move(p.to, opts);
  });
  return h;
}
