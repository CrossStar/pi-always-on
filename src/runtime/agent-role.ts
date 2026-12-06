// agent 角色的组装（design.md §12.4、§16.4）：同进程宿主、独立 agent 角色（模式 A / B）、hub 侧模式 A 连接。
// 连接方式（两种模式协议相同）：
//   B（agent 连 hub）：本机 config 有 client.hub.ssh → 经 `ssh <hub> … bridge --role hub` 拨到 hub 的 socket，
//     本端的 RpcPeer 同时装着 hub → 宿主的处理表；断线指数退避重连，重连后用已有令牌重新 attach。
//   A（hub 连 agent）：hub 的 peers.<名>.roles = ['agent'] → hub 经 `ssh <名> … bridge --role agent` 拨到宿主的
//     agent socket（bridge 不在时以分离进程拉起 daemon），随后调用 host.bind，宿主把这条连接当作到 hub 的连接。

import { dirname, join } from 'node:path';
import type { AoConfig } from '../kernel/common/config.ts';
import { ensureRemoteAgentDeps, ensureRemoteBundle, localPackageVersions, remoteBridgeCommand } from '../kernel/common/deploy.ts';
import { sshOpener } from '../kernel/hub/peers.ts';
import type { HubService } from '../kernel/hub/service.ts';
import { connectLocal, listen, socketAddress, type Handler, type RpcPeer, type RpcServer } from '../kernel/rpc/peer.ts';
import { packageRoot, runtimePaths } from './paths.ts';
import { inProcessAgentHubApi } from './agent-hub-api.ts';
import { keyEnvFor } from '../packs/docs/llm.ts';

export interface AgentRoleHandle {
  /** 宿主状态（runner）。 */
  status(): Record<string, unknown>;
  close(): Promise<void>;
}

/** 没有单独配置 agent 模型时，借用 docs.models.set 设的模型（W3）：注册成这个名字的 OpenAI 兼容 provider。 */
export const DOCS_MODEL_PROVIDER = 'ao-docs';

/**
 * hub 配置中的宿主配置（接任时下发给宿主）。hub.agent.models 优先；没有时用 docs 包设好的模型
 * （provider/model/baseUrl 来自 config.json 的 docs.model，key 在宿主环境变量 AO_LLM_API_KEY_<厂商> 里，不下发）。
 */
export function hubAgentHostConfig(
  agent: AoConfig['hub']['agent'],
  docsModel?: { provider: string; model: string; baseUrl: string; api?: 'chat-completions' | 'responses' | 'anthropic-messages'; vision?: boolean; headers?: Record<string, string> },
): Record<string, unknown> | undefined {
  let out: Record<string, unknown>;
  if (agent?.models !== undefined) {
    out = { models: agent.models };
    if (agent.providers !== undefined) out['providers'] = agent.providers;
  } else if (docsModel !== undefined) {
    out = {
      models: { default: { model: `${DOCS_MODEL_PROVIDER}/${docsModel.model}` } },
      providers: [
        ...(agent?.providers ?? []),
        {
          id: DOCS_MODEL_PROVIDER,
          name: `docs 模型（${docsModel.provider}）`,
          baseUrl: docsModel.baseUrl,
          keyEnv: keyEnvFor(docsModel.provider),
          // 接口格式与能否看图跟随选中的厂商（D45）
          api: docsModel.api ?? 'chat-completions',
          vision: docsModel.vision === true,
          ...(docsModel.headers === undefined ? {} : { headers: docsModel.headers }),
          models: [docsModel.model],
        },
      ],
    };
  } else return undefined;
  if (agent?.dailyBudgetUsd !== undefined) out['dailyBudgetUsd'] = agent.dailyBudgetUsd;
  if (agent?.maxWakesPerTaskPerDay !== undefined) out['maxWakesPerTaskPerDay'] = agent.maxWakesPerTaskPerDay;
  if (agent?.runTimeoutMinutes !== undefined) out['runTimeoutMs'] = agent.runTimeoutMinutes * 60_000;
  return out;
}

/** 同进程宿主：daemon 同时担任 hub 与 agent。与异机宿主走同一套值班令牌。 */
export async function startInProcessAgent(hub: HubService, opts: { config: AoConfig; version: string; log: (line: string) => void }): Promise<AgentRoleHandle> {
  const { createAgentRunner } = await import('../agent-host/runner.ts');
  const agentCfg = opts.config.hub.agent ?? {};
  const name = opts.config.agent?.name ?? opts.config.origin;
  const api = inProcessAgentHubApi(hub, { host: name });
  const storageDir = agentCfg.storageDir ?? opts.config.agent?.storageDir ?? join(opts.config.home, 'agent');
  const runner = createAgentRunner({ api, storageDir, version: opts.version, log: opts.log });
  await runner.start();
  return {
    status: () => runner.status(),
    close: async () => {
      await runner.close();
      api.close();
    },
  };
}

/**
 * 独立 agent 角色（本机没有 hub）：在 `<home>/agent.sock` 上监听（模式 A 由 hub 经 bridge 连进来并 host.bind）；
 * 有 client.hub 时（模式 B）主动拨号到 hub。
 */
export async function startAgentRole(opts: {
  home: string;
  config: AoConfig;
  version: string;
  log: (line: string) => void;
  common: Map<string, Handler>;
  /** 覆盖模式 B 的拨号方式（测试用本机 socket）。 */
  open?: (handlers: Map<string, Handler>) => Promise<RpcPeer>;
}): Promise<AgentRoleHandle & { server: RpcServer }> {
  const { RpcHubApi } = await import('../agent-host/rpc-hub-api.ts');
  const { createAgentRunner } = await import('../agent-host/runner.ts');
  const { config, log } = opts;
  const name = config.agent?.name ?? config.origin;
  const remote = config.client.hub;
  let open = opts.open;
  if (open === undefined && remote !== undefined) {
    const spec = { host: remote.ssh, home: remote.home ?? '~/.pi/always-on', node: remote.node ?? 'auto' };
    open = async (handlers) => {
      const cli = await ensureRemoteBundle(spec, dirname(dirname(runtimePaths().aoExec)), log);
      return sshOpener({ host: spec.host, remoteCommand: remoteBridgeCommand(spec, cli, 'hub') }, 'hub', (line) => log(`[agent] ssh ${spec.host}: ${line}`), handlers)();
    };
  }
  const api = new RpcHubApi({ host: name, ...(open === undefined ? {} : { open }), log });
  for (const [k, v] of opts.common) api.handlers.set(k, v);
  const storageDir = config.agent?.storageDir ?? join(opts.home, 'agent');
  const runner = createAgentRunner({ api, storageDir, version: opts.version, log });
  api.handlers.set('agent.info', () => runner.status());
  await runner.start();
  const server = await listen(socketAddress(opts.home, 'agent'), api.handlers);
  api.start();
  log(`[agent] role ready name=${name} storage=${storageDir} mode=${open === undefined ? 'A (waiting for the hub)' : `B (dialing ${remote?.ssh ?? 'hub'})`}`);
  return {
    server,
    status: () => runner.status(),
    close: async () => {
      api.close();
      await runner.close();
    },
  };
}

/** hub 侧模式 A：保持到一个 agent 宿主的连接；连上后 host.bind，断线指数退避重连。 */
export function agentPeerLink(name: string, open: () => Promise<RpcPeer>, log: (line: string) => void, backoff = { min: 1_000, max: 60_000 }): { close(): void; readonly connected: boolean } {
  let closed = false;
  let peer: RpcPeer | undefined;
  let delay = backoff.min;
  let timer: NodeJS.Timeout | undefined;
  const schedule = (): void => {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void connect();
    }, delay);
    timer.unref();
    delay = Math.min(delay * 2, backoff.max);
  };
  const connect = async (): Promise<void> => {
    if (closed) return;
    try {
      const p = await open();
      if (closed) {
        p.close();
        return;
      }
      peer = p;
      p.once('close', () => {
        if (peer === p) peer = undefined;
        log(`[agent] link to ${name} closed`);
        schedule();
      });
      await p.call('host.bind', {}, { timeoutMs: 30_000 });
      delay = backoff.min;
      log(`[agent] link to ${name} up`);
    } catch (error) {
      log(`[agent] link to ${name} failed: ${error instanceof Error ? error.message : String(error)}`);
      peer?.close();
      schedule();
    }
  };
  void connect();
  return {
    close: () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      peer?.close();
    },
    get connected() {
      return peer !== undefined && !peer.isClosed;
    },
  };
}

/** 模式 A 的打开方式：ssh bridge 或本机 socket（peer.socket）。 */
export function agentPeerOpener(name: string, peer: { ssh?: string; home?: string; node?: string; socket?: string }, handlers: ReadonlyMap<string, Handler>, log: (line: string) => void): () => Promise<RpcPeer> {
  if (peer.ssh !== undefined) {
    const remote = { host: peer.ssh, home: peer.home ?? '~/.pi/always-on', node: peer.node ?? 'auto' };
    return async () => {
      const cli = await ensureRemoteBundle(remote, dirname(dirname(runtimePaths().aoExec)), log);
      // bundle 不含 pi-durable 等依赖（代码分割、外部依赖）；agent 角色需要在远端补装
      await ensureRemoteAgentDeps(remote, localPackageVersions(packageRoot()), log);
      return sshOpener({ host: remote.host, remoteCommand: remoteBridgeCommand(remote, cli, 'agent') }, name, (line) => log(`[agent] ${name} ssh: ${line}`), handlers)();
    };
  }
  if (peer.socket !== undefined) {
    const address = peer.socket;
    return () => connectLocal(address, handlers, name);
  }
  throw new Error(`agent peer ${name} needs ssh or socket`);
}
