// daemon：在一个进程里按配置启用 hub / exec 角色（design.md §3、§16）。
// 这是组装层，可以同时引用内核与领域包。

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { InstanceLock } from '../kernel/common/lock.ts';
import { loadConfig, type AoConfig } from '../kernel/common/config.ts';
import { ensureRemoteBundle, remoteBridgeCommand } from '../kernel/common/deploy.ts';
import { listen, socketAddress, type Handler, type RpcServer } from '../kernel/rpc/peer.ts';
import { HubService } from '../kernel/hub/service.ts';
import { inProcessOpener, localSocketOpener, sshOpener, type PeerOpener } from '../kernel/hub/peers.ts';
import type { Channel } from '../kernel/hub/interfaces.ts';
import { ExecService } from '../packs/research/exec/service.ts';
import { createMonitor } from '../packs/research/exec/monitor.ts';
import { ResearchHubPack } from '../packs/research/hub-pack.ts';
import { feishuChannelFromConfig } from '../kernel/channels/feishu/channel.ts';
import { runtimePaths } from './paths.ts';

export const VERSION = process.env['PI_AO_VERSION'] ?? '0.1.0-dev';

export function hhmmss(d = new Date()): string {
  return d.toTimeString().slice(0, 8);
}

export function makeLogger(): (line: string) => void {
  return (line) => {
    process.stdout.write(`${hhmmss()} ${line}\n`);
  };
}

/** 控制台渠道：把发件箱消息写进 daemon 日志。飞书渠道之后接入同一接口。 */
export class ConsoleChannel implements Channel {
  readonly name = 'console';
  readonly #log: (line: string) => void;
  constructor(log: (line: string) => void) {
    this.#log = log;
  }
  async send(card: { severity: string; title: string; body: string }): Promise<string | undefined> {
    this.#log(`[notify] ${card.severity} ${card.title}${card.body.length > 0 ? ` | ${card.body.replace(/\n/g, ' | ')}` : ''}`);
    return undefined;
  }
}

export interface Daemon {
  config: AoConfig;
  hub?: HubService;
  exec?: ExecService;
  servers: RpcServer[];
  shutdown(reason: string): Promise<void>;
}

export async function startDaemon(home: string, log: (line: string) => void = makeLogger()): Promise<Daemon> {
  const config = loadConfig(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const locks: InstanceLock[] = [];
  const servers: RpcServer[] = [];
  const paths = runtimePaths();
  log(`=== pi-always-on daemon start ${new Date().toISOString()} | ${VERSION} | host=${hostname()} pid=${process.pid} roles=${config.roles.join(',')} home=${home} ===`);

  let exec: ExecService | undefined;
  let hub: HubService | undefined;
  let agent: { close(): Promise<void> } | undefined;
  const common = (role: string): Map<string, Handler> =>
    new Map<string, Handler>([
      ['daemon.info', () => ({ role, version: VERSION, host: hostname(), pid: process.pid, home, roles: config.roles })],
      ['daemon.shutdown', () => {
        setImmediate(() => void daemon.shutdown('requested'));
        return { ok: true };
      }],
    ]);

  try {
    if (config.roles.includes('exec')) {
      locks.push(InstanceLock.acquire(join(home, 'exec.lock')));
      const execConfig: ConstructorParameters<typeof ExecService>[0] = {
        origin: config.origin,
        dbPath: join(home, 'exec.db'),
        runsRoot: config.exec.runsRoot,
        launchers: config.exec.launchers,
        aoExec: { node: config.exec.execNode, script: paths.aoExec },
        logLibDir: paths.logLibDir,
        tickMs: config.exec.tickMs,
        settleMs: config.exec.settleMs,
        monitor: createMonitor({ runsRoot: config.exec.runsRoot }),
      };
      if (config.exec.maxActiveSchedulerJobs !== undefined) execConfig.maxActiveSchedulerJobs = config.exec.maxActiveSchedulerJobs;
      exec = new ExecService(execConfig);
      const handlers = new Map([...common('exec'), ...exec.handlers()]);
      servers.push(await listen(socketAddress(home, 'exec'), handlers));
      exec.start();
      log(`[exec] ready origin=${config.origin} fs=${exec.store.opened.fs.name}/${exec.store.opened.journalMode} runs=${config.exec.runsRoot}`);
    }
    if (config.roles.includes('hub')) {
      locks.push(InstanceLock.acquire(join(home, 'hub.lock')));
      const execs: Record<string, PeerOpener> = {};
      if (exec !== undefined) execs[config.origin] = inProcessOpener(exec.handlers(), config.origin);
      for (const [name, peer] of Object.entries(config.hub.peers)) {
        if (peer.ssh !== undefined) {
          const remote = { host: peer.ssh, home: peer.home ?? '~/.pi/always-on', node: peer.node ?? 'auto' };
          const onStderr = (line: string): void => log(`[peer] ${name} ssh: ${line}`);
          execs[name] = async () => {
            const cli = await ensureRemoteBundle(remote, dirname(dirname(paths.aoExec)), log);
            return sshOpener({ host: remote.host, remoteCommand: remoteBridgeCommand(remote, cli, 'exec') }, name, onStderr)();
          };
        } else if (peer.socket !== undefined) {
          execs[name] = localSocketOpener(peer.socket, name);
        }
      }
      const channels: Channel[] = [];
      if (config.hub.channels.console !== false) channels.push(new ConsoleChannel(log));
      // 飞书（D18、D33）：状态持久化在 hub 数据库，daemon 重启后旧卡片的按钮仍可用
      let hubRef: HubService | undefined;
      if (config.hub.channels.feishu !== undefined) {
        try {
          channels.push(
            feishuChannelFromConfig(config.hub.channels.feishu, {
              log,
              store: {
                get: (key) => hubRef?.store.kvGet('feishu', key),
                set: (key, value) => hubRef?.store.kvSet('feishu', key, value),
              },
            }),
          );
        } catch (error) {
          log(`[hub] feishu channel disabled: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const hubConfig: ConstructorParameters<typeof HubService>[0] = {
        dbPath: join(home, 'hub.db'),
        execs,
        defaultExec: config.hub.defaultExec,
        packs: [new ResearchHubPack()],
        channels,
        agentEnabled: config.hub.agentEnabled,
        idleAwayMs: config.hub.idleAwayMinutes * 60_000,
        handoffGraceMs: config.hub.handoffGraceMinutes * 60_000,
        tickMs: Math.min(2_000, config.exec.tickMs),
        log,
      };
      if (config.hub.quietHours !== undefined) hubConfig.quietHours = config.hub.quietHours;
      if (config.hub.reports !== undefined) hubConfig.reports = config.hub.reports;
      hub = new HubService(hubConfig);
      hubRef = hub;
      servers.push(await listen(socketAddress(home, 'hub'), new Map([...common('hub'), ...hub.handlers()])));
      await hub.start();
      // 后台 agent（pi-durable）：按需加载，exec-only 的部署不需要它
      const agentCfg = config.hub.agent;
      if (agentCfg?.enabled === true && (agentCfg.host ?? 'self') === 'self') {
        try {
          if (agentCfg.models === undefined) throw new Error('hub.agent.models.default is required');
          const { createAgentHost } = await import('../agent-host/host.ts');
          const { inProcessAgentHubApi } = await import('./agent-hub-api.ts');
          const hostConfig: Parameters<typeof createAgentHost>[0] = {
            storageDir: agentCfg.storageDir ?? join(home, 'agent'),
            models: agentCfg.models as Parameters<typeof createAgentHost>[0]['models'],
          };
          if (agentCfg.dailyBudgetUsd !== undefined) hostConfig.dailyBudgetUsd = agentCfg.dailyBudgetUsd;
          if (agentCfg.maxWakesPerTaskPerDay !== undefined) hostConfig.maxWakesPerTaskPerDay = agentCfg.maxWakesPerTaskPerDay;
          if (agentCfg.runTimeoutMinutes !== undefined) hostConfig.runTimeoutMs = agentCfg.runTimeoutMinutes * 60_000;
          const host = createAgentHost(hostConfig, inProcessAgentHubApi(hub));
          await host.start();
          agent = host;
          hub.agent = host;
          log(`[agent] ready storage=${hostConfig.storageDir} model=${agentCfg.models.default.model}`);
        } catch (error) {
          log(`[agent] FAILED to start: ${error instanceof Error ? error.message : String(error)} (events go to digests)`);
          agent = undefined;
        }
      }
      log(`[hub] ready execs=${Object.keys(execs).join(',') || '(none)'} default=${config.hub.defaultExec}`);
    }
  } catch (error) {
    for (const l of locks) l.release();
    throw error;
  }

  let stopping = false;
  const daemon: Daemon = {
    config,
    servers,
    async shutdown(reason: string) {
      if (stopping) return;
      stopping = true;
      log(`[daemon] shutting down (${reason})`);
      for (const s of servers) await s.close();
      await agent?.close();
      await hub?.close();
      exec?.close();
      for (const l of locks) l.release();
      log(`=== pi-always-on daemon stopped | ${reason} ===`);
    },
  };
  if (hub !== undefined) daemon.hub = hub;
  if (exec !== undefined) daemon.exec = exec;
  return daemon;
}
