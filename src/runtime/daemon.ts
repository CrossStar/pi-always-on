// daemon：在一个进程里按配置启用 hub / exec 角色（design.md §3、§16）。
// 这是组装层，可以同时引用内核与领域包；领域包只经 packs/registry.ts 接入（config.json 的 packs 选择加载哪些）。

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFileAtomic } from '../kernel/common/atomic-file.ts';
import { dirname, join } from 'node:path';
import { hostname } from 'node:os';
import { InstanceLock } from '../kernel/common/lock.ts';
import { loadConfig, resolveExtensions, type AoConfig, configWarnings } from '../kernel/common/config.ts';
import { ensureRemoteBundle, remoteBridgeCommand } from '../kernel/common/deploy.ts';
import { listen, RpcError, RpcErrorCode, socketAddress, type Handler, type RpcServer } from '../kernel/rpc/peer.ts';
import { HubService, PI_ONLY_METHODS } from '../kernel/hub/service.ts';
import { startLoopLagMonitor } from './loop-lag.ts';
import { localAsrFromCommand } from '../kernel/channels/feishu/local-asr.ts';
import { ASR_INSTALL_COMMAND, asrInstalled, asrPaths, defaultAsrCommand } from './asr.ts';
import { KNOWN_EXTENSIONS, notEnabledError, REMOTE_COMPUTE } from '../kernel/hub/extensions.ts';
import { startGateway, type Gateway } from '../kernel/gateway/server.ts';
import { DesktopChannel } from '../kernel/gateway/desktop-channel.ts';
import { RelayHub, type RelayExecHooks } from '../kernel/relay/hub-relay.ts';
import { ExecNode, loadExecNodeState } from '../kernel/relay/exec-node.ts';
import { EXEC_OFFLINE_MESSAGE } from '../kernel/hub/exec-queue.ts';
import { fetchVia, parseProxy, redactProxy, resolveProxy, testProxy, webSocketVia } from '../kernel/net/proxy.ts';
import { RelayChannel } from '../kernel/relay/channel.ts';
import { resolveId } from '../kernel/common/ids.ts';
import { METHODS, PROTOCOL_V1 } from '../sdk/protocol.ts';
import { inProcessOpener, localSocketOpener, sshOpener, type ExecKind, type PeerOpener } from '../kernel/hub/peers.ts';
import type { Channel } from '../kernel/hub/interfaces.ts';
// 作业执行（run.submit、jobs.*）是内核能力；实现历史上放在 research 包的目录里，不随 research 包的开关变化
import { ExecService } from '../packs/research/exec/service.ts';
import { createMonitor } from '../packs/research/exec/monitor.ts';
import { packExecHandlers, selectPacks, type PackDef } from '../packs/registry.ts';
import { PluginRuntime } from '../kernel/plugins/runtime.ts';
import { ModelSettings, type ModelChoice } from '../kernel/models/settings.ts';
import { modelHandlers } from '../kernel/models/handlers.ts';
import { notEnabledHandler } from '../kernel/hub/packs.ts';
import { feishuChannelFromConfig } from '../kernel/channels/feishu/channel.ts';
import { currentBundleSha, packageRoot, runtimePaths } from './paths.ts';
import { loadSecrets, saveSecret } from './secrets.ts';
import { agentRpcHandlers } from './agent-rpc.ts';
import { agentModelView, nextAgentModel, resolveAgentModel, type DocsChoice } from './agent-model.ts';
import { AgentShells, agentToolHandlers } from '../kernel/exec/agent-tools.ts';
import { agentPeerLink, agentPeerOpener, hubAgentHostConfig, startAgentRole, startInProcessAgent } from './agent-role.ts';

export const VERSION = process.env['PI_AO_VERSION'] ?? '0.1.0-dev';

/** 远端 exec 的打开方式：通过 ssh 部署 bundle，再经 bridge 连到远端 exec。 */
function sshExecOpener(name: string, peer: { ssh: string; home?: string; node?: string }, daemonLog: (line: string) => void): PeerOpener {
  const remote = { host: peer.ssh, home: peer.home ?? '~/.pi/always-on', node: peer.node ?? 'auto' };
  const onStderr = (line: string): void => daemonLog(`[peer] ${name} ssh: ${line}`);
  return async () => {
    const cli = await ensureRemoteBundle(remote, dirname(dirname(runtimePaths().aoExec)), daemonLog);
    return sshOpener({ host: remote.host, remoteCommand: remoteBridgeCommand(remote, cli, 'exec') }, name, onStderr)();
  };
}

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
  /** 手机中继（config.relay；未配置时仍存在，只能列出与吊销设备）。 */
  relay?: RelayHub;
  /** 本机作为执行节点经中继连到某个 hub（T3；<home>/relay/exec-node.json 存在时）。 */
  execNode?: ExecNode;
  servers: RpcServer[];
  shutdown(reason: string): Promise<void>;
}

export interface DaemonOptions {
  /** 额外注册的领域包（内嵌使用与测试；内置包见 packs/registry.ts）。是否加载仍由 config.json 的 packs 决定。 */
  extraPacks?: readonly PackDef[];
}

export async function startDaemon(home: string, log: (line: string) => void = makeLogger(), options: DaemonOptions = {}): Promise<Daemon> {
  const config = loadConfig(home);
  for (const w of configWarnings.splice(0)) log(`[config] ${w}`);
  const extraPacks = options.extraPacks ?? [];
  const packSel = selectPacks(config.packs, extraPacks);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const locks: InstanceLock[] = [];
  const servers: RpcServer[] = [];
  const paths = runtimePaths();
  log(`=== pi-always-on daemon start ${new Date().toISOString()} | ${VERSION} | host=${hostname()} pid=${process.pid} roles=${config.roles.join(',')} home=${home} ===`);
  const secrets = loadSecrets(home);
  if (secrets.skipped !== undefined) log(`[daemon] secrets.env ignored: ${secrets.skipped}`);
  else if (secrets.loaded.length > 0) log(`[daemon] secrets.env: ${secrets.loaded.length} variable(s) loaded (${secrets.loaded.join(', ')})`);

  let exec: ExecService | undefined;
  let execHandlers: Map<string, Handler> | undefined;
  let agentShells: AgentShells | undefined;
  let hub: HubService | undefined;
  let relay: RelayHub | undefined;
  let execNode: ExecNode | undefined;
  let agent: { close(): Promise<void> } | undefined;
  const agentLinks: { close(): void }[] = [];
  const common = (role: string): Map<string, Handler> =>
    new Map<string, Handler>([
      ['daemon.info', () => ({ role, version: VERSION, bundle: currentBundleSha(), host: hostname(), pid: process.pid, home, roles: config.roles })],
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
      // 各领域包的执行端方法（例如 docs 的批次目录、文件预览）与作业方法合在一张表里；执行端总是注册全部包的方法
      const packExec = packExecHandlers({ home, env: process.env, node: config.exec.execNode, paths: { aoBatch: paths.aoBatch, pluginsDir: paths.pluginsDir }, log }, extraPacks);
      // 插件工具运行时（D44）：插件文件按哈希同步到 <home>/plugins/<id>/<hash>/，Python 工具用 uv、Node 工具用 execNode
      const pluginRuntime = new PluginRuntime({ home, node: config.exec.execNode, log });
      // 工作区 agent 的文件与命令原语（D46）也在这张表里：hub 核对策略后经同一条 exec RPC 调用
      agentShells = new AgentShells();
      execHandlers = new Map([...exec.handlers(), ...packExec, ...pluginRuntime.handlers(), ...agentToolHandlers(agentShells)]);
      const handlers = new Map([...common('exec'), ...execHandlers]);
      servers.push(await listen(socketAddress(home, 'exec'), handlers));
      exec.start();
      log(`[exec] ready origin=${config.origin} fs=${exec.store.opened.fs.name}/${exec.store.opened.journalMode} runs=${config.exec.runsRoot}`);
      // 执行节点（T3）：已用 `exec join` 配对过就经中继主动连到 hub。hub 能调的方法与 ssh bridge 相同，但不能关闭本机 daemon
      const nodeState = loadExecNodeState(home);
      if (nodeState !== undefined) {
        const info = handlers.get('daemon.info');
        const nodeHandlers = new Map<string, Handler>([...(info === undefined ? [] : [['daemon.info', info] as const]), ...execHandlers]);
        execNode = new ExecNode({
          home,
          state: nodeState,
          handlers: nodeHandlers,
          version: VERSION,
          log,
          createSocket: webSocketVia(() => config.relay?.proxy ?? config.proxy),
        });
        await execNode.start();
      }
    }
    if (config.roles.includes('hub')) {
      locks.push(InstanceLock.acquire(join(home, 'hub.lock')));
      const execs: Record<string, PeerOpener> = {};
      const execKinds: Record<string, ExecKind> = {};
      if (execHandlers !== undefined) {
        execs[config.origin] = inProcessOpener(execHandlers, config.origin);
        execKinds[config.origin] = 'local';
      }
      const execCwds: Record<string, string> = {};
      for (const [name, peer] of Object.entries(config.hub.peers)) {
        // agent 宿主（模式 A）不是 exec：在 hub 启动后单独连接
        if (peer.roles !== undefined && !peer.roles.includes('exec')) continue;
        if (typeof peer.cwd === 'string' && peer.cwd !== '') execCwds[name] = peer.cwd;
        if (peer.ssh !== undefined) {
          execs[name] = sshExecOpener(name, { ssh: peer.ssh, ...(peer.home === undefined ? {} : { home: peer.home }), ...(peer.node === undefined ? {} : { node: peer.node }) }, log);
          execKinds[name] = 'ssh';
        } else if (peer.socket !== undefined) {
          execs[name] = localSocketOpener(peer.socket, name);
          execKinds[name] = 'socket';
        }
      }
      const channels: Channel[] = [];
      if (config.hub.channels.console !== false) channels.push(new ConsoleChannel(log));
      // 桌面通知：推给已连接的图形客户端（网关启动后才有连接）
      let gatewayRef: Gateway | undefined;
      const desktop = config.gateway.enabled ? new DesktopChannel(() => [...(gatewayRef?.peers ?? [])].filter((p) => p.state.get('clientClass') === 'local-ui')) : undefined;
      if (desktop !== undefined) channels.push(desktop);
      // 手机（中继，gateway.md §9）：密封通知 + 只带密封摘要的 wake；角标为待处理审批数
      let relayRef: RelayHub | undefined;
      // 出站代理（config.proxy；未设置时看 HTTPS_PROXY / ALL_PROXY）：运行中可改，所以都通过取值函数读取
      let proxySetting: string | undefined = config.proxy;
      const applyProxyEnv = (): void => {
        // ao-batch 等子进程继承 daemon 的环境变量，从 AO_PROXY 读设置
        if (proxySetting === undefined) delete process.env['AO_PROXY'];
        else process.env['AO_PROXY'] = proxySetting;
      };
      applyProxyEnv();
      const relayProxy = (): string | undefined => config.relay?.proxy ?? proxySetting;
      let hubRef: HubService | undefined;
      if (config.relay !== undefined) {
        channels.push(
          new RelayChannel({ notifyDevices: (n, o) => relayRef?.notifyDevices(n, o) ?? 0 }, () => hubRef?.store.approvals('pending').length ?? 0),
        );
      }
      // 飞书（D18、D33）：状态持久化在 hub 数据库，daemon 重启后旧卡片的按钮仍可用
      if (config.hub.channels.feishu !== undefined) {
        try {
          channels.push(
            feishuChannelFromConfig(config.hub.channels.feishu, {
              log,
              // 飞书发来的图片、文件：存在 hub 数据目录下（只保存，不执行）
              mediaDir: join(home, 'inbox-media'),
              // 本地语音识别（默认 asr = local）：hub.channels.feishu.asrCommand；没写时用 `ao asr install` 装好的 faster-whisper。
              // 每条语音检查一次装好没有，装好后不用重启；没装时第一次收到语音提示安装命令
              ...localAsrOptions(config.hub.channels.feishu['asrCommand'], home),
              ...(cheatsheetPath() === undefined ? {} : { cheatsheet: cheatsheetPath()! }),
              store: {
                get: (key) => hubRef?.store.kvGet('feishu', key),
                set: (key, value) => hubRef?.store.kvSet('feishu', key, value),
                entries: (prefix) => hubRef?.store.kvEntries('feishu', prefix) ?? [],
              },
            }),
          );
        } catch (error) {
          log(`[hub] feishu channel disabled: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // 写 config.json（原子替换）：先按 mutate 改原始 JSON；配置里还没有 extensions 时一并写入当前开关（V4 迁移的结果在这时落盘）
      const writeConfig = (mutate: (raw: Record<string, unknown>) => void): void => {
        const file = join(home, 'config.json');
        const raw = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) as Record<string, unknown>;
        mutate(raw);
        if (raw['extensions'] === undefined && hubRef !== undefined) raw['extensions'] = hubRef.extensions.snapshot();
        writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
      };
      // 模型设置（服务商、key、选中的模型；docs.models.*）属于内核：agent 也用它，不随 docs 包的开关消失
      // 批量处理跟随 agent 时读 hub.agent.model（运行中 agent.model.set 改的是 config.hub.agent）
      const agentModelChoice = (): { provider?: string | undefined; model?: string | undefined } | undefined => (config.hub.agent?.models === undefined ? config.hub.agent?.model : undefined);
      const models = new ModelSettings({
        home,
        env: process.env,
        saveSecret: (key, value) => saveSecret(home, key, value),
        fetchImpl: fetchVia(() => proxySetting),
        agentModel: agentModelChoice,
      });
      // 领域包（config.json 的 packs；默认 research、docs）
      const packs = packSel.enabled.flatMap((d) => (d.hub === undefined ? [] : [d.hub({ home, env: process.env, models, saveSecret: (key, value) => saveSecret(home, key, value), fetchImpl: fetchVia(() => proxySetting), agentModel: agentModelChoice, log })]));
      log(`[hub] packs ${packSel.enabled.map((d) => d.name).join(',') || '(none)'}${packSel.disabled.length > 0 ? ` (not loaded: ${packSel.disabled.map((d) => d.name).join(',')})` : ''}`);
      /** 没加载的包的 agent 工具：不给工作区 agent。 */
      const hiddenTools = packSel.disabled.flatMap((d) => [...(d.agentTools ?? [])]);
      const hubConfig: ConstructorParameters<typeof HubService>[0] = {
        dbPath: join(home, 'hub.db'),
        execs,
        execKinds,
        execCwds,
        defaultExec: config.hub.defaultExec,
        workspaceDirName: config.hub.workspaceDirName,
        ...(exec === undefined ? {} : { localExec: config.origin }),
        packs,
        // 插件（D44）：内置插件随 bundle 发布（dist/plugins，开发时为仓库的 plugins/），安装的在 <home>/plugins
        // 清单写了 "x-platform": true 的内置插件（core-docs：读资料、按模板填写、取数）是平台能力：每个工作区都启用、不能停用、
        // 不列在插件里；领域插件（例如 ao-desk/examples/plugins/power-econ）由用户自己安装，默认不启用
        plugins: { home, builtinDirs: [paths.pluginsDir] },
        // 扩展开关（V4）：config.json 为准；没写时按迁移规则推断（配置里的远程执行端、launcher；hub 启动时再看包的状态）
        extensions: resolveExtensions(config, KNOWN_EXTENSIONS.map((e) => e.id)),
        persistExtensions: (snapshot) =>
          writeConfig((raw) => {
            raw['extensions'] = { ...((raw['extensions'] as Record<string, unknown> | undefined) ?? {}), ...snapshot };
          }),
        channels,
        agentEnabled: config.hub.agentEnabled,
        ...(config.hub.idleAwayMinutes > 0 ? { idleAwayMs: config.hub.idleAwayMinutes * 60_000 } : {}),
        ...(config.hub.notify === undefined ? {} : { notify: config.hub.notify }),
        handoffGraceMs: config.hub.handoffGraceMinutes * 60_000,
        tickMs: Math.min(2_000, config.exec.tickMs),
        log,
      };
      if (config.hub.quietHours !== undefined) hubConfig.quietHours = config.hub.quietHours;
      if (config.hub.reports !== undefined) hubConfig.reports = config.hub.reports;
      hubConfig.agentSnapshotDir = join(home, 'agent-snapshots');
      // 工作区 agent 的 pi 工具集（D46）：路径范围、bash 策略与 web 每次调用时读（agent.model.set 等改了 config.hub.agent 也生效）
      hubConfig.agentTools = () => {
        const a = config.hub.agent;
        const sandbox = config.hub.sandbox === undefined ? {} : { sandbox: config.hub.sandbox };
        return a === undefined ? sandbox : { ...(a.toolPolicy === undefined ? {} : { toolPolicy: a.toolPolicy }), ...(a.extraRoots === undefined ? {} : { extraRoots: a.extraRoots }), ...(a.web === undefined ? {} : { web: a.web }), ...sandbox };
      };
      hubConfig.webFetch = fetchVia(() => proxySetting);
      // 群成员的额度与审计保留天数（hub.members）
      hubConfig.memberControls = () => config.hub.members;
      hubConfig.autoApprove = () => config.hub.autoApprove;
      hubConfig.webProxied = (url) => resolveProxy(url, proxySetting) !== undefined;
      // agent 单独选的厂商（D46）：预设与用户自定义的都由模型设置解析（接口格式、能否看图、请求头）
      const docsChoice: DocsChoice = (provider, model, baseUrl) => {
        try {
          return models.resolve({ provider, ...(model === undefined ? {} : { model }), ...(baseUrl === undefined ? {} : { baseUrl }) });
        } catch (error) {
          if (/unknown provider/.test(error instanceof Error ? error.message : String(error))) return undefined;
          throw error;
        }
      };
      // 每次接任时重算：没有 hub.agent.models 时用 docs.models.set 设的模型（运行中改了也生效）
      hubConfig.agentHostConfigFn = () => {
        let docsModel: ModelChoice | undefined;
        try {
          docsModel = models.configured();
        } catch {
          docsModel = undefined;
        }
        const hostConfig = hubAgentHostConfig(config.hub.agent, docsModel, docsChoice);
        if (hostConfig !== undefined && hiddenTools.length > 0) hostConfig['hiddenTools'] = hiddenTools;
        return hostConfig;
      };
      if (config.hub.agent?.requestWindowMinutes !== undefined) hubConfig.agentRequestWindowMs = config.hub.agent.requestWindowMinutes * 60_000;
      if (config.hub.agent?.maxAutoWakes !== undefined) hubConfig.agentAutoWakeCap = config.hub.agent.maxAutoWakes;
      {
        const tc = config.hub.agent?.triggers;
        if (tc !== undefined) {
          hubConfig.triggers = {
            ...(typeof tc.pollSeconds === 'number' && tc.pollSeconds >= 5 ? { pollMs: tc.pollSeconds * 1_000 } : {}),
            ...(typeof tc.minUrlMinutes === 'number' && tc.minUrlMinutes >= 60 ? { minUrlEveryMs: tc.minUrlMinutes * 60_000 } : {}),
          };
        }
      }
      if (config.hub.agent?.offlineReminderMinutes !== undefined) hubConfig.agentOfflineReminderMs = config.hub.agent.offlineReminderMinutes * 60_000;
      hub = new HubService(hubConfig);
      hubRef = hub;
      const hubForPeers = hub;
      // 设备配对与设备 RPC（主设备 remote-owner、普通设备 remote-device）：setup.devices.* 并入 handler 表（本人级调用方可用）
      let hubHandlersRef: ReadonlyMap<string, Handler> = new Map();
      let hubServerRef: RpcServer | undefined;
      let relayForExecs: RelayHub | undefined;
      // 主动连出的执行节点（T3）：每台已配对的电脑是一个 exec，传输是它当前的中继会话
      const relayExecOpener =
        (name: string): PeerOpener =>
        async () => {
          const p = relayForExecs?.execPeer(name);
          if (p === undefined) throw new RpcError(RpcErrorCode.execOffline, EXEC_OFFLINE_MESSAGE, { exec: name });
          return p;
        };
      const execHooks: RelayExecHooks = {
        nameTaken: (name) => name === 'local' || (hubForPeers.links.has(name) && hubForPeers.execKind(name) !== 'relay'),
        onPaired: (name, o) => {
          try {
            hubForPeers.registerExec(name, relayExecOpener(name), 'relay');
          } catch (error) {
            log(`[peer] exec node ${name}: ${error instanceof Error ? error.message : String(error)}`);
            return;
          }
          // 默认 exec：配对时要求的，或 hub 自己没有 exec、默认 exec 又不存在时（托管的值守机器）
          const current = hubForPeers.config.defaultExec;
          if (!o.restored && (o.makeDefault || (hubForPeers.config.localExec === undefined && (current === name || !hubForPeers.links.has(current))))) {
            if (current !== name) {
              hubForPeers.config.defaultExec = name;
              writeConfig((rawCfg) => {
                const raw = rawCfg as { hub?: { defaultExec?: string } };
                raw.hub ??= {};
                raw.hub.defaultExec = name;
              });
              log(`[peer] ${name} is now the default exec`);
            }
          }
        },
        onRevoked: (name) => hubForPeers.removeExec(name),
        onUp: (name) => void hubForPeers.execUp(name, () => relayForExecs?.execPeer(name) !== undefined),
        onDown: (name, reason) => log(`[relay] exec ${name} offline (${reason})`),
      };
      relay = new RelayHub({
        home,
        db: hub.store.db,
        ...(config.relay === undefined ? {} : { url: config.relay.url }),
        hubName: hostname(),
        handlers: () => hubHandlersRef,
        execs: execHooks,
        approvals: {
          lookup: (id) => {
            const resolved = resolveId(id, hubForPeers.store.approvals().map((a) => a.id)) ?? id;
            const a = hubForPeers.store.approval(resolved);
            return a === undefined ? undefined : { id: a.id, kind: a.kind };
          },
          answer: (id, decision, via, owner) => hubForPeers.answerApproval(id, decision, via, { owner }),
        },
        hubInfo: () => ({ version: VERSION, host: hostname(), origin: config.origin, pid: process.pid }),
        notifyLocal: (method, params) => {
          for (const p of gatewayRef?.peers ?? []) if (p.state.get('clientClass') === 'local-ui' && !p.isClosed) p.notify(method, params);
          // 本机 socket 上的客户端（pi 与命令行 `devices pair`）也收到配对请求
          if (method === 'devices.pairing') for (const p of hubServerRef?.peers ?? []) if (!p.isClosed) p.notify(method, params);
        },
        protocol: PROTOCOL_V1,
        createSocket: webSocketVia(relayProxy),
        log,
      });
      relayRef = relay;
      relayForExecs = relay;
      // 已配对的执行节点先登记为 exec（离线状态），再启动 hub：到点的定时器要能认出它们并排队
      for (const d of relay.store.active()) if (d.kind === 'exec' && d.sessionKey.length > 0) execHooks.onPaired(d.name, { restored: true, makeDefault: false });
      // 任务对话的新消息（W2）也推给手机（密封通知，不发 wake）；已订阅事件的设备会话（主设备）从订阅收到
      const relayForMessages = relay;
      hub.signals.on('agent.message', (m: unknown) => relayForMessages.broadcast('agent.message', m));
      // /ao peers add：运行时加入远端 exec，先部署并连通，成功后才写进 config.json
      const peersAdd: Handler = async (p) => {
        const q = (p ?? {}) as { name?: unknown; ssh?: unknown; home?: unknown; node?: unknown; cwd?: unknown; makeDefault?: unknown };
        const name = String(q.name ?? '');
        const ssh = String(q.ssh ?? '');
        if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new RpcError(RpcErrorCode.invalidParams, 'peer name must be 1–40 letters, digits, . _ -');
        if (!/^[A-Za-z0-9_.@:-]+$/.test(ssh) || ssh.startsWith('-')) throw new RpcError(RpcErrorCode.invalidParams, 'ssh must be an ssh host alias or user@host');
        // ssh 机器属于“远程计算”扩展（V4）
        if (!hubForPeers.extensionEnabled(REMOTE_COMPUTE)) throw notEnabledError(REMOTE_COMPUTE);
        if (q.cwd !== undefined && (typeof q.cwd !== 'string' || !q.cwd.startsWith('/'))) throw new RpcError(RpcErrorCode.invalidParams, 'cwd must be an absolute path on that machine');
        const spec: { ssh: string; home?: string; node?: string; cwd?: string } = { ssh };
        if (typeof q.home === 'string') spec.home = q.home;
        if (typeof q.node === 'string') spec.node = q.node;
        const r = await hubForPeers.addExec(name, sshExecOpener(name, { ssh: spec.ssh, ...(spec.home === undefined ? {} : { home: spec.home }), ...(spec.node === undefined ? {} : { node: spec.node }) }, log));
        if (!r.ok) return { ok: false, error: r.error, saved: false };
        if (typeof q.cwd === 'string') {
          spec.cwd = q.cwd;
          hubForPeers.config.execCwds = { ...(hubForPeers.config.execCwds ?? {}), [name]: q.cwd };
        }
        writeConfig((rawCfg) => {
          const raw = rawCfg as { hub?: { peers?: Record<string, unknown>; defaultExec?: string } };
          raw.hub ??= {};
          raw.hub.peers = { ...(raw.hub.peers ?? {}), [name]: spec };
          if (q.makeDefault === true) {
            raw.hub.defaultExec = name;
            hubForPeers.config.defaultExec = name;
          }
        });
        log(`[peer] ${name} added (ssh ${ssh})${q.makeDefault === true ? ' as default exec' : ''}`);
        return { ok: true, saved: true, default: q.makeDefault === true };
      };
      // 网络代理设置（local-ui / pi；手机不可用）：读取、保存（写 config.json 并立即生效）、测试
      // 工作区 agent 的模型（D46，本人级；手机不能调用）：hub.agent.model 写进 config.json，在线的宿主用新配置重启
      const docsModelNow = (): ModelChoice | undefined => {
        try {
          return models.configured();
        } catch {
          return undefined;
        }
      };
      const agentModelGet: Handler = (_p, ctx) => {
        if (ctx.peer.state.has('agentConn')) throw new RpcError(RpcErrorCode.denied, 'agent hosts cannot read the agent model settings');
        return agentModelView(config.hub.agent, docsModelNow(), docsChoice);
      };
      const agentModelSet: Handler = async (p, ctx) => {
        if (ctx.peer.state.has('agentConn')) throw new RpcError(RpcErrorCode.denied, 'agent hosts cannot change the agent model');
        if (config.hub.agent?.models !== undefined) throw new RpcError(RpcErrorCode.conflict, 'hub.agent.models is set in config.json and takes precedence; remove it to choose the agent model here');
        const q = (p ?? {}) as Record<string, unknown>;
        const next = nextAgentModel(config.hub.agent?.model, q);
        // 批量处理跟随 agent 时，agent 不能再沿用批量处理的模型（互相跟随）
        if ((next?.provider === undefined || next.provider === '') && models.followsAgent()) {
          throw new RpcError(RpcErrorCode.conflict, 'batch processing follows the agent model; give batch processing its own model (docs.models.set) before letting the agent follow it');
        }
        const trial = { ...(config.hub.agent ?? {}), ...(next === undefined ? {} : { model: next }) };
        if (next === undefined) delete trial.model;
        resolveAgentModel(trial, docsModelNow(), docsChoice); // 不完整时报错，不写配置
        writeConfig((rawCfg) => {
          const raw = rawCfg as { hub?: { agent?: Record<string, unknown> } };
          raw.hub ??= {};
          raw.hub.agent ??= {};
          if (next === undefined) delete raw.hub.agent['model'];
          else raw.hub.agent['model'] = next;
        });
        config.hub.agent = trial;
        const applied = await hubForPeers.agentDuty.reconfigure();
        log(`[agent] model set to ${JSON.stringify(next ?? 'docs model')} (${applied.applied ? 'host restarted' : applied.error ?? 'host not running; applies at the next start'})`);
        return { ...agentModelView(config.hub.agent, docsModelNow(), docsChoice), applied: applied.applied };
      };
      const proxyGet: Handler = () => {
        const envProxy = process.env['HTTPS_PROXY'] ?? process.env['https_proxy'] ?? process.env['ALL_PROXY'] ?? process.env['all_proxy'];
        return {
          proxy: redactProxy(proxySetting) ?? null,
          source: proxySetting === undefined ? (envProxy === undefined ? 'none' : 'env') : 'config',
          env: redactProxy(envProxy) ?? null,
          relayOverride: redactProxy(config.relay?.proxy) ?? null,
          effectiveForRelay: config.relay === undefined ? null : (resolveProxy(config.relay.url, relayProxy())?.display ?? 'direct'),
        };
      };
      const proxySet: Handler = (p) => {
        const raw = (p as { proxy?: unknown } | undefined)?.proxy;
        let next: string | undefined;
        if (raw === null || raw === undefined || raw === '') next = undefined;
        else if (raw === 'direct') next = 'direct';
        else if (typeof raw === 'string') {
          try {
            parseProxy(raw);
          } catch (e) {
            throw new RpcError(RpcErrorCode.invalidParams, e instanceof Error ? e.message : String(e));
          }
          next = raw;
        } else throw new RpcError(RpcErrorCode.invalidParams, 'proxy must be a URL, "direct" or null');
        writeConfig((rawCfg) => {
          if (next === undefined) delete rawCfg['proxy'];
          else rawCfg['proxy'] = next;
        });
        proxySetting = next;
        applyProxyEnv();
        relayRef?.reconnectNow();
        log(`[net] proxy ${next === undefined ? 'cleared (environment variables apply)' : next === 'direct' ? 'set to direct' : `set to ${redactProxy(next) ?? ''}`}`);
        return proxyGet(undefined, undefined as never);
      };
      const proxyTest: Handler = async (p) => {
        const q = (p ?? {}) as { proxy?: unknown; target?: unknown };
        const target = typeof q.target === 'string' && /^(https?|wss?):\/\//.test(q.target) ? q.target : (config.relay?.url ?? 'https://api.deepseek.com');
        const candidate = typeof q.proxy === 'string' && q.proxy !== '' ? q.proxy : relayProxy();
        if (candidate === 'direct' || candidate === undefined) {
          const proxy = resolveProxy(target, candidate);
          if (proxy === undefined) return { ok: true, direct: true, target, ms: 0, note: '直连，不经代理' };
          return { ...(await testProxy(proxy, target)), direct: false, target, proxy: proxy.display };
        }
        let proxy;
        try {
          proxy = parseProxy(candidate);
        } catch (e) {
          return { ok: false, direct: false, target, ms: 0, error: e instanceof Error ? e.message : String(e) };
        }
        return { ...(await testProxy(proxy, target)), direct: false, target, proxy: proxy.display };
      };
      // 通知层级、在场时是否推送、闲置多久算离开：立即生效并写回 config.json
      const settingsSet: Handler = (p) => {
        const q = (p ?? {}) as { notifyLevel?: unknown; notifyWhenPresent?: unknown; idleAwayMinutes?: unknown };
        const file = join(home, 'config.json');
        const raw = (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}) as { hub?: { notify?: { level?: string; whenPresent?: boolean }; idleAwayMinutes?: number } };
        raw.hub ??= {};
        if (q.notifyLevel !== undefined) {
          if (q.notifyLevel !== 'critical' && q.notifyLevel !== 'important' && q.notifyLevel !== 'all') throw new RpcError(RpcErrorCode.invalidParams, 'notifyLevel must be critical, important or all');
          raw.hub.notify = { ...(raw.hub.notify ?? {}), level: q.notifyLevel };
          hubForPeers.config.notify = { ...(hubForPeers.config.notify ?? {}), level: q.notifyLevel };
        }
        if (q.notifyWhenPresent !== undefined) {
          const v = q.notifyWhenPresent === true;
          raw.hub.notify = { ...(raw.hub.notify ?? {}), whenPresent: v };
          hubForPeers.config.notify = { ...(hubForPeers.config.notify ?? {}), whenPresent: v };
        }
        if (q.idleAwayMinutes !== undefined) {
          const m = Number(q.idleAwayMinutes);
          if (!Number.isFinite(m) || m < 0 || m > 24 * 60) throw new RpcError(RpcErrorCode.invalidParams, 'idleAwayMinutes must be between 0 and 1440 (0 = never)');
          raw.hub.idleAwayMinutes = m;
          if (m === 0) delete hubForPeers.config.idleAwayMs;
          else hubForPeers.config.idleAwayMs = m * 60_000;
        }
        writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
        return hubForPeers.settings();
      };
      // 飞书上的 ao notify / ao idle 用同一个实现（立即生效并写回 config.json）
      hubConfig.applySettings = (patch) => void settingsSet(patch, undefined as never);
      const hubHandlers = new Map([...common('hub'), ...hub.handlers(), ...agentRpcHandlers(hub), ...relay.handlers(), ['peers.add', peersAdd] as const, ['settings.set', settingsSet] as const, ['setup.proxy.get', proxyGet] as const, ['agent.model.get', agentModelGet] as const, ['agent.model.set', agentModelSet] as const, ['setup.proxy.set', proxySet] as const, ['setup.proxy.test', proxyTest] as const]);
      for (const [m, h] of modelHandlers(models)) hubHandlers.set(m, h);
      // 没加载的包：schema 里属于它的方法（以及外部包声明的 methods）返回 -32004，api.describe 不列出
      for (const d of packSel.disabled) {
        for (const m of [...Object.keys(METHODS), ...(d.methods ?? [])]) if (m.startsWith(`${d.name}.`) && !hubHandlers.has(m)) hubHandlers.set(m, notEnabledHandler(d.name, d.title));
      }
      hubHandlersRef = hubHandlers;
      // 成员协作的 members.*（member-collab.ts）
      for (const [m, h] of hubForPeers.memberCollab.handlers((peer) => hubForPeers.sessionOwner(peer))) hubHandlers.set(m, h);
      const hubServer = await listen(socketAddress(home, 'hub'), hubHandlers);
      hubServerRef = hubServer;
      servers.push(hubServer);
      await hub.start();
      // 本机网关（gateway.md）：图形客户端与 pi 终端共用同一套 handler
      if (config.gateway.enabled) {
        const gw = await startGateway({
          home,
          handlers: hubHandlers,
          exclude: PI_ONLY_METHODS,
          ...(config.gateway.port === undefined ? {} : { port: config.gateway.port }),
          ...(config.gateway.allowedOrigins === undefined ? {} : { allowedOrigins: config.gateway.allowedOrigins }),
          log,
          onAuthenticated: (peer) => desktop?.flush(peer),
          hubInfo: () => ({ version: VERSION, host: hostname(), origin: config.origin, pid: process.pid }),
          protocol: PROTOCOL_V1,
        });
        gatewayRef = gw;
        servers.push({ server: gw.server, peers: gw.peers, close: () => gw.close() });
      }
      // 后台 agent（pi-durable）：按需加载，exec-only 的部署不需要它。同进程与异机宿主都走值班令牌（§12.4）
      const agentCfg = config.hub.agent;
      if (agentCfg?.enabled === true) {
        hub.agent = hub.agentDuty.port();
        const where = agentCfg.host ?? 'self';
        if (hub.config.agentHostConfigFn?.() === undefined) log('[agent] WARNING no agent model: set hub.agent.models.default, or choose a model with docs.models.set (the agent then uses it); hosts cannot start');
        if (where === 'self' || where === config.origin) {
          try {
            agent = await startInProcessAgent(hub, { config, version: VERSION, log });
            log(`[agent] in-process host started (model ${String((hub.config.agentHostConfigFn?.()?.['models'] as { default?: { model?: string } } | undefined)?.default?.model ?? '?')})`);
          } catch (error) {
            log(`[agent] FAILED to start: ${error instanceof Error ? error.message : String(error)} (events go to digests)`);
            agent = undefined;
          }
        }
        // 模式 A：hub 连各个 agent 宿主 peer（当前宿主与可迁移目标）
        for (const [name, peer] of Object.entries(config.hub.peers)) {
          if (peer.roles?.includes('agent') !== true) continue;
          try {
            agentLinks.push(agentPeerLink(name, agentPeerOpener(name, peer, hubHandlers, log), log));
          } catch (error) {
            log(`[agent] peer ${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
      // 中继连接在 handler 表与网关就绪之后启动：恢复的设备会话要用到它们
      await relay.start();
      log(`[hub] ready execs=${Object.keys(execs).join(',') || '(none)'} default=${config.hub.defaultExec}`);
    }
    // agent 角色（本机没有 hub：模式 B 拨号到 client.hub，模式 A 等 hub 连进来）
    if (config.roles.includes('agent') && !config.roles.includes('hub')) {
      locks.push(InstanceLock.acquire(join(home, 'agent.lock')));
      // agent 的模型调用从 AO_PROXY 读代理设置（V2）：独立 agent 角色也按本机 config.proxy 设置
      if (config.proxy !== undefined) process.env['AO_PROXY'] = config.proxy;
      const role = await startAgentRole({ home, config, version: VERSION, log, common: common('agent') });
      servers.push(role.server);
      agent = role;
    }
  } catch (error) {
    await execNode?.close().catch(() => undefined);
    for (const l of locks) l.release();
    throw error;
  }

  // 事件循环卡顿监测：被同步调用卡住超过 1 秒时记一行（飞书按钮回调要在 3 秒内回应）
  const stopLoopLag = startLoopLagMonitor(log);
  let stopping = false;
  const daemon: Daemon = {
    config,
    servers,
    async shutdown(reason: string) {
      if (stopping) return;
      stopping = true;
      log(`[daemon] shutting down (${reason})`);
      stopLoopLag();
      for (const s of servers) await s.close();
      await execNode?.close();
      await relay?.close();
      for (const l of agentLinks) l.close();
      await agent?.close();
      await hub?.close();
      exec?.close();
      agentShells?.close();
      for (const l of locks) l.release();
      log(`=== pi-always-on daemon stopped | ${reason} ===`);
    },
  };
  if (hub !== undefined) daemon.hub = hub;
  if (relay !== undefined) daemon.relay = relay;
  if (exec !== undefined) daemon.exec = exec;
  if (execNode !== undefined) daemon.execNode = execNode;
  return daemon;
}

/** 包里的命令速查表 PDF（docs/cheatsheet/cheatsheet.pdf）；远端只装了 bundle、没有包目录时为 undefined。 */
/** 飞书渠道的本地语音识别选项：配置里的 asrCommand，或 `ao asr install` 装好的默认命令。 */
function localAsrOptions(raw: unknown, home: string): { localAsr: (pcm: Buffer) => Promise<string>; localAsrReady: () => boolean; asrInstallHint: string } {
  const custom = Array.isArray(raw) && raw.length > 0 && raw.every((x) => typeof x === 'string') ? (raw as string[]) : undefined;
  if (custom !== undefined) return { localAsr: localAsrFromCommand(custom), localAsrReady: () => true, asrInstallHint: ASR_INSTALL_COMMAND };
  const run = localAsrFromCommand(defaultAsrCommand(home));
  const models = asrPaths(home).models;
  return {
    localAsr: (pcm) => {
      process.env['AO_ASR_MODELS'] ??= models;
      return run(pcm);
    },
    localAsrReady: () => asrInstalled(home),
    asrInstallHint: ASR_INSTALL_COMMAND,
  };
}

function cheatsheetPath(): string | undefined {
  try {
    const p = join(packageRoot(), 'docs', 'cheatsheet', 'cheatsheet.pdf');
    return existsSync(p) ? p : undefined;
  } catch {
    return undefined;
  }
}
