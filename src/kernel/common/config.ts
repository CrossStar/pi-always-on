// 配置（design.md §3.3、§16.1）。所有字段都有默认值；配置文件为 <home>/config.json。

import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_WORKSPACE_DIR_NAME } from '../../sdk/naming.ts';

export type Role = 'hub' | 'exec' | 'agent';

/** 工作区默认文件夹的父目录名（<用户目录>/<名字>/<标题>）的默认值：沿用 ao-desk，已有安装的文件夹位置不变（定义在 SDK 的 naming.ts）。 */
export { DEFAULT_WORKSPACE_DIR_NAME };

/** 内置领域包的默认启用列表（config.json 的 packs 省略时）：与以前的行为相同。 */
export const DEFAULT_PACKS: readonly string[] = ['research', 'docs'];

/** 命令模板 launcher（与科研包的 TemplateConfig 结构相同；内核不依赖包）。 */
export interface LauncherTemplate {
  argv: string[];
  handle?: Record<string, string>;
  stop?: string[] | null;
}

export interface PeerConfig {
  /** ssh 目标；省略表示本机另一个 home（测试用）。 */
  ssh?: string;
  /** 远端 node 路径；"auto" 表示通过登录 shell 解析。 */
  node?: string;
  /** 远端 service root，默认 ~/.pi/always-on。 */
  home?: string;
  /** 本机 socket 地址（仅当 ssh 省略时使用）。 */
  socket?: string;
  /** peer 担任的角色，默认 ['exec']；['agent'] 表示 agent 宿主（模式 A：hub 连 agent，§16.4）。 */
  roles?: string[];
  /**
   * 这台机器上的默认工作目录（绝对路径）：作业、矩阵、command 定时器没给 cwd 时用它。
   * pi 会话的目录在 hub 这台机器上，不能当作远端的目录；远端没配置时，没给 cwd 的提交直接报错。
   */
  cwd?: string;
}

export interface AoConfig {
  home: string;
  /** 本机 exec 在系统中的名字。 */
  origin: string;
  roles: Role[];
  exec: {
    runsRoot: string;
    maxActiveSchedulerJobs?: number;
    launchers: Record<string, LauncherTemplate>;
    /** 执行节点上可用的 node；默认当前 node。 */
    execNode: string;
    tickMs: number;
    /** exit 记录出现后等待最终日志落盘的时间（毫秒）。 */
    settleMs: number;
  };
  /**
   * 启用的领域包（packs 注册表里的名字，例如 research、docs）。省略时为 DEFAULT_PACKS；[] 表示只有内核。
   * 产品按需选择；未启用的包不加载，它的方法返回 -32004，也不出现在 api.describe 里，agent 不会拿到它的工具。
   */
  packs: string[];
  hub: {
    defaultExec: string;
    peers: Record<string, PeerConfig>;
    /** 工作区默认文件夹的父目录名（产品设置）：<用户目录>/<workspaceDirName>/<标题>；默认 DEFAULT_WORKSPACE_DIR_NAME。 */
    workspaceDirName: string;
    agentEnabled: boolean;
    quietHours?: { start: string; end: string };
    /** 多少分钟没有输入视为离开；0 表示不自动离开。 */
    idleAwayMinutes: number;
    /** 通知层级（critical / important / all）与在场时是否也推送飞书和手机。 */
    notify?: { level?: 'critical' | 'important' | 'all'; whenPresent?: boolean };
    handoffGraceMinutes: number;
    /** 渠道：console 是本机日志；其他键是可选的远程渠道（如 feishu），见 kernel/channels/registry.ts。 */
    channels: { console?: boolean } & Record<string, unknown>;
    /**
     * 群成员“开发”权限的沙箱（bwrap）：额外只读挂进去的目录（工具链、venv、uv 缓存；绝对路径，默认没有）；
     * packageMirror：包镜像出口（默认开）；allowHosts：出口白名单（默认 PyPI / npm 与国内镜像）；pipIndexUrl：沙箱里的 PIP_INDEX_URL。
     */
    sandbox?: { readOnlyPaths?: string[]; packageMirror?: boolean; allowHosts?: string[]; pipIndexUrl?: string };
    /** 群成员的控制：每天的额度（0 为不限）与审计记录保留天数。 */
    members?: { quota?: { tokensPerDay?: number; requestsPerDay?: number }; auditDays?: number; autoMerge?: 'off' | 'review' | 'docs' | 'all' | 'pi' };
    /**
     * 运维审批的自动批准规则（所有任务）：stop.own = 停止的是同一任务 / 会话自己提交的作业；retry.infra = 基础设施失败后原样重跑；
     * resume.checkpoint = 从 checkpoint 续跑。研究类决定从不自动批准。
     */
    autoApprove?: AutoApproveRule[];
    /** 后台 agent（D21、D30）。host 为 "self" 表示在本 daemon 内运行。 */
    agent?: {
      enabled?: boolean;
      host?: string;
      storageDir?: string;
      models?: { default: { model: string; thinking?: string }; roles?: Record<string, { model: string; thinking?: string }>; fallback?: string[] };
      /** 自定义模型服务（W3，D45）：模型写成 "<id>/<model>"，key 在宿主的环境变量 keyEnv 里；api 为接口格式（默认 chat-completions），vision 能否看图。 */
      providers?: {
        id: string;
        name?: string;
        baseUrl: string;
        keyEnv: string;
        api?: 'chat-completions' | 'responses' | 'anthropic-messages';
        vision?: boolean;
        headers?: Record<string, string>;
        models: (string | { id: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean; vision?: boolean })[];
      }[];
      /** 工作区 agent 的 cite 窗口（分钟，默认 30，W3）。 */
      requestWindowMinutes?: number;
      /** 没有用户新消息时，后台工作结束连续自动叫醒工作区 agent 的上限（默认 5，V2）。 */
      maxAutoWakes?: number;
      /** 监测与触发（P3 C8）：文件监测间隔（秒，默认 60）；网址监测的最小间隔（分钟，默认 60，不能更小）。 */
      triggers?: { pollSeconds?: number; minUrlMinutes?: number };
      dailyBudgetUsd?: number;
      maxWakesPerTaskPerDay?: number;
      runTimeoutMinutes?: number;
      /** 宿主离线多久后提醒并改走摘要（分钟，默认 15，§16.4）。 */
      offlineReminderMinutes?: number;
      /** 工作区 agent 的工具集（D46）：'pi'（默认）为 read / bash / edit / write / grep / find / ls / web_search / web_fetch 加领域工具；'classic' 为原来的 ws_files / ws_write。 */
      tools?: 'pi' | 'classic';
      /** 工作区 agent 单独的模型（D46）：provider 为 docs 的厂商（deepseek、qwen、kimi、zhipu、custom）、hub.agent.providers 里的 id 或 pi-ai 内置 provider；省略时沿用 docs 模型。 */
      model?: { provider?: string; model?: string; baseUrl?: string; thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high' };
      /** bash 策略、超时、只读（D46）。 */
      toolPolicy?: { bashPresent?: 'allow' | 'ask-risky' | 'ask-all' | 'deny'; bashAway?: 'allow' | 'ask-risky' | 'ask-all' | 'deny'; timeoutSec?: number; maxTimeoutSec?: number; writes?: 'allow' | 'deny' };
      /** 工作区文件夹之外也允许 agent 访问的目录（绝对路径）。 */
      extraRoots?: string[];
      /** web_search / web_fetch（D46）。 */
      web?: { provider?: 'duckduckgo' | 'tavily' | 'brave' | 'exa' | 'searxng'; keyEnv?: string; baseUrl?: string; allowPrivate?: boolean };
    };
    reports?: { daily?: string | null; weekly?: string | null };
  };
  /** 本机网关（gateway.md）：给图形客户端用的 WebSocket 入口，默认关闭。 */
  gateway: { enabled: boolean; port?: number; allowedOrigins?: string[] };
  /** 手机中继（gateway.md §9）：设置后 hub 保持一条到中继的出站连接，可以配对手机。url 形如 wss://relay.example.com/v1。 */
  relay?: { url: string; proxy?: string };
  /** 出站代理（http://、socks5://、socks5h://，或 'direct'）：hub 连中继、调用模型接口时使用；未设置时看 HTTPS_PROXY / ALL_PROXY。 */
  proxy?: string;
  /** 作为客户端时连接的 hub：本机或 ssh。 */
  client: { hub?: { ssh: string; node?: string; home?: string } };
  /** 本机担任 agent 角色时的设置（§16.4）：宿主名、存储目录；模型等配置由 hub 在接任时下发。 */
  agent?: { name?: string; storageDir?: string };
  /** 扩展开关（V4）：只含 config.json 里明确写了的扩展；没写的由 resolveExtensions 按迁移规则推断。 */
  extensions: Record<string, { enabled: boolean }>;
}

type Partial2<T> = { [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K] };

export function defaultHome(): string {
  return resolve(process.env['PI_AO_HOME'] ?? join(homedir(), '.pi', 'always-on'));
}

/** 本机路径里开头的 `~` 展开为用户目录（接受 `~/x` 与 Windows 的 `~\x`）。 */
export function expandHome(path: string): string {
  return /^~(?=[\\/]|$)/.test(path) ? join(homedir(), path.slice(1)) : path;
}

/** 代理地址的粗校验（详细解析在 kernel/net/proxy.ts）。 */
function isProxyUrl(v: string): boolean {
  return /^(http|socks5h?|socks):\/\/[^\s/]+(:\d+)?\/?$/.test(v);
}

/**
 * 客户端（pi 扩展、命令行）连 hub 只需要 client 段：只读它、宽松处理，config.json 里 hub 段写了什么（包括更新的版本才认识的值）
 * 都不影响连接。读不到或格式不对时当作本机 hub。
 */
export function loadClientConfig(home: string = defaultHome()): AoConfig['client'] {
  try {
    const file = join(home, 'config.json');
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { client?: { hub?: { ssh?: unknown; node?: unknown; home?: unknown } } };
    const h = raw.client?.hub;
    if (h === undefined || typeof h.ssh !== 'string' || h.ssh === '') return {};
    return { hub: { ssh: h.ssh, ...(typeof h.node === 'string' ? { node: h.node } : {}), ...(typeof h.home === 'string' ? { home: h.home } : {}) } };
  } catch {
    return {};
  }
}

/** 不认识的配置值（例如较新版本才有的类别）：记一条警告、忽略，不让整个配置失效。 */
export const configWarnings: string[] = [];

export function loadConfig(home: string = defaultHome()): AoConfig {
  const file = join(home, 'config.json');
  let raw: Partial2<AoConfig> & { hub?: Partial<AoConfig['hub']>; exec?: Partial<AoConfig['exec']>; client?: AoConfig['client'] } = {};
  if (existsSync(file)) raw = JSON.parse(readFileSync(file, 'utf8')) as typeof raw;
  const origin = raw.origin ?? hostname().split('.')[0] ?? 'local';
  const execRaw = raw.exec ?? {};
  const hubRaw = raw.hub ?? {};
  const cfg: AoConfig = {
    home,
    origin,
    roles: (raw.roles as Role[] | undefined) ?? ['hub', 'exec'],
    exec: {
      runsRoot: execRaw.runsRoot ?? join(home, 'runs'),
      launchers: execRaw.launchers ?? {},
      execNode: execRaw.execNode ?? process.execPath,
      tickMs: execRaw.tickMs ?? 2_000,
      settleMs: execRaw.settleMs ?? 10_000,
    },
    hub: {
      defaultExec: hubRaw.defaultExec ?? origin,
      peers: hubRaw.peers ?? {},
      workspaceDirName: DEFAULT_WORKSPACE_DIR_NAME,
      agentEnabled: hubRaw.agentEnabled ?? false,
      idleAwayMinutes: hubRaw.idleAwayMinutes ?? 30,
      handoffGraceMinutes: hubRaw.handoffGraceMinutes ?? 10,
      channels: hubRaw.channels ?? { console: true },
    },
    client: raw.client ?? {},
    gateway: { enabled: raw.gateway?.enabled ?? false },
    extensions: {},
    packs: [...DEFAULT_PACKS],
  };
  const packsRaw = (raw as { packs?: unknown }).packs;
  if (packsRaw !== undefined && packsRaw !== null) {
    if (!Array.isArray(packsRaw) || packsRaw.some((p) => typeof p !== 'string' || !/^[a-z][a-z0-9-]{0,30}$/.test(p))) throw new Error('config.json: packs must be a list of pack names, e.g. ["research", "docs"] ([] = kernel only)');
    cfg.packs = [...new Set(packsRaw as string[])];
  }
  const dirRaw = (hubRaw as { workspaceDirName?: unknown }).workspaceDirName;
  if (dirRaw !== undefined && dirRaw !== null) {
    if (typeof dirRaw !== 'string' || !/^[^\\/:*?"<>|\x00-\x1f]{1,64}$/.test(dirRaw) || dirRaw.trim() !== dirRaw || dirRaw === '.' || dirRaw === '..') {
      throw new Error(`config.json: hub.workspaceDirName must be a single folder name (no slashes), got ${JSON.stringify(dirRaw)}`);
    }
    cfg.hub.workspaceDirName = dirRaw;
  }
  const extRaw = (raw as { extensions?: unknown }).extensions;
  if (extRaw !== undefined && extRaw !== null) {
    if (typeof extRaw !== 'object' || Array.isArray(extRaw)) throw new Error('config.json: extensions must be an object { "<id>": { "enabled": true|false } }');
    for (const [id, v] of Object.entries(extRaw as Record<string, unknown>)) {
      const enabled = (v as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== 'boolean') throw new Error(`config.json: extensions.${id}.enabled must be true or false`);
      cfg.extensions[id] = { enabled };
    }
  }
  if (raw.gateway?.port !== undefined) cfg.gateway.port = raw.gateway.port;
  if (raw.gateway?.allowedOrigins !== undefined) cfg.gateway.allowedOrigins = raw.gateway.allowedOrigins;
  const proxyRaw = (raw as { proxy?: unknown }).proxy;
  if (proxyRaw !== undefined && proxyRaw !== null && proxyRaw !== '') {
    if (typeof proxyRaw !== 'string' || (proxyRaw !== 'direct' && !isProxyUrl(proxyRaw))) throw new Error(`config.json: proxy must be http://, socks5:// or socks5h:// (or "direct"), got ${JSON.stringify(proxyRaw)}`);
    cfg.proxy = proxyRaw;
  }
  const relayRaw = (raw as { relay?: { url?: unknown } }).relay;
  if (relayRaw?.url !== undefined) {
    if (typeof relayRaw.url !== 'string' || !/^wss?:\/\/\S+$/.test(relayRaw.url)) throw new Error(`config.json: relay.url must be a ws:// or wss:// URL (got ${JSON.stringify(relayRaw.url)})`);
    cfg.relay = { url: relayRaw.url };
    const rp = (relayRaw as { proxy?: unknown }).proxy;
    if (rp !== undefined) {
      if (typeof rp !== 'string' || (rp !== 'direct' && !isProxyUrl(rp))) throw new Error(`config.json: relay.proxy must be a proxy URL or "direct" (got ${JSON.stringify(rp)})`);
      cfg.relay.proxy = rp;
    }
  }
  if (execRaw.maxActiveSchedulerJobs !== undefined) cfg.exec.maxActiveSchedulerJobs = execRaw.maxActiveSchedulerJobs;
  if (hubRaw.quietHours !== undefined) cfg.hub.quietHours = hubRaw.quietHours;
  if (hubRaw.notify !== undefined) cfg.hub.notify = hubRaw.notify;
  if (hubRaw.agent !== undefined) cfg.hub.agent = hubRaw.agent;
  if (hubRaw.reports !== undefined) cfg.hub.reports = hubRaw.reports;
  if (hubRaw.sandbox !== undefined) {
    const sb = hubRaw.sandbox as { readOnlyPaths?: unknown; packageMirror?: unknown; allowHosts?: unknown; pipIndexUrl?: unknown };
    const ro = sb.readOnlyPaths;
    if (ro !== undefined && (!Array.isArray(ro) || ro.some((x) => typeof x !== 'string' || !isAbsolute(expandHome(x))))) throw new Error('config.json: hub.sandbox.readOnlyPaths must be a list of absolute paths');
    if (sb.packageMirror !== undefined && typeof sb.packageMirror !== 'boolean') throw new Error('config.json: hub.sandbox.packageMirror must be true or false');
    if (sb.allowHosts !== undefined && (!Array.isArray(sb.allowHosts) || sb.allowHosts.some((x) => typeof x !== 'string' || !/^(\*\.)?[A-Za-z0-9.-]+$/.test(x)))) throw new Error('config.json: hub.sandbox.allowHosts must be a list of host names (optionally *.example.com)');
    if (sb.pipIndexUrl !== undefined && (typeof sb.pipIndexUrl !== 'string' || !/^https?:\/\//.test(sb.pipIndexUrl))) throw new Error('config.json: hub.sandbox.pipIndexUrl must be an http(s) URL');
    cfg.hub.sandbox = {
      ...(ro === undefined ? {} : { readOnlyPaths: (ro as string[]).map((x) => expandHome(x)) }),
      ...(sb.packageMirror === undefined ? {} : { packageMirror: sb.packageMirror }),
      ...(sb.allowHosts === undefined ? {} : { allowHosts: sb.allowHosts as string[] }),
      ...(sb.pipIndexUrl === undefined ? {} : { pipIndexUrl: sb.pipIndexUrl }),
    };
  }
  if (hubRaw.members !== undefined) {
    const m = hubRaw.members as { quota?: { tokensPerDay?: unknown; requestsPerDay?: unknown }; auditDays?: unknown; autoMerge?: unknown };
    if (m.autoMerge !== undefined && !['off', 'review', 'docs', 'all', 'pi'].includes(m.autoMerge as string)) {
      configWarnings.push(`config.json: hub.members.autoMerge "${String(m.autoMerge)}" is not known; ignored (off / review / docs / all / pi)`);
      delete m.autoMerge;
    }
    const nonNeg = (v: unknown): boolean => v === undefined || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
    if (!nonNeg(m.quota?.tokensPerDay) || !nonNeg(m.quota?.requestsPerDay)) throw new Error('config.json: hub.members.quota.tokensPerDay / requestsPerDay must be numbers >= 0 (0 = unlimited)');
    if (m.auditDays !== undefined && !(typeof m.auditDays === 'number' && m.auditDays >= 1)) throw new Error('config.json: hub.members.auditDays must be a number >= 1');
    cfg.hub.members = m as NonNullable<AoConfig['hub']['members']>;
  }
  if (hubRaw.autoApprove !== undefined) {
    const a = hubRaw.autoApprove;
    if (!Array.isArray(a)) throw new Error(`config.json: hub.autoApprove must be a list of ${AUTO_APPROVE_RULES.map((r) => `"${r}"`).join(', ')}`);
    const unknown = a.filter((x) => !(AUTO_APPROVE_RULES as readonly string[]).includes(x as string));
    if (unknown.length > 0) configWarnings.push(`config.json: hub.autoApprove: unknown rule(s) ${unknown.map((x) => JSON.stringify(x)).join(', ')} ignored`);
    cfg.hub.autoApprove = a.filter((x) => (AUTO_APPROVE_RULES as readonly string[]).includes(x as string)) as NonNullable<AoConfig['hub']['autoApprove']>;
  }
  if (cfg.hub.agent?.enabled === true) cfg.hub.agentEnabled = true;
  const agentRaw = (raw as { agent?: AoConfig['agent'] }).agent;
  if (agentRaw !== undefined) cfg.agent = agentRaw;
  return cfg;
}

/**
 * 配置是否明显在用远程计算（V4 迁移）：有 exec 角色的 peer（本机 hub 以外的执行端）、默认执行端不是本机、
 * 或配置了命令模板 launcher / 调度器作业上限（Slurm）。agent 宿主 peer（roles 只有 agent）不算。
 */
export function configUsesRemoteCompute(cfg: AoConfig): boolean {
  if (Object.values(cfg.hub.peers).some((p) => p.roles === undefined || p.roles.includes('exec'))) return true;
  if (cfg.hub.defaultExec !== cfg.origin && cfg.hub.defaultExec !== 'local') return true;
  return Object.keys(cfg.exec.launchers).length > 0 || cfg.exec.maxActiveSchedulerJobs !== undefined;
}

/**
 * 扩展开关的初值（V4）：config.json 里写了的为准；remote-compute 没写时，配置明显在用远程计算就打开；
 * 其余为 undefined，交给 hub 启动时按包的状态推断（例如已有矩阵、自主模式档案），推断不出则关闭（默认关闭）。
 */
export function resolveExtensions(cfg: AoConfig, known: readonly string[]): Record<string, boolean | undefined> {
  const out: Record<string, boolean | undefined> = {};
  for (const id of known) {
    const explicit = cfg.extensions[id];
    if (explicit !== undefined) out[id] = explicit.enabled;
    else if (id === 'remote-compute' && configUsesRemoteCompute(cfg)) out[id] = true;
    else out[id] = undefined;
  }
  return out;
}

/**
 * 运维审批的自动批准规则（hub.autoApprove，所有任务）：
 *   stop.own 停止同一任务 / 会话自己提交的作业；retry.infra 基础设施失败后原样重跑；resume.checkpoint 从 checkpoint 续跑；
 *   submit.smoke / submit.check / submit.analysis / submit.prep 后台 agent（工作区）在你不在时提交这类短小作业
 *   （pi 提交作业已经不需要审批，这几条对 pi 不起作用）；
 *   docs.redo 文档批处理重做失败的条目；docs.resume 文档批处理整批续跑（不含新建批次）。
 */
export const AUTO_APPROVE_RULES = ['stop.own', 'retry.infra', 'resume.checkpoint', 'submit.smoke', 'submit.check', 'submit.analysis', 'submit.prep', 'docs.redo', 'docs.resume'] as const;
export type AutoApproveRule = (typeof AUTO_APPROVE_RULES)[number];
