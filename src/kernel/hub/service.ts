// hub 角色：事件汇总、路由、会话投递、审批、委托、发件箱（design.md §11、§13、§14）。
// 只含内核逻辑；领域规则通过 HubPack 接入。

import { EventEmitter } from 'node:events';
import { constants as fsConstants, copyFileSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isAbsAny, joinLike } from '../common/exec-path.ts';
import { wantsWake, type AoEvent, EventTypes, type Severity } from '../domain/event.ts';
import { RpcError, RpcErrorCode, type Handler, type RpcPeer } from '../rpc/peer.ts';
import { newId, resolveId } from '../common/ids.ts';
import { callerLabel, isOwnerLevel, viaOf } from '../common/caller.ts';
import { PeerLink, type ExecKind, type PeerOpener } from './peers.ts';
import { Questions, answersFromForm, normalizeQuestions, summarizeAnswers, validateAnswers, type AnswerEntry, type QuestionItem, type QuestionRow } from './questions.ts';
import { Timers, buildReport, parseDelay, type TimerCommand, type TimerRow } from './timers.ts';
import { HubStore, isTaskId, ON_TIMEOUT, type Approval, type Duty, type OnTimeout, type Outgoing, type Task } from './store.ts';
import { DEFAULT_WORKSPACE_DIR_NAME } from '../common/config.ts';
import type { AdmissionDecision, AgentNotice, AgentPort, ApprovalRequest, Card, Channel, InboundMedia, MemberRole, MessageContext, NoticeContent, NoticeExtra, NoticeTier, NotifyLevel, ReportInput, DeferredWork, EventLine, GrantMapping, GrantUse, HubPack, PackContext, Presence, ResultTable, WatchItem } from './interfaces.ts';
import { GRANT_ACTIONS, Grants, grantRemaining, grantStatus, parseScope as parseGrantScope, type Grant, type GrantActionDef, type GrantQuery } from './grants.ts';
import { Conversation, type AgentMessage, type MessageAttachment, type MessageRole, type MessageThinking } from './conversation.ts';
import { buildAway, describeKernelEvent, fmtDuration, fmtWhen, grantSummary, ON_TIMEOUT_TEXT, type AwayEntry } from './workspace.ts';
import { AgentDuty } from './agent-duty.ts';
import { DEFAULT_REQUEST_WINDOW_MS, OUTPUT_DIRS, resultCard, WorkspaceActions, type WorkspaceHub } from './agent-actions.ts';
import { AgentWake } from './agent-wake.ts';
import { ArtifactError, ArtifactStore, MAX_TABLE_ROWS, artifactFile, artifactPayload, mimeOf, type ArtifactPayload, type ArtifactRow, type ArtifactType } from './artifacts.ts';
import { ClientFeed, LogFollower, parseScope } from './client-feed.ts';
import { Extensions, notEnabledError, type ExtensionView } from './extensions.ts';
import { EXEC_OFFLINE_MESSAGE, ExecQueue, type QueuedWork } from './exec-queue.ts';
import { PluginStore } from '../plugins/store.ts';
import { DatasetError, DatasetStore, type Dataset } from '../datasets/store.ts';
import { PluginError } from '../plugins/manifest.ts';
import { SHELL_ACTION, WorkspaceTools, type AgentToolsConfig } from './agent-tools.ts';
import { DELIVER_ACTION, DeliveryGates } from './gates.ts';
import { RuleError, RuleStore, ruleText, type Rule, type RuleStatus } from './rules.ts';
import { TriggerEngine, TriggerError, type TriggerConfig } from './triggers.ts';
import { RULE_ACCEPT } from './interfaces.ts';
import { PlatformTools, type PlatformConfig } from './platform.ts';
import { MemberWorkspaces, memberSlug, type MemberWorkspace } from './member-workspaces.ts';
import { autoMergeLabel, MemberCollab } from './member-collab.ts';
import { memberUsage } from './member-quota.ts';
import { MEMBER_WS_LOCAL_ONLY } from './agent-tools.ts';
import { sep } from 'node:path';
import type { Attachment, NoticeImage, SubagentItem } from './interfaces.ts';
import { MemberControls, type MemberControlsConfig } from './member-controls.ts';
import { parseDuration } from './member-grants.ts';
import { approvalLines, approvalTextProblem, jobCostText, outcomeText } from './approval-text.ts';
import { notesMarkdown, statusMarkdown } from './task-docs.ts';
import { aoCommandArgs, OwnerConsole, type ConsoleJob, type ConsoleSend } from './owner-console.ts';
import { recentDecisions } from './member-context.ts';

export interface HubConfig {
  dbPath: string;
  /** exec peers：名字 → 打开连接的方式。 */
  execs: Record<string, PeerOpener>;
  /** exec 的连接方式（peers.list 的 kind；省略时本机为 local，其余为 ssh）。relay 的 exec 由 registerExec 登记。 */
  execKinds?: Record<string, ExecKind>;
  defaultExec: string;
  /** 各 exec 的默认工作目录（hub.peers.<名字>.cwd）；只用于远端 exec，本机 exec 用 pi 会话的目录。 */
  execCwds?: Record<string, string>;
  /** hub 所在机器上的 exec 名（同进程 exec）。exec 名 "local" 是它的别名。 */
  localExec?: string;
  packs?: HubPack[];
  /**
   * 没给文件夹时在 exec 上建的工作区默认文件夹的父目录名：<用户目录>/<workspaceDirName>/<标题>。
   * 产品设置（config.json 的 hub.workspaceDirName）；默认 DEFAULT_WORKSPACE_DIR_NAME（ao-desk，已有安装沿用）。
   */
  workspaceDirName?: string;
  channels?: Channel[];
  /**
   * 扩展开关（V4）：扩展 ID → 是否启用；值为 undefined 表示配置里没写，启动时按包的 inUse 推断，推断不出则关闭。
   * 整个字段省略表示不做扩展门控（测试、内嵌使用）；daemon 总是传入。
   */
  extensions?: Record<string, boolean | undefined>;
  /** extensions.set 时把开关写进配置（daemon 原子写 config.json）；抛错则不改。 */
  persistExtensions?: (snapshot: Record<string, { enabled: boolean }>) => void;
  /** 插件（D44）：安装目录在 <home>/plugins（默认 home 为 hub.db 所在目录）；builtinDirs 是内置插件所在的目录。 */
  plugins?: { home?: string; builtinDirs?: string[]; defaultEnabled?: string[] };
  /** 平台通用工具（敏感性 / 情景分析的运行上限与并发）。 */
  platform?: PlatformConfig;
  /** 后台 agent 是否启用（未启用时，离线会话的事件进入摘要）。 */
  agentEnabled?: boolean;
  /** agent 宿主离线多久后提醒并改走摘要（毫秒，默认 15 分钟，§16.4）。 */
  agentOfflineReminderMs?: number;
  /** 迁移快照目录（§12.4）。 */
  agentSnapshotDir?: string;
  /** 接任时下发给 agent 宿主的配置（模型、预算、限额）。 */
  agentHostConfig?: Record<string, unknown>;
  /** 同上，但每次接任时重算（例如没有单独配置 agent 模型时用 docs.models.set 设的模型）；优先于 agentHostConfig。 */
  agentHostConfigFn?: () => Record<string, unknown> | undefined;
  /** 工作区 agent 的 cite 窗口：用户的消息在这么久之内才算“刚要求过”（毫秒，默认 30 分钟，W3）。 */
  agentRequestWindowMs?: number;
  /** 没有用户新消息时，后台工作结束连续自动叫醒工作区 agent 的上限（默认 5，V2）。 */
  agentAutoWakeCap?: number;
  /** 工作区 agent 的 pi 工具集（D46）：路径范围、bash 策略、web 搜索与抓取；每次调用时读取（运行中改了也生效）。 */
  agentTools?: () => AgentToolsConfig | undefined;
  /** web_search / web_fetch 用的 fetch（走出站代理）与是否经代理；省略时直连。 */
  webFetch?: typeof fetch;
  webProxied?: (url: string) => boolean;
  /** 监测与触发（P3 C8）：文件轮询间隔、网址与工具的最小 / 默认间隔。 */
  triggers?: TriggerConfig;
  /** 会话离线多久后，它负责的事件转给 agent（毫秒）。 */
  handoffGraceMs?: number;
  /** 闲置多久视为离开（毫秒）。 */
  idleAwayMs?: number;
  /** 通知层级与在场时是否也推送远程渠道（hub.notify）。 */
  notify?: { level?: NotifyLevel; whenPresent?: boolean };
  quietHours?: { start: string; end: string } | undefined;
  /** 规则版报告的 cron（本地时区）；省略则用默认，设为 null 关闭。 */
  reports?: { daily?: string | null; weekly?: string | null };
  tickMs?: number;
  /** 任务群“任务状态”文档的刷新间隔（默认 1 分钟；内容没变不重写）。 */
  taskDocsMs?: number;
  /** 发件箱清理间隔（默认 1 小时）。 */
  housekeepingMs?: number;
  /** 已发出的通知在发件箱里保留几天（默认 30；之后不能再引用回复或原地更新那么旧的卡片）。 */
  outboxKeepDays?: number;
  log?: (line: string) => void;
  /** 群成员的控制（hub.members）：每日额度、审计保留天数；每次读取（改配置不用重启）。 */
  memberControls?: () => MemberControlsConfig | undefined;
  /** 运维审批的自动批准规则（hub.autoApprove）；每次读取。 */
  autoApprove?: () => readonly string[] | undefined;
  /** 修改并保存通知设置（daemon 接上 settings.set 的实现）；没有时飞书上的 ao notify / ao idle 只能看不能改。 */
  applySettings?: (patch: { notifyLevel?: NotifyLevel; notifyWhenPresent?: boolean; idleAwayMinutes?: number }) => void;
}

interface SessionState {
  peer: RpcPeer;
  user: string;
  presence: Presence;
  manualAway: boolean;
  lastInputAt: number;
  cwd: string | undefined;
  name: string | undefined;
  host: string | undefined;
  /** 绑定的任务（D35）。 */
  task: string | undefined;
  /** 任务已被其他会话接管时为只读观察。 */
  observer: boolean;
  /** 图形客户端（gateway.md §4.1）：观察者，不消费事件队列，但它在场时同一用户算在场。 */
  ui: boolean;
  /**
   * 助手会话（例如 pi 派出去的子 agent，session.hello 带 parentSession）：挂在主会话的任务下——作业、分享、通知都算这个任务的；
   * 但不是主驾驶，不领任务的事件队列，在场状态也不影响任务。
   */
  helper?: boolean;
}

export type Scope = 'task' | 'session' | 'project' | 'all';

const CLAIM_RECLAIM_MS = 120_000;
/** 一条消息最多带几个附件；files.read 读一个文件的上限与每段大小（与 file 类产出的 8 MB 一致）。 */
const MAX_ATTACHMENTS = 20;
const FILES_READ_MAX = 8 * 1024 * 1024;
const FILES_READ_CHUNK = 4 * 1024 * 1024;

export class HubService implements WorkspaceHub {
  readonly store: HubStore;
  /** 图形客户端的事件订阅（gateway.md §4.3）。 */
  readonly feed: ClientFeed;
  #logFollower: LogFollower | undefined;
  readonly config: HubConfig;
  readonly links = new Map<string, PeerLink>();
  readonly #execKinds = new Map<string, ExecKind>();
  /** 电脑离线时的离线队列（T3）。 */
  readonly execQueue: ExecQueue;
  readonly #draining = new Set<string>();
  #started = false;
  readonly #sessions = new Map<string, SessionState>();
  readonly #offlineSince = new Map<string, number>();
  readonly #packs: HubPack[];
  readonly #channels: Channel[];
  readonly timers: Timers;
  /** agent 的提问（rpiv ask_user_question），离开时推到渠道、在那里回答。 */
  readonly questions: Questions;
  /** 群成员“开发”权限的工作区（每个任务、每个成员一个 git 工作树）。 */
  readonly memberWorkspaces: MemberWorkspaces;
  /** 群成员协作：成员动态、审阅与合并、分工（member-collab.ts）。 */
  readonly memberCollab: MemberCollab;
  /** 群成员 agent 的共享上下文、主线同步、分享、额度、路径范围与审计（member-controls.ts）。 */
  readonly memberControls: MemberControls;
  /** 飞书上的 ao 命令与控制台卡片（owner-console.ts）。 */
  readonly ownerConsole: OwnerConsole;
  /** 常设授权（W2）。 */
  readonly grants: Grants;
  /** 任务的 agent 对话记录（W2）。 */
  readonly conversation: Conversation;
  /** 工作区 agent 的产出（V3）。 */
  readonly artifacts: ArtifactStore;
  /** 任务最近记下的在场状态（对话里的“你离开了 / 你回来了”去重）。 */
  readonly #taskPresence = new Map<string, 'present' | 'away'>();
  /** 批准后正在后台执行动作的审批（卡片上显示“正在执行…”）。 */
  readonly #executing = new Set<string>();
  /** 每条审批上次重新发到回复下面的时间（同一条 10 分钟内最多一次）。 */
  readonly #resurfacedAt = new Map<string, number>();
  /** 进程内信号：'agent.available'（有事件交给 agent）、'approval.answered'。 */
  readonly signals = new EventEmitter();
  /** 后台 agent（启用时由 daemon 注入）。 */
  agent: AgentPort | undefined;
  /** 值班令牌与宿主在线状态（§12.4）。 */
  readonly agentDuty: AgentDuty;
  /** 后台 agent 的工作区动作（W3）。 */
  readonly workspace: WorkspaceActions;
  /** 工作区 agent 的文件、命令与 web 工具（D46）。 */
  readonly tools: WorkspaceTools;
  /** 后台工作结束时叫醒工作区 agent（V2）。 */
  readonly agentWake: AgentWake;
  /** 扩展开关（V4）。 */
  readonly extensions: Extensions;
  /** 插件（D44）：安装、按工作区启用、同步到执行节点并运行工具。 */
  readonly plugins: PluginStore;
  /** 交付前检查关卡（P3 C6）。 */
  readonly gates: DeliveryGates;
  /** 规则记忆（P3 C7）。 */
  readonly rules: RuleStore;
  /** 监测与触发（P3 C8）。 */
  readonly triggers: TriggerEngine;
  /** 数据集（P4 C9）：用户级、跨工作区。 */
  readonly datasets: DatasetStore;
  /** 平台通用工具（参数表、两表对比、对标、敏感性与情景）。 */
  readonly platform: PlatformTools;
  #timer: NodeJS.Timeout | undefined;

  constructor(config: HubConfig) {
    this.config = config;
    this.store = new HubStore(config.dbPath);
    this.feed = new ClientFeed(this.store);
    this.signals.on('approval.answered', (a: { id: string }) => {
      this.feed.changed('approval', a.id);
      this.#approvalBoard(a.id);
    });
    this.#packs = config.packs ?? [];
    this.extensions = new Extensions(config.extensions ?? 'all');
    this.#channels = config.channels ?? [];
    this.timers = new Timers(this.store);
    this.questions = new Questions(this.store);
    this.memberWorkspaces = new MemberWorkspaces(this.store);
    this.memberCollab = new MemberCollab({
      store: this.store,
      workspaces: this.memberWorkspaces,
      channels: () => this.#channels,
      notify: (m) => this.notify(m),
      emit: (e) => this.emit(e),
      say: (task, role, text, card) => this.say(task, role, text, card),
      label: (owner) => this.label(owner),
      callExec: (exec, method, params, timeoutMs) => this.callExec(exec, method, params, timeoutMs),
      refreshCards: (key) => this.refreshCards(key),
      instructMember: (task, member, name, text) => this.instructMember(task, member, name, text),
      agentEnabled: () => this.agent !== undefined,
      log: (line) => this.#log(line),
      autoMergeDefault: () => this.config.memberControls?.()?.autoMerge,
      changed: (task, renew) => this.#memberBoardChanged(task, renew === true),
      driverOnline: (task) => {
        const d = this.store.task(task)?.driver;
        return d !== undefined && this.#sessions.has(d);
      },
    });
    this.memberControls = new MemberControls(
      {
        store: this.store,
        memberWorkspaces: this.memberWorkspaces,
        callExec: (exec, method, params) => this.callExec(exec, method, params),
        notify: (m) => this.notify(m),
        emit: (e) => this.emit(e),
        boundChatOf: (task) => this.#channels.map((c) => c.boundChat?.(task)).find((x) => x !== undefined),
      },
      { config: () => this.config.memberControls?.() },
    );
    this.memberControls.autoMergeOf = (task, member) => autoMergeLabel(this.memberCollab.autoMergeMode(task, member));
    this.ownerConsole = new OwnerConsole({
      activeTasks: () => this.store.tasks('active'),
      task: (id) => this.store.task(id),
      label: (owner) => this.label(owner),
      presenceOf: (task) => this.presenceOf(task),
      settings: () => this.settings(),
      get applySettings() {
        return config.applySettings;
      },
      mutedUntil: () => this.mutedUntil(),
      jobs: (task) => this.#consoleJobs(task),
      locateJob: (id) => this.locateJob(id),
      jobDetail: async (exec, id) => ({ ...(await this.callExec<{ job: ConsoleJob }>(exec, 'exec.job', { id })).job, exec }),
      readLog: async (exec, id, source) => {
        const r = await this.callExec<{ source?: string; text?: string }>(exec, 'exec.logs', { id, maxBytes: 16_384, ...(source === undefined ? {} : { source }) });
        return { source: r.source ?? source ?? 'stdout', text: String(r.text ?? '') };
      },
      stopJob: async (exec, id) => {
        this.#log(`[job] ${id} stopped by the owner from a channel`);
        await this.callExec(exec, 'exec.stop', { id, approved: true });
      },
      timers: (task) => this.timers.list(task),
      cancelTimer: (id) => this.timers.setStatus(id, 'done'),
      pendingApprovals: (task) => this.store.approvals('pending').filter((a) => task === undefined || a.owner === task).map((a) => ({ id: a.id, title: a.title, owner: a.owner, kind: a.kind })),
      answerApproval: (verb, id, send, via) => this.#textApproval(undefined, verb, id, (severity, title, body) => send({ severity, title, body }), via),
      setPresence: (task, presence, via) => this.#setPresenceFromChannel(task, presence, via),
      closeTask: (id) => this.closeTask(id),
      sessions: () => [...this.#sessions.entries()].filter(([, s]) => !s.ui && s.helper !== true).map(([sid, s]) => ({ label: this.label(sid), online: true, presence: s.presence, ...(s.task === undefined ? {} : { task: s.task }), observer: s.observer })),
    });
    this.execQueue = new ExecQueue(this.store.db);
    this.grants = new Grants(this.store.db);
    this.conversation = new Conversation(this.store.db);
    this.artifacts = new ArtifactStore(this.store.db);
    this.plugins = new PluginStore({
      home: config.plugins?.home ?? dirname(config.dbPath),
      builtinDirs: config.plugins?.builtinDirs ?? [],
      defaultEnabled: config.plugins?.defaultEnabled ?? [],
      db: this.store.db,
      callExec: (exec, method, params, timeoutMs) => this.callExec(exec, method, params, timeoutMs),
      log: (line) => this.#log(line),
    });
    this.agentDuty = new AgentDuty({
      db: this.store.db,
      signals: this.signals,
      notify: (m) => this.notify(m),
      pendingCount: () => this.store.pendingCount('agent'),
      approvals: () => this.store.approvals(),
      enabled: () => this.config.agentEnabled === true,
      ...(config.agentOfflineReminderMs === undefined ? {} : { offlineReminderMs: config.agentOfflineReminderMs }),
      ...(config.agentSnapshotDir === undefined ? {} : { snapshotDir: config.agentSnapshotDir }),
      hostConfig: () => this.config.agentHostConfigFn?.() ?? this.config.agentHostConfig,
      log: (line) => this.#log(line),
    });
    this.workspace = new WorkspaceActions(this);
    this.tools = new WorkspaceTools(this, {
      config: () => this.config.agentTools?.(),
      web: { fetch: this.config.webFetch ?? fetch, ...(this.config.webProxied === undefined ? {} : { proxied: this.config.webProxied }) },
    });
    this.agentWake = new AgentWake(
      {
        store: this.store,
        emit: (e) => this.emit(e),
        say: (task, role, text, card) => this.say(task, role, text, card),
        notify: (m) => this.notify(m),
        packNotice: (event) => {
          for (const pack of this.#packs) {
            try {
              const n = pack.agentNotice?.(event, this.#ctx());
              if (n !== undefined) return n;
            } catch (error) {
              this.#log(`[pack] ${pack.name} agentNotice failed: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          return undefined;
        },
        workspaceEnabled: () => this.agent?.workspace === true,
        beforeNotice: (task, notice) => this.#resultArtifact(task, notice),
      },
      config.agentAutoWakeCap === undefined ? {} : { cap: config.agentAutoWakeCap },
    );
    this.gates = new DeliveryGates({
      store: this.store,
      artifacts: this.artifacts,
      plugins: this.plugins,
      workspaceExec: (task) => this.workspaceExec(task),
      userPresent: (task) => this.userPresent(task),
      say: (task, role, text, card) => this.say(task, role, text, card),
      notify: (m) => this.notify(m),
      requestOps: (req) => this.requestOps(req),
      complete: async (req) => {
        const c = this.agent?.complete;
        if (c === undefined) throw new Error('没有可用的模型做清单检查（后台 agent 未启用）');
        return c.call(this.agent, req);
      },
      changed: (id) => this.feed.changed('artifact', id),
    });
    this.rules = new RuleStore(this.store.db);
    this.datasets = new DatasetStore(this.store.db, join(config.plugins?.home ?? dirname(config.dbPath), 'datasets'));
    this.platform = new PlatformTools(
      {
        plugins: this.plugins,
        datasets: this.datasets,
        artifacts: this.artifacts,
        callExec: (exec, method, params, timeoutMs) => this.callExec(exec, method, params, timeoutMs),
        executeAction: (action) => this.executeAction(action),
      },
      config.platform ?? {},
    );
    this.triggers = new TriggerEngine(
      {
        store: this.store,
        plugins: this.plugins,
        workspaceExec: (task) => this.workspaceExec(task),
        execOffline: (exec) => this.execOffline(exec),
        callExec: (exec, method, params, timeoutMs) => this.callExec(exec, method, params, timeoutMs),
        say: (task, role, text, card) => this.say(task, role, text, card),
        notify: (m) => this.notify(m),
        changed: (id) => this.feed.changed('trigger', id),
        wake: (task, notice, key) => this.agentWake.wakeFor(task, notice, key),
        wakePending: (event) => this.store.deliveryPending(event, 'agent'),
        web: () => ({ cfg: this.config.agentTools?.()?.web ?? {}, deps: { fetch: this.config.webFetch ?? fetch, ...(this.config.webProxied === undefined ? {} : { proxied: this.config.webProxied }) } }),
        log: (line) => this.#log(line),
      },
      () => this.config.triggers ?? {},
    );
    // 规则提议被拒绝或过期：标记为 rejected（接受由 executeAction rule.accept 处理）
    this.signals.on('approval.answered', (a: { id: string; status: string }) => {
      if (a.status === 'approved') return;
      const ap = this.store.approval(a.id);
      if (ap?.action['type'] !== RULE_ACCEPT) return;
      const rule = this.rules.get(String(ap.action['rule']));
      if (rule === undefined || rule.status !== 'proposed') return;
      this.rules.update(rule.id, { status: 'rejected', approval: null });
      if (rule.task !== null) this.say(rule.task, 'system', `没有采用规则：${rule.text}`, { type: 'rule', rule: rule.id, status: 'rejected', text: rule.text });
      this.feed.changed('rule', rule.id);
    });
    for (const [name, open] of Object.entries(config.execs)) this.#makeLink(name, open, config.execKinds?.[name] ?? (name === config.localExec ? 'local' : 'ssh'));
    for (const ch of this.#channels) {
      ch.onAction?.(async (value, user) => this.#onChannelAction(value, user, ch));
      ch.onMessage?.(async (user, text, context) => this.#onChannelMessage(user, text, context, ch));
      // 有人在渠道里改了名字：成员工作区记录里的名字跟着改，状态板刷新
      ch.onNamesChanged?.((changes) => {
        for (const c of changes) {
          if (this.memberWorkspaces.rename(c.id, c.name) === 0) continue;
          const tasks = new Set(this.store.tasks('active').map((t) => t.id).filter((t) => this.memberWorkspaces.find(t, c.id) !== undefined));
          for (const t of tasks) this.#memberBoardChanged(t);
        }
      });
    }
  }

  async start(): Promise<void> {
    for (const pack of this.#packs) pack.init?.(this.#ctx());
    this.#inferExtensions();
    this.syncDatasets();
    const reports = this.config.reports ?? {};
    this.timers.ensureReport('daily', reports.daily === null ? undefined : (reports.daily ?? '30 8 * * *'), 'system', 'system');
    this.timers.ensureReport('weekly', reports.weekly === null ? undefined : (reports.weekly ?? '0 17 * * 5'), 'system', 'system');
    for (const link of this.links.values()) void link.start();
    this.#started = true;
    for (const ch of this.#channels) await ch.start?.();
    this.#timer ??= setInterval(() => void this.tick(), this.config.tickMs ?? 2_000);
    // 规则改过（新增了自动审批类别）后，已经挂着的待审批也按现在的规则处理一次
    void this.#applyAutoRulesToPending().catch((error: unknown) => this.#log(`[approval] auto rules on pending failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** 待审批里，符合自动审批规则的批掉（停止只批自己的作业）。 */
  async #applyAutoRulesToPending(): Promise<void> {
    for (const a of this.store.approvals('pending')) {
      if (a.kind !== 'ops') continue;
      const action = (typeof a.action === 'string' ? JSON.parse(a.action) : a.action) as Record<string, unknown>;
      const mapping = this.#grantMapping(action);
      const rule = mapping === undefined ? undefined : this.#autoRule(mapping, action);
      if (rule === undefined || mapping === undefined) continue;
      if (rule.rule === 'stop.own' && !(await this.#ownJob(action, a.owner))) continue;
      if (!this.store.answerApproval(a.id, 'approved', `auto:${rule.rule}`)) continue;
      this.recordAuto(a.owner, { id: `auto-approve:${a.id}`, label: '自动审批规则' }, rule.action, { text: a.title, subject: { approval: a.id } });
      this.feed.changed('approval', a.id);
      void this.#refreshApprovalCards(a.id);
      this.#log(`[approval] ${a.id} approved by rule ${rule.rule}: ${a.title}`);
      void this.#runApproved(a.id, action, mapping.choiceFor?.[rule.action]);
    }
  }

  /** command 定时器到点：上一次还在跑就跳过；否则作为普通作业提交到 exec（日志、核对、通知全部复用）。 */
  async #runCommandTimer(t: TimerRow, now: number): Promise<void> {
    const cmd = t.command;
    if (cmd === undefined) return;
    const exec = cmd.exec ?? this.config.defaultExec;
    // 电脑离线（T3）：这次运行排队，电脑上线后补跑；离线期间同一个定时器到点多次只补跑一次
    if (this.execOffline(exec)) {
      const { duplicate } = this.execQueue.add(
        { exec: this.resolveExec(exec), kind: 'timer', payload: { timer: t.id }, owner: t.owner, user: t.user, title: `定时任务「${t.text}」`, dedupe: `timer:${t.id}` },
        now,
      );
      if (!duplicate) this.#log(`[timer] ${t.id} queued: exec ${exec} is offline`);
      return;
    }
    try {
      if (t.lastJob !== undefined) {
        const prev = await this.callExec<{ job?: { state: string } }>(t.lastJob.exec, 'exec.job', { id: t.lastJob.id }).catch(() => undefined);
        const state = prev?.job?.state;
        if (state === 'running' || state === 'admitting' || state === 'pending') {
          this.#log(`[timer] ${t.id} skipped: previous run ${t.lastJob.id} still ${state}`);
          return;
        }
      }
      const job = await this.callExec<{ id: string }>(exec, 'exec.submit', {
        name: t.text,
        category: cmd.category ?? 'check',
        spec: { command: cmd.command, cwd: cmd.cwd, launcher: 'local' },
        owner: t.owner,
        user: t.user,
      });
      this.store.indexJob(job.id, exec);
      this.timers.setLastJob(t.id, { exec, id: job.id });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.#log(`[timer] ${t.id} command failed to start: ${msg}`);
      this.emit({ type: EventTypes.timerDue, severity: 'error', dedupeKey: `timer:${t.id}:${now}:error`, subject: { timer: t.id }, payload: { text: t.text, kind: t.kind, cron: t.cron, error: msg }, owner: t.owner, user: t.user });
    }
  }

  /** 配置里没写的扩展：属于它的包已有状态（例如矩阵、自主模式）就打开，否则关闭（V4 迁移）。下次写配置时一并保存。 */
  #inferExtensions(): void {
    for (const id of this.extensions.unresolved()) {
      const users = this.#packs.filter((p) => p.extension === id).filter((p) => {
        try {
          return p.inUse?.(this.#ctx()) === true;
        } catch (error) {
          this.#log(`[pack] ${p.name} inUse failed: ${error instanceof Error ? error.message : String(error)}`);
          return false;
        }
      });
      if (users.length > 0) {
        this.extensions.set(id, true);
        this.#log(`[ext] ${id} enabled (existing ${users.map((p) => p.name).join(', ')} state)`);
      }
    }
    this.extensions.resolveRest();
  }

  /** 扩展是否启用（V4）。 */
  extensionEnabled(id: string): boolean {
    return this.extensions.enabled(id);
  }

  /** 某个领域包是否加载（config.json 的 packs；内核只按名字判断，不引用包）。 */
  hasPack(name: string): boolean {
    return this.#packs.some((p) => p.name === name);
  }

  /** 扩展未启用时抛 -32004。 */
  requireExtension(id: string): void {
    if (!this.extensions.enabled(id)) throw notEnabledError(id);
  }

  /** 打开或关闭扩展：先写配置再生效；关闭只拒绝新的请求，已有的作业、矩阵照常运行与监控。 */
  setExtension(id: string, enabled: boolean): ExtensionView {
    if (!this.extensions.known(id)) throw new RpcError(RpcErrorCode.invalidParams, `unknown extension ${id}`);
    const before = this.extensions.enabled(id);
    if (this.config.persistExtensions !== undefined) {
      const next = new Extensions(Object.fromEntries(Object.entries(this.extensions.snapshot()).map(([k, v]) => [k, v.enabled])));
      next.set(id, enabled);
      this.config.persistExtensions(next.snapshot());
    }
    this.extensions.set(id, enabled);
    if (before !== enabled) {
      this.#log(`[ext] ${id} ${enabled ? 'enabled' : 'disabled'}`);
      this.feed.changed('extension', id);
    }
    return this.extensions.view(id);
  }

  /** exec 名是否指本机（hub 同进程的 exec，或别名 "local"）。 */
  isLocalExec(name: string): boolean {
    return this.config.localExec !== undefined && (name === 'local' || name === this.config.localExec);
  }

  /** 除本机与用户自己的电脑外已配置的执行端（远程机器，属于“远程计算”扩展）。 */
  remoteExecs(): string[] {
    return [...this.links.keys()].filter((n) => !this.isOwnMachine(n));
  }

  /** exec 的连接方式。 */
  execKind(name: string): ExecKind | undefined {
    return this.#execKinds.get(this.resolveExec(name));
  }

  /**
   * 用户自己的机器：hub 本机的 exec，或经中继主动连出的电脑（T3）。在它们上跑作业是基础的“本地模式”，
   * 不需要“远程计算”扩展；ssh 机器仍然需要。
   */
  isOwnMachine(name: string): boolean {
    return this.isLocalExec(name) || this.execKind(name) === 'relay';
  }

  /**
   * 没给 cwd 时作业在 exec 上的工作目录。本机 exec：pi 会话的目录（会话就在这台机器上）。
   * 其他 exec：配置的 hub.peers.<名字>.cwd；没配置就报错——会话的目录在 hub 这台机器上，拿去远端会指向错误的位置。
   */
  defaultCwd(execIn: string, sessionCwd: string | undefined): string {
    const exec = this.resolveExec(execIn);
    if (this.isLocalExec(exec)) {
      if (sessionCwd !== undefined && sessionCwd !== '') return sessionCwd;
      throw new RpcError(RpcErrorCode.invalidParams, `cwd is required: this session did not report a working directory; pass an absolute path on ${exec}`);
    }
    const configured = this.config.execCwds?.[exec];
    if (configured !== undefined && configured !== '') return configured;
    throw new RpcError(
      RpcErrorCode.invalidParams,
      `cwd is required for exec "${exec}": the session's folder is on this computer, not on ${exec}. Pass an absolute path on ${exec}, or set hub.peers.${exec}.cwd in ~/.pi/always-on/config.json (or /ao peers add ${exec} --cwd <path>)`,
    );
  }

  /** request.spec 没有 cwd 时补上 defaultCwd（不改原对象）。 */
  #withCwd<T extends Record<string, unknown>>(request: T, exec: string, sessionCwd: string | undefined): T {
    const spec = request['spec'] as Record<string, unknown> | undefined;
    if (spec === undefined || typeof spec !== 'object' || spec['cwd'] !== undefined) return request;
    return { ...request, spec: { ...spec, cwd: this.defaultCwd(exec, sessionCwd) } };
  }

  /** exec 是主动连出的电脑并且此刻离线（派发类工作该排队）。 */
  execOffline(name: string): boolean {
    const exec = this.resolveExec(name);
    return this.#execKinds.get(exec) === 'relay' && this.links.get(exec)?.connected !== true;
  }

  /**
   * `ao notify-test --sample`：用示例事件走一遍领域包的通知格式（不写入事件表、不触发任何动作），
   * 再用真实数据生成一份早报，便于在真实渠道上检查排版。
   */
  async #sendSamples(): Promise<void> {
    const now = Date.now();
    const base = { seq: 0, origin: 'moon', dedupeKey: 'sample', severity: 'error' as Severity, owner: 'system', user: 'sample', createdAt: now };
    const samples: AoEvent[] = [
      {
        ...base,
        id: `sample-failed-${now}`,
        type: EventTypes.jobTerminal,
        subject: { job: 'j_sample_failed' },
        payload: {
          name: '示例 · GRPO seed3 训练',
          category: 'formal',
          state: 'failed',
          verdict: 'consistent',
          exitCode: 1,
          failure: 'resource',
          evidence: 'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB',
          attempt: 1,
          durationMs: 6_060_000,
          handle: { slurmJobId: '53412' },
          runDir: '/mnt/home/you/.pi/always-on/runs/r_sample',
          metrics: { step: 1200, loss: 0.4123, reward: 0.587 },
          logSource: 'stderr',
          logTail: ['step 1199 | loss 0.4125 | reward 0.586', 'step 1200 | loss 0.4123 | reward 0.587', 'Traceback (most recent call last):', '  File "train.py", line 212, in <module>', 'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB'],
        },
      },
      {
        ...base,
        severity: 'info',
        id: `sample-done-${now}`,
        type: EventTypes.jobTerminal,
        subject: { job: 'j_sample_done' },
        payload: {
          name: '示例 · GRPO seed1 训练',
          category: 'formal',
          state: 'completed',
          verdict: 'consistent',
          exitCode: 0,
          attempt: 2,
          durationMs: 25_380_000,
          handle: { slurmJobId: '53398' },
          summary: 'eval_acc=0.634 on 7 datasets',
          metrics: { eval_acc: 0.634, reward: 0.712, kl: 0.0412 },
          logSource: 'stdout',
          logTail: ['eval [7/7] done', 'eval_acc=0.634', 'saved checkpoint to outputs/seed1/final'],
        },
      },
    ];
    let i = 0;
    for (const e of samples) {
      for (const pack of this.#packs) {
        const n = pack.formatNotice?.(e, this.#ctx());
        if (n === undefined) continue;
        i += 1;
        this.notify({ severity: e.severity, title: n.title, body: n.body, dedupeKey: `channels.test:sample:${now}:${i}`, owner: 'system', ...(n.fields === undefined ? {} : { fields: n.fields }), ...(n.details === undefined ? {} : { details: n.details }) });
        break;
      }
    }
    await this.#sendReport('daily', now - 86_400_000, now, `channels.test:report:${now}`);
  }

  /** 设置概览（settings.get / settings.set 的返回）。 */
  settings(): { notifyLevel: NotifyLevel; notifyWhenPresent: boolean; idleAwayMinutes: number } {
    const n = this.notifySettings();
    return { notifyLevel: n.level, notifyWhenPresent: n.whenPresent, idleAwayMinutes: this.config.idleAwayMs === undefined ? 0 : Math.round(this.config.idleAwayMs / 60_000) };
  }

  /** 当前的通知设置（可在运行时由 settings.set 修改）。 */
  notifySettings(): { level: NotifyLevel; whenPresent: boolean } {
    return { level: this.config.notify?.level ?? 'important', whenPresent: this.config.notify?.whenPresent ?? true };
  }

  /** 临时静音：到 until 为止远程渠道不推（错误、审批与你主动要的回复除外），期间的消息结束后合成一条；undefined 取消。存在 hub.db，重启不丢。 */
  mute(until: number | undefined): void {
    this.store.kvSet(MUTE_KV, 'until', until === undefined ? undefined : String(until));
  }

  /** 静音到什么时候（没有静音或已到期为 undefined）。 */
  mutedUntil(now = Date.now()): number | undefined {
    const v = Number(this.store.kvGet(MUTE_KV, 'until') ?? 0);
    return v > now ? v : undefined;
  }

  /** 早报 / 周报：优先用领域包的版本（按任务分组、作业明细），没有时用通用统计。日报之后给开了“群日报”的绑定群各发一份。 */
  async #sendReport(kind: 'daily' | 'weekly', since: number, now: number, dedupeKey: string): Promise<void> {
    const r = await this.#buildReport(kind, since, now);
    this.notify({ severity: 'info', title: r.title, body: r.body, dedupeKey, owner: 'system', ...reportExtra(r, kind === 'weekly' ? '周报' : '早报') });
    if (kind === 'daily' && dedupeKey.startsWith('report:') && !dedupeKey.startsWith('report:menu:')) await this.#sendGroupDigests(since, now);
    // 成员动态（主人私下一份、绑定群一份）：只随定时早报
    if (kind === 'daily' && dedupeKey.startsWith('report:') && !dedupeKey.startsWith('report:menu:')) await this.memberCollab.daily(now);
  }

  /** 报告内容：owner 给出时只看这个任务（群日报）。 */
  async #buildReport(kind: 'daily' | 'weekly', since: number, now: number, owner?: string): Promise<NoticeContent> {
    const events = this.store.eventsSinceTime(since).filter((e) => owner === undefined || e.owner === owner);
    const pending = this.store.approvals('pending').filter((a) => owner === undefined || a.owner === owner);
    const title = kind === 'weekly' ? '周报' : '早报';
    const input: ReportInput = {
      kind,
      since,
      now,
      events,
      pendingApprovals: pending.map((a) => ({ id: a.id, title: a.title, owner: a.owner, kind: a.kind })),
      execs: [...this.links.keys()],
      label: (o) => this.label(o),
      ...(owner === undefined ? {} : { owner }),
    };
    for (const pack of this.#packs) {
      try {
        const r = await pack.report?.(input, this.#ctx());
        if (r !== undefined) return r;
      } catch (error) {
        this.#log(`[pack] ${pack.name} report failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return buildReport(events, pending.length, (o) => this.label(o), title);
  }

  /** 开了群日报的绑定群：各发一份这个任务的日报（只发到绑定了群的渠道，不发到其他地方）。 */
  async #sendGroupDigests(since: number, now: number): Promise<void> {
    for (const t of this.store.tasks('active')) {
      if (this.store.kvGet(DIGEST_KV, t.id) !== '1') continue;
      for (const ch of this.#channels) {
        const chat = ch.boundChat?.(t.id);
        if (chat === undefined) continue;
        try {
          await this.#sendGroupDigest(ch, t.id, chat, since, now, true, `report:digest:${t.id}:${now}`);
        } catch (error) {
          this.#log(`[report] group digest for ${t.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  /**
   * 一个绑定群的日报：群里讨论的要点（后台 agent 摘要；没有讨论就不写）、这个任务的作业进展、待审批。
   * advance：定时日报把“群日报”游标推进到最新（下一份只看之后的讨论）；临时要的不推进。
   */
  async #sendGroupDigest(ch: Channel, task: string, chat: string, since: number, now: number, advance: boolean, dedupeKey: string): Promise<void> {
    const r = await this.#buildReport('daily', since, now, task);
    const lines = ch.discussion?.(chat, 'digest', { maxAgeMs: now - since, advance }) ?? [];
    let discussion = '';
    if (lines.length > 0) {
      const summary = await this.#summarizeDiscussion(task, lines, 'digest');
      discussion = `**群里的讨论（${lines.length} 条）**\n${summary ?? '（没有启用后台 agent，不做摘要）'}\n\n`;
    }
    const title = `群日报 · ${new Date(now).getMonth() + 1}月${new Date(now).getDate()}日`;
    this.notify({ severity: 'info', title, body: `${discussion}${r.body}`, dedupeKey, owner: task, only: ch.name, ...reportExtra({ ...r, body: `${discussion}${r.body}` }, '群日报') });
  }

  /**
   * 把群里的讨论整理成文字：用后台 agent 的模型做一次性补全（不进任何对话），没有 complete 时用 ask；没有后台 agent 返回 undefined。
   * mode = notes：结论 / 待办 / 分歧；digest：几条要点。
   */
  async #summarizeDiscussion(task: string, lines: readonly { name: string; text: string; at: number }[], mode: 'notes' | 'digest'): Promise<string | undefined> {
    if (this.agent === undefined) return undefined;
    const hhmm = (at: number): string => new Date(at).toTimeString().slice(0, 5);
    const transcript = lines.map((h) => `${hhmm(h.at)} ${h.name}：${h.text}`).join('\n');
    const system =
      mode === 'notes'
        ? '你在整理一个研究小组的群聊讨论。只依据讨论内容，不要编造。用简洁的中文 markdown，分三部分：**结论**（已经达成一致的决定）、**待办**（谁要做什么；不知道负责人就不写人名）、**分歧**（还没有定下来的问题和各方观点）。每部分用列表，没有内容写“无”。不要写其他内容。'
        : '你在为一个研究小组写群日报。只依据下面的群聊讨论，用 3–6 条中文要点（markdown 列表）概括讨论了什么、定了什么、还有什么没定。不要编造，不要写其他内容。';
    const user = `任务：${this.label(task)}\n\n[群聊讨论]\n${transcript}\n[讨论结束]`;
    try {
      const out = this.agent.complete !== undefined ? await this.agent.complete({ system, user }) : await this.agent.ask(`channel:summary:${task}`, `${system}\n\n${user}`);
      const text = out.trim();
      return text.length > 0 ? text : undefined;
    } catch (error) {
      this.#log(`[summary] discussion summary for ${task} failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  #makeLink(name: string, open: PeerOpener, kind: ExecKind): PeerLink {
    this.#execKinds.set(name, kind);
    const link = new PeerLink({
      name,
      open,
      cursor: () => this.store.cursor(name),
      onEvents: (events) => void this.ingest(name, events),
      onState: (state, error) => {
        // close() 之后连接还会报告断开：数据库已关闭，不再记录
        if (this.#closed) return;
        this.store.setPeerState(name, state, error);
        this.#log(`[peer] ${name} ${state}${error === undefined ? '' : ` (${error})`}`);
        this.feed.changed('peer', name);
        if (state === 'connected' && kind === 'relay') void this.#drainQueue(name);
      },
      ...(kind === 'relay' ? { offlineError: () => new RpcError(RpcErrorCode.execOffline, EXEC_OFFLINE_MESSAGE, { exec: name }) } : {}),
    });
    this.links.set(name, link);
    return link;
  }

  /**
   * 登记一台主动连出的电脑为 exec（T3）：不等它连上（电脑可能关着）。同名的 relay exec 已登记时什么都不做。
   */
  registerExec(name: string, open: PeerOpener, kind: ExecKind): void {
    const existing = this.links.get(name);
    if (existing !== undefined) {
      if (this.#execKinds.get(name) === kind) return;
      throw new RpcError(RpcErrorCode.conflict, `exec ${name} already exists`);
    }
    const link = this.#makeLink(name, open, kind);
    this.#log(`[peer] ${name} registered (${kind})`);
    this.feed.changed('peer', name);
    if (this.#started && kind !== 'relay') void link.start();
  }

  /** 电脑上线（新会话）：立刻连上并订阅事件；连上后派发离线队列。 */
  async execUp(name: string, available: () => boolean): Promise<void> {
    const link = this.links.get(name);
    if (link === undefined) return;
    await link.start();
    // 上一次连接正在建立时会话被替换：再试一次
    if (!link.connected && available()) await link.start();
  }

  /** 移除一台 exec（吐销电脑）。已排队的工作一并删除。 */
  removeExec(name: string): void {
    const link = this.links.get(name);
    if (link === undefined) return;
    link.close();
    this.links.delete(name);
    this.#execKinds.delete(name);
    for (const w of this.execQueue.pending(name)) this.execQueue.remove(w.id);
    this.store.setPeerState(name, 'removed');
    this.#log(`[peer] ${name} removed`);
    this.feed.changed('peer', name);
  }

  // -------------------------------------------------------------------------
  // 离线队列（T3）

  /** 动作的目标 exec 与说明：内核认识 submit，其余问包。 */
  #deferrable(action: Record<string, unknown>): { exec: string; title: string } | undefined {
    if (action['type'] === 'submit' && typeof action['exec'] === 'string') {
      const req = (action['request'] ?? {}) as { name?: unknown };
      return { exec: action['exec'], title: `作业「${String(req.name ?? '')}」` };
    }
    for (const pack of this.#packs) {
      const d = pack.deferrable?.(action, this.#ctx());
      if (d !== undefined) return d;
    }
    return undefined;
  }

  /** 动作要去的电脑离线时排队并返回排队结果；否则 undefined。 */
  deferIfOffline(action: Record<string, unknown>, owner: string, user: string): DeferredWork | undefined {
    const d = this.#deferrable(action);
    if (d === undefined || !this.execOffline(d.exec)) return undefined;
    return this.#enqueue({ exec: this.resolveExec(d.exec), kind: 'action', payload: action, owner, user, title: d.title });
  }

  #enqueue(w: Omit<QueuedWork, 'id' | 'createdAt'>): DeferredWork {
    const { work } = this.execQueue.add(w);
    this.#log(`[queue] ${work.id} ${work.title} queued for ${work.exec} (offline; ${this.execQueue.count(work.exec)} waiting)`);
    this.feed.changed('peer', work.exec);
    return { deferred: true, queued: work.id, exec: work.exec, title: work.title, message: `电脑离线：${work.title}已排队，电脑开机后自动执行` };
  }

  /** 电脑重新上线：按先后派发队列，并说明推迟到了什么时候。 */
  async #drainQueue(exec: string): Promise<void> {
    if (this.#draining.has(exec)) return;
    this.#draining.add(exec);
    try {
      for (;;) {
        const w = this.execQueue.pending(exec)[0];
        if (w === undefined) return;
        if (this.links.get(exec)?.connected !== true) return; // 又离线了：留到下次上线
        this.execQueue.remove(w.id);
        const at = Date.now();
        const hhmm = new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: this.timers.tz });
        let error: string | undefined;
        let result: unknown;
        try {
          result = await this.#dispatchQueued(w, at);
        } catch (e) {
          if (e instanceof RpcError && e.code === RpcErrorCode.execOffline) {
            // 派发途中又离线：放回队列
            this.execQueue.add({ exec: w.exec, kind: w.kind, payload: w.payload, owner: w.owner, user: w.user, title: w.title }, w.createdAt);
            return;
          }
          error = e instanceof Error ? e.message : String(e);
        }
        const r = result as { error?: unknown } | undefined;
        if (error === undefined && typeof r?.error === 'string') error = r.error;
        const text = error === undefined ? `因电脑离线，${w.title}推迟到 ${hhmm} 执行` : `因电脑离线推迟的${w.title}在 ${hhmm} 执行失败：${error}`;
        this.#log(`[queue] ${w.id} ${error === undefined ? 'dispatched' : `failed: ${error}`} (${exec}, waited ${Math.round((at - w.createdAt) / 60_000)} min)`);
        if (isTaskId(w.owner)) this.say(w.owner, 'system', text, { type: 'deferred', exec, queued: w.id, ok: error === undefined });
        this.notify({ severity: error === undefined ? 'info' : 'warn', title: text, body: `排队于 ${new Date(w.createdAt).toLocaleString('zh-CN', { hour12: false, timeZone: this.timers.tz })}`, dedupeKey: `queue:${w.id}`, owner: w.owner });
      }
    } finally {
      this.#draining.delete(exec);
    }
  }

  async #dispatchQueued(w: QueuedWork, now: number): Promise<unknown> {
    switch (w.kind) {
      case 'action':
        return this.executeAction(w.payload);
      case 'submit': {
        const job = await this.callExec<{ id: string }>(w.exec, 'exec.submit', w.payload);
        this.store.indexJob(job.id, w.exec);
        return job;
      }
      case 'timer': {
        const t = this.timers.get(String(w.payload['timer']));
        // 周期定时器被暂停或取消就不补跑；一次性的到点后已标为 done，照常补跑
        if (t === undefined || (t.cron !== undefined && t.status !== 'active')) return { error: '定时器已取消' };
        await this.#runCommandTimer(t, now);
        return undefined;
      }
      default:
        return { error: `unknown queued work ${String(w.kind)}` };
    }
  }

  /**
   * 运行时新增一个 exec（`/ao peers add`）：建立连接并等它连上或明确失败。
   * 失败时移除这条连接，返回远端的真实原因。
   */
  async addExec(name: string, open: PeerOpener, timeoutMs = 120_000): Promise<{ ok: boolean; error?: string }> {
    if (this.links.has(name)) throw new RpcError(RpcErrorCode.conflict, `exec ${name} already exists`);
    const link = this.#makeLink(name, open, 'ssh');
    const deadline = Date.now() + timeoutMs;
    await link.start();
    while (!link.connected && link.lastError === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    if (link.connected) return { ok: true };
    const error = link.lastError ?? `no connection within ${Math.round(timeoutMs / 1000)}s`;
    link.close();
    this.links.delete(name);
    this.#execKinds.delete(name);
    return { ok: false, error };
  }

  #closed = false;

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    // 等正在执行的 tick 结束，避免它访问已关闭的数据库
    for (let i = 0; i < 250 && this.#ticking; i += 1) await new Promise((r) => setTimeout(r, 20));
    this.#logFollower?.close();
    for (const link of this.links.values()) link.close();
    for (const ch of this.#channels) await ch.close?.();
    this.agentDuty.close();
    this.datasets.close();
    this.store.close();
  }

  /** 插件声明的数据集（C9）：安装的插件与启用了的内置插件，没有就建立（带 seed）。出错只记日志。 */
  syncDatasets(): void {
    let decl: ReturnType<PluginStore['declaredDatasets']>;
    try {
      decl = this.plugins.declaredDatasets();
    } catch (error) {
      this.#log(`[datasets] ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const p of decl) {
      for (const d of p.datasets) {
        try {
          const existed = this.datasets.get(d.id) !== undefined;
          const problem = this.datasets.ensureDeclared(p.plugin, d, () => (d.seed === undefined ? undefined : p.readSeed(d.seed)));
          if (problem !== undefined) this.#log(`[datasets] ${problem}`);
          else if (!existed) {
            this.#log(`[datasets] created ${d.id} for plugin ${p.plugin}`);
            this.feed.changed('dataset', d.id);
          }
        } catch (error) {
          this.#log(`[datasets] plugin ${p.plugin} dataset ${d.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
  }

  /** 数据集的参数错误转成 -32602。 */
  #dataset<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof DatasetError) throw new RpcError(RpcErrorCode.invalidParams, error.message);
      throw error;
    }
  }

  /** agent 的数据集操作（ws_dataset，C9）：读直接做；写由 WorkspaceActions 按风险判定后到这里。 */
  #datasetAction(action: Record<string, unknown>): unknown {
    this.syncDatasets();
    const op = String(action['op']);
    const id = action['id'];
    const r = this.#dataset((): unknown => {
      switch (op) {
        case 'list':
          return { datasets: this.datasets.list() };
        case 'describe': {
          const d = this.datasets.require(id);
          return { dataset: d, sample: this.datasets.query(d.id, { limit: 5 }).rows };
        }
        case 'query':
          return this.datasets.query(id, { where: action['where'], select: action['select'], orderBy: action['orderBy'], limit: action['limit'], offset: action['offset'] });
        case 'stats':
          return this.datasets.stats(id, { column: action['column'], where: action['where'], groupBy: action['groupBy'] });
        case 'create':
          return this.datasets.create({ id, title: action['title'], description: action['description'], schema: action['schema'], createdBy: 'agent' });
        case 'upsert':
          return this.datasets.upsert(id, action['rows']);
        case 'delete':
          return this.datasets.delete(id, action['where']);
        default:
          throw new DatasetError(`unknown dataset op ${op}`);
      }
    });
    if (op === 'create' || op === 'upsert' || op === 'delete') this.feed.changed('dataset', String((r as { id?: unknown }).id ?? id));
    return r;
  }

  #log(line: string): void {
    this.config.log?.(line);
  }

  // -------------------------------------------------------------------------
  // 事件导入与路由

  async ingest(peer: string, events: readonly AoEvent[]): Promise<void> {
    // 定时命令（ao_timer command）的作业事件都带上定时器 ID：开始、成功只记进摘要，失败照常送达并叫醒（见 #consumerFor、wantsWake）
    const tagged = events.map((e) => {
      if (e.subject.job === undefined) return e;
      const t = this.timers.timerForJob(e.subject.job);
      return t === undefined ? e : { ...e, payload: { ...e.payload, timer: t.id } };
    });
    const imported = this.store.importEvents(peer, tagged);
    for (const e of imported) this.feed.publish(e);
    for (const e of imported) await this.#route(e);
  }

  /** hub 本地事件。 */
  emit(e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>): AoEvent | undefined {
    const event = this.store.appendLocalEvent(e);
    if (event !== undefined) {
      this.feed.publish(event);
      void this.#route(event);
    }
    return event;
  }

  presenceOf(owner: string): Presence | 'offline' {
    if (isTaskId(owner)) {
      const driver = this.store.task(owner)?.driver;
      return driver === undefined ? 'offline' : this.presenceOf(driver);
    }
    const s = this.#sessions.get(owner);
    return s === undefined ? 'offline' : s.presence;
  }

  /** 会话提交作业时的 owner：绑定任务且是主驾驶时为任务，否则为会话。 */
  ownerFor(sessionId: string): string {
    const st = this.#sessions.get(sessionId);
    return st?.task !== undefined && !st.observer ? st.task : sessionId;
  }

  /** 事件 owner 的显示标签：任务标题或会话名。 */
  label(owner: string): string {
    if (isTaskId(owner)) return this.store.task(owner)?.title ?? owner;
    const st = this.#sessions.get(owner);
    const info = this.store.session(owner);
    const name = st?.name ?? info?.name;
    const cwd = st?.cwd ?? info?.cwd;
    return [name, cwd === undefined ? undefined : cwd.split(/[\\/]/).filter((x) => x.length > 0).pop()].filter((x) => x !== undefined).join(' · ') || owner.slice(0, 8);
  }

  #consumersFor(sessionId: string): string[] {
    const st = this.#sessions.get(sessionId);
    const out = [`session:${sessionId}`];
    if (st?.task !== undefined && !st.observer && st.helper !== true) out.push(`task:${st.task}`);
    return out;
  }

  #driverPeer(owner: string): RpcPeer | undefined {
    const sessionId = isTaskId(owner) ? this.store.task(owner)?.driver : owner;
    return sessionId === undefined ? undefined : this.#sessions.get(sessionId)?.peer;
  }

  async #route(event: AoEvent): Promise<void> {
    const presence = this.presenceOf(event.owner);
    const consumer = this.#consumerFor(event, presence);
    this.store.addDelivery(event.id, consumer);
    if (consumer.startsWith('session:') || consumer.startsWith('task:')) this.#driverPeer(event.owner)?.notify('events.available', { count: this.store.pendingCount(consumer) });
    if (consumer === 'agent') this.signals.emit('agent.available');
    // 作业开始、结束：群置顶的任务状态卡马上重画
    if (isTaskId(event.owner) && (event.type === EventTypes.jobStarted || event.type === EventTypes.jobTerminal) && this.#channels.some((c) => c.boardChat?.(event.owner) !== undefined)) this.#memberBoardChanged(event.owner);
    // 推不推、推到哪些渠道，由 notify() 按通知层级与在场状态统一决定
    const tier = this.#eventTier(event);
    if (tier !== undefined) this.#notifyChannels(event, tier);
    // agent 做了事（审批、依据授权的自动处理、批次开始与结束）：作为卡片记进任务对话
    if (isTaskId(event.owner)) {
      try {
        const line = this.describeEvent(event);
        if (line?.card !== undefined) this.say(event.owner, 'agent', line.text, { ...line.card, event: event.id });
      } catch (error) {
        this.#log(`[conversation] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const pack of this.#packs) {
      try {
        await pack.onEvent?.(event, this.#ctx());
      } catch (error) {
        this.#log(`[pack] ${pack.name} onEvent failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 与工作区 agent 有关的结束事件（批次、作业、审批答复、授权结束）与它设的提醒到点：叫醒这个工作区的 agent（W3、V2）
    try {
      await this.agentWake.onEvent(event);
    } catch (error) {
      this.#log(`[agent-wake] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 有图形客户端在前台：用户就在电脑前，不再往手机推（gateway.md §4.2）。 */
  #uiPresent(): boolean {
    for (const s of this.#sessions.values()) if (s.ui && s.presence === 'present') return true;
    return false;
  }

  #consumerFor(event: AoEvent, presence: Presence | 'offline'): string {
    // 任务的事件始终进任务队列：换会话、换主驾驶都不用搬动（D35）
    // 例外：发给后台 agent 的工作区消息只交给 agent（宿主离线时留在队列里，上线后认领，W3）
    if (event.type === EventTypes.agentPost) return 'agent';
    // 定时命令的例行运行（开始、成功结束、日志）不进会话或任务队列，只记进摘要；失败（error）照常送达
    if (event.payload['timer'] !== undefined && event.severity !== 'error') return `digest:${event.owner}`;
    if (isTaskId(event.owner)) return `task:${event.owner}`;
    // 图形客户端不认领队列：它名下的事件按离线处理（交给 agent 或进摘要）
    if (presence !== 'offline' && this.#sessions.get(event.owner)?.ui !== true) return `session:${event.owner}`;
    if (this.config.agentEnabled === true && !this.agentDuty.digestMode && event.subject.brief !== undefined && wantsWake(event)) return 'agent';
    return `digest:${event.owner}`;
  }

  /** 事件的通知层级：审批与失败固定 critical；其余由领域包决定；undefined 表示不推送。 */
  #eventTier(event: AoEvent): NoticeTier | undefined {
    if (event.severity === 'approval' || event.type === EventTypes.approvalRequest) return 'critical';
    if (event.severity === 'error') return 'critical';
    // 定时命令的例行运行（开始、成功）不算异动，任何层级都不推送；失败上面已按 critical 处理
    if (event.payload['timer'] !== undefined) return undefined;
    for (const pack of this.#packs) {
      const t = pack.noticeTier?.(event);
      if (t !== undefined) return t;
    }
    return undefined;
  }

  /** 某个 owner 现在是否在场（会话在场，或桌面客户端在前台）；system 看你是否在任何会话里在场。 */
  #ownerPresent(owner: string): boolean {
    if (this.#uiPresent()) return true;
    if (owner === 'system' || !(isTaskId(owner) || this.#sessions.has(owner))) {
      for (const s of this.#sessions.values()) if (s.presence === 'present' && !s.observer) return true;
      return false;
    }
    return this.presenceOf(owner) === 'present';
  }

  #notifyChannels(event: AoEvent, tier: NoticeTier = 'critical'): void {
    const p = event.payload;
    // 审批请求：一件事一张卡，dedupeKey 带审批 ID，便于发送时加按钮、处理后原地更新（§14.2）
    // 卡片上只有白话的四行（要做什么 / 为什么要你批 / 代价 / 不批会怎样），命令与证据只留在审批记录里
    if (event.type === EventTypes.approvalRequest && event.subject.approval !== undefined) {
      const a = this.store.approval(event.subject.approval);
      const body = a === undefined ? '' : approvalLines(a).join('\n');
      this.notify({ severity: 'approval', title: String(p['title'] ?? event.type), body, dedupeKey: `approval:${event.subject.approval}`, owner: event.owner, tier });
      return;
    }
    // 领域包可以为自己的事件写更完整的通知（中文状态、字段、日志末尾、建议）
    for (const pack of this.#packs) {
      let n: NoticeContent | undefined;
      try {
        n = pack.formatNotice?.(event, this.#ctx());
      } catch (error) {
        this.#log(`[pack] ${pack.name} formatNotice failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (n !== undefined) {
        const m: Parameters<HubService['notify']>[0] = { severity: event.severity, title: n.title, body: n.body, dedupeKey: `event:${event.id}`, owner: event.owner, tier };
        if (n.fields !== undefined) m.fields = n.fields;
        if (n.details !== undefined) m.details = n.details;
        if (n.charts !== undefined) m.charts = n.charts;
        if (n.images !== undefined) m.images = n.images;
        this.notify(m);
        return;
      }
    }
    const title = event.type === EventTypes.jobTerminal ? `${String(p['name'] ?? event.subject.job)} ${String(p['state'] ?? '')}` : event.type;
    const body = [p['failure'] === undefined ? undefined : `类别 ${String(p['failure'])}`, p['evidence'] === undefined ? undefined : `证据 ${String(p['evidence'])}`, p['summary'] === undefined ? undefined : String(p['summary'])]
      .filter((x) => x !== undefined)
      .join('\n');
    this.notify({ severity: event.severity, title, body, dedupeKey: `event:${event.id}`, owner: event.owner, tier });
  }

  /**
   * 所有通知的唯一出口。规则（hub.notify）：
   * - 层级：tier 高于用户选择的 level 的不推（控制台日志除外）。未指定 tier 时，error / approval 视为 critical，其余 important；
   * - 在场：你在场（任务的会话在场，或桌面客户端在前台）时不推（控制台日志除外），除非 whenPresent 打开；
   * - 例外：早报 / 周报、你主动要的回复（状态、提问、测试）总是推送；审批超时提醒在场也推。
   */
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string; tier?: NoticeTier; force?: boolean; only?: string } & NoticeExtra): void {
    const title = m.owner === 'system' ? m.title : `[${this.label(m.owner)}] ${m.title}`;
    const extra: NoticeExtra = {};
    if (m.fields !== undefined && m.fields.length > 0) extra.fields = m.fields;
    if (m.details !== undefined) extra.details = m.details;
    if (m.replyTo !== undefined) extra.replyTo = m.replyTo;
    if (m.attachment !== undefined) extra.attachment = m.attachment;
    if (m.privateToOwner === true) extra.privateToOwner = true;
    if (m.commands !== undefined && m.commands.length > 0) extra.commands = m.commands;
    if (m.controls !== undefined && m.controls.length > 0) extra.controls = m.controls;
    if (m.answers !== undefined && m.answers.length > 0) extra.answers = m.answers;
    if (m.charts !== undefined && m.charts.length > 0) extra.charts = m.charts;
    if (m.images !== undefined && m.images.length > 0) extra.images = m.images;
    const always = m.force === true || userInitiated(m.dedupeKey) || m.dedupeKey.startsWith('report:');
    const tier: NoticeTier = m.tier ?? (m.severity === 'error' || m.severity === 'approval' ? 'critical' : 'important');
    const settings = this.notifySettings();
    const levelOk = always || TIER_RANK[tier] <= LEVEL_RANK[settings.level];
    const bypassPresence = always || m.dedupeKey.startsWith('approval-remind:') || settings.whenPresent;
    const present = !bypassPresence && this.#ownerPresent(m.owner);
    for (const ch of this.#channels) {
      // only：只发到这个渠道（例如只发到飞书绑定群的群日报）
      if (m.only !== undefined && ch.name !== m.only) continue;
      if (ch.name !== 'console' && !levelOk) continue;
      // 绑定了群的任务：群是共享给别人的，你在场时也照常发到群里
      const shared = isTaskId(m.owner) && ch.boundChat?.(m.owner) !== undefined;
      if (ch.name !== 'console' && present && !shared) continue;
      this.store.enqueueOutgoing({ channel: ch.name, severity: m.severity, title, body: m.body, dedupeKey: m.dedupeKey, owner: m.owner, ...(Object.keys(extra).length > 0 ? { extra } : {}) });
    }
  }

  // -------------------------------------------------------------------------
  // 周期任务：会话离线交接、审批过期、发件箱

  #ticking = false;

  #lastHousekeeping = 0;
  #lastTaskDocs = 0;
  #taskDocsBusy = false;
  /** 每个任务上次写进“任务状态”文档的内容（没变就不重写）。 */
  readonly #taskDocText = new Map<string, string>();

  /**
   * 每分钟一次：有文档标签页的任务群，“任务状态”文档内容变了就整篇重写。
   * 放在后台做（不挡住 tick），一次只跑一轮。
   */
  #refreshTaskDocs(now: number): void {
    if (this.#taskDocsBusy || now - this.#lastTaskDocs < (this.config.taskDocsMs ?? 60_000)) return;
    const chans = this.#channels.filter((c) => c.taskDoc !== undefined);
    if (chans.length === 0) return;
    this.#lastTaskDocs = now;
    this.#taskDocsBusy = true;
    void (async () => {
      for (const t of this.store.tasks('active')) {
        const md = await this.taskStatusMarkdown(t.id, now);
        if (this.#taskDocText.get(t.id) === md) continue;
        for (const ch of chans) {
          try {
            if (await ch.taskDoc!(t.id, 'status', t.title, md)) this.#taskDocText.set(t.id, md);
          } catch (error) {
            this.#log(`[taskdoc] ${ch.name} status of ${t.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    })()
      .catch((error: unknown) => this.#log(`[taskdoc] refresh failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        this.#taskDocsBusy = false;
      });
  }

  /** “任务状态”文档的内容。 */
  async taskStatusMarkdown(task: string, now = Date.now()): Promise<string> {
    const t = this.store.task(task)!;
    const jobs = await this.#taskJobs(task);
    const driver = t.driver === undefined ? undefined : this.label(t.driver);
    return statusMarkdown({
      title: t.title,
      ...(this.workspaceExec(t.id) === undefined ? {} : { exec: this.workspaceExec(t.id)! }),
      ...(driver === undefined ? {} : { driver }),
      driverOnline: t.driver !== undefined && this.#sessions.has(t.driver),
      jobs,
      approvals: this.store.pendingApprovalsFor(task).map((a) => ({ title: a.title, createdAt: a.createdAt })),
      members: this.memberWorkspaces.list(task).map((w) => ({ name: w.name, branch: w.branch })),
      decisions: recentDecisions(this.store.db, task, 3),
      now,
    });
  }

  /**
   * 每小时一次：发件箱里已发出的附件内容清掉、超过 30 天的已发出行删掉；空出大量空间时 VACUUM 收回。
   * 曾经因为每个渠道各存一份附件 base64（视频几十 MB × 4 个渠道 × 多次），hub.db 涨到 1.9 GB。
   */
  #housekeeping(now: number): void {
    if (now - this.#lastHousekeeping < (this.config.housekeepingMs ?? 3_600_000)) return;
    this.#lastHousekeeping = now;
    try {
      const r = this.store.pruneOutbox(now, (this.config.outboxKeepDays ?? 30) * 86_400_000);
      const free = this.store.freeBytes();
      if (r.stripped + r.deleted > 0) this.#log(`[housekeeping] outbox: stripped ${r.stripped} attachment(s), deleted ${r.deleted} old row(s); ${(free / 1e6).toFixed(1)} MB free in hub.db`);
      if (free > 64 * 1024 * 1024) {
        const t0 = Date.now();
        this.store.vacuum();
        this.#log(`[housekeeping] VACUUM reclaimed ${(free / 1e6).toFixed(1)} MB in ${Date.now() - t0} ms`);
      }
    } catch (error) {
      this.#log(`[housekeeping] failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async tick(now = Date.now()): Promise<void> {
    // 不可重入：两次 tick 重叠会让矩阵补位重复提交；关闭后不再访问数据库
    if (this.#ticking || this.#closed) return;
    this.#ticking = true;
    try {
      await this.#tick(now);
    } finally {
      this.#ticking = false;
    }
  }

  async #tick(now: number): Promise<void> {
    this.#housekeeping(now);
    this.#refreshTaskDocs(now);
    // 子 agent 状态板的滚动刷新
    this.#refreshSubagents(now);
    // agent 宿主离线提醒（§16.4）；提醒后交给 agent 的事件改进摘要
    this.agentDuty.tick(now);
    const agentRoutable = this.config.agentEnabled === true && !this.agentDuty.digestMode;
    // 会话离线超过宽限期 → 事件转交（有 agent 则给 agent，否则留在摘要）
    for (const [owner, since] of this.#offlineSince) {
      if (now - since < (this.config.handoffGraceMs ?? 600_000)) continue;
      this.#offlineSince.delete(owner);
      const to = agentRoutable ? 'agent' : `digest:${owner}`;
      const moved = this.store.reassign(`session:${owner}`, to);
      if (moved > 0) this.#log(`[route] session ${owner} offline; ${moved} event(s) → ${to}`);
      if (moved > 0 && to === 'agent') this.signals.emit('agent.available');
    }
    // 任务没有在线主驾驶超过宽限期 → 交给后台 agent（若启用）
    if (agentRoutable) {
      for (const t of this.store.tasks('active')) {
        if (t.driver !== undefined && this.#sessions.has(t.driver)) continue;
        const since = t.driver === undefined ? t.updatedAt : (this.#offlineSince.get(t.driver) ?? t.updatedAt);
        if (now - since < (this.config.handoffGraceMs ?? 600_000)) continue;
        const moved = this.store.reassign(`task:${t.id}`, 'agent');
        if (moved > 0) {
          this.#log(`[route] task ${t.title} has no driver; ${moved} event(s) → agent`);
          this.signals.emit('agent.available');
        }
      }
    }
    // 闲置自动离开（D24）
    for (const [, s] of this.#sessions) {
      if (!s.manualAway && s.presence === 'present' && this.config.idleAwayMs !== undefined && now - s.lastInputAt > this.config.idleAwayMs) {
        s.presence = 'away';
        s.peer.notify('session.presence', { presence: 'away', reason: 'idle' });
        if (!s.observer) this.#notePresence(s.task, '闲置');
      }
    }
    for (const a of this.store.dueApprovals(now)) this.#approvalTimeout(a, now);
    this.#pushQuestions(now);
    // 使用中的授权到期：通知一次
    for (const g of this.grants.expiredInUse(now)) this.#grantEnded(g, 'expired');
    for (const t of this.timers.takeDue(now)) {
      if (t.kind === 'report') {
        const since = now - (t.text === 'weekly' ? 7 * 86_400_000 : 86_400_000);
        await this.#sendReport(t.text === 'weekly' ? 'weekly' : 'daily', since, now, `report:${t.id}:${now}`);
        continue;
      }
      if (t.kind === 'command') {
        await this.#runCommandTimer(t, now);
        continue;
      }
      this.emit({ type: EventTypes.timerDue, severity: 'info', dedupeKey: `timer:${t.id}:${now}`, subject: { timer: t.id }, payload: { text: t.text, kind: t.kind, cron: t.cron }, owner: t.owner, user: t.user });
    }
    for (const pack of this.#packs) {
      try {
        await pack.tick?.(this.#ctx(), now);
      } catch (error) {
        this.#log(`[pack] ${pack.name} tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // 监测与触发（C8）：到点的触发器各检查一次（不等结果）
    try {
      this.triggers.tick(now);
    } catch (error) {
      this.#log(`[trigger] tick failed: ${error instanceof Error ? error.message : String(error)}`);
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
    // 临时静音（飞书菜单“静音 2 小时”）：只对远程渠道，规则同免打扰时段
    const muted = this.mutedUntil(now) !== undefined;
    for (const ch of this.#channels) {
      const hold = quiet || (muted && ch.remote === true);
      for (const m of this.store.outbox('pending', ch.name)) {
        if (hold && m.severity !== 'error' && m.severity !== 'approval' && !userInitiated(m.dedupeKey)) {
          this.store.markOutgoing(m.id, 'held');
          continue;
        }
        try {
          const ref = await ch.send(this.#cardFor(m), m);
          this.store.markOutgoing(m.id, 'sent', ref);
        } catch (error) {
          this.#log(`[outbox] ${ch.name} send failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!hold) {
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

  /** 发件箱行 → 卡片：带上任务（话题）、审批状态与运维审批按钮。 */
  #cardFor(m: Outgoing): Card {
    const card: Card = { severity: m.severity, title: m.title, body: m.body };
    if (m.extra?.fields !== undefined) card.fields = m.extra.fields;
    if (m.extra?.details !== undefined) card.details = m.extra.details;
    if (m.extra?.replyTo !== undefined) card.replyTo = m.extra.replyTo;
    // 已发出的行里附件内容已清掉（只剩文件名）：不再带上
    const att = m.extra?.attachment;
    if (att !== undefined && (att.data !== undefined || att.text.length > 0 || att.images !== undefined)) card.attachment = att;
    if (m.extra?.commands !== undefined) card.commands = m.extra.commands;
    if (m.extra?.controls !== undefined) card.controls = m.extra.controls;
    if (m.extra?.answers !== undefined) card.answers = m.extra.answers;
    if (m.extra?.charts !== undefined) card.charts = m.extra.charts;
    if (m.extra?.images !== undefined) {
      const images = this.#resolveImages(m.extra.images, m.owner);
      if (images.length > 0) card.images = images;
    }
    if (isTaskId(m.owner) && m.extra?.privateToOwner !== true) card.taskKey = m.owner;
    if (m.dedupeKey.startsWith('report:')) card.kind = 'report';
    // 成员改动的审阅卡：带上审阅状态（open 时渠道显示【合并】【退回】）
    if (m.dedupeKey.startsWith('review:')) {
      const review = this.memberCollab.reviewCard(m.dedupeKey.slice('review:'.length));
      if (review !== undefined) card.review = review;
      return card;
    }
    if (m.dedupeKey.startsWith('question:')) {
      const q = this.questions.get(m.dedupeKey.slice('question:'.length));
      if (q !== undefined) {
        card.kind = 'question';
        card.question = this.#questionCard(q);
      }
      return card;
    }
    // approval:<id>，或重新发到底部的 approval:<id>#again:<时间>
    const id = m.dedupeKey.startsWith('approval:') ? m.dedupeKey.slice('approval:'.length).split('#')[0] : undefined;
    const a = id === undefined ? undefined : this.store.approval(id);
    if (a === undefined) return card;
    card.kind = a.kind === 'ops' ? 'ops-approval' : 'research-approval';
    // 标题与正文按审批记录重写（原卡与重新发到底部的副本一样）：白话四行，不放命令、证据
    const head = a.status === 'pending' ? (a.kind === 'research' ? '【研究决定，需要你批准】' : '【需要你批准】') : a.status === 'approved' ? '【已同意】' : a.status === 'denied' ? '【已拒绝】' : '【已过期】';
    card.title = `${head}${a.title}`;
    card.body = approvalLines(a).join('\n');
    card.approval = { id: a.id, kind: a.kind, status: a.status, expiresAt: a.expiresAt };
    if (a.answerVia !== undefined) card.approval.via = a.answerVia;
    if (a.answeredAt !== undefined) card.approval.answeredAt = a.answeredAt;
    const outcome = outcomeText(a, this.#executing.has(a.id));
    if (outcome !== undefined) card.approval.outcome = outcome;
    if (a.status === 'pending') {
      // 带选项的审批（例如“续跑 / 从头重跑”）：每个选项一个按钮，decision = approved:<value>
      const choices = approvalChoices(a.action);
      card.actions = [
        ...(choices.length > 0
          ? choices.map((c) => ({ label: c.label, value: { approval: a.id, decision: `approved:${c.value}` } }))
          : [{ label: '同意', value: { approval: a.id, decision: 'approved' } }]),
        { label: '拒绝', value: { approval: a.id, decision: 'denied' } },
      ];
    }
    return card;
  }

  /**
   * 通知里的图片 → 字节。只读两类来源：这个任务自己的 file 类产出（产出库里的字节）；任务在本机时，项目文件夹内的图片文件
   * （解析符号链接后仍在文件夹内）。其他一律跳过并记日志；最多 4 张、每张 ≤ 10MB。
   */
  #resolveImages(refs: readonly NoticeImage[], owner: string): { name: string; data: Uint8Array }[] {
    const out: { name: string; data: Uint8Array }[] = [];
    const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
    for (const ref of refs.slice(0, 4)) {
      try {
        if (ref.artifact !== undefined) {
          const row = this.artifacts.row(ref.artifact.id, ref.artifact.version);
          const file = row?.payload.file;
          if (row === undefined || row.task !== owner || file === undefined || !/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) throw new Error(`artifact ${ref.artifact.id} v${ref.artifact.version} is not an image of this task`);
          const data = this.artifacts.data(row.id, row.version);
          if (data === undefined || data.byteLength > 10 * 1024 * 1024) throw new Error(`artifact ${row.id} has no data or is over 10MB`);
          out.push({ name: ref.name ?? file.name, data });
          continue;
        }
        if (ref.path !== undefined) {
          const t = isTaskId(owner) ? this.store.task(owner) : undefined;
          if (t?.project === undefined || !this.isLocalExec(this.workspaceExec(owner))) throw new Error('image paths are only read for tasks whose project folder is on this computer');
          if (!isAbsolute(ref.path) || !IMAGE.test(ref.path)) throw new Error(`not an absolute png/jpg/gif/webp path: ${ref.path}`);
          const root = realpathSync(t.project);
          const real = realpathSync(ref.path);
          if (real !== root && !real.startsWith(root.endsWith(sep) ? root : root + sep)) throw new Error(`${ref.path} is outside the task folder`);
          if (statSync(real).size > 10 * 1024 * 1024) throw new Error(`${ref.path} is over 10MB`);
          out.push({ name: ref.name ?? real.slice(real.lastIndexOf(sep) + 1), data: readFileSync(real) });
        }
      } catch (error) {
        this.#log(`[outbox] image skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return out;
  }

  /** 审批状态变化后，原地更新各渠道上已发出的审批卡。 */
  // -------------------------------------------------------------------------
  // agent 的提问（rpiv-ask-user-question）：pi 扩展转来问题；你离开时推到渠道；在那里回答后经扩展发回给提问的工具

  /** 还开着、还没推送过的提问：你不在场时推送；超过一天还没人回答的视为失效。 */
  #pushQuestions(now: number): void {
    for (const q of this.questions.listOpen()) {
      if (now - q.createdAt > 86_400_000) {
        if (this.questions.close(q.id, 'expired', 'timeout', undefined, now)) void this.#refreshQuestionCards(q.id);
        continue;
      }
      if (q.notified) continue;
      if (this.#ownerPresent(q.owner) && !this.notifySettings().whenPresent) continue;
      const first = q.questions[0]!;
      const title = `agent 在等你回答${q.questions.length > 1 ? `（${q.questions.length} 个问题）` : `：${first.header || first.question.slice(0, 30)}`}`;
      this.notify({ severity: 'approval', title, body: q.questions.map((x) => x.question).join('\n'), dedupeKey: `question:${q.id}`, owner: q.owner, tier: 'critical' });
      this.questions.markNotified(q.id);
    }
  }

  /**
   * 渠道上的回答（按钮或表单）：校验后发给提问所在的 pi 会话，由它转成 `rpiv:ask-user:answer`；
   * pi 的结论（questions.result）回来后再更新卡片。返回给渠道的状态用于提示。
   */
  async answerQuestion(id: string, value: Record<string, unknown>, via: string): Promise<string> {
    const q = this.questions.get(id);
    if (q === undefined || q.status !== 'open') return 'question:closed';
    let answers: AnswerEntry[];
    if (Array.isArray(value['answers'])) answers = value['answers'] as AnswerEntry[];
    else if (typeof value['formValue'] === 'object' && value['formValue'] !== null) answers = answersFromForm(q.questions, value['formValue'] as Record<string, unknown>);
    else return 'question:invalid:没有收到回答';
    const invalid = validateAnswers(q.questions, answers);
    if (invalid !== undefined) {
      this.questions.setError(id, invalid);
      void this.#refreshQuestionCards(id);
      return `question:invalid:${invalid}`;
    }
    if (q.session === '__sample__') {
      this.questions.close(id, 'answered', via, answers);
      void this.#refreshQuestionCards(id);
      return 'question:sent';
    }
    const peer = this.#sessions.get(q.session)?.peer;
    if (peer === undefined || peer.isClosed) {
      this.questions.close(id, 'expired', 'session-closed');
      void this.#refreshQuestionCards(id);
      return 'question:expired';
    }
    const requestId = newId('qa');
    this.questions.setPending(id, { requestId, answers, via });
    peer.notify('question.answer', { toolCallId: q.toolCallId, requestId, answers });
    void this.#refreshQuestionCards(id);
    return 'question:sent';
  }

  #questionCard(q: QuestionRow): NonNullable<Card['question']> {
    const view: NonNullable<Card['question']> = { id: q.id, status: q.status, items: q.questions };
    if (q.via !== undefined) view.via = q.via;
    if (q.error !== undefined) view.error = q.error;
    if (q.pending !== undefined) view.pending = true;
    if (q.answer !== undefined) view.answerText = summarizeAnswers(q.questions, q.answer);
    return view;
  }

  async #refreshQuestionCards(id: string): Promise<void> {
    for (const ch of this.#channels) {
      if (ch.update === undefined) continue;
      try {
        const m = this.store.outbox('sent', ch.name).find((o) => o.dedupeKey === `question:${id}` && o.ref !== undefined);
        if (m?.ref === undefined) continue;
        const ref = await ch.update(m.ref, this.#cardFor(m));
        if (typeof ref === 'string' && ref !== m.ref) this.store.markOutgoing(m.id, 'sent', ref);
      } catch (error) {
        this.#log(`[outbox] ${ch.name} question update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async #refreshApprovalCards(id: string): Promise<void> {
    for (const ch of this.#channels) {
      if (ch.update === undefined) continue;
      try {
        // 原卡和重新发到底部的那几张都更新
        for (const m of this.store.outbox('sent', ch.name).filter((o) => (o.dedupeKey === `approval:${id}` || o.dedupeKey.startsWith(`approval:${id}#`)) && o.ref !== undefined)) {
          const ref = await ch.update(m.ref!, this.#cardFor(m));
          if (typeof ref === 'string' && ref !== m.ref) this.store.markOutgoing(m.id, 'sent', ref);
        }
      } catch (error) {
        this.#log(`[outbox] ${ch.name} update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 审批

  requestApproval(req: ApprovalRequest): Approval {
    return this.#request(req).approval;
  }

  /**
   * 发起审批。运维类审批先找适用的有效授权：找到就用掉一次，审批记为已由授权批准（answerVia = grant:<id>），
   * 直接执行动作；done 在执行结束后完成（结果或 { error }）。研究类决策从不自动批准。
   */
  #request(req: ApprovalRequest): { approval: Approval; grant?: Grant; done?: Promise<unknown> } {
    const policy = this.#timeoutPolicy(req);
    // askOwner（pi 主动请你批准的事）：不用授权、不按自动规则，总是问你
    const mapping = req.kind === 'ops' && req.askOwner !== true ? this.#grantMapping(req.action) : undefined;
    const candidate = mapping === undefined ? undefined : this.grants.match(this.#grantQuery(this.#mappingQuery(mapping, req.owner)));
    // 提交作业的审批：没写代价时按作业的资源算一句（只显示，不作门槛）
    const cost = req.cost ?? (req.action['type'] === 'submit' ? jobCostText(req.action['request'] as Record<string, unknown> | undefined) : undefined);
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
      expiresAt: Date.now() + policy.timeoutMs,
      onTimeout: policy.onTimeout,
      timeoutMs: policy.timeoutMs,
      ...(req.what === undefined ? {} : { what: req.what }),
      ...(req.why === undefined ? {} : { why: req.why }),
      ...(cost === undefined ? {} : { cost }),
      ...(req.ifDenied === undefined ? {} : { ifDenied: req.ifDenied }),
    });
    const subject: AoEvent['subject'] = { approval: approval.id };
    queueMicrotask(() => this.#approvalBoard(approval.id));
    if (req.duty !== undefined) subject.brief = req.duty;
    const used = candidate === undefined ? undefined : this.grants.consume(candidate.id);
    if (used !== undefined && mapping !== undefined) {
      this.store.answerApproval(approval.id, 'approved', `grant:${used.id}`);
      this.#recordGrantUse(used, req.owner, { text: req.title, subject });
      const done = this.#runApproved(approval.id, req.action, mapping.choiceFor?.[used.action]);
      return { approval: this.store.approval(approval.id)!, grant: used, done };
    }
    // 自动审批规则（hub.autoApprove，所有任务）：没有适用的常设授权时再看
    const rule = mapping === undefined ? undefined : this.#autoRule(mapping, req.action);
    if (rule !== undefined && mapping !== undefined) {
      const approveNow = (): Promise<unknown> => {
        this.store.answerApproval(approval.id, 'approved', `auto:${rule.rule}`);
        this.recordAuto(req.owner, { id: `auto-approve:${approval.id}`, label: '自动审批规则' }, rule.action, { text: req.title, subject });
        this.feed.changed('approval', approval.id);
        return this.#runApproved(approval.id, req.action, mapping.choiceFor?.[rule.action]);
      };
      if (rule.rule !== 'stop.own') return { approval: this.store.approval(approval.id)!, done: approveNow() };
      // 停止：只自动批准同一任务 / 会话自己提交的作业（查一下作业的归属）；不是的照常请你审批
      const done = this.#ownJob(req.action, req.owner).then((own) => {
        if (own) return approveNow();
        this.#emitApprovalRequest(approval, req, subject, policy);
        return undefined;
      });
      return { approval, done };
    }
    this.#emitApprovalRequest(approval, req, subject, policy);
    return { approval };
  }

  /**
   * pi 的回复提到了还在等的审批（写了“审批 / 批准”或审批编号）：把这些审批卡重新发一张到回复下面（带按钮），免得原卡被长回复顶上去看不到。
   * 只发建立超过 2 分钟的（刚发的卡就在眼前），最多 3 张；同一条 10 分钟内最多重发一次。之后批准或拒绝时所有副本一起更新。
   */
  #resurfaceApprovals(owner: string, text: string, now = Date.now()): void {
    if (!isTaskId(owner)) return;
    const pending = this.store.approvals('pending').filter((a) => a.owner === owner && now - a.createdAt > RESURFACE_MIN_AGE_MS);
    const mentioned = pending.filter((a) => text.includes(a.id) || text.includes(a.id.slice(0, 10)) || /审批|批准/.test(text));
    for (const a of mentioned.filter((x) => now - (this.#resurfacedAt.get(x.id) ?? 0) >= RESURFACE_EVERY_MS).slice(0, 3)) {
      this.#resurfacedAt.set(a.id, now);
      this.notify({ severity: 'approval', title: a.title, body: approvalLines(a).join('\n'), dedupeKey: `approval:${a.id}#again:${now}`, owner, force: true });
    }
    for (const [id, at] of this.#resurfacedAt) if (now - at >= RESURFACE_EVERY_MS) this.#resurfacedAt.delete(id);
  }

  /**
   * 你在飞书上用文字审批：“approve / deny [编号或 resume / restart]”。任务话题或项目群里只看这个任务的待审批，单聊里看全部。
   * 只有一条时直接处理；多条时列出来，回复“approve 2”处理第 2 条。批准后动作在后台执行，先回复“已同意，正在执行”。
   */
  async #textApproval(task: string | undefined, verb: string, arg: string, reply: (severity: Severity, title: string, body: string, key: string) => void, via = 'channel'): Promise<void> {
    const approve = !/^deny$/i.test(verb);
    const pending = this.store.approvals('pending').filter((a) => task === undefined || a.owner === task).sort((x, y) => x.createdAt - y.createdAt);
    if (pending.length === 0) {
      reply('info', '没有待审批', task === undefined ? '现在没有等你处理的审批。' : '这个任务现在没有等你处理的审批。', 'status');
      return;
    }
    const n = /^\d+$/.test(arg) ? Number(arg) : undefined;
    const byId = arg !== '' && n === undefined ? pending.find((a) => a.id.startsWith(arg)) : undefined;
    const target = n !== undefined ? pending[n - 1] : byId ?? (pending.length === 1 ? pending[0] : undefined);
    if (target === undefined) {
      const list = pending.slice(0, 10).map((a, i) => `${i + 1}. ${a.kind === 'research' ? '[研究] ' : ''}${a.title}（${this.label(a.owner)}）`);
      reply('info', `有 ${pending.length} 条待审批`, `${list.join('\n')}\n\n回复“approve 2”或“deny 2”处理第 2 条。`, 'status');
      return;
    }
    const choice = /^resume$/i.test(arg) ? 'resume' : /^restart$/i.test(arg) ? 'restart' : undefined;
    const decision = !approve ? 'denied' : choice !== undefined && approvalChoices(target.action).some((c) => c.value === choice) ? (`approved:${choice}` as const) : 'approved';
    try {
      const r = this.#decide(target.id, decision, via, { owner: true });
      void r.done.catch((error: unknown) => this.#log(`[approval] ${target.id} execution failed: ${error instanceof Error ? error.message : String(error)}`));
      const status = r.approval.status;
      reply('info', status === 'approved' ? '已同意，正在执行' : status === 'denied' ? '已拒绝' : `已处理（${status}）`, `${target.title}${choice === undefined ? '' : `（${choice === 'resume' ? '续跑' : '从头重跑'}）`}`, 'status');
    } catch (error) {
      reply('warn', '没能处理这条审批', `${target.title}：${error instanceof Error ? error.message : String(error)}`, 'status');
    }
  }

  #emitApprovalRequest(approval: Approval, req: ApprovalRequest, subject: AoEvent['subject'], policy: { onTimeout: OnTimeout }): void {
    this.emit({
      type: EventTypes.approvalRequest,
      severity: 'approval',
      dedupeKey: `approval:${approval.id}:request`,
      subject,
      payload: {
        title: req.title,
        kind: req.kind,
        risk: req.risk,
        evidence: req.evidence,
        action: req.action,
        onTimeout: policy.onTimeout,
        expiresAt: approval.expiresAt,
        ...(approval.what === undefined ? {} : { what: approval.what }),
        ...(approval.why === undefined ? {} : { why: approval.why }),
        ...(approval.cost === undefined ? {} : { cost: approval.cost }),
        ...(approval.ifDenied === undefined ? {} : { ifDenied: approval.ifDenied }),
      },
      owner: req.owner,
      user: req.user,
    });
  }

  /** 已批准（授权或自动规则）的审批：执行动作，结果记到审批上。 */
  #runApproved(id: string, action: Record<string, unknown>, choice: string | undefined): Promise<unknown> {
    const act = choice === undefined ? action : { ...action, choice };
    return this.executeAction(act).then(
      (result) => {
        this.store.setApprovalResult(id, choice === undefined ? result : { choice, result });
        this.signals.emit('approval.answered', { id, status: 'approved', result });
        return result;
      },
      (error: unknown) => {
        const result = { error: error instanceof Error ? error.message : String(error) };
        this.store.setApprovalResult(id, result);
        this.signals.emit('approval.answered', { id, status: 'approved', result });
        return result;
      },
    );
  }

  /** 这条运维审批适用的自动批准规则（hub.autoApprove）；按授权类别的顺序找第一个开着的。 */
  #autoRule(mapping: GrantMapping, act: Record<string, unknown>): { rule: string; action: string } | undefined {
    const rules = this.config.autoApprove?.() ?? [];
    if (rules.length === 0) return undefined;
    for (const action of typeof mapping.action === 'string' ? [mapping.action] : mapping.action) {
      // 文档批处理：整批续跑和新建批次同属 docs.batch，规则 docs.resume 只认续跑
      const rule = action === 'stop' ? 'stop.own' : action === 'docs.batch' && act['type'] === 'docs.batch.resume' ? 'docs.resume' : action;
      if (rules.includes(rule)) return { rule, action };
    }
    return undefined;
  }

  /** 要停止的作业是否属于这个任务 / 会话（查不到时按否处理，照常请你审批）。 */
  async #ownJob(action: Record<string, unknown>, owner: string): Promise<boolean> {
    if (typeof action['exec'] !== 'string' || typeof action['jobId'] !== 'string') return false;
    try {
      const d = await this.callExec<{ job?: { owner?: string } }>(action['exec'], 'exec.job', { id: action['jobId'] });
      return d.job?.owner === owner;
    } catch {
      return false;
    }
  }

  /** 超时策略：请求里给出的优先；其次交代单（请求所属的，或任务名下有效的）的 onTimeout / approvalTimeoutMs；默认 deny、24 小时。 */
  #timeoutPolicy(req: ApprovalRequest): { onTimeout: OnTimeout; timeoutMs: number } {
    const fromDuty = (d: Duty | undefined): boolean => d !== undefined && (d.fields['onTimeout'] !== undefined || d.fields['approvalTimeoutMs'] !== undefined);
    let duty = req.duty === undefined ? undefined : this.store.duty(req.duty);
    if (!fromDuty(duty) && isTaskId(req.owner)) duty = this.store.duties('active').find((d) => d.task === req.owner && fromDuty(d));
    const dutyPolicy = duty?.fields['onTimeout'];
    const dutyMs = duty?.fields['approvalTimeoutMs'];
    const onTimeout = req.onTimeout ?? (ON_TIMEOUT.includes(dutyPolicy as OnTimeout) ? (dutyPolicy as OnTimeout) : 'deny');
    const timeoutMs = req.ttlMs ?? req.timeoutMs ?? (typeof dutyMs === 'number' && dutyMs > 0 ? dutyMs : 24 * 3_600_000);
    return { onTimeout, timeoutMs };
  }

  /** 审批到期：按它的超时策略处理。 */
  #approvalTimeout(a: Approval, now: number): void {
    const subject: AoEvent['subject'] = { approval: a.id };
    if (a.duty !== undefined) subject.brief = a.duty;
    if (a.onTimeout === 'remind' && !a.reminded) {
      const extend = a.timeoutMs ?? Math.max(60_000, a.expiresAt - a.createdAt);
      const until = now + extend;
      this.store.remindApproval(a.id, until);
      this.emit({ type: EventTypes.approvalReminded, severity: 'warn', dedupeKey: `approval:${a.id}:reminded`, subject, payload: { title: a.title, expiresAt: until }, owner: a.owner, user: a.user });
      this.notify({ severity: 'approval', title: `仍在等你：${a.title}`, body: `已超时，延长到 ${fmtWhen(until, now)}；到时仍未回答则按拒绝处理。`, dedupeKey: `approval-remind:${a.id}`, owner: a.owner });
      this.feed.changed('approval', a.id);
      return;
    }
    if (a.onTimeout === 'pause') {
      const paused: string[] = [];
      for (const pack of this.#packs) {
        try {
          paused.push(...(pack.onApprovalTimeout?.(a, this.#ctx()) ?? []));
        } catch (error) {
          this.#log(`[pack] ${pack.name} onApprovalTimeout failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      this.store.markApprovalTimedOut(a.id, now);
      this.emit({ type: EventTypes.approvalPaused, severity: 'warn', dedupeKey: `approval:${a.id}:paused`, subject, payload: { title: a.title, paused }, owner: a.owner, user: a.user });
      this.notify({
        severity: 'warn',
        title: `审批超时，已暂停：${a.title}`,
        body: `${paused.length > 0 ? paused.join('\n') : '没有可暂停的相关工作'}\n审批继续等你回答。`,
        dedupeKey: `approval-paused:${a.id}`,
        owner: a.owner,
      });
      this.feed.changed('approval', a.id);
      return;
    }
    if (!this.store.answerApproval(a.id, 'expired', 'timeout')) return;
    this.signals.emit('approval.answered', { id: a.id, status: 'expired' });
    this.emit({ type: EventTypes.approvalAnswer, severity: 'info', dedupeKey: `approval:${a.id}:expired`, subject, payload: { title: a.title, status: 'expired' }, owner: a.owner, user: a.user });
    void this.#refreshApprovalCards(a.id);
  }

  /** 撤回已经不需要的待审批：标为 expired（via obsolete），时间线记一条，卡片更新。 */
  withdrawApprovals(match: (a: Approval) => boolean, reason: string): number {
    let n = 0;
    for (const a of this.store.approvals('pending')) {
      let hit = false;
      try {
        hit = match(a);
      } catch {
        hit = false;
      }
      if (!hit || !this.store.answerApproval(a.id, 'expired', 'obsolete')) continue;
      n += 1;
      this.signals.emit('approval.answered', { id: a.id, status: 'expired' });
      this.emit({ type: EventTypes.approvalAnswer, severity: 'info', dedupeKey: `approval:${a.id}:withdrawn`, subject: { approval: a.id }, payload: { title: a.title, status: 'expired', reason }, owner: a.owner, user: a.user });
      void this.#refreshApprovalCards(a.id);
      this.feed.changed('approval', a.id);
      this.#log(`[approval] ${a.id} withdrawn: ${reason}`);
    }
    return n;
  }

  // -------------------------------------------------------------------------
  // 常设授权（W2）

  /** 内核与各包的授权类别。 */
  grantActions(): GrantActionDef[] {
    const out = [...GRANT_ACTIONS];
    for (const pack of this.#packs) for (const a of pack.grantActions ?? []) if (!out.some((x) => x.id === a.id)) out.push(a);
    return out;
  }

  #grantLabel(action: string): string {
    return this.grantActions().find((a) => a.id === action)?.label ?? action;
  }

  #grantMapping(action: Record<string, unknown>): GrantMapping | undefined {
    // 内核的动作：agent 设定时（提议授权与取消定时器没有对应的授权类别，总是问）
    if (action['type'] === 'timer.create') return { action: 'timer.create' };
    if (action['type'] === 'plugin.tool') return { action: 'plugin.write', facts: { plugin: action['plugin'], tool: action['tool'] } };
    if (action['type'] === 'grant.create' || action['type'] === 'timer.cancel') return undefined;
    // 交付放行与规则生效总是问用户，不用授权自动批准
    if (action['type'] === DELIVER_ACTION || action['type'] === RULE_ACCEPT) return undefined;
    if (action['type'] === SHELL_ACTION) return { action: 'shell.risky' };
    if (action['type'] === 'dataset') return { action: 'dataset.write', facts: { dataset: action['id'], op: action['op'] } };
    for (const pack of this.#packs) {
      try {
        const m = pack.grantFor?.(action, this.#ctx());
        if (m !== undefined) return m;
      } catch (error) {
        this.#log(`[pack] ${pack.name} grantFor failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return undefined;
  }

  #mappingQuery(m: GrantMapping, owner: string): GrantQuery {
    const q: GrantQuery = { action: m.action, owner };
    if (m.matrix !== undefined) q.matrix = m.matrix;
    if (m.facts !== undefined) q.facts = m.facts;
    return q;
  }

  /** 补上任务与项目（由 owner 推出）。 */
  #grantQuery(q: GrantQuery): GrantQuery {
    const task = q.task ?? (isTaskId(q.owner) ? q.owner : undefined);
    const project = q.project ?? (task === undefined ? undefined : this.store.task(task)?.project);
    return { ...q, ...(task === undefined ? {} : { task }), ...(project === undefined ? {} : { project }) };
  }

  /** 找到适用的有效授权就用掉一次并记录；没有则 undefined。 */
  useGrant(q: GrantQuery, what: GrantUse): Grant | undefined {
    const g = this.grants.match(this.#grantQuery(q));
    const used = g === undefined ? undefined : this.grants.consume(g.id);
    if (used !== undefined) this.#recordGrantUse(used, q.owner, what);
    return used;
  }

  #userOf(owner: string): string {
    return (isTaskId(owner) ? this.store.task(owner)?.user : this.store.session(owner)?.user) ?? 'user';
  }

  #recordGrantUse(g: Grant, owner: string, what: GrantUse): void {
    const remaining = grantRemaining(g);
    const payload: Record<string, unknown> = { grant: g.id, action: g.action, label: this.#grantLabel(g.action), text: what.text, used: g.used };
    if (remaining !== undefined) payload['remaining'] = remaining;
    if (g.maxUses !== undefined) payload['maxUses'] = g.maxUses;
    this.emit({ type: EventTypes.grantUsed, severity: 'info', dedupeKey: `grant:${g.id}:use:${g.used}`, subject: { ...(what.subject ?? {}) }, payload, owner, user: this.#userOf(owner) });
    this.feed.changed('grant', g.id);
    if (remaining === 0) this.#grantEnded(g, 'exhausted', owner);
  }

  /** 交代单或自主模式的自动处理（隐含授权）：同样记 kernel.grant.used，时间线能说明依据。 */
  recordAuto(owner: string, via: { id: string; label: string }, action: string, what: GrantUse): void {
    this.emit({
      type: EventTypes.grantUsed,
      severity: 'info',
      dedupeKey: `auto:${via.id}:${what.subject?.job ?? what.subject?.approval ?? `${Date.now()}:${Math.random()}`}`,
      subject: { ...(what.subject ?? {}) },
      payload: { grant: via.id, action, label: via.label, text: what.text, implicit: true },
      owner,
      user: this.#userOf(owner),
    });
  }

  /** 使用中的授权用完或到期：通知一次。 */
  #grantEnded(g: Grant, reason: 'exhausted' | 'expired', owner = g.owner): void {
    if (!this.grants.markEndedNotified(g.id)) return;
    const label = this.#grantLabel(g.action);
    this.emit({ type: EventTypes.grantEnded, severity: 'warn', dedupeKey: `grant:${g.id}:ended`, subject: {}, payload: { grant: g.id, action: g.action, label, reason, used: g.used }, owner, user: this.#userOf(owner) });
    this.notify({
      severity: 'warn',
      title: `授权 ${g.id} ${reason === 'expired' ? '已到期' : '已用完'}`,
      body: `${label}：已用 ${g.used}${g.maxUses === undefined ? '' : `/${g.maxUses}`} 次。之后同类事项会先问你；需要的话在工作区里续上。`,
      dedupeKey: `grant:${g.id}:ended`,
      owner,
    });
    this.feed.changed('grant', g.id);
  }

  grantView(g: Grant, now = Date.now()): Record<string, unknown> {
    const remaining = grantRemaining(g);
    const out: Record<string, unknown> = { ...g, actionLabel: this.#grantLabel(g.action), status: grantStatus(g, now) };
    delete out['endedNotified'];
    if (remaining !== undefined) out['remaining'] = remaining;
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  /** 任务当前有效的授权。 */
  activeGrants(owner: string): Grant[] {
    const task = isTaskId(owner) ? owner : undefined;
    if (task === undefined) return this.grants.list().filter((g) => g.owner === owner && grantStatus(g) === 'active');
    return this.grants.activeFor(task, this.store.task(task)?.project);
  }

  // -------------------------------------------------------------------------
  // 对话、值守、离开摘要（W2）

  /** 记一条对话消息并推给图形客户端（agent.message）与手机（signals → 中继）。 */
  say(task: string, role: MessageRole, text: string, card?: Record<string, unknown>, attachments?: MessageAttachment[], thinking?: MessageThinking): AgentMessage {
    const message = this.conversation.append({ task, role, text, card, attachments, thinking });
    this.feed.message(task, message);
    this.signals.emit('agent.message', { task, message });
    return message;
  }

  /** agent 正在进行的一轮的实时片段（思考、回答、工具步骤）：只推给订阅了该任务的连接，不存、不经中继广播。 */
  streamAgent(params: { task: string; turn: string; parts: { i: number; kind: 'thinking' | 'text' | 'tool'; delta?: string; title?: string; reset?: boolean }[]; done?: boolean }): void {
    this.feed.stream(params.task, params);
  }

  /** 事件的中文描述：包优先（null 表示不进摘要），其次内核。 */
  describeEvent(e: AoEvent): EventLine | undefined {
    for (const pack of this.#packs) {
      try {
        const r = pack.describeEvent?.(e, this.#ctx());
        if (r === null) return undefined;
        if (r !== undefined) return r;
      } catch (error) {
        this.#log(`[pack] ${pack.name} describeEvent failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return describeKernelEvent(e);
  }

  /** 任务主驾驶的在场状态变化：在对话里记一行系统消息（离开摘要以最近一次离开为起点）。 */
  #notePresence(task: string | undefined, reason?: string): void {
    if (task === undefined || !isTaskId(task) || this.store.task(task) === undefined) return;
    const now: 'present' | 'away' = this.presenceOf(task) === 'present' ? 'present' : 'away';
    let last = this.#taskPresence.get(task);
    if (last === undefined) {
      const p = this.conversation.lastPresence(task)?.card?.['presence'];
      last = p === 'present' || p === 'away' ? p : undefined;
    }
    this.#taskPresence.set(task, now);
    if (last === now || (last === undefined && now === 'present')) return;
    const text = now === 'away' ? `你离开了${reason === undefined ? '' : `（${reason}）`}；这里的事会继续进行，回来时给你看摘要` : '你回来了';
    this.say(task, 'system', text, { type: 'presence', presence: now, ...(reason === undefined ? {} : { reason }) });
  }

  /** 离开摘要：since 默认为最近一次离开（对话里的在场记录），没有记录时为 24 小时前。 */
  away(task: string, since?: number, now = Date.now()): { task: string; since: number; until: number; entries: AwayEntry[] } {
    const from = since ?? this.conversation.lastPresence(task, 'away')?.at ?? now - 86_400_000;
    const events = this.store.eventsForOwnerSinceTime(task, from);
    const entries = buildAway(events, (e) => this.describeEvent(e), this.store.pendingApprovalsFor(task), now);
    return { task, since: from, until: now, entries };
  }

  /** 出问题时的处理（作业）：依据授权，否则按交代单，否则通知。 */
  #troubleText(owner: string, brief: string | undefined): string | undefined {
    const grants = this.activeGrants(owner).filter((g) => g.action === 'retry.infra' || g.action === 'resume.checkpoint');
    if (grants.length > 0) return grants.map((g) => grantSummary(g, this.#grantLabel(g.action))).join('；');
    const duty = brief === undefined ? undefined : this.store.duty(brief);
    return duty === undefined ? '失败时通知你' : `出问题时按交代单「${duty.title}」处理`;
  }

  /** 值守页：仍在等你的审批、包的批次与矩阵、其余进行中的作业与监控、定时器。 */
  async watch(owner: string, now = Date.now()): Promise<WatchItem[]> {
    const items: WatchItem[] = [];
    for (const a of this.store.pendingApprovalsFor(owner)) {
      items.push({
        id: a.id,
        kind: 'waiting',
        title: a.title,
        state: 'needs-you',
        next: a.timedOutAt !== undefined ? '已超时，相关工作已暂停，等你决定' : `等你决定（${fmtWhen(a.expiresAt, now)}到期）`,
        onTrouble: ON_TIMEOUT_TEXT[a.onTimeout],
        ref: { type: 'approval', id: a.id },
      });
    }
    const covered = new Set<string>();
    const ctx = this.#ctx();
    for (const pack of this.#packs) {
      try {
        const r = await pack.watchItems?.(owner, ctx);
        if (r === undefined) continue;
        items.push(...r.items);
        for (const j of r.jobs) covered.add(j);
      } catch (error) {
        this.#log(`[pack] ${pack.name} watchItems failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const exec of this.links.keys()) {
      let jobs: WatchJob[];
      try {
        jobs = await this.callExec<WatchJob[]>(exec, 'exec.jobs', { active: true, limit: 1_000 });
      } catch {
        continue;
      }
      for (const j of jobs.filter((x) => x.owner === owner && !covered.has(x.id)).slice(0, 20)) {
        let progress: { done?: number; total?: number; eta?: number } | undefined;
        try {
          progress = (await this.callExec<{ metrics?: { progress?: { done?: number; total?: number; eta?: number } } }>(exec, 'exec.job', { id: j.id })).metrics?.progress;
        } catch {
          progress = undefined;
        }
        const monitor = j.kind === 'watch';
        const item: WatchItem = {
          id: j.id,
          kind: monitor ? 'monitor' : 'job',
          title: j.name,
          state: j.state === 'admitting' ? 'queued' : 'running',
          next: monitor ? `监控中${(j.spec?.watch?.length ?? 0) > 0 ? `（${j.spec?.watch?.length} 条规则）` : ''}` : jobNext(j, progress, now),
          ref: { type: 'job', id: j.id },
        };
        const trouble = monitor ? undefined : this.#troubleText(owner, j.brief);
        if (trouble !== undefined) item.onTrouble = trouble;
        if (typeof progress?.done === 'number' && typeof progress.total === 'number' && progress.total > 0) item.progress = { done: progress.done, total: progress.total };
        items.push(item);
      }
    }
    for (const t of this.timers.list(owner)) {
      items.push({
        id: t.id,
        kind: 'timer',
        title: t.text,
        state: t.status === 'paused' ? 'paused' : 'scheduled',
        next: t.status === 'paused' ? '已暂停' : `下次 ${fmtWhen(t.dueAt, now)}${t.cron === undefined ? '' : `（${t.cron}）`}`,
        ref: { type: 'timer', id: t.id },
      });
    }
    return items;
  }

  /** 任务的汇总状态（activity；status 字段已表示 active/closed）：有待审批为 needs-you，有进行中的作业为 running，否则 idle（只看 hub 的表，不问 exec）。 */
  #taskStatus(id: string): { approvals: number; activity: 'idle' | 'running' | 'needs-you' } {
    const approvals = this.store.pendingApprovalsFor(id).length;
    return { approvals, activity: approvals > 0 ? 'needs-you' : this.store.runningJobCount(id) > 0 ? 'running' : 'idle' };
  }

  /** 参数里的任务（ID、前缀或标题）；省略时为调用方会话绑定的任务。 */
  /**
   * 插件工具的输入里由 hub 补的部分：平台的 fill_mapped 用插件模板（plugin_template: "<插件>/<模板 id>"）时，
   * 取出模板文件与它声明的映射（_template / _map），执行时才补，审批记录里不带模板字节。
   */
  #pluginInput(action: Record<string, unknown>): unknown {
    const input = action['input'];
    if (action['plugin'] !== 'core-docs' || action['tool'] !== 'fill_mapped' || typeof input !== 'object' || input === null) return input;
    const ref = (input as Record<string, unknown>)['plugin_template'];
    if (typeof ref !== 'string' || ref.trim() === '') return input;
    const t = this.plugins.templateFor(String(action['ws']), ref.trim());
    return { ...input, _template: { name: t.name, data: t.data.toString('base64') }, ...(t.map === undefined ? {} : { _map: t.map }) };
  }

  /** 插件仓库的错误（清单不合格、没有这个插件……）转成参数错误。 */
  #plugin<T>(fn: () => T): T {
    const wrap = (error: unknown): never => {
      if (error instanceof PluginError) throw new RpcError(RpcErrorCode.invalidParams, error.message);
      throw error;
    };
    try {
      const r = fn();
      return (r instanceof Promise ? (r.catch(wrap) as T) : r);
    } catch (error) {
      return wrap(error);
    }
  }

  /**
   * 工作区的默认文件夹：在 exec（工作区所在的机器）上建 <用户目录>/<workspaceDirName>/<标题>（标题去掉文件名里不能用的字符；
   * 已存在时加 (2)、(3)…）。本地、ssh 与中继拨出的电脑都经 exec.agent.home / fs.stat / fs.mkdir。
   */
  async #defaultFolder(exec: string, title: string): Promise<string> {
    let h: { home?: unknown; sep?: unknown };
    try {
      h = await this.callExec<{ home?: unknown; sep?: unknown }>(exec, 'exec.agent.home', {});
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcErrorCode.execOffline) throw new RpcError(error.code, `${exec} 现在不在线，建不了工作区文件夹：等它上线，或给出 project（已有的文件夹）`);
      const msg = error instanceof Error ? error.message : String(error);
      if (/method not found|unknown method/i.test(msg)) throw new RpcError(RpcErrorCode.invalidParams, `${exec} 上的引擎版本较旧，不能自动建工作区文件夹：升级它，或给出 project（已有的文件夹）`);
      throw error;
    }
    if (typeof h.home !== 'string' || h.home === '') throw new RpcError(RpcErrorCode.internal, `${exec} 没有返回用户目录`);
    const home = h.home;
    const sep = h.sep === '\\' ? '\\' : '/';
    const name = folderName(title);
    const base = [home.replace(/[\\/]+$/, ''), this.config.workspaceDirName ?? DEFAULT_WORKSPACE_DIR_NAME].join(sep);
    for (let i = 1; i <= 200; i += 1) {
      const path = `${base}${sep}${i === 1 ? name : `${name} (${i})`}`;
      const st = await this.callExec<Record<string, unknown>>(exec, 'exec.agent.fs.stat', { path, roots: [home] });
      if (st['ok'] === true) continue;
      const r = await this.callExec<Record<string, unknown>>(exec, 'exec.agent.fs.mkdir', { path, roots: [home] });
      if (r['ok'] !== true) throw new RpcError(RpcErrorCode.invalidParams, `在 ${exec} 上建文件夹 ${path} 失败：${String(r['message'] ?? r['error'] ?? '')}`);
      this.#log(`[tasks] created workspace folder ${path} on ${exec}`);
      return String(r['path'] ?? path);
    }
    throw new RpcError(RpcErrorCode.conflict, `${base} 里已有太多叫“${name}”的文件夹`);
  }

  /**
   * agent.post 的附件：工作区文件夹里的文件（path 相对文件夹、/ 分隔）。路径交给工作区所在的执行端解析并 stat
   * （它用本机的路径规则），必须在文件夹里且是已存在的文件；返回规范化后的相对路径。
   */
  async #attachments(task: string, raw: unknown): Promise<MessageAttachment[]> {
    if (raw === undefined || raw === null) return [];
    const bad = (msg: string): RpcError => new RpcError(RpcErrorCode.invalidParams, `attachments: ${msg}`);
    if (!Array.isArray(raw)) throw bad('must be an array');
    if (raw.length > MAX_ATTACHMENTS) throw bad(`at most ${MAX_ATTACHMENTS} files per message`);
    if (raw.length === 0) return [];
    if (this.store.task(task)?.project === undefined) throw bad('this workspace has no folder');
    const items = raw.map((x: unknown, i): { path: string; name?: string; size?: number; mime?: string } => {
      const a = (x ?? {}) as Record<string, unknown>;
      if (typeof a['path'] !== 'string' || a['path'].trim() === '' || a['path'].length > 1_000) throw bad(`[${i}].path must be a non-empty string (≤ 1000 chars)`);
      if (isAbsAny(a['path'].trim()) || a['path'].trim().startsWith('~')) throw bad(`[${i}].path must be relative to the workspace folder`);
      if (a['name'] !== undefined && (typeof a['name'] !== 'string' || a['name'].length > 255)) throw bad(`[${i}].name must be a string (≤ 255 chars)`);
      if (a['size'] !== undefined && (typeof a['size'] !== 'number' || !Number.isInteger(a['size']) || a['size'] < 0)) throw bad(`[${i}].size must be a non-negative integer`);
      if (a['mime'] !== undefined && (typeof a['mime'] !== 'string' || a['mime'].length > 120)) throw bad(`[${i}].mime must be a string (≤ 120 chars)`);
      return { path: a['path'].trim(), ...(typeof a['name'] === 'string' && a['name'].trim() !== '' ? { name: a['name'].trim() } : {}), ...(typeof a['size'] === 'number' ? { size: a['size'] } : {}), ...(typeof a['mime'] === 'string' && a['mime'] !== '' ? { mime: a['mime'] } : {}) };
    });
    const r = await this.workspace.resolvePaths(task, items.map((x) => x.path), true);
    return items.map((x, i) => {
      const it = r.items[i];
      if (it === undefined || it.error !== undefined) throw bad(`${x.path}: ${it?.error ?? 'cannot resolve'}`);
      if (!it.inside || it.rel === undefined || it.rel === '') throw bad(`${x.path} is not inside the workspace folder`);
      if (it.kind === 'missing') throw bad(`${x.path} does not exist in the workspace folder`);
      if (it.kind !== undefined && it.kind !== 'file') throw bad(`${x.path} is not a file`);
      const name = x.name ?? it.name;
      return { path: it.rel, name, ...(x.size === undefined ? {} : { size: x.size }), mime: x.mime ?? mimeOf(name) };
    });
  }

  #taskParam(raw: unknown, peer: RpcPeer): string {
    if (raw === undefined) {
      const sid = peer.state.get('session') as string | undefined;
      const t = sid === undefined ? undefined : this.#sessions.get(sid)?.task;
      if (t === undefined) throw new RpcError(RpcErrorCode.invalidParams, 'task is required (this connection is not bound to a task)');
      return t;
    }
    if (typeof raw !== 'string' || raw.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'task must be a task id');
    const id = resolveId(raw, this.store.tasks().map((t) => t.id)) ?? this.store.tasks('active').find((t) => t.title === raw)?.id ?? raw;
    if (this.store.task(id) === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown task ${raw}`);
    return id;
  }

  /**
   * 回答审批并等动作执行完（pi、手机等调用方要结果）。decision 为 `approved:<choice>` 时，choice 必须是动作声明的选项之一，
   * 并以 action.choice 传给执行。飞书按钮不等执行（见 #decide）。
   */
  async answerApproval(id: string, decisionIn: 'approved' | 'denied' | `approved:${string}`, via: string, options: { owner?: boolean } = {}): Promise<Approval> {
    return this.#decide(id, decisionIn, via, options).done;
  }

  /**
   * 记下决定（同步，立即返回 approval），动作在后台执行；done 在执行完、结果记好、kernel.approval.answer 发出后完成。
   * 记下决定后卡片立即更新（批准的显示“正在执行…”），执行完再更新一次（“已执行：…”或“执行失败：…”）。
   * 研究类决定：pi、飞书（只有主人能按）和本人级设备可以回答；其他设备（手机）不行。
   */
  #decide(id: string, decisionIn: 'approved' | 'denied' | `approved:${string}`, via: string, options: { owner?: boolean } = {}): { approval: Approval; done: Promise<Approval> } {
    const a = this.store.approval(id);
    if (a === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown approval ${id}`);
    if (a.kind === 'research' && via !== 'pi' && !this.#isChannelVia(via) && options.owner !== true) {
      throw new RpcError(RpcErrorCode.denied, 'research decisions can only be answered in pi or a configured channel by the owner');
    }
    const choice = decisionIn.startsWith('approved:') ? decisionIn.slice('approved:'.length) : undefined;
    const decision: 'approved' | 'denied' = decisionIn === 'denied' ? 'denied' : 'approved';
    if (decisionIn !== 'approved' && decisionIn !== 'denied' && choice === undefined) throw new RpcError(RpcErrorCode.invalidParams, `invalid decision ${decisionIn}`);
    if (choice !== undefined && !approvalChoices(a.action).some((c) => c.value === choice)) {
      throw new RpcError(RpcErrorCode.invalidParams, `approval ${id} has no choice ${choice}`);
    }
    if (!this.store.answerApproval(id, decision, via)) {
      const current = this.store.approval(id)!;
      return { approval: current, done: Promise.resolve(current) };
    }
    if (decision === 'approved') this.#executing.add(id);
    this.feed.changed('approval', id);
    void this.#refreshApprovalCards(id);
    const decided = this.store.approval(id)!;
    const done = (async (): Promise<Approval> => {
      let result: unknown;
      if (decision === 'approved') {
        try {
          result = await this.executeAction(choice === undefined ? a.action : { ...a.action, choice });
          const r = result as { id?: unknown } | undefined;
          if (a.action['type'] === 'submit' && typeof r?.id === 'string' && typeof a.action['exec'] === 'string') this.store.indexJob(r.id, this.resolveExec(a.action['exec']));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = { error: message };
          this.#log(`[approval] ${id} execution failed: ${message}`);
        } finally {
          this.#executing.delete(id);
        }
        if (this.#closed) return this.store.approval(id) ?? decided;
        this.store.setApprovalResult(id, choice === undefined ? result : { choice, result });
      }
      this.signals.emit('approval.answered', { id, status: decision, result });
      const subject: AoEvent['subject'] = { approval: id };
      if (a.duty !== undefined) subject.brief = a.duty;
      this.emit({ type: EventTypes.approvalAnswer, severity: 'info', dedupeKey: `approval:${id}:answer`, subject, payload: { title: a.title, status: decision, via, result }, owner: a.owner, user: a.user });
      if (decision === 'approved') void this.#refreshApprovalCards(id);
      const answered = this.store.approval(id)!;
      for (const pack of this.#packs) {
        try {
          pack.onApprovalAnswered?.(answered, this.#ctx());
        } catch (error) {
          this.#log(`[pack] ${pack.name} onApprovalAnswered failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return answered;
    })();
    return { approval: decided, done };
  }

  async executeAction(action: Record<string, unknown>): Promise<unknown> {
    // 目标是离线的电脑（T3）：排队，电脑上线后再执行（上线时再走一遍这里，登记作业、记卡片）
    const req = (action['request'] ?? {}) as { owner?: unknown; user?: unknown };
    const pick = (...vs: unknown[]): string | undefined => vs.find((v): v is string => typeof v === 'string' && v.length > 0);
    const owner = pick(action['owner'], action['ws'], req.owner) ?? 'system';
    const deferred = this.deferIfOffline(action, owner, pick(action['user'], req.user) ?? 'user');
    if (deferred !== undefined) {
      const ws = action['ws'];
      if (typeof ws === 'string' && isTaskId(ws)) this.say(ws, 'system', deferred.message, { type: 'deferred', exec: deferred.exec, queued: deferred.queued });
      return deferred;
    }
    const result = await this.#executeAction(action);
    // 工作区 agent 发起的动作（直接做、审批通过、授权自动批准都走这里）：登记作业、在对话里记卡片
    const ws = action['ws'];
    if (typeof ws === 'string' && isTaskId(ws)) {
      const r = result as { id?: unknown } | undefined;
      if (action['type'] === 'submit' && typeof r?.id === 'string') this.store.indexJob(r.id, this.resolveExec(String(action['exec'])));
      // 登记 agent 发起的批次 / 作业 / 定时器：结束或到点时叫醒它（V2）
      this.agentWake.recordWork(ws, action, result);
      try {
        const c = resultCard(action, result);
        if (c !== undefined) this.say(ws, 'agent', c.text, c.card);
      } catch (error) {
        this.#log(`[conversation] ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return result;
  }

  async #executeAction(action: Record<string, unknown>): Promise<unknown> {
    // 内核自己的动作（工作区 agent 的定时器与授权提议，W3）
    switch (action['type']) {
      case 'timer.create': {
        const t = (action['timer'] ?? {}) as { text: string; in?: string; at?: number; cron?: string; tz?: string; command?: TimerCommand };
        const req: Parameters<Timers['create']>[0] = { owner: String(action['owner']), user: String(action['user']), kind: t.command !== undefined ? 'command' : t.cron === undefined ? 'followup' : 'schedule', text: t.text };
        if (t.command !== undefined) req.command = t.command;
        if (t.in !== undefined) req.in = t.in;
        if (t.at !== undefined) req.at = t.at;
        if (t.cron !== undefined) req.cron = t.cron;
        if (t.tz !== undefined) req.tz = t.tz;
        return this.timers.create(req);
      }
      case 'timer.cancel': {
        const raw = String(action['timer']);
        const id = resolveId(raw, this.timers.list().map((x) => x.id)) ?? raw;
        const row = this.timers.get(id);
        if (row === undefined || row.owner !== action['owner']) throw new Error(`timer ${raw} does not belong to this workspace`);
        this.timers.setStatus(id, 'done');
        return { ok: true, id };
      }
      case 'grant.create': {
        const owner = String(action['owner']);
        const g = action['grant'] as { action: string; scope: unknown; maxUses?: number; expiresAt?: number; condition?: Record<string, unknown> };
        const created = this.grants.create({
          owner,
          action: g.action,
          scope: parseGrantScope(g.scope),
          createdBy: 'approval',
          ...(g.maxUses === undefined ? {} : { maxUses: g.maxUses }),
          ...(g.expiresAt === undefined ? {} : { expiresAt: g.expiresAt }),
          ...(g.condition === undefined ? {} : { condition: g.condition }),
          ...(typeof action['note'] === 'string' ? { note: action['note'].slice(0, 500) } : {}),
        });
        this.feed.changed('grant', created.id);
        if (isTaskId(owner)) this.say(owner, 'system', `新的授权 ${created.id}：${grantSummary(created, this.#grantLabel(created.action))}`, { type: 'grant-created', grant: created.id, action: created.action });
        return this.grantView(created);
      }
      case 'artifact.create':
      case 'artifact.update':
        return this.#saveArtifact(action);
      case 'plugin.tool':
        // 插件工具（D44）：同步到工作区所在的执行节点后运行；工具自己的失败在结果里（ok: false），不抛错
        return this.#plugin(() =>
          this.plugins.runTool({
            exec: String(action['exec']),
            task: String(action['ws']),
            plugin: String(action['plugin']),
            tool: String(action['tool']),
            input: this.#pluginInput(action),
            cwd: String(action['cwd']),
          }),
        );
      case DELIVER_ACTION: {
        // 交付（C6）：agent 交付时跑关卡，被拦下就发“仍然交付”的审批；审批通过时（override）沿用那份报告、记为放行
        const override = action['override'] === true;
        return this.gates.deliver(String(action['ws']), String(action['id']), {
          by: override ? 'approval' : 'agent',
          ...(override ? { override: true, reuseReport: true, ...(typeof action['version'] === 'number' ? { version: action['version'] } : {}) } : { askOverride: true }),
          ...(Array.isArray(action['tags']) ? { tags: action['tags'] as string[] } : {}),
        });
      }
      case 'rule.propose':
        return this.#proposeRule(action);
      case 'dataset':
        return this.#datasetAction(action);
      case 'platform':
        // 平台通用工具：参数错误原样交给 agent（执行失败卡片里是这条说明）
        this.syncDatasets();
        return this.platform.run(action);
      case RULE_ACCEPT: {
        const rule = this.rules.get(String(action['rule']));
        if (rule === undefined) throw new Error(`rule ${String(action['rule'])} no longer exists`);
        if (rule.status !== 'proposed') return { id: rule.id, status: rule.status };
        const r = this.rules.update(rule.id, { status: 'active', approval: null });
        this.#ruleChanged(r, `工作规则已生效：${r.text}`);
        return { id: r.id, status: r.status, text: r.text };
      }
      case 'rule.list': {
        const task = String(action['ws']);
        return { rules: this.rules.list({ task, enabledPlugins: this.plugins.enabledFor(task).map((p) => p.id) }).filter((r) => r.status !== 'rejected') };
      }
      case 'trigger.create':
        return this.#trigger(() => this.triggers.create(String(action['ws']), { title: action['title'], watch: action['watch'], say: action['say'] }, 'agent'));
      case 'trigger.list':
        return { triggers: this.triggers.list(String(action['ws'])) };
      case 'trigger.remove':
        return this.#trigger(() => this.triggers.remove(String(action['id'])));
      case DECISION_ACTION:
        // pi 请主人定的事（ao_request_approval 不带要执行的动作）：没有要做的，结果就是主人的决定
        return { ok: true };
      default:
        break;
    }
    for (const pack of this.#packs) {
      const r = pack.executeAction?.(action, this.#ctx());
      if (r !== undefined) return r;
    }
    throw new Error(`no pack handles action ${String(action['type'])}`);
  }

  // -------------------------------------------------------------------------
  // 工作区 agent 用到的 hub 能力（WorkspaceHub，W3）

  /** 工作区文件与命令所在的 exec：工作区记录的机器；没有记录时为 hub 所在机器的 exec，再退到默认 exec。 */
  workspaceExec(task?: string): string {
    const own = task === undefined ? undefined : this.store.task(task)?.exec;
    return own ?? this.config.localExec ?? this.config.defaultExec;
  }

  /** 用户此刻在场：任务主驾驶在场，或有图形客户端在前台。 */
  userPresent(task: string): boolean {
    return this.presenceOf(task) === 'present' || this.#uiPresent();
  }

  /** 工作区的生效规则在系统提示里的一段（C7）。 */
  rulesPrompt(task: string): string | undefined {
    return this.rules.prompt(task, this.plugins.enabledFor(task).map((p) => p.id));
  }

  /** 触发器属于哪个工作区（C8）。 */
  triggerTask(id: string): string | undefined {
    return this.triggers.get(id)?.task;
  }

  /** agent 提议一条规则：存为 proposed，发一张运维审批（手机能批），对话里记一张 rule 卡片。 */
  #proposeRule(action: Record<string, unknown>): Record<string, unknown> {
    const task = String(action['ws']);
    const t = this.store.task(task);
    if (t === undefined) throw new Error(`unknown task ${task}`);
    const text = ruleText(action['text']);
    const same = this.rules.list({ task, enabledPlugins: this.plugins.enabledFor(task).map((p) => p.id) }).find((r) => r.text === text && (r.status === 'active' || r.status === 'proposed'));
    if (same !== undefined) return { id: same.id, status: same.status, note: same.status === 'active' ? '已有同样的生效规则' : '同样的规则已经在等用户确认' };
    const scope = typeof action['scope'] === 'string' ? action['scope'] : undefined;
    const reason = typeof action['reason'] === 'string' ? action['reason'] : undefined;
    const rule = this.rules.create({
      task,
      text,
      scope,
      reason,
      source: { kind: action['source'] === 'demonstration' ? 'demonstration' : 'conversation', ...(typeof action['message'] === 'number' ? { messageId: action['message'] } : {}) },
      status: 'proposed',
      createdBy: 'agent',
    });
    const r = this.requestOps({
      kind: 'ops',
      risk: 'reversible',
      title: `新的工作规则：${text.length > 80 ? `${text.slice(0, 80)}…` : text}`,
      action: { type: RULE_ACCEPT, ws: task, rule: rule.id, text },
      evidence: [text, ...(scope === undefined ? [] : [`适用范围：${scope}`]), ...(reason === undefined ? [] : [`理由：${reason}`])],
      what: `以后都按这条规则做：${text.length > 120 ? `${text.slice(0, 120)}…` : text}`,
      why: `后台 agent 想把它记成长期规则${reason === undefined ? '' : `（${reason.length > 60 ? `${reason.slice(0, 60)}…` : reason}）`}，之后每次都会照做`,
      ifDenied: '不记这条规则，agent 照旧做事',
      requestedBy: 'agent',
      owner: task,
      user: t.user,
      ttlMs: 7 * 86_400_000,
    });
    const saved = this.rules.update(rule.id, { approval: r.approval.id });
    this.say(task, 'agent', `提议了一条工作规则（等你确认）：${text}`, { type: 'rule', rule: rule.id, status: 'proposed', text, ...(scope === undefined ? {} : { scope }), ...(reason === undefined ? {} : { reason }), approval: r.approval.id });
    this.feed.changed('rule', rule.id);
    return { id: saved.id, status: saved.status, approval: r.approval.id, note: '已发给用户确认；确认后进入你的系统提示（下一轮起生效），不用再提议。' };
  }

  /** 规则状态变了：对话里记一张 rule 卡片（属于某个工作区时）并推送 changed。 */
  #ruleChanged(r: Rule, text: string): void {
    if (r.task !== null) this.say(r.task, 'system', text, { type: 'rule', rule: r.id, status: r.status, text: r.text, ...(r.scope === undefined ? {} : { scope: r.scope }) });
    this.feed.changed('rule', r.id);
  }

  /** 触发器与规则的参数错误转成 -32602。 */
  #trigger<T>(fn: () => T): T {
    try {
      return fn();
    } catch (error) {
      if (error instanceof TriggerError || error instanceof RuleError || error instanceof PluginError) throw new RpcError(RpcErrorCode.invalidParams, error.message);
      throw error;
    }
  }

  grantLabel(action: string): string {
    return this.#grantLabel(action);
  }

  grantActionIds(): string[] {
    return this.grantActions().map((a) => a.id);
  }

  admitFor(method: string, params: Record<string, unknown>, owner: string): AdmissionDecision {
    return this.#admit(method, params, owner);
  }

  prepareFor(method: string, params: Record<string, unknown>): Record<string, unknown> {
    let out = params;
    for (const pack of this.#packs) if (pack.prepare !== undefined) out = pack.prepare(method, out, this.#ctx());
    return out;
  }

  /** 发起审批（先找授权）；与会话侧的审批同一条路径。 */
  requestOps(req: ApprovalRequest): { approval: Approval; grant?: Grant; done?: Promise<unknown> } {
    return this.#request(req);
  }

  requestWindowMs(): number {
    return this.config.agentRequestWindowMs ?? DEFAULT_REQUEST_WINDOW_MS;
  }

  /** 工作区 agent 读包管理的对象（例如批次结果，V2）；没有包认识时报错。 */
  async workspaceRead(task: string, kind: string, id: string, opts: { maxChars?: number }): Promise<Record<string, unknown>> {
    for (const pack of this.#packs) {
      const r = pack.workspaceRead?.(task, kind, id, opts, this.#ctx());
      if (r !== undefined) return r;
    }
    throw new RpcError(RpcErrorCode.invalidParams, `nothing on this hub can read ${kind} ${id}`);
  }

  // -------------------------------------------------------------------------
  // 产出（V3）

  /** 存一个产出版本并在 输出/ 下写文件副本；文件写不成时产出照样保留，结果里带 fileError。 */
  async #saveArtifact(action: Record<string, unknown>): Promise<Record<string, unknown>> {
    const task = String(action['ws']);
    const payload = action['payload'] as ArtifactPayload;
    const note = typeof action['note'] === 'string' ? action['note'] : undefined;
    // file 类产出：字节在动作里以 base64 传来；工作区里已有的文件用它自己的相对路径，不另写副本
    const data = typeof action['data'] === 'string' ? Buffer.from(action['data'], 'base64') : undefined;
    const ownPath = payload.source?.kind === 'path' ? payload.source.path : undefined;
    let row: ArtifactRow;
    let prevPath: string | undefined;
    try {
      if (action['type'] === 'artifact.create') {
        row = this.artifacts.create({
          task,
          type: action['artType'] as ArtifactType,
          title: String(action['title']),
          payload,
          note,
          batch: typeof action['batch'] === 'string' ? action['batch'] : undefined,
          data,
          path: ownPath,
        });
      } else {
        const id = String(action['id']);
        const prev = this.artifacts.latest(id);
        if (prev === undefined || prev.task !== task) throw new RpcError(RpcErrorCode.invalidParams, `artifact ${id} does not belong to this workspace`);
        prevPath = prev.path;
        row = this.artifacts.update(id, { title: typeof action['title'] === 'string' ? action['title'] : undefined, payload, note, data, path: ownPath });
      }
    } catch (error) {
      if (error instanceof ArtifactError) throw new RpcError(RpcErrorCode.invalidParams, error.message);
      throw error;
    }
    const out: Record<string, unknown> = { id: row.id, version: row.version, title: row.title, type: row.type };
    if (row.batch !== undefined) out['batch'] = row.batch;
    if (row.payload.file !== undefined) out['file'] = row.payload.file;
    const project = typeof action['project'] === 'string' ? action['project'] : undefined;
    if (ownPath !== undefined) out['path'] = ownPath;
    else if (project === undefined) out['fileError'] = '这个工作区没有文件夹，没有写文件副本';
    else {
      try {
        const file =
          row.type === 'file'
            ? { name: row.payload.file?.name ?? 'artifact.bin', content: (data ?? Buffer.alloc(0)).toString('base64'), encoding: 'base64' as const }
            : artifactFile(row.type, row.title, row.payload, typeof action['filename'] === 'string' ? action['filename'] : undefined);
        let sub: string = OUTPUT_DIRS[0];
        let rel = file.name;
        let replace = false;
        // 更新：替换这个产出自己写过的副本（路径是 hub 记录的，始终在输出目录里）
        const parts = prevPath?.split('/') ?? [];
        if (parts.length >= 2 && (OUTPUT_DIRS as readonly string[]).includes(parts[0]!)) {
          sub = parts[0]!;
          rel = parts.slice(1).join('/');
          replace = true;
        }
        const w = (await this.#executeAction({ type: 'docs.files.write', exec: action['exec'], project, sub, path: rel, content: file.content, ...('encoding' in file ? { encoding: file.encoding } : {}), ...(replace ? { replace: true } : {}) })) as { path?: unknown };
        // exec 返回的是它那边的绝对路径：Windows 电脑上是 C:\…\输出\x.docx（盘符大小写不定），记录里一律用 / 分隔的相对路径
        const abs = String(w.path ?? '').replace(/\\/g, '/');
        const winPath = /^[A-Za-z]:[\\/]/.test(project);
        const fwd = project.replace(/\\/g, '/');
        const root = fwd.endsWith('/') ? fwd : `${fwd}/`;
        const within = winPath ? abs.toLowerCase().startsWith(root.toLowerCase()) : abs.startsWith(root);
        const relPath = within ? abs.slice(root.length) : `${sub}/${abs.split('/').pop() ?? rel}`;
        this.artifacts.setPath(row.id, row.version, relPath);
        out['path'] = relPath;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        out['fileError'] = msg;
        this.#log(`[artifact] ${row.id} v${row.version}: file copy failed: ${msg}`);
      }
    }
    this.feed.changed('artifact', row.id);
    return out;
  }

  /**
   * 叫醒工作区 agent 之前：把后台工作的结果（包给出的结果表，例如批次的每份输出）做成表格产出；
   * 同一批次已有产出时生成新版本。返回给 agent 的说明（接在通知后面），没有做时 undefined。
   */
  async #resultArtifact(task: string, notice: AgentNotice): Promise<string | undefined> {
    for (const pack of this.#packs) {
      let table: ResultTable | undefined;
      try {
        const p = pack.resultTable?.(task, notice.kind, notice.ref, this.#ctx());
        if (p === undefined) continue;
        table = await p;
      } catch (error) {
        this.#log(`[artifact] ${pack.name} resultTable failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
      if (table === undefined) return undefined;
      const cut = table.rows.length > MAX_TABLE_ROWS;
      let payload: ArtifactPayload;
      try {
        payload = artifactPayload('table', { table: { columns: table.columns, rows: table.rows.slice(0, MAX_TABLE_ROWS), ...(table.sources === undefined ? {} : { sources: table.sources.slice(0, MAX_TABLE_ROWS) }) } });
      } catch (error) {
        this.#log(`[artifact] result table of ${notice.ref}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
      const t = this.store.task(task);
      const batch = notice.kind === 'batch' ? notice.ref : undefined;
      const existing = batch === undefined ? undefined : this.artifacts.byBatch(task, batch);
      const note = `${table.note ?? ''}${cut ? `（只列出前 ${MAX_TABLE_ROWS} 行）` : ''}`.trim();
      const action: Record<string, unknown> =
        existing === undefined
          ? { type: 'artifact.create', ws: task, exec: this.workspaceExec(task), artType: 'table', title: table.title, payload, ...(batch === undefined ? {} : { batch }) }
          : { type: 'artifact.update', ws: task, exec: this.workspaceExec(task), id: existing.id, payload };
      if (note.length > 0) action['note'] = note;
      if (t?.project !== undefined) action['project'] = t.project;
      try {
        const r = (await this.executeAction(action)) as { id: string; version: number; path?: string; fileError?: string };
        const rows = payload.table?.rows.length ?? 0;
        return `系统已把结果做成表格产出 ${r.id}（v${r.version}，${rows} 行${r.path === undefined ? '' : `，文件 ${r.path}`}），用户在“产出”里就能看到；不要再做一份同样的表格。要调整列或内容用 ws_artifact update（id=${r.id}）；用户要的是另外的整理（例如只要姓名和分数的成绩表文件、图表、报告）时再做。`;
      } catch (error) {
        this.#log(`[artifact] result table of ${notice.ref}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }
    return undefined;
  }

  /** 作业 ID（可以是短 ID）所在的 exec。 */
  async locateJob(rawId: string): Promise<{ exec: string; id: string }> {
    const known = this.store.execForJob(rawId);
    if (known !== undefined) return { exec: known, id: rawId };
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
  }

  async #onChannelAction(value: Record<string, unknown>, _user: string, ch: Channel): Promise<string | undefined> {
    // 回答来源：渠道的名字；别人（群成员）按的按钮由渠道写成 <渠道>:<名字>
    const via = typeof value['via'] === 'string' && (value['via'] === ch.name || value['via'].startsWith(`${ch.name}:`)) ? value['via'] : ch.name;
    if (typeof value['question'] === 'string') return this.answerQuestion(value['question'], { ...value, via }, via);
    if (typeof value['review'] === 'string') return this.memberCollab.onAction({ ...value, via }, ch.name);
    const id = value['approval'];
    const decision = value['decision'];
    if (typeof id !== 'string' || typeof decision !== 'string' || (decision !== 'approved' && decision !== 'denied' && !decision.startsWith('approved:'))) return undefined;
    // 渠道可能要求很快回应按钮（飞书 3 秒）：只记下决定就返回，动作在后台执行，执行完卡片再更新一次
    const r = this.#decide(id, decision as 'approved' | 'denied' | `approved:${string}`, via, { owner: true });
    void r.done.catch((error: unknown) => this.#log(`[approval] ${id} after-answer failed: ${error instanceof Error ? error.message : String(error)}`));
    return r.approval.status;
  }

  /** via 是不是某个已配置渠道（渠道名，或渠道替群成员写的 <渠道>:<名字>）。 */
  #isChannelVia(via: string): boolean {
    return this.#channels.some((c) => c.remote === true && (via === c.name || via.startsWith(`${c.name}:`)));
  }

  /** 渠道发来的消息的来源字段：via = 渠道名，viaLabel = 给人看的名字，remote = 来自远程渠道（pi 扩展据此把回复发回去）。 */
  #viaChannel(ch: Channel | undefined): { via: string; viaLabel?: string; remote?: true } {
    if (ch === undefined) return { via: 'channel' };
    return { via: ch.name, ...(ch.label === undefined ? {} : { viaLabel: ch.label }), ...(ch.remote === true ? { remote: true as const } : {}) };
  }

  /** 渠道给人看的名字（渠道没提供时用它的名字）。 */
  #channelLabel(name: string): string {
    return this.#channels.find((c) => c.name === name)?.label ?? name;
  }

  /** 关闭任务：标为已关闭，渠道收尾（解散自动建的群），绑定它的会话全部解除绑定。pi 的 tasks.close 与飞书的 ao task close 共用。 */
  closeTask(tid: string): void {
    this.store.setTaskStatus(tid, 'closed');
    this.feed.changed('task', tid);
    for (const c of this.#channels) void c.taskClosed?.(tid).catch((error: unknown) => this.#log(`[channel] ${c.name} taskClosed failed: ${error instanceof Error ? error.message : String(error)}`));
    for (const [sid, st] of this.#sessions) {
      if (st.task === tid) {
        st.task = undefined;
        st.observer = false;
        this.store.bindSession(sid, undefined);
      }
    }
  }

  /** 渠道里的 ao away / back：任务给出时只改驱动它的 pi 会话，否则改你所有的 pi 会话（不含图形客户端、观察者、助手）；返回改了几个。 */
  #setPresenceFromChannel(task: string | undefined, presence: Presence, via = 'channel'): number {
    const driver = task === undefined ? undefined : this.store.task(task)?.driver;
    let n = 0;
    for (const [sid, s] of this.#sessions) {
      if (s.ui || s.observer || s.helper === true) continue;
      if (task !== undefined && sid !== driver) continue;
      s.presence = presence;
      s.manualAway = presence === 'away';
      if (presence === 'present') s.lastInputAt = Date.now();
      s.peer.notify('session.presence', { presence, reason: via });
      this.#notePresence(s.task, presence === 'away' ? this.#channelLabel(via) : undefined);
      n += 1;
    }
    return n;
  }

  /** 控制台的作业：所有机器上的（task 给出时只要这个任务的）。 */
  async #consoleJobs(task: string | undefined): Promise<ConsoleJob[]> {
    if (task !== undefined) return (await this.#taskJobs(task)).map((j) => ({ ...j, owner: task }));
    const out: ConsoleJob[] = [];
    for (const exec of this.links.keys()) {
      try {
        const jobs = await this.callExec<Omit<ConsoleJob, 'exec'>[]>(exec, 'exec.jobs', { limit: 100 });
        for (const j of jobs) out.push({ ...j, exec });
      } catch {
        // 机器离线：跳过
      }
    }
    return out;
  }

  /** 给任务补建专属群：交给第一个支持的渠道（飞书）。 */
  async #taskChat(raw: string): Promise<{ task: string; title: string; chat: string; created: boolean }> {
    const tid = resolveId(raw, this.store.tasks().map((t) => t.id)) ?? this.store.tasks().find((t) => t.title === raw)?.id;
    const t = tid === undefined ? undefined : this.store.task(tid);
    if (t === undefined) throw new RpcError(RpcErrorCode.invalidParams, `没有任务「${raw}」`);
    if (t.status === 'closed') throw new RpcError(RpcErrorCode.invalidParams, `任务「${t.title}」已关闭`);
    const ch = this.#channels.find((c) => c.taskChat !== undefined);
    if (ch === undefined) throw new RpcError(RpcErrorCode.invalidParams, '没有能建群的渠道（需要配置飞书）');
    const r = await ch.taskChat!(t.id, t.title);
    this.feed.changed('task', t.id);
    this.#log(`[hub] task ${t.id} chat ${r.created ? 'created' : 'already bound'}: ${r.chat}`);
    return { task: t.id, title: t.title, ...r };
  }

  async #onChannelMessage(user: string, text: string, context?: MessageContext, ch?: Channel): Promise<void> {
    const t = text.trim();
    if (context?.member === true) return this.#onMemberMessage(user, t, context, ch);
    // ao 命令（和 pi 里的 /ao 一样，只有主人）：控制台卡片、作业、定时器、审批、在场、通知、关闭任务（owner-console.ts）
    const args = aoCommandArgs(t);
    if (args !== undefined) {
      const where = context?.task !== undefined && this.store.task(context.task) !== undefined ? context.task : undefined;
      const card = (m: Parameters<ConsoleSend>[0], extra: { replyTo?: string; privateToOwner?: true }): void =>
        this.notify({
          severity: m.severity ?? 'info',
          title: m.title,
          ...longText(m.body),
          dedupeKey: `status:ao:${Date.now()}:${Math.random()}`,
          owner: where ?? 'system',
          ...extra,
          ...(m.controls === undefined ? {} : { controls: m.controls }),
          ...(m.details === undefined ? {} : { details: m.details }),
        });
      const send: ConsoleSend = (m) => card(m, context?.replyTo === undefined ? {} : { replyTo: context.replyTo });
      // 私信给你：不带 replyTo、不带任务的群（privateToOwner 去掉卡片的任务，发到单聊）
      const sendPrivate: ConsoleSend = (m) => card(m, { privateToOwner: true });
      const shared = context?.sharedChat === true;
      // ao mute / unmute / report / status：和不带 ao 的写法一样；在没绑定任务的普通群里，结果私信给你（总览里有所有任务）
      if (/^(mute|unmute|report|status)(\s|$)/i.test(args)) {
        if (shared && where === undefined) {
          send({ title: '已私信给你', body: `“ao ${args}”的结果发在和机器人的单聊里，不贴在这个群。` });
          return this.#onChannelMessage(user, args, {}, ch);
        }
        return this.#onChannelMessage(user, args, context, ch);
      }
      await this.ownerConsole.run(args, where, send, { shared, sendPrivate, ...(ch === undefined ? {} : { via: ch.name }) });
      return;
    }
    // 你在一个群里说“bind <任务>”：把任务共享给这个群（群成员可以查看这个任务）；“unbind”撤销
    const bindM = /^bind\s+(.+)$/i.exec(t);
    if (bindM !== null && context?.chat !== undefined && ch?.bindChat !== undefined) {
      const raw = bindM[1]!.trim();
      const tid = resolveId(raw, this.store.tasks('active').map((x) => x.id)) ?? this.store.tasks('active').find((x) => x.title === raw)?.id;
      if (tid === undefined) {
        this.notify({ severity: 'info', title: '没找到这个任务', body: `没有名为或 ID 为「${raw}」的进行中任务。可以在 pi 里用 /ao task list all 查看。`, dedupeKey: `status:bind:${Date.now()}`, owner: 'system', ...(context.replyTo === undefined ? {} : { replyTo: context.replyTo }) });
        return;
      }
      ch.bindChat(tid, context.chat);
      this.notify({ severity: 'info', title: '已绑定到这个群', body: `之后任务「${this.label(tid)}」的通知都发到这里。群成员默认只能查看（@我 status、logs）；主人用“@我 grant @某人 collaborator / qa / dev / full”给更多权限，“@我 members”查看。只有 @我 的消息会被处理；开通相应权限后我会记下群里的讨论，@我 时一起带上。主人发“@我 unbind”可撤销。`, dedupeKey: `status:bind:${Date.now()}`, owner: tid });
      return;
    }
    // 主人在绑定群里管理协作者：grant @张三 [collaborator|qa|dev|full|viewer] [7d]；revoke @张三；members
    if (context?.task !== undefined && context.chat !== undefined && ch?.boundChat?.(context.task) === context.chat && ch.setMember !== undefined) {
      const task = context.task;
      // 成员动态、审阅、分工（member-collab.ts）
      if (await this.memberCollab.onGroupMessage({ task, user, owner: true, name: context.senderName ?? '任务主人', text: t, mentions: context.mentions ?? [] })) return;
      const say = (title: string, body: string): void => this.notify({ severity: 'info', title, body, dedupeKey: `status:members:${Date.now()}:${Math.random()}`, owner: task });
      // quota / scope / audit / net / data / perms（member-controls.ts）；“grant … dev scope …”设好范围后继续往下授权
      const sayPrivate = (title: string, body: string): void => this.notify({ severity: 'info', title, ...longText(body, '审计'), dedupeKey: `status:members-private:${Date.now()}:${Math.random()}`, owner: task, privateToOwner: true });
      if (this.memberControls.ownerCommand(task, t, context, say, sayPrivate)) return;
      const grant = /^grant(\s|$)/i.test(t);
      const revoke = /^revoke(\s|$)/i.test(t);
      if (grant || revoke) {
        const people = context.mentions ?? [];
        // @所有人（或写“everyone”）：设置群里每个人的默认权限
        const everyone = context.mentionAll === true || /@所有人|(^|\s)everyone(\s|$)/i.test(t);
        if (everyone && ch.setDefaultRole !== undefined) {
          if (revoke) {
            ch.setDefaultRole(task, undefined);
            say('已恢复默认', '群里所有人恢复为只能查看（单独授权过的人不受影响）。');
            return;
          }
          const d = parseDuration(t).ms;
          const until = d === undefined ? undefined : Date.now() + d;
          const role: MemberRole = grantRole(t) ?? 'viewer';
          ch.setDefaultRole(task, role, until);
          const LBL: Record<MemberRole, string> = { viewer: '查看', collaborator: '协作', qa: '问答', dev: '开发', full: '完全' };
          say(
            `所有人：${LBL[role]}`,
            `群里每个人现在至少有“${LBL[role]}”权限${until === undefined ? '' : `，到 ${new Date(until).toLocaleDateString('zh-CN')}`}${role === 'full' ? '。注意：这意味着群里任何人的话都会送进你的 pi 会话并叫醒 agent' : ''}。单独授权更高权限的人不受影响；“@我 revoke @所有人”恢复为查看。`,
          );
          return;
        }
        if (people.length === 0) {
          say('要授权谁？', '用法：@我 grant @张三 collaborator / qa / dev / full（可加有效期，例如 7d）；@我 revoke @张三');
          return;
        }
        if (revoke) {
          for (const p of people) ch.setMember(task, p.id, undefined);
          say('已收回协作权限', `${people.map((p) => p.name || p.id.slice(0, 10)).join('、')} 现在只能查看这个任务。`);
          return;
        }
        const dur = parseDuration(t).ms;
        const until = dur === undefined ? undefined : Date.now() + dur;
        const role: MemberRole = grantRole(t) ?? 'collaborator';
        for (const p of people) ch.setMember(task, p.id, { id: p.id, name: p.name, role, addedAt: Date.now(), ...(until === undefined ? {} : { until }) });
        say(
          { viewer: '已设为查看', collaborator: '已授权协作', qa: '已授权问答', dev: '已授权开发', full: '已授权完全权限' }[role],
          `${people.map((p) => p.name || p.id.slice(0, 10)).join('、')}${
            {
              viewer: ' 只能查看这个任务',
              collaborator: ' 现在可以处理这个任务的运维审批（重跑、续跑、停止）和回答 agent 的提问',
              qa: ' 现在可以协作，并且可以自由提问：由只读的后台 agent 回答（只能查这个任务，不能执行操作）',
              dev: ` 现在可以让后台 agent 在他自己的 git 工作树里改代码、运行命令：分支 member/<名字>，文件夹在项目旁边；命令在沙箱里运行（没有网络，看不到你的其他文件，不能提交作业）。改动提交到这个分支，由你审阅后合并${this.isLocalExec(this.workspaceExec(task)) ? '' : `。注意：${MEMBER_WS_LOCAL_ONLY}，这个任务现在用不了`}`,
              full: ' 现在在这个任务上和你一样：他的话会送进你的 pi 会话并叫醒 agent，回复发回群里',
            }[role]
          }${until === undefined ? '' : `，有效期到 ${new Date(until).toLocaleDateString('zh-CN')}`}。绑定、授权${role === 'full' ? '' : '、研究类决定、其他任务和设置'}仍然只有你能处理。`,
        );
        return;
      }
      if (/^members$/i.test(t)) {
        const list = ch.members?.(task) ?? [];
        const RL: Record<string, string> = { viewer: '查看', collaborator: '协作', qa: '问答', dev: '开发', full: '完全' };
        const all = ch.defaultRole?.(task);
        if (all !== undefined) say('所有人', `群里所有人：${RL[all.role] ?? all.role}${all.until === undefined ? '' : `，到 ${new Date(all.until).toLocaleDateString('zh-CN')}`}`);
        say('成员权限', list.length === 0 ? '还没有授权任何人；群里其他人都只能查看。' : list.map((m) => `· ${m.name || m.id.slice(0, 10)}（${RL[m.role] ?? m.role}${m.until === undefined ? '' : `，到 ${new Date(m.until).toLocaleDateString('zh-CN')}`}）`).join('\n'));
        const trees = this.memberWorkspaces.list(task);
        if (trees.length > 0) say('成员的工作树', trees.map((w) => `· ${w.name}：分支 ${w.branch}，文件夹 ${w.folder}`).join('\n') + '\n在项目里用 git diff ...<分支> 审阅，git merge <分支> 合并。');
        return;
      }
    }
    // 主人在任务的话题里说“chat”：给这个任务补建专属群
    if (/^chat$/i.test(t) && context?.task !== undefined && this.store.task(context.task) !== undefined) {
      const task = context.task;
      const say = (title: string, body: string): void => this.notify({ severity: 'info', title, body, dedupeKey: `status:chat:${Date.now()}`, owner: task, ...(context.replyTo === undefined ? {} : { replyTo: context.replyTo }) });
      try {
        const r = await this.#taskChat(task);
        if (!r.created) say('已经有专属群', '这个任务已经绑定了一个群，消息都发在那里。');
      } catch (error) {
        say('没能建群', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    if (/^unbind$/i.test(t) && context?.task !== undefined && ch?.unbindChat !== undefined && ch.boundChat?.(context.task) !== undefined) {
      const task = context.task;
      this.notify({ severity: 'info', title: '已解除绑定', body: '这个群不再收到这个任务的通知，群成员也不能再查询它。', dedupeKey: `status:unbind:${Date.now()}`, owner: task });
      // 先把这条确认发到群里，再解绑
      setTimeout(() => ch.unbindChat?.(task), 5_000).unref();
      return;
    }
    // 话题里的消息属于该任务：回答发回同一话题，提问带上任务上下文（agent 按任务分对话）
    const task = context?.task !== undefined && this.store.task(context.task) !== undefined ? context.task : undefined;
    const owner = task ?? 'system';
    const reply = (severity: Severity, title: string, body: string, key: string, answers?: string[]): void =>
      this.notify({ severity, title, ...longText(body), dedupeKey: `${key}:${Date.now()}:${Math.random()}`, owner, ...(context?.replyTo === undefined ? {} : { replyTo: context.replyTo }), ...(answers === undefined ? {} : { answers }) });
    if (/^help$/i.test(t)) {
      reply(
        'info',
        '可用指令',
        [
          'status：待审批与进行中的任务（在任务话题里发送则只看该任务）',
          'report：马上发一份今天的日报（在绑定群里发送则是这个群的日报）；绑定群里“daily on / off”设置每天自动发',
          'summarize：把群里上次记下之后的讨论整理成结论 / 待办 / 分歧，记进任务',
          'mute 2h / mute 30m / unmute：暂停远程推送（错误和审批照常推）',
          'approve / deny [编号 | resume | restart]：用文字处理运维类审批（也可以直接点卡片按钮；研究类只能在 pi 里处理）',
          'model [名字] [effort 级别] / effort 级别 / reload [all]：查看或切换驱动任务的 pi 的模型、思考级别，重新加载 pi',
          'btw <问题>：旁问驱动任务的 pi（不打断它手上的事）',
          'chat：在任务话题里发送，给这个任务建一个专属群（之后消息都发到那里，任务关闭时解散）',
          'ao：控制台卡片（作业日志 / 停止、定时器、审批、在场、通知、关闭任务，点按钮操作）；ao help 看全部 ao 命令（和 pi 里的 /ao 一样）',
          '项目群（主人）：bind / unbind、grant / revoke、members、digest、board、assign / done、review、automerge、scope、quota、net、data、perms、audit',
          '其他文字：启用后台 agent 时由它回答；否则留言给 pi（任务话题里的留言进该任务的收件箱）',
          'cheatsheet：所有命令的速查表（PDF）',
        ].join('\n'),
        'status',
      );
      return;
    }
    // summarize：群里的讨论 → 结论 / 待办 / 分歧，记进任务对话（以后的 agent 都看得到）
    if (NOTE_CMD.test(t) && context?.chat !== undefined) {
      await this.#noteDiscussion(task, context, ch, context.senderName ?? '主人', (title, body, key) => reply('info', title, body, key));
      return;
    }
    // 群日报开关：只在绑定群里
    const digestM = DIGEST_CMD.exec(t);
    if (digestM !== null) {
      const chat = task === undefined ? undefined : ch?.boundChat?.(task);
      if (task === undefined || chat === undefined || chat !== context?.chat) {
        reply('info', '群日报只能在绑定群里设置', '在绑定了任务的群里 @我 发“daily on”。', 'status');
        return;
      }
      const on = /^on$/i.test(digestM[1]!);
      this.store.kvSet(DIGEST_KV, task, on ? '1' : undefined);
      reply('info', on ? '群日报已打开' : '群日报已关闭', on ? '每天发早报的时候，也给这个群发一份：群里讨论的要点、这个任务的作业进展、待审批。“@我 daily off”关闭。' : '这个群不再收到每天的群日报。', 'status');
      return;
    }
    if (/^report$/i.test(t)) {
      const now = Date.now();
      const chat = task === undefined ? undefined : ch?.boundChat?.(task);
      if (task !== undefined && ch !== undefined && chat !== undefined && chat === context?.chat) await this.#sendGroupDigest(ch, task, chat, now - 86_400_000, now, false, `status:digest:${task}:${now}`);
      else await this.#sendReport('daily', now - 86_400_000, now, `report:menu:${now}`);
      return;
    }
    // 临时静音（飞书菜单）：mute 2h / mute 30m / unmute
    const muteM = MUTE_CMD.exec(t);
    if (muteM !== null) {
      const n = muteM[1] === undefined ? 2 : Number(muteM[1]);
      const minutes = (muteM[2] ?? 'h').toLowerCase() === 'm' ? n : n * 60;
      if (!(minutes > 0) || minutes > 24 * 60) {
        reply('info', '静音时长不对', '用法：mute 2h 或 mute 30m（最长 24 小时）；unmute', 'status');
        return;
      }
      const until = Date.now() + minutes * 60_000;
      this.mute(until);
      reply('info', '已静音', `到 ${fmtWhen(until, Date.now())} 为止不推送（错误、审批和你要的回复照常发）；期间的消息结束后合成一条。“unmute”马上恢复。`, 'status');
      return;
    }
    if (/^unmute$/i.test(t)) {
      const was = this.mutedUntil() !== undefined;
      this.mute(undefined);
      reply('info', '已取消静音', was ? '恢复推送；静音期间的消息会合成一条发来。' : '现在没有静音。', 'status');
      return;
    }
    // 文字审批：approve / deny [编号 | resume | restart]
    const ta = /^(approve|deny)(?:\s+(\S+))?$/i.exec(t);
    if (ta !== null) {
      await this.#textApproval(task, ta[1]!, (ta[2] ?? '').trim(), reply, ch?.name);
      return;
    }
    // 在飞书上查看 / 切换驱动这个任务的 pi 的模型：hub 转给它的扩展（kernel.session.model），结果由扩展回复
    // “effort high” 只切换思考级别（effort），等同“model effort high”
    const eff = /^effort(?:\s+(off|minimal|low|medium|high|xhigh|max))?$/i.exec(t);
    const mdl = eff !== null ? ['', eff[1] === undefined ? '' : `effort ${eff[1]}`] : /^model(?:\s+([\s\S]+))?$/i.exec(t);
    if (mdl !== null) {
      const driver = task === undefined ? undefined : this.store.task(task)?.driver;
      if (task === undefined || driver === undefined || !this.#sessions.has(driver)) {
        reply('info', '切换哪个 pi 的模型？', task === undefined ? '在任务的话题或项目群里发：@我 model（查看）；@我 model opus（切换，名字写一部分就行）；@我 model opus effort high；@我 effort high。' : '驱动这个任务的 pi 会话现在不在线。', 'status');
        return;
      }
      this.emit({ type: 'kernel.session.model', severity: 'info', dedupeKey: `model:${driver}:${Date.now()}:${Math.random()}`, subject: {}, payload: { via: ch?.name ?? 'channel', query: (mdl[1] ?? '').trim() }, owner: task, user });
      return;
    }
    // 在飞书上让 pi 会话重新加载扩展（相当于在 pi 里 /reload）：任务话题 / 项目群里只管驱动这个任务的 pi；“reload all”是所有在线的 pi 会话。
    // pi 正忙时等这一轮做完再 reload（扩展收到 kernel.session.reload 后处理）
    const rl = /^reload(\s+all)?$/i.exec(t);
    if (rl !== null) {
      const piSessions = [...this.#sessions.entries()].filter(([, st]) => !st.ui && !st.observer);
      const targets = rl[1] !== undefined ? piSessions.map(([sid]) => sid) : task !== undefined ? piSessions.filter(([sid]) => this.store.task(task)?.driver === sid).map(([sid]) => sid) : [];
      if (targets.length === 0) {
        reply('info', '没有要重新加载的会话', rl[1] !== undefined ? '现在没有在线的 pi 会话。' : task === undefined ? '在任务的话题或项目群里发“reload”，重新加载驱动这个任务的 pi；发“reload all”重新加载所有在线的 pi。' : '驱动这个任务的 pi 会话现在不在线。', 'status');
        return;
      }
      for (const sid of targets) {
        const owner = this.ownerFor(sid);
        this.emit({ type: 'kernel.session.reload', severity: 'info', dedupeKey: `reload:${sid}:${Date.now()}:${Math.random()}`, subject: {}, payload: { via: ch?.name ?? 'channel' }, owner, user });
      }
      reply('info', '已通知重新加载', `${targets.map((sid) => this.label(sid)).join('、')}：正在干活的会等这一轮做完再重新加载。`, 'status');
      return;
    }
    if (/^status$/i.test(t)) {
      if (task !== undefined) {
        const tk = this.store.task(task)!;
        const approvals = this.store.approvals('pending').filter((a) => a.owner === task);
        const driver = tk.driver === undefined ? undefined : this.#sessions.get(tk.driver);
        reply(
          'info',
          '任务状态',
          [
            `${tk.title}${tk.project === undefined ? '' : ` · ${tk.project}`}`,
            `主驾驶会话：${driver === undefined ? '离线' : `在线（${driver.presence === 'present' ? '在场' : '离开'}）`}`,
            `收件箱未读 ${this.store.pendingCount(`task:${task}`)} 条 · 待审批 ${approvals.length} 项`,
            ...approvals.slice(0, 5).map((a) => `· ${a.title}`),
          ].join('\n'),
          'status',
        );
        return;
      }
      const pending = this.store.approvals('pending').length;
      const running = this.store.tasks('active').map((x) => `· ${x.title}${x.driver !== undefined && this.#sessions.has(x.driver) ? '（会话在线）' : ''}`).join('\n');
      reply('info', '状态', `待审批 ${pending} 项\n进行中的任务：\n${running || '无'}`, 'status');
      return;
    }
    return this.#ownerLikeMessage(user, t, task, reply, undefined, context?.history, this.#inboundOf(context, ch));
  }

  /** 渠道消息里随文字一起来的东西：消息 ID（表情标记、进度）、图片 / 文件、引用的内容（我们发的卡片按发件箱查出标题、正文和字段）。 */
  #inboundOf(context: MessageContext | undefined, ch: Channel | undefined): Inbound {
    const out: Inbound = {};
    if (ch !== undefined) out.channel = ch;
    if (context?.messageId !== undefined) out.messageId = context.messageId;
    if (context?.media !== undefined && context.media.length > 0) out.media = context.media;
    const row = context?.quotedRef !== undefined && ch !== undefined ? this.store.outgoingByRef(ch.name, context.quotedRef) : undefined;
    if (row !== undefined) {
      const fields = (row.extra?.fields ?? []).map((f) => `${f.label}：${f.value}`);
      out.quoted = { title: row.title, body: [row.body, ...fields].filter((x) => x.length > 0).join('\n').slice(0, 3_000) };
    } else if (context?.quoted !== undefined) {
      out.quoted = { body: context.quoted.text.slice(0, 3_000), ...(context.quoted.from === undefined ? {} : { from: context.quoted.from }) };
    }
    return out;
  }

  /** 把收到的图片 / 文件登记给任务（pi 扩展用 media.read 按 ID 读，只能读自己任务的），返回放进事件的描述。 */
  #registerMedia(owner: string, media: readonly InboundMedia[]): Record<string, unknown>[] {
    return media.map((m) => {
      const id = newId('md');
      this.store.kvSet('inbox-media', id, JSON.stringify({ owner, path: m.path, mime: m.mime, size: m.size, at: Date.now() }));
      return { id, kind: m.kind, name: m.name, mime: m.mime, size: m.size, path: m.path, ...(m.fromDiscussion === true ? { fromDiscussion: true } : {}) };
    });
  }

  /** 交给 pi 的渠道消息：消息 ID → 任务与渠道（session.reply / session.progress 只认自己任务的消息）。 */
  readonly #replyTargets = new Map<string, { owner: string; channel: string }>();

  /** pi 扩展带回来的消息 ID：只留下属于这个会话任务的。 */
  #answering(raw: unknown, owner: string): { id: string; channel: string }[] {
    if (!Array.isArray(raw)) return [];
    const out: { id: string; channel: string }[] = [];
    for (const id of raw.slice(0, 20)) {
      if (typeof id !== 'string') continue;
      const t = this.#replyTargets.get(id);
      if (t !== undefined && t.owner === owner) out.push({ id, channel: t.channel });
    }
    return out;
  }

  /**
   * 你（或被授权“完全”权限的人）的消息：驱动这个任务的 pi 会话在线时送进那个会话并叫醒它；
   * 否则交给后台 agent（你的对话）；没有后台 agent 时进收件箱。from：不是你本人时写明是谁。
   */
  /** 每个任务的子 agent 状态板（session.subagent）；运行中每 30 秒重画（#refreshSubagents）。只在内存里：daemon 重启后从下一个事件重新开始。 */
  readonly #subagents = new Map<string, Map<string, SubagentItem>>();

  /** 把任务的子 agent 状态板交给渠道（结束超过 2 小时的去掉，最多 12 个，运行中的在前）。 */
  #pushSubagents(owner: string, now: number): void {
    const board = this.#subagents.get(owner);
    if (board === undefined) return;
    for (const [k, v] of board) if (v.endedAt !== undefined && now - v.endedAt > 2 * 3_600_000) board.delete(k);
    if (board.size === 0) {
      this.#subagents.delete(owner);
      this.#subagentsPushedAt.delete(owner);
      return;
    }
    this.#subagentsPushedAt.set(owner, now);
    const items = this.#subagentItems(owner, now);
    // 绑定了普通群的任务：合进群置顶的任务状态卡；其余（话题、单聊）照旧发子 agent 卡
    let boarded = false;
    for (const c of this.#channels) {
      if (c.boardChat?.(owner) !== undefined) {
        boarded = true;
        continue;
      }
      void c.subagents?.(owner, items).catch((error: unknown) => this.#log(`[channel] ${c.name} subagents failed: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (boarded) this.#memberBoardChanged(owner);
    this.#subagentAlerts(owner, items, now);
  }

  /** 审批出现或处理完：它所属任务的群置顶状态卡重画。 */
  #approvalBoard(id: string): void {
    if (this.#closed) return;
    const owner = this.store.approval(id)?.owner;
    if (owner !== undefined && isTaskId(owner) && this.#channels.some((c) => c.boardChat?.(owner) !== undefined)) this.#memberBoardChanged(owner);
  }

  /** 任务的子 agent（结束超过 2 小时的已去掉，最多 12 个，运行中的在前）。 */
  #subagentItems(owner: string, _now: number): SubagentItem[] {
    const board = this.#subagents.get(owner);
    if (board === undefined) return [];
    return [...board.values()].sort((a, b) => (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) || b.startedAt - a.startedAt).slice(0, 12);
  }

  /** 已经提醒过的子 agent 事件（失败、卡住、一批跑完），避免重复。 */
  readonly #subagentAlerted = new Set<string>();

  /**
   * 状态卡只原地更新、不会让你注意到；这几种情况另发一条消息：子 agent 失败；运行中超过 5 分钟没有动静；
   * 跑了 10 分钟以上的一批全部结束。只对绑定了普通群的任务（其余的子 agent 卡本来就是新消息）。
   */
  #subagentAlerts(owner: string, items: readonly SubagentItem[], now: number): void {
    if (!this.#channels.some((c) => c.boardChat?.(owner) !== undefined)) return;
    const once = (key: string): boolean => {
      if (this.#subagentAlerted.has(key)) return false;
      this.#subagentAlerted.add(key);
      if (this.#subagentAlerted.size > 2_000) this.#subagentAlerted.delete(this.#subagentAlerted.values().next().value as string);
      return true;
    };
    for (const x of items) {
      if (x.state === 'failed' && once(`failed:${owner}:${x.id}`)) {
        this.notify({ severity: 'warn', title: `子 agent 失败：${x.description}`, body: x.error ?? '没有给出原因。', dedupeKey: `subagent:failed:${owner}:${x.id}`, owner });
      }
      if (x.state === 'running' && x.lastActivityAt !== undefined && now - x.lastActivityAt > 5 * 60_000 && once(`quiet:${owner}:${x.id}:${x.lastActivityAt}`)) {
        this.notify({ severity: 'warn', title: `子 agent 可能卡住了：${x.description}`, body: `已经 ${Math.round((now - x.lastActivityAt) / 60_000)} 分钟没有动静（也可能是 pi 会话关了）。`, dedupeKey: `subagent:quiet:${owner}:${x.id}:${x.lastActivityAt}`, owner });
      }
    }
    const running = items.some((x) => x.state === 'running');
    const first = Math.min(...items.map((x) => x.startedAt));
    if (!running && items.length > 0 && now - first > 10 * 60_000) {
      const last = Math.max(...items.map((x) => x.endedAt ?? 0));
      if (once(`batch:${owner}:${last}`)) {
        const failed = items.filter((x) => x.state === 'failed').length;
        this.notify({ severity: 'info', title: `子 agent 都结束了（${items.length} 个${failed > 0 ? `，${failed} 个失败` : ''}）`, body: items.map((x) => `${x.state === 'failed' ? '❌' : '✅'} ${x.description}`).join('\n'), dedupeKey: `subagent:batch:${owner}:${last}`, owner, tier: 'activity' });
      }
    }
  }

  /** 有子 agent 在运行的任务：每 SUBAGENT_REFRESH_MS 重画一次（用时、token、多久没动静随之更新）。 */
  #refreshSubagents(now: number): void {
    for (const [owner, board] of this.#subagents) {
      if (![...board.values()].some((x) => x.state === 'running')) continue;
      if (now - (this.#subagentsPushedAt.get(owner) ?? 0) >= SUBAGENT_REFRESH_MS) this.#pushSubagents(owner, now);
    }
    // 有作业在跑的任务群：状态卡每 30 秒重画（已运行时长往前走）；作业开始、结束、审批变化时另外马上重画
    if (now - this.#boardRepaintAt >= SUBAGENT_REFRESH_MS) {
      this.#boardRepaintAt = now;
      for (const t of this.store.tasks('active')) {
        if (this.#subagents.has(t.id)) continue;
        if (this.#channels.some((c) => c.boardChat?.(t.id) !== undefined) && this.store.runningJobCount(t.id) > 0) this.#memberBoardChanged(t.id);
      }
    }
  }

  readonly #subagentsPushedAt = new Map<string, number>();
  #boardRepaintAt = 0;

  /** 任务的回复会发到哪里（共享群时有描述），放进交给 pi 的消息。 */
  #audience(task: string | undefined): { audience?: string } {
    if (task === undefined) return {};
    for (const c of this.#channels) {
      const a = c.audience?.(task);
      if (a !== undefined) return { audience: a };
    }
    return {};
  }

  async #ownerLikeMessage(user: string, t: string, task: string | undefined, reply: (severity: Severity, title: string, body: string, key: string, answers?: string[]) => void, from?: string, history?: MessageContext['history'], inbound: Inbound = {}): Promise<void> {
    const answers = inbound.messageId === undefined ? undefined : [inbound.messageId];
    const ack = (): void => {
      if (inbound.messageId !== undefined) void inbound.channel?.acknowledge?.(inbound.messageId).catch(() => undefined);
    };
    if (task !== undefined) {
      const driver = this.store.task(task)?.driver;
      if (driver !== undefined && this.#sessions.has(driver)) {
        const extra: Record<string, unknown> = {};
        if (inbound.media !== undefined) extra['media'] = this.#registerMedia(task, inbound.media);
        if (inbound.quoted !== undefined) extra['quoted'] = inbound.quoted;
        // 这条消息在渠道里的 ID：pi 这一轮结束后带着它调 session.reply（换“完成”表情、替换进度卡）
        if (inbound.messageId !== undefined && inbound.channel !== undefined) {
          extra['reply'] = { channel: inbound.channel.name, message: inbound.messageId };
          this.#replyTargets.set(inbound.messageId, { owner: task, channel: inbound.channel.name });
          if (this.#replyTargets.size > 500) this.#replyTargets.delete(this.#replyTargets.keys().next().value as string);
        }
        this.emit({ type: EventTypes.userMessage, severity: 'info', dedupeKey: `msg:${Date.now()}:${Math.random()}`, subject: {}, payload: { text: t, ...this.#viaChannel(inbound.channel), ...(from === undefined ? {} : { from }), ...(history === undefined || history.length === 0 ? {} : { discussion: history }), ...extra, ...this.#audience(task) }, owner: task, user });
        // 不发“已送到”的确认卡：只加表情；这一轮结束后 pi 会把回复直接发回来（session.reply）
        ack();
        return;
      }
    }
    // 其他消息交给后台 agent 回答（D33）；没有 agent 时作为留言进入收件箱或摘要
    if (task !== undefined) this.say(task, 'user', t);
    if (this.agent !== undefined) {
      ack();
      try {
        const answer = await this.agent.ask(task ?? `channel:${user}`, withInbound(withDiscussion(from === undefined ? t : `（${from} 说）${t}`, history), inbound, 'owner'));
        if (task !== undefined) this.say(task, 'agent', answer);
        reply('info', '回答', answer, 'answer', answers);
      } catch (error) {
        reply('warn', '后台 agent 无法回答', error instanceof Error ? error.message : String(error), 'answer-err', answers);
      }
      return;
    }
    this.emit({ type: EventTypes.userMessage, severity: 'info', dedupeKey: `msg:${Date.now()}:${Math.random()}`, subject: {}, payload: { text: t, ...this.#viaChannel(inbound.channel), ...(from === undefined ? {} : { from }), ...(inbound.media === undefined ? {} : { media: this.#registerMedia(task ?? user, inbound.media) }), ...(inbound.quoted === undefined ? {} : { quoted: inbound.quoted }) }, owner: task ?? user, user });
    if (task !== undefined) reply('info', '已留言', '这个任务的 pi 会话不在线：已放进它的收件箱，下次在 pi 里打开这个任务时会看到。', 'status');
  }

  /**
   * 绑定群里的成员（不是你）：只能查看这个任务。
   * - status：正在运行和最近结束的作业；logs：最近一个作业的日志末尾；help；
   * - 其他话：作为“群成员留言”转给任务（进 pi 会话，但不叫醒 agent，也不会被当作你的指令），并回复已转告。
   */
  async #onMemberMessage(user: string, t: string, context: MessageContext, ch?: Channel): Promise<void> {
    const task = context.task;
    if (task === undefined || this.store.task(task) === undefined) return;
    const ROLE_LABEL: Record<string, string> = { collaborator: '（协作者）', qa: '（问答）', dev: '（开发）', full: '（完全权限）' };
    const name = context.senderName ?? `群成员 ${user.slice(0, 10)}…`;
    const who = `${name}${ROLE_LABEL[context.role ?? ''] ?? ''}`;
    const reply = (title: string, body: string, key = 'status', answers?: string[]): void => this.notify({ severity: 'info', title, ...longText(body), dedupeKey: `${key}:${Date.now()}:${Math.random()}`, owner: task, ...(answers === undefined ? {} : { answers }) });
    const inbound = this.#inboundOf(context, ch);
    const answers = inbound.messageId === undefined ? undefined : [inbound.messageId];
    const ack = (): void => {
      if (inbound.messageId !== undefined) void inbound.channel?.acknowledge?.(inbound.messageId).catch(() => undefined);
    };
    if (/^help$/i.test(t)) {
      reply('可以问我', ['status：这个任务正在运行和最近结束的作业', 'logs：最近一个作业的日志末尾', 'report：这个群的日报（讨论要点、作业进展、待审批）', 'summarize（协作及以上）：把上次记下之后的讨论整理成结论 / 待办 / 分歧，记进任务', 'cheatsheet：所有命令的速查表（PDF）', '其他话会转告任务的主人；审批和提问只有主人能处理'].join('\n'));
      return;
    }
    if (/^status$/i.test(t)) {
      reply('任务状态', await this.#taskStatusText(task));
      return;
    }
    if (/^logs$/i.test(t)) {
      reply('最近日志', await this.#taskLogTail(task));
      return;
    }
    // summarize：协作及以上可以
    if (NOTE_CMD.test(t) && context.chat !== undefined) {
      if (context.role === undefined || context.role === 'viewer') {
        reply('需要协作权限', '只有协作者以上（任务主人授权“协作”及以上）可以让我记下结论。');
        return;
      }
      await this.#noteDiscussion(task, context, ch, who, (title, body, key) => reply(title, body, key));
      return;
    }
    if (DIGEST_CMD.test(t) || MUTE_CMD.test(t) || /^unmute$/i.test(t)) {
      reply('只有主人可以设置', '群日报开关和静音只有任务主人能设置。');
      return;
    }
    if (/^report$/i.test(t) && ch !== undefined && context.chat !== undefined && ch.boundChat?.(task) === context.chat) {
      const now = Date.now();
      await this.#sendGroupDigest(ch, task, context.chat, now - 86_400_000, now, false, `status:digest:${task}:${now}`);
      return;
    }
    // digest、submit、assign 等（member-collab.ts）
    if (await this.memberCollab.onGroupMessage({ task, user, owner: false, ...(context.role === undefined ? {} : { role: context.role }), name, text: t, mentions: context.mentions ?? [] })) return;
    // 转告主人（问答、开发、只读成员的消息）：连同上一次 @ 之后的群聊讨论一起，否则主人的 pi 只看到孤零零一句“上面对话……”
    const forward = (): void => {
      this.emit({ type: EventTypes.userMessage, severity: 'info', dedupeKey: `msg:${Date.now()}:${Math.random()}`, subject: {}, payload: { text: t, ...this.#viaChannel(ch), from: who, member: true, ...(context.history === undefined || context.history.length === 0 ? {} : { discussion: context.history }) }, owner: task, user });
    };
    // 管理这个群（绑定、授权……）只属于主人
    if (/^(bind|unbind|grant|revoke|members)(\s|$)/i.test(t)) {
      reply('只有主人可以管理', '绑定、解绑和授权只有任务主人能做。');
      return;
    }
    // ao 命令（控制台、停止作业、关闭任务……）：只属于主人（完全权限的成员也不行），不转给 pi
    if (aoCommandArgs(t) !== undefined) {
      reply('只有主人可以用', 'ao 命令只有任务主人能用。可以发 status、logs 查看这个任务。');
      return;
    }
    // 切换 pi 的模型 / 思考级别、重新加载 pi：只属于主人（完全权限的成员也不行），不转给 pi
    if (/^model(?:\s+\S+)?(?:\s+effort\s+\S+)?$/i.test(t) || /^effort(?:\s+(?:off|minimal|low|medium|high|xhigh|max))?$/i.test(t) || /^reload(?:\s+all)?$/i.test(t)) {
      reply('只有主人可以用', '切换模型、思考级别和重新加载 pi 只有任务主人能用。');
      return;
    }
    // 完全权限：和主人一样（进 pi 会话并叫醒、或由后台 agent 以主人的对话回答）
    if (context.role === 'full') {
      return this.#ownerLikeMessage(user, t, task, (severity, title, body, key, answers) => this.notify({ severity, title, ...longText(body), dedupeKey: `${key}:${Date.now()}:${Math.random()}`, owner: task, ...(answers === undefined ? {} : { answers }) }), who, context.history, inbound);
    }
    // 问答：由只读的后台 agent 回答（这个任务独立的来宾对话，不能执行操作）；同时转告主人，不叫醒
    if (context.role === 'qa' && this.agent !== undefined) {
      forward();
      // 问答 agent 的模型看不了图片：只发了图片时直接说明
      const own = (inbound.media ?? []).filter((m) => m.fromDiscussion !== true);
      if (MEDIA_ONLY.test(t) && own.length > 0 && own.every((m) => m.kind === 'image')) {
        reply('看不了图片', '问答 agent 只能读文字，看不了图片。请用文字描述图里的内容再问；图片已经转告任务的主人。', 'answer');
        return;
      }
      const gate = this.memberControls.admit(task, user, name, 'qa', t);
      if (!gate.ok) {
        reply(gate.title, gate.message, 'answer', answers);
        return;
      }
      ack();
      try {
        const shared = this.memberControls.contextFor(task, user);
        const stopProgress = this.#startMemberProgress(`guest:${task}:${user}`, task, inbound, name, t);
        let answer: string;
        try {
          answer = await this.agent.ask(task, `${shared === '' ? '' : `${shared}\n`}${withInbound(withDiscussion(t, context.history), inbound, 'qa')}`, { guest: name, onUsage: (u) => this.memberControls.addUsage(task, user, u) });
        } finally {
          stopProgress();
        }
        reply('回答', answer, 'answer', answers);
      } catch (error) {
        reply('暂时无法回答', error instanceof Error ? error.message : String(error), 'answer-err', answers);
      }
      return;
    }
    // 开发：在他自己的 git 工作树里改文件、在沙箱里运行命令（只在主人电脑上的任务）；同时转告主人，不叫醒
    if (context.role === 'dev' && this.agent !== undefined) {
      forward();
      const gate = this.memberControls.admit(task, user, name, 'dev', t);
      if (!gate.ok) {
        reply(gate.title, gate.message, 'answer', answers);
        return;
      }
      let mw: MemberWorkspace;
      try {
        mw = await this.#memberWorkspaceFor(task, user, name);
      } catch (error) {
        reply('暂时不能开发', error instanceof Error ? error.message : String(error), 'answer-err');
        return;
      }
      try {
        // 发来的图片 / 文件复制进成员的工作树（.sandbox-home/inbox，不会被提交），问题里写相对路径
        const copied = inbound.media === undefined ? inbound : { ...inbound, media: copyIntoTree(mw.folder, inbound.media) };
        ack();
        // 先把主人的主线合并进他的分支（冲突时不动并说明），问题前放共享上下文
        const sync = await this.memberControls.syncFromMain(mw);
        const shared = this.memberControls.contextFor(task, user);
        // 他名下未完成的分工（带编号，做完可以说“done N”）跟在问题后面（member-collab.ts）
        const q = [shared, sync.agentNote, this.memberCollab.withAssignments(task, user, withInbound(withDiscussion(t, context.history), copied, 'dev'))].filter((x) => x !== '').join('\n');
        const stopProgress = this.#startMemberProgress(mw.id, task, inbound, name, t);
        let answer: string;
        try {
          answer = await this.agent.ask(task, q, { member: { id: user, name, workspace: { id: mw.id, folder: mw.folder, branch: mw.branch, exec: mw.exec } }, onUsage: (u) => this.memberControls.addUsage(task, user, u) });
        } finally {
          stopProgress();
        }
        const committed = await this.#commitMemberWork(mw, `${name}：${t.replace(/\s+/g, ' ').slice(0, 72)}`);
        reply('回答', `${[sync.replyNote, committed].filter((x) => x !== '').map((x) => `${x}\n\n`).join('')}${answer}`, 'answer', answers);
        this.memberCollab.requestDone(mw, t);
      } catch (error) {
        reply('暂时无法回答', error instanceof Error ? error.message : String(error), 'answer-err', answers);
      }
      return;
    }
    forward();
    reply('已转告', '已经转告任务的主人；我不会按群成员的话去执行操作。', 'status');
  }

  /**
   * “记下来”：取群里上一次记下之后的讨论（话题群里只取这个话题的），由后台 agent 整理成结论 / 待办 / 分歧（没有 agent 时原样记下），
   * 作为 decision 卡片记进任务对话（工作区 agent 的输入里有它，之后打开任务也看得到），再把结果发回群里。
   */
  async #noteDiscussion(task: string | undefined, context: MessageContext, ch: Channel | undefined, who: string, reply: (title: string, body: string, key: string) => void): Promise<void> {
    const chat = context.chat;
    if (chat === undefined || ch?.discussion === undefined) {
      reply('没法记下', '这个渠道读不到群里的讨论。', 'status');
      return;
    }
    const bound = task !== undefined && ch.boundChat?.(task) === chat;
    const opts = bound || context.root === undefined ? {} : { root: context.root };
    const lines = ch.discussion(chat, 'notes', opts);
    if (lines.length === 0) {
      reply('没有新的讨论可以记', '上次“summarize”之后，群里没有新的讨论。我只记得 24 小时内、没有 @ 我的消息（需要应用开通“获取群组中所有消息”）。', 'status');
      return;
    }
    const summary = await this.#summarizeDiscussion(task ?? `chat:${chat}`, lines, 'notes');
    const hhmm = (at: number): string => new Date(at).toTimeString().slice(0, 5);
    const raw = lines.map((h) => `${hhmm(h.at)} ${h.name}：${h.text}`).join('\n');
    const text = summary ?? `（没有启用后台 agent，原样记下 ${lines.length} 条讨论）\n${raw}`;
    if (task !== undefined) {
      this.say(task, 'system', `群里讨论的结论（${who} 让我记下，${lines.length} 条消息）\n${text}`.slice(0, 20_000), {
        type: 'decision',
        by: who,
        messages: lines.length,
        from: lines[0]!.at,
        to: lines[lines.length - 1]!.at,
        ...(summary === undefined ? {} : { raw: raw.slice(0, 20_000) }),
      });
    }
    ch.discussion(chat, 'notes', { ...opts, advance: true });
    // 追加到群顶部的“结论”文档（有的话），状态文档下一轮刷新时带上最近的结论
    let inDoc = false;
    if (task !== undefined && ch.taskDoc !== undefined) {
      try {
        inDoc = await ch.taskDoc(task, 'notes', this.store.task(task)?.title ?? task, notesMarkdown(Date.now(), who, lines.length, text));
      } catch (error) {
        this.#log(`[taskdoc] notes of ${task} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.#taskDocText.delete(task);
    }
    reply(summary === undefined ? '已原样记下' : '已记下', `${text}${task === undefined ? '\n\n（这里不属于任何任务，没有存进任务记录）' : inDoc ? '\n\n（已追加到群顶部的“结论”标签页）' : ''}`, 'answer');
  }

  /** 群成员的开发工作区（ID 以 mw_ 开头；宿主的工具带着它调 hub）。 */
  memberWorkspace(id: string): MemberWorkspace | undefined {
    return this.memberWorkspaces.get(id);
  }

  /** 开发成员能写的路径（WorkspaceTools 用；undefined 为不限）。 */
  memberWriteScopes(mw: MemberWorkspace): readonly string[] | undefined {
    return this.memberControls.scopes.get(mw.task, mw.member);
  }

  /** 成员 agent 的工具调用与沙箱出站请求（WorkspaceTools 调用）：记审计、计入用量。 */
  /** 成员的单独授权（网络、只读数据目录）：组装沙箱命令时用。 */
  memberSandboxGrants(mw: MemberWorkspace): { allowHosts?: string[]; readOnlyPaths?: string[] } {
    return this.memberControls.sandboxGrants(mw);
  }

  memberToolUsed(mw: MemberWorkspace, e: { kind: 'tool' | 'egress' | 'scope'; tool: string; summary: string; status: string }): void {
    this.memberControls.toolUsed(mw, e);
    // 群里的进度卡：这一步做了什么
    const p = this.#memberProgress.get(mw.id);
    const step = memberStepText(e, mw.folder);
    if (p !== undefined && step !== undefined) {
      p.steps += 1;
      p.last = step;
      this.#pushMemberProgress(p);
      this.#memberBoardChanged(mw.task);
    }
  }

  /**
   * 群成员的请求正在由后台 agent 处理：在群里显示一张进度卡（已用时间、第几步、最近在做什么），每 30 秒或有新动作时更新；
   * 回答发出时这张卡直接变成回答（answers）。key：开发成员为工作区 ID，问答成员为 guest:<任务>:<成员>。
   */
  readonly #memberProgress = new Map<string, MemberProgress>();

  #startMemberProgress(key: string, task: string, inbound: Inbound, name: string, request: string): () => void {
    const channel = inbound.channel;
    if (channel?.progress === undefined || inbound.messageId === undefined) return () => undefined;
    const p: MemberProgress = { key, task, channel, messageId: inbound.messageId, name, request: excerpt(request.replace(/@\s?\S+/g, ''), 48), startedAt: Date.now(), steps: 0 };
    this.#memberProgress.set(key, p);
    this.#pushMemberProgress(p);
    this.#memberBoardChanged(task);
    p.timer = setInterval(() => {
      this.#pushMemberProgress(p);
      this.#memberBoardChanged(task);
    }, 30_000);
    p.timer.unref?.();
    return () => {
      if (p.timer !== undefined) clearInterval(p.timer);
      if (this.#memberProgress.get(key) === p) this.#memberProgress.delete(key);
      this.#memberBoardChanged(task);
    };
  }

  /**
   * 群里置顶的任务状态卡：子 agent、正在运行的作业、待审批、成员 agent（每个有工作树的成员一行，加上正在处理的问答成员）。
   * 只发给绑定了普通群的任务（渠道自己判断）；什么都没有时不发（renew 除外）。
   */
  #memberBoardChanged(task: string, renew = false): void {
    if (!this.#channels.some((c) => c.memberBoard !== undefined)) return;
    const workspaces = this.memberWorkspaces.list(task);
    const active = [...this.#memberProgress.values()].filter((p) => p.task === task);
    const subagents = this.#subagentItems(task, Date.now());
    const jobs = this.store.runningJobs(task);
    const approvals = this.store.pendingApprovalsFor(task);
    const card = memberBoardCard(task, {
      now: Date.now(),
      subagents,
      jobs: jobs.map((j) => ({ name: j.name, startedAt: j.startedAt })),
      approvals: approvals.map((a) => ({ title: a.title, createdAt: a.createdAt })),
      rows: [
        ...workspaces.map((mw) => {
          const last = this.memberCollab.requests.last(task, mw.member);
          return {
            name: mw.name,
            progress: this.#memberProgress.get(mw.id),
            auto: this.memberCollab.autoReviewState(mw.id, task),
            reviewing: this.memberCollab.reviews.list(task, ['open']).some((r) => r.member === mw.member),
            today: memberUsage(this.store.db, task, mw.member).requests,
            ...(last === undefined ? {} : { last: { at: last.at, text: last.text } }),
          };
        }),
        ...active.filter((p) => p.key.startsWith('guest:')).map((p) => ({ name: `${p.name}（问答）`, progress: p, reviewing: false, today: 0 })),
      ],
    });
    // 什么都没有：第一次不发（已经发过的那张照常更新成“都空闲”）
    const empty = workspaces.length === 0 && active.length === 0 && subagents.length === 0 && jobs.length === 0 && approvals.length === 0;
    for (const c of this.#channels) {
      if (empty && !renew && c.hasBoard?.(task) !== true) continue;
      void c.memberBoard?.(task, card, { renew }).catch((error: unknown) => this.#log(`[channel] ${c.name} task board failed: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  #pushMemberProgress(p: MemberProgress): void {
    const secs = Math.round((Date.now() - p.startedAt) / 1000);
    const took = secs < 60 ? `${secs} 秒` : `${Math.floor(secs / 60)} 分 ${secs % 60} 秒`;
    const lines = [`「${p.request}」`, `已用 ${took}${p.steps > 0 ? ` · 第 ${p.steps} 步` : ''}`, p.last === undefined ? '正在思考…' : `最近：${p.last}`];
    void p.channel.progress?.(p.messageId, lines.join('\n'), { force: true, title: `${p.name} 的请求：处理中…` }).catch(() => undefined);
  }

  /** 群成员开发对话的 share_file（agent.wsShare）：只认成员工作区 ID。 */
  async memberShare(id: string, p: { path: string; as?: 'file' | 'doc'; caption?: string }): Promise<Record<string, unknown>> {
    if (!id.startsWith('mw_')) throw new RpcError(RpcErrorCode.invalidParams, 'share_file is only for member workspaces');
    return this.memberControls.share(id, p);
  }

  /**
   * 以成员的身份把一条指令交给他的开发 agent（审阅退回的意见用，见 member-collab.ts）：走与群里成员消息相同的路径
   * （工作树、沙箱、回答后提交、回答发到群里）。他现在不是“开发”权限或没有后台 agent 时什么都不做。
   */
  async instructMember(task: string, member: string, name: string, text: string): Promise<void> {
    if (this.agent === undefined || this.memberCollab.roleOf(task, member) !== 'dev') return;
    const ch = this.#channels.find((c) => c.boundChat?.(task) !== undefined);
    const chat = ch?.boundChat?.(task);
    await this.#onMemberMessage(member, text, { task, member: true, role: 'dev', senderName: name, ...(chat === undefined ? {} : { chat }) }, ch);
  }

  /** 按 dedupeKey 重新生成已发出的卡片并原地更新（成员审阅卡等）。 */
  async refreshCards(dedupeKey: string): Promise<void> {
    for (const ch of this.#channels) {
      if (ch.update === undefined) continue;
      try {
        const m = this.store.outbox('sent', ch.name).find((o) => o.dedupeKey === dedupeKey && o.ref !== undefined);
        if (m?.ref === undefined) continue;
        const ref = await ch.update(m.ref, this.#cardFor(m));
        if (typeof ref === 'string' && ref !== m.ref) this.store.markOutgoing(m.id, 'sent', ref);
      } catch (error) {
        this.#log(`[outbox] ${ch.name} update of ${dedupeKey} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** 调用方会话的 owner（绑定任务且是主驾驶时为任务 ID）；没有 session.hello 时报错。 */
  sessionOwner(peer: RpcPeer): string {
    return this.ownerFor(this.#session(peer).id);
  }

  /**
   * 成员的工作区：第一次用时在主人电脑上建 git 工作树（<项目>-member-<slug>，分支 member/<slug>），之后复用（每次核对一遍还在）。
   * 只支持项目在 hub 所在电脑上的任务。
   */
  async #memberWorkspaceFor(task: string, member: string, name: string): Promise<MemberWorkspace> {
    const tk = this.store.task(task);
    if (tk === undefined) throw new Error(`unknown task ${task}`);
    const exec = this.workspaceExec(task);
    if (!this.isLocalExec(exec)) throw new Error(MEMBER_WS_LOCAL_ONLY);
    if (tk.project === undefined) throw new Error('这个任务没有项目文件夹，不能开发；请任务主人先设置项目文件夹');
    const existing = this.memberWorkspaces.find(task, member);
    let slug = existing?.branch.slice('member/'.length) ?? memberSlug(name, member);
    if (existing === undefined && this.memberWorkspaces.slugTaken(task, member, `member/${slug}`)) slug = `${slug}-${memberSlug('', member).replace(/^m-/, '').slice(-6)}`;
    let r: { folder: string; branch: string; gitDir: string; base?: string };
    try {
      r = await this.callExec<{ folder: string; branch: string; gitDir: string; base?: string }>(exec, 'exec.sandbox.prepare', { project: tk.project, slug });
    } catch (error) {
      throw new Error(`没能准备你的工作树：${error instanceof Error ? error.message : String(error)}`);
    }
    if (existing !== undefined) {
      // 旧记录没有主线分支：用主人项目此刻检出的分支补记
      if (existing.base === undefined && r.base !== undefined) {
        this.memberWorkspaces.setBase(existing.id, r.base);
        return { ...existing, base: r.base };
      }
      return existing;
    }
    return this.memberWorkspaces.create({ task, member, name, folder: r.folder, branch: r.branch, exec, gitDir: r.gitDir, ...(r.base === undefined ? {} : { base: r.base }) });
  }

  /** 每次回答之后把成员工作树里的改动提交到他的分支；返回给群里的一句说明（没有改动时为空）。 */
  async #commitMemberWork(mw: MemberWorkspace, message: string): Promise<string> {
    // 按路径范围还原范围外的改动、记审计（member-controls.ts）；提交结果交给成员协作（成员动态、请求完成通知）
    return this.memberControls.commit(mw, message, (c) => this.memberCollab.noteCommit(mw, c));
  }

  /** 任务的作业（所有 exec 上 owner 是这个任务的）。 */
  async #taskJobs(task: string): Promise<{ id: string; name: string; state: string; exec: string; startedAt?: number; createdAt: number; endedAt?: number; failure?: string; category?: string }[]> {
    const out: { id: string; name: string; state: string; exec: string; startedAt?: number; createdAt: number; endedAt?: number; failure?: string; category?: string }[] = [];
    for (const exec of this.links.keys()) {
      try {
        const jobs = await this.callExec<{ id: string; name: string; state: string; owner: string; startedAt?: number; createdAt: number; endedAt?: number; failure?: string; category?: string }[]>(exec, 'exec.jobs', { limit: 300 });
        for (const j of jobs) if (j.owner === task) out.push({ ...j, exec });
      } catch {
        // 机器离线：跳过
      }
    }
    return out;
  }

  async #taskStatusText(task: string): Promise<string> {
    const tk = this.store.task(task)!;
    const jobs = await this.#taskJobs(task);
    const now = Date.now();
    const dur = (ms: number): string => {
      const m = Math.max(0, Math.round(ms / 60_000));
      return m < 60 ? `${m} 分钟` : m < 2_880 ? `${Math.floor(m / 60)} 小时${m % 60 > 0 ? ` ${m % 60} 分` : ''}` : `${Math.floor(m / 1_440)} 天`;
    };
    const STATE: Record<string, string> = { running: '运行中', admitting: '提交中', completed: '✓ 完成', failed: '✗ 失败', lost: '? 失联', killed: '■ 已停止' };
    const running = jobs.filter((j) => j.state === 'running' || j.state === 'admitting');
    const ended = jobs.filter((j) => j.endedAt !== undefined).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, 6);
    const lines = [`**${tk.title}**`];
    lines.push(running.length === 0 ? '现在没有正在运行的作业。' : `**正在运行（${running.length}）**`);
    for (const j of running.slice(0, 8)) lines.push(`· ${j.name} · 已运行 ${dur(now - (j.startedAt ?? j.createdAt))} · ${j.exec}`);
    if (ended.length > 0) {
      lines.push('**最近结束**');
      for (const j of ended) lines.push(`· ${STATE[j.state] ?? j.state} ${j.name} · ${dur(now - (j.endedAt ?? now))}前`);
    }
    const approvals = this.store.approvals('pending').filter((a) => a.owner === task).length;
    if (approvals > 0) lines.push(`有 ${approvals} 项待主人审批。`);
    return lines.join('\n');
  }

  async #taskLogTail(task: string): Promise<string> {
    const jobs = await this.#taskJobs(task);
    const pick = jobs.find((j) => j.state === 'running') ?? jobs.filter((j) => j.endedAt !== undefined).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))[0];
    if (pick === undefined) return '这个任务还没有作业。';
    try {
      const r = await this.callExec<{ text?: string; source?: string }>(pick.exec, 'exec.logs', { id: pick.id, maxBytes: 16_384 });
      const lines = String(r.text ?? '')
        .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .split('\n')
        .map((l) => l.split('\r').filter((x) => x.length > 0).at(-1) ?? '')
        .filter((l) => l.trim().length > 0)
        .slice(-20);
      return `${pick.name}（${r.source ?? 'stdout'}，最后 ${lines.length} 行）\n\`\`\`\n${lines.join('\n').replace(/\`\`\`/g, "'''")}\n\`\`\``;
    } catch (error) {
      return `读不到 ${pick.name} 的日志：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  #ctx(): PackContext {
    return {
      store: this.store,
      defaultExec: this.config.defaultExec,
      defaultCwd: (exec, sessionCwd) => this.defaultCwd(exec, sessionCwd),
      call: (exec, method, params) => this.callExec(exec, method, params),
      requestApproval: (req) => this.requestApproval(req),
      withdrawApprovals: (match, reason) => this.withdrawApprovals(match, reason),
      emit: (e) => this.emit(e),
      notify: (m) => this.notify(m),
      presenceOf: (owner) => this.presenceOf(owner),
      log: (m) => this.#log(m),
      useGrant: (q, what) => this.useGrant(q, what),
      recordAuto: (owner, via, action, what) => this.recordAuto(owner, via, action, what),
      activeGrants: (owner) => this.activeGrants(owner),
      deferIfOffline: (action, owner, user) => this.deferIfOffline(action, owner, user),
    };
  }

  /**
   * 把用户给的 exec 名解析成真实名字："local" 指 hub 所在机器的 exec（除非真有一台叫 local 的 peer）；
   * hub 自己没有 exec（托管的值守机器，T3）时，"local" 指默认 exec（通常是用户的电脑）。
   */
  resolveExec(exec: string): string {
    if (this.links.has(exec)) return exec;
    if (exec === 'local' && this.config.localExec !== undefined) return this.config.localExec;
    if (exec === 'local' && this.config.localExec === undefined && this.links.has(this.config.defaultExec)) return this.config.defaultExec;
    return exec;
  }

  async callExec<T = unknown>(execIn: string, method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    const exec = this.resolveExec(execIn);
    const link = this.links.get(exec);
    if (link === undefined) {
      throw new RpcError(
        RpcErrorCode.invalidParams,
        `unknown exec "${exec}"; configured execs: ${[...this.links.keys()].join(', ') || '(none)'}${this.config.localExec === undefined ? '' : ` ("local" = ${this.config.localExec})`}. A remote machine is added with \`/ao peers add <name> --ssh <host>\` (or hub.peers in ~/.pi/always-on/config.json, then restart the daemon)`,
      );
    }
    return link.call<T>(method, params, timeoutMs);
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
    const all = this.store.eventsForOwner(owner, sinceSeq, 500);
    // 进了会话或任务队列的事件会作为 <ao-events> 逐条送达，摘要只汇总其余的（进了摘要或 agent 的）
    const individually = this.store.deliveredTo([`session:${owner}`, `task:${owner}`], all.map((e) => e.id));
    const events = all.filter((e) => !individually.has(e.id));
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

  #taskView(t: Task): Record<string, unknown> {
    const driverState = t.driver === undefined ? undefined : this.#sessions.get(t.driver);
    return {
      id: t.id,
      title: t.title,
      project: t.project,
      exec: this.workspaceExec(t.id),
      worktree: t.worktree,
      branch: t.branch,
      status: t.status,
      driver: t.driver,
      driverOnline: driverState !== undefined,
      driverLabel: t.driver === undefined ? undefined : this.label(t.driver),
      pending: this.store.pendingCount(`task:${t.id}`),
      ...this.#taskStatus(t.id),
      createdAt: t.createdAt,
    };
  }

  /** 会话绑定任务并成为主驾驶；先前的主驾驶变为只读观察（D35）。 */
  #bind(sessionId: string, task: Task, explicit: boolean): Record<string, unknown> {
    const st = this.#sessions.get(sessionId);
    if (st === undefined) throw new RpcError(RpcErrorCode.invalidRequest, 'session not registered');
    const warnings: string[] = [];
    const previous = task.driver;
    if (previous !== undefined && previous !== sessionId && this.#sessions.has(previous)) {
      if (!explicit) {
        // 自动恢复绑定时不抢主驾驶，只做观察
        st.task = task.id;
        st.observer = true;
        this.store.bindSession(sessionId, task.id);
        return { ...this.#taskView(task), observer: true, warnings: [`task is driven by ${this.label(previous)}; this session observes only`] };
      }
      const prevState = this.#sessions.get(previous)!;
      prevState.observer = true;
      prevState.peer.notify('task.observer', { task: task.id, title: task.title, by: this.label(sessionId) });
    }
    // 旧任务：若本会话是主驾驶，则释放
    if (st.task !== undefined && st.task !== task.id) {
      const old = this.store.task(st.task);
      if (old?.driver === sessionId) this.store.setTaskDriver(old.id, undefined);
    }
    st.task = task.id;
    st.observer = false;
    this.store.setTaskDriver(task.id, sessionId);
    this.store.bindSession(sessionId, task.id);
    // 交给 agent 的事件收回到任务队列
    this.store.reassignOwned('agent', `task:${task.id}`, task.id);
    // 共用工作树提醒
    for (const other of this.store.tasks('active')) {
      if (other.id === task.id || other.project === undefined || other.project !== task.project) continue;
      if (other.driver !== undefined && this.#sessions.has(other.driver)) {
        warnings.push(`task "${other.title}" is also active in ${task.project}; parallel edits in one working tree can overwrite each other and break the formal-run gate — consider /ao task new --worktree`);
      }
    }
    const fresh = this.store.task(task.id)!;
    this.#notePresence(task.id);
    const digest = this.digest(task.id, fresh.lastDigestSeq);
    this.store.setTaskDigestSeq(task.id, this.store.latestSeq());
    return { ...this.#taskView(fresh), observer: false, warnings, digest };
  }

  /** 视图范围对应的 owner 集合；undefined 表示不过滤。 */
  #allowedOwners(peer: RpcPeer, scope: Scope): Set<string> | undefined {
    if (scope === 'all') return undefined;
    const sessionId = peer.state.get('session') as string | undefined;
    if (sessionId === undefined) return undefined;
    const st = this.#sessions.get(sessionId);
    const out = new Set<string>([sessionId]);
    if (scope === 'session') return out;
    if (st?.task !== undefined) out.add(st.task);
    if (scope === 'task') return st?.task === undefined ? out : new Set([st.task]);
    // project：同目录的任务与会话
    const cwd = st?.cwd;
    if (cwd !== undefined) {
      for (const t of this.store.tasks()) if (t.project === cwd) out.add(t.id);
      for (const info of this.store.sessions(0)) if (info.cwd === cwd) out.add(info.id);
    }
    return out;
  }

  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    // 渠道连通性测试：向所有渠道发一条 warn（不受摘要合并影响，安静时段会推迟）
    h.set('channels.test', async (params) => {
      if ((params as { question?: unknown } | undefined)?.question === true) {
        // 示例问卷：会话名 __sample__，回答由 hub 直接确认（没有 pi 参与），用来检查渠道上的按钮和表单
        const now = Date.now();
        for (const [i, items] of [
          [{ question: '示例：学习率用哪个？', header: '学习率', options: [{ label: '1e-5', description: '保守，收敛慢' }, { label: '3e-5', description: '默认' }, { label: '1e-4', description: '激进' }] }],
          [
            { question: '示例：用哪个数据集评测？', header: '数据集', options: [{ label: 'NQ', description: '' }, { label: 'HotpotQA', description: '' }] },
            { question: '示例：跑哪些 seed？', header: 'seed', multiSelect: true, options: [{ label: '1', description: '' }, { label: '2', description: '' }, { label: '3', description: '' }] },
          ],
        ].entries()) {
          const row = this.questions.open({ toolCallId: `sample_${now}_${i}`, session: '__sample__', owner: 'system', user: 'sample', questions: normalizeQuestions(items) });
          const first = row.questions[0]!;
          this.notify({ severity: 'approval', title: `agent 在等你回答（示例）：${first.header}`, body: '', dedupeKey: `question:${row.id}`, owner: 'system', tier: 'critical', force: true });
          this.questions.markNotified(row.id);
        }
        return { channels: this.#channels.map((c) => c.name), question: true };
      }
      if ((params as { sample?: unknown } | undefined)?.sample === true) {
        await this.#sendSamples();
        return { channels: this.#channels.map((c) => c.name), sample: true };
      }
      const text = typeof (params as { text?: unknown } | undefined)?.text === 'string' ? String((params as { text: string }).text) : 'pi-always-on 渠道测试';
      const topic = (params as { topic?: unknown } | undefined)?.topic === true;
      // topic：用固定的伪任务 owner 连发两条，第二条应回复到第一条的话题里（任务首条消息即话题根）
      const owner = topic ? 't_channels_test' : 'system';
      const now = Date.now();
      this.notify({ severity: 'warn', title: text, body: `来自 ${hostname()} · ${new Date(now).toISOString()}`, dedupeKey: `channels.test:${now}`, owner });
      if (topic) this.notify({ severity: 'warn', title: `${text}（话题内第二条）`, body: '这条应出现在上一条的话题里', dedupeKey: `channels.test:${now}:2`, owner });
      return { channels: this.#channels.map((c) => c.name) };
    });
    h.set('settings.get', () => this.settings());
    // pi 会话处理完你从飞书发来的消息后，把 agent 的回复发回飞书（发到这个会话的任务话题或绑定群）
    h.set('session.reply', (p, { peer }) => {
      const { id } = this.#session(peer);
      const q = (p ?? {}) as { text?: unknown; aborted?: unknown; messages?: unknown; handoff?: unknown };
      const text = String(q.text ?? '').trim();
      if (text.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'text is required');
      const owner = this.ownerFor(id);
      // 交接到飞书（/ao feishu）：在任务的话题或绑定群里发一张“从这里继续”的卡，带常用指令按钮；之后在那里回复就是对这个 pi 说
      if (q.handoff === true) {
        if (!isTaskId(owner)) throw new RpcError(RpcErrorCode.invalidParams, 'this session is not driving a task; bind one first (/ao task use <id>)');
        this.notify({
          severity: 'info',
          title: `从这里继续：${this.store.task(owner)?.title ?? owner}`,
          body: text,
          dedupeKey: `answer:handoff:${Date.now()}:${Math.random()}`,
          owner,
          force: true,
          commands: [
            { label: '状态', cmd: 'status' },
            { label: '日报', cmd: 'report' },
            { label: '静音 2 小时', cmd: 'mute2h' },
          ],
        });
        return { ok: true };
      }
      // 这一轮回答的渠道消息：渠道把它们的表情换成“完成”，有进度卡时把它更新成回复
      const answers = this.#answering(q.messages, owner).map((m) => m.id);
      for (const a of answers) this.#replyTargets.delete(a);
      // “仅自己可见：”之后的部分：任务绑定了共享群时单独发给主人（单聊），群里只发前面的部分
      const split = splitPrivate(text);
      // 自动审阅（自动合并 pi）的回复里有“修改意见：”：交给成员的 agent 在他的工作树里改（改完再交回 pi 审）
      if (isTaskId(owner) && q.aborted !== true) void this.memberCollab.onPiReply(owner, split.public).catch((error: unknown) => this.#log(`[collab] auto review feedback failed: ${error instanceof Error ? error.message : String(error)}`));
      const shared = isTaskId(owner) && this.#audience(owner).audience !== undefined;
      const title = q.aborted === true ? 'pi：已中断' : 'pi 的回复';
      if (shared && split.private !== undefined) {
        const pub = split.public.length > 0 ? split.public : '（已回复，详细内容单独发给了任务主人）';
        this.notify({ severity: 'info', title, ...longText(pub, 'pi-回复'), dedupeKey: `answer:pi:${Date.now()}:${Math.random()}`, owner, ...(answers.length === 0 ? {} : { answers }) });
        this.notify({ severity: 'info', title: 'pi（仅你可见）', ...longText(split.private, 'pi-仅自己可见'), dedupeKey: `answer:pi-private:${Date.now()}:${Math.random()}`, owner, privateToOwner: true });
        return { ok: true, private: true };
      }
      this.notify({ severity: 'info', title, ...longText(split.private === undefined ? text : `${split.public}\n\n${split.private}`.trim(), 'pi-回复'), dedupeKey: `answer:pi:${Date.now()}:${Math.random()}`, owner, ...(answers.length === 0 ? {} : { answers }) });
      this.#resurfaceApprovals(owner, text);
      return { ok: true };
    });
    // 群成员的审计记录（/ao member log <名字>）：只看本会话任务的
    h.set('members.log', (p, { peer }) => {
      const { id } = this.#session(peer);
      const owner = this.ownerFor(id);
      if (!isTaskId(owner)) throw new RpcError(RpcErrorCode.invalidParams, 'this session is not on a task (/ao task use <id>)');
      const q = (p ?? {}) as { member?: unknown; limit?: unknown };
      return this.memberControls.log(owner, typeof q.member === 'string' ? q.member : undefined, typeof q.limit === 'number' ? Math.min(2_000, q.limit) : 200);
    });
    // pi 分享文件（ao_share）：发到这个任务的话题或绑定群；文字文件可以做成云文档。路径限制在扩展里（会话的项目目录内）
    h.set('session.share', (p, { peer }) => {
      const { id } = this.#session(peer);
      const q = (p ?? {}) as { name?: unknown; data?: unknown; as?: unknown; caption?: unknown; images?: unknown };
      const name = String(q.name ?? '').split(/[\\/]/).pop()?.trim() ?? '';
      const data = typeof q.data === 'string' ? q.data : '';
      if (name.length === 0 || data.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'name and data are required');
      const size = Math.floor((data.length * 3) / 4);
      if (size > SHARE_MAX) throw new RpcError(RpcErrorCode.invalidParams, `file is about ${size} bytes; at most ${SHARE_MAX} can be shared`);
      const owner = this.ownerFor(id);
      if (!this.#channels.some((c) => c.remote === true)) throw new RpcError(RpcErrorCode.invalidParams, 'no remote channel is configured (for example Feishu: /ao setup feishu); nothing to share to');
      const asDoc = q.as === 'doc';
      // as=doc 时 Markdown 引用的本地图片（扩展已按路径规则筛过）：最多 SHARE_IMAGES_MAX 张、合计不超过 SHARE_MAX
      const images = asDoc && Array.isArray(q.images) ? shareImages(q.images) : [];
      const attachment: Attachment = asDoc ? { name, text: Buffer.from(data, 'base64').toString('utf8'), as: 'doc', ...(images.length === 0 ? {} : { images }) } : { name, text: '', data, as: 'file' };
      const caption = typeof q.caption === 'string' ? q.caption.trim().slice(0, 2_000) : '';
      this.notify({ severity: 'info', title: `pi 分享了${asDoc ? '文档' : '文件'}：${name}`, body: caption, dedupeKey: `answer:share:${Date.now()}:${Math.random()}`, owner, attachment });
      const aud = isTaskId(owner) ? this.#audience(owner).audience : undefined;
      return { ok: true, place: aud ?? `the user's own ${this.#channels.filter((c) => c.remote === true).map((c) => this.#channelLabel(c.name)).join(' / ')} chat / task topic` };
    });
    // pi 正在处理渠道消息时的最新一步（扩展按工具调用上报，至少隔 3 秒）：渠道配置了进度卡时显示
    // pi 会话里子 agent 的状态（扩展监听 pi-subagents 的事件后上报）：在任务的话题或绑定群里显示一张原地更新的卡片
    h.set('session.subagent', (p, { peer }) => {
      const { id } = this.#session(peer);
      const owner = this.ownerFor(id);
      if (!isTaskId(owner)) return { ok: false };
      const q = (p ?? {}) as Record<string, unknown>;
      const sid = String(q['id'] ?? '');
      const state = q['state'];
      if (sid.length === 0 || (state !== 'running' && state !== 'completed' && state !== 'failed')) throw new RpcError(RpcErrorCode.invalidParams, 'id and state (running | completed | failed) are required');
      const now = Date.now();
      const board = this.#subagents.get(owner) ?? new Map<string, SubagentItem>();
      this.#subagents.set(owner, board);
      const prev = board.get(sid);
      // 已结束的不再被迟到的进展上报改回运行中
      if (prev !== undefined && prev.state !== 'running' && state === 'running') return { ok: true };
      const num = (k: string): number | undefined => (typeof q[k] === 'number' && Number.isFinite(q[k]) ? Math.max(0, Math.round(q[k] as number)) : undefined);
      const tokens = num('tokens') ?? prev?.tokens;
      const toolUses = num('toolUses') ?? prev?.toolUses;
      const steps = num('steps') ?? prev?.steps;
      const activity = typeof q['activity'] === 'string' && q['activity'].trim() !== '' ? q['activity'].replace(/\s+/g, ' ').trim().slice(0, 120) : prev?.activity;
      const item: SubagentItem = {
        id: sid,
        state,
        description: String(q['description'] ?? prev?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 120) || '子 agent',
        startedAt: prev?.startedAt ?? now,
        lastActivityAt: now,
        ...(typeof q['type'] === 'string' ? { type: q['type'].slice(0, 40) } : prev?.type === undefined ? {} : { type: prev.type }),
        ...(state === 'running' ? {} : { endedAt: now }),
        ...(num('durationMs') === undefined ? {} : { durationMs: num('durationMs')! }),
        ...(toolUses === undefined ? {} : { toolUses }),
        ...(tokens === undefined ? {} : { tokens }),
        ...(steps === undefined ? {} : { steps }),
        ...(activity === undefined || state !== 'running' ? {} : { activity }),
        ...(state === 'failed' && typeof q['error'] === 'string' && q['error'].trim() !== '' ? { error: q['error'].trim().split('\n')[0]!.slice(0, 200) } : {}),
      };
      board.set(sid, item);
      // 每条进展都马上推给渠道（流式）；渠道自己限速（同一张卡至少隔 3 秒）并合并期间的变化。30 秒的定时刷新只为长时间没动作时让用时往前走
      this.#pushSubagents(owner, now);
      return { ok: true };
    });
    h.set('session.progress', (p, { peer }) => {
      const { id } = this.#session(peer);
      const q = (p ?? {}) as { text?: unknown; messages?: unknown };
      const text = String(q.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      const target = this.#answering(q.messages, this.ownerFor(id)).at(-1);
      if (target === undefined || text.length === 0) return { ok: false };
      const ch = this.#channels.find((c) => c.name === target.channel);
      void ch?.progress?.(target.id, text).catch((error: unknown) => this.#log(`[channel] progress failed: ${error instanceof Error ? error.message : String(error)}`));
      return { ok: ch?.progress !== undefined };
    });
    // 渠道发来的图片 / 文件：pi 扩展按事件里的 media ID 读（可能不在同一台机器上）；只能读本会话任务的，最大 MEDIA_READ_MAX
    h.set('media.read', (p, { peer }) => {
      const { id: session } = this.#session(peer);
      const mid = String((p as { id?: unknown } | undefined)?.id ?? '');
      const raw = mid.length === 0 ? undefined : this.store.kvGet('inbox-media', mid);
      if (raw === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown media ${mid}`);
      const m = JSON.parse(raw) as { owner: string; path: string; mime: string };
      if (m.owner !== this.ownerFor(session)) throw new RpcError(RpcErrorCode.denied, 'this media belongs to another task');
      let size: number;
      try {
        size = statSync(m.path).size;
      } catch {
        throw new RpcError(RpcErrorCode.invalidParams, `media file is gone: ${m.path}`);
      }
      if (size > MEDIA_READ_MAX) throw new RpcError(RpcErrorCode.invalidParams, `media is ${size} bytes; at most ${MEDIA_READ_MAX} can be read over RPC (read ${m.path} on the hub machine)`);
      return { data: readFileSync(m.path).toString('base64'), mime: m.mime, size };
    });
    // agent 的提问：pi 扩展在 rpiv 发出提问事件时调用；关闭（终端里回答或取消）；外部回答的结论
    h.set('questions.open', (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const q = p as { toolCallId?: unknown; questions?: unknown };
      if (typeof q.toolCallId !== 'string' || q.toolCallId.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'toolCallId is required');
      let questions: QuestionItem[];
      try {
        questions = normalizeQuestions(q.questions);
      } catch (error) {
        throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
      }
      const row = this.questions.open({ toolCallId: q.toolCallId, session: id, owner: this.ownerFor(id), user: state.user, questions });
      this.#pushQuestions(Date.now());
      return { id: row.id, status: row.status };
    });
    h.set('questions.closed', (p, { peer }) => {
      const { id } = this.#session(peer);
      const row = this.questions.byToolCall(id, String((p as { toolCallId?: unknown }).toolCallId ?? ''));
      if (row === undefined) return { ok: false };
      // 外部回答已发出、正等结论时关闭：多半就是这个回答生效了，等 questions.result 来定
      if (row.pending !== undefined) return { ok: true, pending: true };
      const changed = this.questions.close(row.id, 'terminal', 'terminal');
      if (changed) void this.#refreshQuestionCards(row.id);
      return { ok: changed };
    });
    h.set('questions.result', (p, { peer }) => {
      const { id } = this.#session(peer);
      const r = p as { toolCallId?: unknown; requestId?: unknown; ok?: unknown; reason?: unknown; code?: unknown };
      const row = this.questions.byToolCall(id, String(r.toolCallId ?? ''));
      if (row === undefined || row.pending === undefined || row.pending.requestId !== r.requestId) return { ok: false };
      if (r.ok === true) this.questions.close(row.id, 'answered', row.pending.via, row.pending.answers);
      else if (r.code === 'not_found') this.questions.close(row.id, 'terminal', 'terminal');
      else this.questions.setError(row.id, String(r.reason ?? r.code ?? '回答没有被接受'));
      void this.#refreshQuestionCards(row.id);
      return { ok: true };
    });
    h.set('hub.info', () => ({
      host: hostname(),
      pid: process.pid,
      execs: [...this.links.keys()],
      ...(this.config.localExec === undefined ? {} : { localExec: this.config.localExec }),
      defaultExec: this.config.defaultExec,
      agentEnabled: this.config.agentEnabled === true,
      channels: this.#channels.map((c) => c.name),
      fs: this.store.opened.fs,
      time: Date.now(),
    }));
    // 扩展开关（V4）：list 只读（手机也可）；set 属于主人级配置，手机不可用（不在 REMOTE_DEVICE_METHODS）
    h.set('extensions.list', () => this.extensions.list());
    h.set('extensions.set', (p) => {
      const q = (p ?? {}) as { id?: unknown; enabled?: unknown };
      if (typeof q.id !== 'string' || typeof q.enabled !== 'boolean') throw new RpcError(RpcErrorCode.invalidParams, 'extensions.set needs { id: string, enabled: boolean }');
      return this.setExtension(q.id, q.enabled);
    });
    // 插件（D44）：列出与查看手机也可；安装、删除、启用、停用只对本人级调用方（pi、本机图形客户端、主设备）
    const ownerOnly = (peer: RpcPeer, what: string): void => {
      if (!isOwnerLevel(peer)) throw new RpcError(RpcErrorCode.denied, `${what} is owner-only (pi, the desktop client or an owner device)`);
    };
    h.set('plugins.list', (p) => this.#plugin(() => this.plugins.list({ includeHidden: (p as { includeHidden?: unknown } | undefined)?.includeHidden === true })));
    h.set('plugins.get', (p) => this.#plugin(() => this.plugins.get(String((p as { id?: unknown } | undefined)?.id ?? ''))));
    h.set('plugins.install', async (p, { peer }) => {
      ownerOnly(peer, 'installing a plugin');
      const v = await this.#plugin(() => this.plugins.install((p as { source?: unknown } | undefined)?.source));
      this.feed.changed('plugin', v.id);
      this.syncDatasets();
      return v;
    });
    h.set('plugins.remove', (p, { peer }) => {
      ownerOnly(peer, 'removing a plugin');
      const r = this.#plugin(() => this.plugins.remove((p as { id?: unknown } | undefined)?.id));
      this.feed.changed('plugin', r.id);
      return r;
    });
    h.set('plugins.enable', (p, { peer }) => {
      ownerOnly(peer, 'enabling a plugin');
      const q = (p ?? {}) as { task?: unknown; id?: unknown; settings?: unknown };
      const task = this.#taskParam(q.task, peer);
      const v = this.#plugin(() => this.plugins.enable(task, q.id, q.settings));
      this.feed.changed('plugin', v.id);
      this.syncDatasets();
      return { ...v, task, settings: this.plugins.effectiveSettings(task, v.id) };
    });
    h.set('plugins.disable', (p, { peer }) => {
      ownerOnly(peer, 'disabling a plugin');
      const q = (p ?? {}) as { task?: unknown; id?: unknown };
      const task = this.#taskParam(q.task, peer);
      const r = this.#plugin(() => this.plugins.disable(task, q.id));
      this.feed.changed('plugin', String(q.id));
      return r;
    });
    // 数据集（C9）：列出、读、导出手机也可；新建、导入、删除只限本人级调用方
    const datasetMeta = (id: unknown): Dataset => this.#dataset(() => this.datasets.require(id));
    h.set('datasets.list', () => {
      this.syncDatasets();
      return this.datasets.list();
    });
    h.set('datasets.get', (p) => {
      const q = (p ?? {}) as { id?: unknown; limit?: unknown; offset?: unknown; where?: unknown; orderBy?: unknown };
      const d = datasetMeta(q.id);
      const r = this.#dataset(() => this.datasets.query(d.id, { where: q.where, orderBy: q.orderBy, limit: q.limit, offset: q.offset }));
      return { dataset: d, rows: r.rows, total: r.total, offset: r.offset, limit: r.limit };
    });
    h.set('datasets.export', (p) => {
      const q = (p ?? {}) as { id?: unknown; where?: unknown };
      return this.#dataset(() => this.datasets.exportCsv(datasetMeta(q.id).id, q.where));
    });
    h.set('datasets.create', (p, { peer }) => {
      ownerOnly(peer, 'creating a dataset');
      const q = (p ?? {}) as { id?: unknown; title?: unknown; description?: unknown; schema?: unknown };
      const d = this.#dataset(() => this.datasets.create({ id: q.id, title: q.title, description: q.description, schema: q.schema, createdBy: callerLabel(peer) }));
      this.feed.changed('dataset', d.id);
      return d;
    });
    h.set('datasets.import', (p, { peer }) => {
      ownerOnly(peer, 'importing into a dataset');
      const q = (p ?? {}) as { id?: unknown; path?: unknown; csv?: unknown; mode?: unknown };
      const d = datasetMeta(q.id);
      if (q.mode !== undefined && q.mode !== 'append' && q.mode !== 'replace') throw new RpcError(RpcErrorCode.invalidParams, 'mode must be append or replace');
      if ((q.path === undefined) === (q.csv === undefined)) throw new RpcError(RpcErrorCode.invalidParams, 'give exactly one of path (a CSV file on the hub machine) or csv (the CSV text)');
      let text: string;
      if (q.path !== undefined) {
        if (typeof q.path !== 'string' || !isAbsolute(q.path)) throw new RpcError(RpcErrorCode.invalidParams, 'path must be an absolute path on the hub machine');
        text = this.#dataset(() => DatasetStore.readCsvFile(String(q.path)));
      } else {
        if (typeof q.csv !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'csv must be a string');
        text = q.csv;
      }
      const r = this.#dataset(() => this.datasets.importCsv(d.id, text, q.mode === 'replace' ? 'replace' : 'append'));
      this.feed.changed('dataset', d.id);
      return r;
    });
    h.set('datasets.remove', (p, { peer }) => {
      ownerOnly(peer, 'removing a dataset');
      const d = datasetMeta((p as { id?: unknown } | undefined)?.id);
      if (d.plugin !== undefined && this.plugins.has(d.plugin)) {
        throw new RpcError(RpcErrorCode.conflict, `dataset ${d.id} is declared by plugin ${d.plugin}; remove the plugin first, or clear it with datasets.import { mode: 'replace' }`);
      }
      this.datasets.remove(d.id);
      this.feed.changed('dataset', d.id);
      return { ok: true, id: d.id };
    });
    h.set('peers.list', () => {
      const known = new Set(this.store.peers().map((p) => p.name));
      const extra = (name: string): Record<string, unknown> => {
        const kind = this.#execKinds.get(name);
        const queued = kind === 'relay' ? this.execQueue.count(name) : 0;
        return { ...(kind === undefined ? {} : { kind }), ...(queued > 0 ? { queued } : {}) };
      };
      const rows: Record<string, unknown>[] = this.store
        .peers()
        .filter((p) => p.state !== 'removed' || this.links.has(p.name))
        .map((p) => ({ ...p, connected: this.links.get(p.name)?.connected ?? false, lastError: this.links.get(p.name)?.lastError ?? p.lastError, ...extra(p.name) }));
      // 已配置但还没连上过的 peer 也要列出来（主动连出的电脑在第一次上线前是 offline）
      for (const name of this.links.keys()) {
        if (!known.has(name)) rows.push({ name, state: this.#execKinds.get(name) === 'relay' ? 'offline' : 'connecting', connected: false, lastError: this.links.get(name)?.lastError, ...extra(name) });
      }
      return rows;
    });

    // 会话
    h.set('session.hello', (p, { peer }) => {
      const { sessionId, user, presence, cwd, name, host, kind } = p as { sessionId: string; user?: string; presence?: Presence; cwd?: string; name?: string; host?: string; kind?: 'pi' | 'ui' };
      const u = user ?? 'user';
      const prev = this.#sessions.get(sessionId);
      const warnings: string[] = [];
      if (prev !== undefined && prev.peer !== peer) {
        // 同一会话被两处打开：警告双方，不静默挤掉（pi 会话文件被两处写入会分叉）
        warnings.push('this session is also open elsewhere; writing to the same session file from two pi processes forks its history');
        prev.peer.notify('session.warning', { message: 'this session was opened in another pi process' });
      }
      const info = this.store.session(sessionId);
      const state: SessionState = {
        peer,
        user: u,
        presence: presence ?? 'present',
        manualAway: presence === 'away',
        lastInputAt: Date.now(),
        cwd,
        name: name ?? info?.name,
        host,
        task: undefined,
        observer: false,
        ui: kind === 'ui',
      };
      this.#sessions.set(sessionId, state);
      this.#offlineSince.delete(sessionId);
      peer.state.set('session', sessionId);
      peer.once('close', () => {
        if (this.#sessions.get(sessionId)?.peer === peer) {
          const left = this.#sessions.get(sessionId);
          this.#sessions.delete(sessionId);
          this.#offlineSince.set(sessionId, Date.now());
          if (left !== undefined && !left.observer && left.helper !== true) this.#notePresence(left.task, '会话断开');
        }
      });
      this.store.reassign(`digest:${sessionId}`, `session:${sessionId}`);
      this.store.reassignOwned('agent', `session:${sessionId}`, sessionId);
      const { lastDigestSeq } = this.store.touchSession(sessionId, u, { name: state.name, cwd, host });
      const digest = this.digest(sessionId, lastDigestSeq);
      this.store.setDigestSeq(sessionId, this.store.latestSeq());
      // 助手会话（子 agent）：挂到主会话的任务下，不抢主驾驶、不领任务的事件队列
      const parentId = typeof (p as { parentSession?: unknown }).parentSession === 'string' ? String((p as { parentSession: string }).parentSession) : undefined;
      const parentTask = parentId === undefined ? undefined : this.#sessions.get(parentId)?.task;
      if (parentId !== undefined && parentTask !== undefined && this.store.task(parentTask)?.status === 'active') {
        const st = this.#sessions.get(sessionId)!;
        st.task = parentTask;
        st.helper = true;
        st.observer = false;
        return { digest, pending: this.store.pendingCount(`session:${sessionId}`), task: { ...this.#taskView(this.store.task(parentTask)!), helper: true }, candidates: [], warnings };
      }
      // 恢复上次的任务绑定（resume 同一会话）
      let task: Record<string, unknown> | undefined;
      let boundId = info?.task;
      // 分出来的会话（pi 的 /fork、/clone，或把会话搬到别的目录：会话文件头部的 parentSession 指向原会话）：
      // 不自动绑定（D50 修订）——分出来可能是同一件事换个做法，也可能是另一件事。把原会话的任务作为 continuable 交给扩展，
      // 由你选：接着原任务（扩展调 tasks.use 接管）、新建任务、先不绑定。原会话的绑定不动，以后 /resume 回去还是原任务。
      const continuesId = typeof (p as { continues?: unknown }).continues === 'string' ? String((p as { continues: string }).continues) : undefined;
      let continuable: Record<string, unknown> | undefined;
      if (boundId === undefined && continuesId !== undefined && continuesId !== sessionId) {
        const prevInfo = this.store.session(continuesId);
        const inherited = prevInfo?.user === u && prevInfo.task !== undefined ? this.store.task(prevInfo.task) : undefined;
        if (inherited !== undefined && inherited.status === 'active') continuable = this.#taskView(inherited);
      }
      const bound = boundId === undefined ? undefined : this.store.task(boundId);
      if (bound !== undefined && bound.status === 'active') task = this.#bind(sessionId, bound, false);
      const candidates = cwd === undefined ? [] : this.store.tasks('active').filter((t) => t.project === cwd && t.id !== bound?.id && t.id !== continuable?.['id']).map((t) => this.#taskView(t));
      return { digest, pending: this.store.pendingCount(`session:${sessionId}`), task, candidates, warnings, ...(continuable === undefined ? {} : { continuable }) };
    });
    h.set('session.update', (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const { name } = p as { name?: string };
      if (name !== undefined) {
        state.name = name;
        this.store.renameSession(id, name);
      }
      return { ok: true };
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
      if (!state.observer && state.helper !== true) this.#notePresence(state.task);
      return { presence: state.presence };
    });
    h.set('events.claim', (p, { peer }) => {
      const { id } = this.#session(peer);
      const { limit } = (p ?? {}) as { limit?: number };
      return this.store.claim(this.#consumersFor(id), limit ?? 20, CLAIM_RECLAIM_MS);
    });
    h.set('events.ack', (p, { peer }) => {
      const { id } = this.#session(peer);
      return { acked: this.store.ack(this.#consumersFor(id), (p as { ids: string[] }).ids) };
    });
    h.set('digest.get', (p, { peer }) => {
      const { id } = this.#session(peer);
      return this.digest(this.ownerFor(id), (p as { sinceSeq?: number } | undefined)?.sinceSeq ?? 0);
    });
    h.set('sessions.list', (p, { peer }) => {
      const { id: me } = this.#session(peer);
      const days = (p as { days?: number } | undefined)?.days ?? 7;
      return this.store.sessions(Date.now() - days * 86_400_000).map((info) => {
        const live = this.#sessions.get(info.id);
        const taskId = live?.task ?? info.task;
        const task = taskId === undefined ? undefined : this.store.task(taskId);
        return {
          id: info.id,
          me: info.id === me,
          name: live?.name ?? info.name,
          cwd: live?.cwd ?? info.cwd,
          host: live?.host ?? info.host,
          online: live !== undefined,
          presence: live?.presence ?? 'offline',
          task: task === undefined ? undefined : { id: task.id, title: task.title, driver: task.driver === info.id },
          lastSeen: info.lastSeen,
          pending: this.store.pendingCount(`session:${info.id}`) + (task !== undefined && task.driver === info.id ? this.store.pendingCount(`task:${task.id}`) : 0),
        };
      });
    });

    // 任务（D35）
    h.set('tasks.create', async (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const { title, project, worktree, branch, exec: execIn } = p as { title: string; project?: string; worktree?: boolean; branch?: string; exec?: string };
      if (typeof title !== 'string' || title.trim().length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'task title is required');
      // 终端里的 pi 会话新建同名的进行中任务：多半是想继续那个任务（新建会让作业、话题和记录分到两个任务里）。图形客户端允许同名（各用各的文件夹）
      const same = state.ui ? undefined : this.store.tasks('active').find((t) => t.title === title.trim());
      if (same !== undefined) throw new RpcError(RpcErrorCode.conflict, `已有同名的进行中任务「${same.title}」（${same.id}，项目 ${same.project}）。要继续它：/ao task use ${same.id}；要另开一个任务请换个标题`, { task: same.id });
      const exec = execIn === undefined ? undefined : this.resolveExec(execIn);
      if (exec !== undefined && !this.links.has(exec)) throw new RpcError(RpcErrorCode.invalidParams, `unknown exec "${execIn}"; configured execs: ${[...this.links.keys()].join(', ') || '(none)'}`);
      // 没给文件夹：终端里的 pi 会话用它的当前目录；图形客户端与手机在工作区所在的机器上建 <home>/<workspaceDirName>/<标题>
      let folder = typeof project === 'string' && project.trim() !== '' ? project.trim() : state.ui ? undefined : state.cwd;
      // 文件夹在工作区所在的机器上（可能与 hub 不是同一种系统）：只要求是绝对路径（任一写法），是否存在由执行端读写时核对
      if (folder !== undefined && !isAbsAny(folder)) throw new RpcError(RpcErrorCode.invalidParams, `project must be an absolute folder path on the workspace machine (got ${folder})`);
      if (folder === undefined) folder = await this.#defaultFolder(exec ?? this.workspaceExec(), title.trim());
      const task = this.store.createTask({ title: title.trim(), project: folder, exec, worktree: worktree === true, branch, user: state.user, driver: id });
      const bound = this.#bind(id, task, true);
      this.feed.changed('task', task.id);
      // 飞书话题群：马上开好这个任务的话题，不必等第一条通知
      const body = [`项目：${folder}${exec === undefined ? '' : `（${exec}）`}`, `驱动会话：${this.label(id)}`, '在这个话题里 @我 说话，就是和驱动这个任务的 pi 对话；作业通知、审批和日报也都发到这里。'].join('\n');
      for (const c of this.#channels) void c.taskCreated?.(task.id, task.title, body).catch((error: unknown) => this.#log(`[channel] ${c.name} taskCreated failed: ${error instanceof Error ? error.message : String(error)}`));
      return bound;
    });
    h.set('tasks.use', (p, { peer }) => {
      const { id } = this.#session(peer);
      const { task: raw, takeover } = p as { task: string; takeover?: boolean };
      const tid = resolveId(raw, this.store.tasks().map((t) => t.id)) ?? this.store.tasks('active').find((t) => t.title === raw)?.id ?? raw;
      const task = this.store.task(tid);
      if (task === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown task ${raw}`);
      if (task.status !== 'active') throw new RpcError(RpcErrorCode.conflict, `task ${task.title} is closed`);
      const driver = task.driver;
      if (driver !== undefined && driver !== id && this.#sessions.has(driver) && takeover !== true) {
        throw new RpcError(RpcErrorCode.conflict, `task "${task.title}" is driven by another online session (${this.label(driver)}); pass takeover to take it over`, { driver });
      }
      return this.#bind(id, task, true);
    });
    h.set('tasks.leave', (p, { peer }) => {
      const { id, state } = this.#session(peer);
      void p;
      const leaving = state.task;
      if (state.task !== undefined) {
        const t = this.store.task(state.task);
        if (t?.driver === id) this.store.setTaskDriver(t.id, undefined);
      }
      state.task = undefined;
      state.observer = false;
      this.store.bindSession(id, undefined);
      this.#notePresence(leaving, '离开任务');
      return { ok: true };
    });
    h.set('tasks.list', (p, { peer }) => {
      const { state } = this.#session(peer);
      const { scope, status } = (p ?? {}) as { scope?: 'project' | 'all'; status?: Task['status'] };
      return this.store
        .tasks(status ?? 'active')
        .filter((t) => scope !== 'project' || t.project === state.cwd)
        .map((t) => this.#taskView(t));
    });
    h.set('tasks.current', (_p, { peer }) => {
      const { state } = this.#session(peer);
      const t = state.task === undefined ? undefined : this.store.task(state.task);
      return t === undefined ? null : { ...this.#taskView(t), observer: state.observer };
    });
    // 工作区文件（图形客户端的“文件”页与拖放添加）：在工作区所在的机器上列出 / 写入，路径限定在工作区文件夹内
    const wsFolder = (raw: unknown): { task: string; exec: string; project: string } => {
      const tid = typeof raw === 'string' ? (resolveId(raw, this.store.tasks().map((t) => t.id)) ?? raw) : '';
      const t = this.store.task(tid);
      if (t === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown task ${String(raw)}`);
      if (t.project === undefined) throw new RpcError(RpcErrorCode.invalidParams, `工作区「${t.title}」没有文件夹，不能列出或添加文件：新建工作区时选一个文件夹（不选会自动在工作区所在的机器上建 ~/${this.config.workspaceDirName ?? DEFAULT_WORKSPACE_DIR_NAME}/<标题>），或在终端里用 pi 进入一个目录后再建`);
      return { task: t.id, exec: this.workspaceExec(t.id), project: t.project };
    };
    const relPath = (raw: unknown): string[] => {
      const parts = (typeof raw === 'string' ? raw : '').split(/[\\/]+/).filter((x) => x.length > 0 && x !== '.');
      if (parts.some((x) => x === '..' || x.includes('\0'))) throw new RpcError(RpcErrorCode.invalidParams, 'path must stay inside the workspace folder');
      return parts;
    };
    // 工作区文件夹在执行端：分隔符跟随文件夹的写法（Windows 电脑上是 \），执行端按 roots 再核对
    const join = (w: { project: string }, parts: string[]): string => joinLike(w.project, parts);
    h.set('files.list', async (p) => {
      const q = (p ?? {}) as { task?: unknown; dir?: unknown };
      const w = wsFolder(q.task);
      const dir = relPath(q.dir);
      const r = await this.callExec<Record<string, unknown>>(w.exec, 'exec.agent.fs.list', { path: join(w, dir), roots: [w.project], limit: 2_000 });
      if (r['ok'] !== true) throw new RpcError(RpcErrorCode.invalidParams, String(r['message'] ?? r['error'] ?? 'cannot list'));
      const entries = ((r['entries'] ?? []) as { name: string; kind: string; size: number; mtimeMs: number }[]).filter((e) => !e.name.startsWith('.'));
      return { dir: dir.join('/'), entries };
    });
    h.set('files.upload', async (p, { peer }) => {
      ownerOnly(peer, 'files.upload');
      const q = (p ?? {}) as { task?: unknown; dir?: unknown; name?: unknown; data?: unknown; overwrite?: unknown; part?: unknown; parts?: unknown; silent?: unknown };
      // 大文件分段：第 1 段（part 0）按名字落地（重名改名），之后的段用第 1 段返回的名字追加；最后一段才记进对话
      const part = typeof q.part === 'number' && Number.isInteger(q.part) && q.part >= 0 ? q.part : 0;
      const parts = typeof q.parts === 'number' && Number.isInteger(q.parts) && q.parts >= 1 ? q.parts : 1;
      const w = wsFolder(q.task);
      const dir = relPath(q.dir);
      const name = typeof q.name === 'string' ? q.name.replace(/[\\/]/g, '_').trim() : '';
      if (name.length === 0 || name.startsWith('.') || name.length > 255) throw new RpcError(RpcErrorCode.invalidParams, 'name must be a plain file name');
      if (typeof q.data !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'data must be base64');
      // 不覆盖：重名时加 (1)、(2)…
      let finalName = name;
      if (q.overwrite !== true && part === 0) {
        const dot = name.lastIndexOf('.');
        const stem = dot > 0 ? name.slice(0, dot) : name;
        const ext = dot > 0 ? name.slice(dot) : '';
        for (let i = 1; i < 100; i++) {
          const st = await this.callExec<Record<string, unknown>>(w.exec, 'exec.agent.fs.stat', { path: join(w, [...dir, finalName]), roots: [w.project] });
          if (st['ok'] !== true) break;
          finalName = `${stem} (${i})${ext}`;
        }
      }
      const r = await this.callExec<Record<string, unknown>>(w.exec, 'exec.agent.fs.write', { path: join(w, [...dir, finalName]), roots: [w.project], data: q.data, encoding: 'base64', ...(part > 0 ? { append: true } : {}) });
      if (r['ok'] !== true) throw new RpcError(RpcErrorCode.invalidParams, String(r['message'] ?? r['error'] ?? 'cannot write'));
      const rel = [...dir, finalName].join('/');
      let size = Number(r['size'] ?? 0);
      if (part > 0) {
        const st = await this.callExec<Record<string, unknown>>(w.exec, 'exec.agent.fs.stat', { path: join(w, [...dir, finalName]), roots: [w.project] });
        size = Number(st['size'] ?? size);
      }
      if (part === parts - 1 && q.silent !== true) this.say(w.task, 'system', `添加了文件：${rel}（${size >= 1_048_576 ? `${(size / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`}）`, { type: 'upload', path: rel, size });
      return { path: rel, size, renamed: finalName !== name };
    });
    // 读一个文件的全部字节（查看消息附件）：在执行端分段读，路径限定在工作区文件夹内
    h.set('files.read', async (p) => {
      const q = (p ?? {}) as { task?: unknown; path?: unknown; maxBytes?: unknown };
      const w = wsFolder(q.task);
      const parts = relPath(q.path);
      if (parts.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'path is required');
      const limit = typeof q.maxBytes === 'number' && Number.isInteger(q.maxBytes) && q.maxBytes > 0 ? Math.min(q.maxBytes, FILES_READ_MAX) : FILES_READ_MAX;
      const abs = join(w, parts);
      const name = parts[parts.length - 1]!;
      const chunks: Buffer[] = [];
      let size = 0;
      for (let offset = 0; ; ) {
        const r = await this.callExec<Record<string, unknown>>(w.exec, 'exec.agent.fs.read', { path: abs, roots: [w.project], offset, length: FILES_READ_CHUNK });
        if (r['ok'] !== true) throw new RpcError(RpcErrorCode.invalidParams, String(r['message'] ?? r['error'] ?? 'cannot read'));
        size = Number(r['size'] ?? 0);
        if (size > limit) throw new RpcError(RpcErrorCode.invalidParams, `${name} 有 ${(size / 1_048_576).toFixed(1)} MB，超过查看上限 ${(limit / 1_048_576).toFixed(1)} MB`);
        const buf = Buffer.from(String(r['data'] ?? ''), 'base64');
        chunks.push(buf);
        offset += buf.length;
        if (r['eof'] === true || buf.length === 0 || offset >= size) break;
      }
      return { path: parts.join('/'), name, size, mime: mimeOf(name), data: Buffer.concat(chunks).toString('base64') };
    });
    // /ao task set：改任务的标题、项目文件夹、所在机器。只限本人级调用方（pi、本机图形客户端、主设备）；
    // 文件夹必须在那台机器上真实存在（离线时拒绝，避免记下一个错的位置）
    h.set('tasks.update', async (p, { peer }) => {
      const { state } = this.#session(peer);
      if (!isOwnerLevel(peer)) throw new RpcError(RpcErrorCode.denied, '只能在 pi 或电脑上修改任务');
      const q = (p ?? {}) as { task?: string; title?: string; project?: string; exec?: string };
      const raw = q.task ?? state.task;
      if (raw === undefined) throw new RpcError(RpcErrorCode.invalidParams, 'no task given and this session is not bound to one (/ao task use <id>)');
      const tid = resolveId(raw, this.store.tasks().map((t) => t.id)) ?? this.store.tasks('active').find((t) => t.title === raw)?.id ?? raw;
      const task = this.store.task(tid);
      if (task === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown task ${raw}`);
      const patch: { title?: string; project?: string; exec?: string } = {};
      if (q.title !== undefined) {
        if (q.title.trim().length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'title must not be empty');
        patch.title = q.title.trim();
      }
      if (q.exec !== undefined) {
        const exec = this.resolveExec(q.exec);
        if (!this.links.has(exec)) throw new RpcError(RpcErrorCode.invalidParams, `unknown exec "${q.exec}"; configured execs: ${[...this.links.keys()].join(', ') || '(none)'}`);
        patch.exec = exec;
      }
      if (q.project !== undefined) {
        const folder = q.project.trim();
        if (!isAbsAny(folder)) throw new RpcError(RpcErrorCode.invalidParams, `project must be an absolute folder path (got ${folder})`);
        const exec = patch.exec ?? task.exec ?? this.workspaceExec();
        let st: Record<string, unknown>;
        try {
          st = await this.callExec<Record<string, unknown>>(exec, 'exec.agent.fs.stat', { path: folder, roots: [folder] });
        } catch (error) {
          throw new RpcError(RpcErrorCode.conflict, `无法在 ${exec} 上核对 ${folder}：${error instanceof Error ? error.message : String(error)}`);
        }
        if (st['ok'] !== true) throw new RpcError(RpcErrorCode.invalidParams, `${exec} 上没有文件夹 ${folder}`);
        if (st['kind'] !== 'directory') throw new RpcError(RpcErrorCode.invalidParams, `${folder} 在 ${exec} 上不是文件夹`);
        patch.project = String(st['path'] ?? folder);
        patch.exec ??= exec;
      }
      if (Object.keys(patch).length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'nothing to change: give title, project or exec');
      this.store.updateTask(tid, patch);
      this.feed.changed('task', tid);
      return this.#taskView(this.store.task(tid)!);
    });
    // 给当前（或指定）任务补建专属群：只给 pi 用（不在网关上，见 PI_ONLY_METHODS）
    h.set('tasks.chat', async (p, { peer }) => {
      const { state } = this.#session(peer);
      const raw = (p as { task?: string } | undefined)?.task ?? state.task;
      if (raw === undefined) throw new RpcError(RpcErrorCode.invalidParams, '本会话没有绑定任务：先 /ao task use <任务>，或写出任务 ID');
      return this.#taskChat(raw);
    });
    h.set('tasks.close', (p, { peer }) => {
      const { state } = this.#session(peer);
      const raw = (p as { task?: string } | undefined)?.task ?? state.task;
      if (raw === undefined) throw new RpcError(RpcErrorCode.invalidParams, 'no task given and none bound');
      this.closeTask(resolveId(raw, this.store.tasks().map((t) => t.id)) ?? raw);
      return { ok: true };
    });

    // 作业
    h.set('run.submit', async (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const params = p as Record<string, unknown> & { exec?: string };
      const exec = params.exec ?? this.config.defaultExec;
      const owner = this.ownerFor(id);
      let request: Record<string, unknown> = this.#withCwd({ ...params, owner, user: state.user }, exec, state.cwd);
      delete request['exec'];
      for (const pack of this.#packs) if (pack.prepare !== undefined) request = pack.prepare('run.submit', request, this.#ctx());
      const hints: string[] = [];
      if (!isTaskId(owner) && params['category'] === 'formal') hints.push('this session is not bound to a task; create one with /ao task new <title> so results and events stay attached to the work line');
      if (state.observer) hints.push('this session only observes its task; the job belongs to the session');
      const decision = this.#admit('run.submit', { ...request, exec }, id);
      if (decision.decision === 'deny') throw new RpcError(RpcErrorCode.denied, decision.reason);
      if (decision.decision === 'ask') {
        const r = this.#request({ ...decision.approval, owner, user: state.user, requestedBy: `session:${id}`, action: { type: 'submit', exec, request } });
        if (r.grant !== undefined && r.done !== undefined) {
          // 依据常设授权自动批准：等提交完成，直接返回作业
          const result = (await r.done) as { id?: string; error?: string };
          if (typeof result?.id !== 'string') throw new RpcError(RpcErrorCode.internal, `submission approved by grant ${r.grant.id} failed: ${result?.error ?? 'unknown error'}`);
          this.store.indexJob(result.id, exec);
          return { job: result, exec, hints: [...hints, `approved by grant ${r.grant.id} (${r.approval.id})`] };
        }
        return { pendingApproval: r.approval.id, hints };
      }
      if (this.execOffline(exec)) {
        // 电脑离线（T3）：作业排队，电脑上线后提交
        const deferred = this.#enqueue({ exec: this.resolveExec(exec), kind: 'submit', payload: request, owner, user: state.user, title: `作业「${String(request['name'] ?? '')}」` });
        return { deferred, exec, hints: [...hints, deferred.message] };
      }
      const job = await this.callExec<{ id: string }>(exec, 'exec.submit', request);
      this.store.indexJob(job.id, exec);
      return { job, exec, hints };
    });
    h.set('run.attach', async (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const params = p as Record<string, unknown> & { exec?: string };
      const exec = params.exec ?? this.config.defaultExec;
      const job = await this.callExec<{ id: string }>(exec, 'exec.attach', { ...params, owner: this.ownerFor(id), user: state.user });
      this.store.indexJob(job.id, exec);
      return { job, exec };
    });
    h.set('jobs.list', async (p, { peer }) => {
      const params = (p ?? {}) as { exec?: string; active?: boolean; limit?: number; scope?: Scope };
      const allowed = this.#allowedOwners(peer, params.scope ?? 'all');
      const execs = params.exec === undefined ? [...this.links.keys()] : [this.resolveExec(params.exec)];
      const out: { exec: string; jobs: unknown[]; error?: string }[] = [];
      for (const exec of execs) {
        try {
          const jobs = await this.callExec<{ owner: string }[]>(exec, 'exec.jobs', { active: params.active, limit: allowed === undefined ? params.limit : 1_000 });
          const filtered = allowed === undefined ? jobs : jobs.filter((j) => allowed.has(j.owner)).slice(0, params.limit ?? 200);
          out.push({ exec, jobs: filtered.map((j) => ({ ...j, ownerLabel: this.label(j.owner) })) });
        } catch (error) {
          out.push({ exec, jobs: [], error: error instanceof Error ? error.message : String(error) });
        }
      }
      return out;
    });
    const locate = (rawId: string): Promise<{ exec: string; id: string }> => this.locateJob(rawId);
    h.set('jobs.get', async (p) => {
      const { exec, id } = await locate((p as { id: string }).id);
      return { exec, ...(await this.callExec<Record<string, unknown>>(exec, 'exec.job', { id })) };
    });
    h.set('logs.read', async (p) => {
      const params = p as { id: string; source?: string; offset?: number; maxBytes?: number };
      const { exec, id } = await locate(params.id);
      return this.callExec(exec, 'exec.logs', { ...params, id });
    });
    // 图形客户端：事件订阅与日志跟随（gateway.md §4.3–§4.4）。观察者，不需要 session.hello。
    this.#logFollower ??= new LogFollower(async (q) => {
      const { exec, id } = await locate(q.id);
      return this.callExec(exec, 'exec.logs', { ...q, id });
    });
    const follower = this.#logFollower;
    h.set('events.subscribe', (p, { peer }) => {
      const q = (p ?? {}) as { scope?: unknown; sinceSeq?: unknown };
      if (q.sinceSeq !== undefined && (typeof q.sinceSeq !== 'number' || !Number.isInteger(q.sinceSeq) || q.sinceSeq < 0)) {
        throw new RpcError(RpcErrorCode.invalidParams, 'sinceSeq must be a non-negative integer');
      }
      return this.feed.subscribe(peer, parseScope(q.scope), q.sinceSeq as number | undefined);
    });
    h.set('events.unsubscribe', (p, { peer }) => this.feed.unsubscribe(peer, String((p as { subscription?: unknown } | undefined)?.subscription ?? '')));
    h.set('logs.follow', (p, { peer }) => {
      const q = (p ?? {}) as { job?: unknown; source?: unknown; fromOffset?: unknown };
      if (typeof q.job !== 'string' || q.job.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'job is required');
      return follower.follow(peer, {
        job: q.job,
        ...(typeof q.source === 'string' ? { source: q.source } : {}),
        ...(typeof q.fromOffset === 'number' ? { fromOffset: q.fromOffset } : {}),
      });
    });
    h.set('logs.unfollow', (p, { peer }) => follower.unfollow(peer, String((p as { stream?: unknown } | undefined)?.stream ?? '')));
    h.set('job.stop', async (p, { peer }) => {
      const { id: session, state } = this.#session(peer);
      const { exec, id } = await locate((p as { id: string }).id);
      const detail = await this.callExec<{ job: { spec: { launcher?: string }; kind: string; name: string; brief?: string; owner?: string } }>(exec, 'exec.job', { id });
      const local = detail.job.kind === 'watch' || detail.job.spec.launcher === 'local';
      if (local) return this.callExec(exec, 'exec.stop', { id, approved: false });
      const owner = this.ownerFor(session);
      // 停自己（这个任务或会话）提交的作业：直接停，不用审批；别人的作业（或查不到是谁的）才请主人批准
      if (detail.job.owner === owner) {
        this.#log(`[job] ${id} stopped by its own ${isTaskId(owner) ? 'task' : 'session'} without approval`);
        return this.callExec(exec, 'exec.stop', { id, approved: true });
      }
      const whose = detail.job.owner === undefined ? '不知道是谁提交的' : isTaskId(detail.job.owner) || this.store.task(detail.job.owner) !== undefined ? `属于任务「${this.label(detail.job.owner)}」` : '是别的会话提交的';
      const req: ApprovalRequest = {
        kind: 'ops',
        risk: 'irreversible',
        title: `停止别人的作业 ${detail.job.name}`,
        action: { type: 'stop', exec, jobId: id },
        evidence: [`launcher ${detail.job.spec.launcher ?? ''}`, `job owner ${detail.job.owner ?? '?'}`],
        requestedBy: `session:${session}`,
        owner,
        user: state.user,
        what: `停止 ${exec} 上正在跑的作业「${detail.job.name}」`,
        why: `这个作业不是这个任务提交的（${whose}），停掉会影响那边的工作`,
        cost: '作业已经算的部分如果没有保存会丢掉',
        ifDenied: '作业继续跑，不受影响',
      };
      if (detail.job.brief !== undefined) req.duty = detail.job.brief;
      return { pendingApproval: this.requestApproval(req).id };
    });
    h.set('job.forget', async (p) => {
      const { exec, id } = await locate((p as { id: string }).id);
      return this.callExec(exec, 'exec.forget', { id });
    });

    // 审批
    h.set('approvals.list', (p, { peer }) => {
      const { status, scope } = (p ?? {}) as { status?: Approval['status']; scope?: Scope };
      const allowed = this.#allowedOwners(peer, scope ?? 'all');
      return this.store
        .approvals(status)
        .filter((a) => allowed === undefined || allowed.has(a.owner))
        .map((a) => ({ ...a, ownerLabel: this.label(a.owner) }));
    });
    // pi 主动请主人批准（ao_request_approval）：只给 pi 用（不在网关上，见 PI_ONLY_METHODS）
    h.set('session.requestApproval', (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const q = (p ?? {}) as { title?: unknown; what?: unknown; why?: unknown; ifDenied?: unknown; cost?: unknown; research?: unknown; submit?: unknown };
      const problem = approvalTextProblem(q);
      if (problem !== undefined) throw new RpcError(RpcErrorCode.invalidParams, problem);
      const owner = this.ownerFor(id);
      let action: Record<string, unknown> = { type: DECISION_ACTION };
      let duty: string | undefined;
      if (q.submit !== undefined) {
        if (typeof q.submit !== 'object' || q.submit === null) throw new RpcError(RpcErrorCode.invalidParams, 'submit must be a job request like ao_run (name, spec, exec?, category?, brief?)');
        const params = q.submit as Record<string, unknown> & { exec?: string };
        const spec = params['spec'] as { command?: unknown; cwd?: unknown } | undefined;
        if (typeof params['name'] !== 'string' || spec === undefined || spec.command === undefined || (spec.cwd !== undefined && typeof spec.cwd !== 'string')) throw new RpcError(RpcErrorCode.invalidParams, 'submit needs name and spec { command, cwd?, launcher }');
        const exec = params.exec ?? this.config.defaultExec;
        let request: Record<string, unknown> = this.#withCwd({ ...params, owner, user: state.user }, exec, state.cwd);
        delete request['exec'];
        for (const pack of this.#packs) if (pack.prepare !== undefined) request = pack.prepare('run.submit', request, this.#ctx());
        action = { type: 'submit', exec, request };
        if (typeof params['brief'] === 'string') duty = params['brief'];
      }
      const t = (v: unknown): string => String(v).trim();
      const req: ApprovalRequest = {
        kind: q.research === true ? 'research' : 'ops',
        risk: action['type'] === 'submit' ? 'spend' : 'reversible',
        title: t(q.title),
        action,
        evidence: action['type'] === 'submit' ? [commandText((action['request'] as { spec?: { command?: unknown } }).spec?.command)] : [],
        requestedBy: `session:${id}`,
        owner,
        user: state.user,
        what: t(q.what),
        why: t(q.why),
        ifDenied: t(q.ifDenied),
        askOwner: true,
      };
      if (typeof q.cost === 'string' && q.cost.trim().length > 0) req.cost = q.cost.trim();
      if (duty !== undefined) req.duty = duty;
      const approval = this.requestApproval(req);
      return { pendingApproval: approval.id };
    });
    h.set('approvals.answer', async (p, { peer }) => {
      this.#session(peer);
      const { id, decision } = p as { id: string; decision: 'approved' | 'denied' | `approved:${string}` };
      const resolved = resolveId(id, this.store.approvals().map((a) => a.id)) ?? id;
      return this.answerApproval(resolved, decision, 'pi');
    });

    // 委托
    h.set('duties.create', (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const { pack, title, fields } = p as { pack?: string; title: string; fields?: Record<string, unknown> };
      const packName = pack ?? 'research';
      const errors = [...kernelDutyErrors(fields ?? {}), ...(this.#packs.find((x) => x.name === packName)?.validateDuty?.({ fields: fields ?? {} }) ?? [])];
      if (errors.length > 0) throw new RpcError(RpcErrorCode.invalidParams, errors.join('; '));
      const owner = this.ownerFor(id);
      return this.store.createDuty({ pack: packName, title, owner, user: state.user, fields: fields ?? {}, task: isTaskId(owner) ? owner : undefined });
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
      if (fields !== undefined) {
        const errors = kernelDutyErrors(fields);
        if (errors.length > 0) throw new RpcError(RpcErrorCode.invalidParams, errors.join('; '));
        patch.fields = fields;
      }
      if (status !== undefined) patch.status = status;
      if (note !== undefined) patch.note = { by: `session:${session}`, text: note };
      return this.store.updateDuty(id, patch);
    });
    // 后台 agent（§12.6）
    h.set('agent.status', async () => {
      await this.agent?.refresh?.();
      return this.agent === undefined ? { enabled: false, duty: this.agentDuty.info() } : { enabled: true, ...this.agent.status() };
    });
    h.set('agent.ask', async (p, { peer }) => {
      const { id } = this.#session(peer);
      if (this.agent === undefined) throw new RpcError(RpcErrorCode.invalidRequest, 'background agent is not enabled (hub.agent.enabled)');
      const owner = this.ownerFor(id);
      const question = String((p as { question: string }).question);
      if (isTaskId(owner)) this.say(owner, 'user', question);
      const answer = await this.agent.ask(owner, question);
      if (isTaskId(owner)) this.say(owner, 'agent', answer);
      return { answer };
    });
    // 任务对话（W2）
    h.set('agent.history', (p, { peer }) => {
      const q = (p ?? {}) as { task?: unknown; before?: unknown; limit?: unknown };
      const task = this.#taskParam(q.task, peer);
      return this.conversation.history(task, typeof q.before === 'number' ? q.before : undefined, typeof q.limit === 'number' ? q.limit : 50);
    });
    // 产出（V3）：列表不带内容，取某个版本时才带；手机只读
    h.set('artifacts.list', (p, { peer }) => this.artifacts.list(this.#taskParam((p as { task?: unknown } | undefined)?.task, peer)));
    h.set('artifacts.get', (p) => {
      const q = (p ?? {}) as { id?: unknown; version?: unknown };
      if (typeof q.id !== 'string' || q.id.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      if (q.version !== undefined && (typeof q.version !== 'number' || !Number.isInteger(q.version) || q.version < 1)) throw new RpcError(RpcErrorCode.invalidParams, 'version must be a positive integer');
      const id = this.artifacts.resolve(q.id) ?? q.id;
      const a = this.artifacts.get(id, q.version as number | undefined);
      if (a === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown artifact ${q.id}${q.version === undefined ? '' : ` v${String(q.version)}`}`);
      return a;
    });
    // 交付（C6）：客户端的“交付”按钮，跑同样的关卡；override 为本人“仍然交付”。只限本人级调用方
    h.set('artifacts.deliver', async (p, { peer }) => {
      ownerOnly(peer, 'delivering an artifact');
      const q = (p ?? {}) as { id?: unknown; override?: unknown; tags?: unknown };
      if (typeof q.id !== 'string' || q.id.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      const id = this.artifacts.resolve(q.id) ?? q.id;
      const row = this.artifacts.latest(id);
      if (row === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown artifact ${q.id}`);
      if (q.override !== undefined && typeof q.override !== 'boolean') throw new RpcError(RpcErrorCode.invalidParams, 'override must be a boolean');
      const tags = Array.isArray(q.tags) ? q.tags.filter((x): x is string => typeof x === 'string') : [];
      return this.gates.deliver(row.task, id, { by: callerLabel(peer), ...(q.override === true ? { override: true } : {}), ...(tags.length > 0 ? { tags } : {}) });
    });

    // 规则记忆（C7）：列出、接受 / 拒绝提议、停用任何设备都可以；新建、改文字、重新启用、删除只限本人级调用方
    const ruleId = (raw: unknown): Rule => {
      if (typeof raw !== 'string' || raw.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      const r = this.rules.get(this.rules.resolve(raw) ?? raw);
      if (r === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown rule ${raw}`);
      return r;
    };
    h.set('rules.list', (p, { peer }) => {
      const q = (p ?? {}) as { task?: unknown };
      if (q.task === undefined) return this.rules.list();
      const task = this.#taskParam(q.task, peer);
      return this.rules.list({ task, enabledPlugins: this.plugins.enabledFor(task).map((x) => x.id) });
    });
    h.set('rules.answer', async (p, { peer }) => {
      const q = (p ?? {}) as { id?: unknown; accept?: unknown; text?: unknown };
      const r = ruleId(q.id);
      if (typeof q.accept !== 'boolean') throw new RpcError(RpcErrorCode.invalidParams, 'accept must be a boolean');
      if (r.status !== 'proposed') throw new RpcError(RpcErrorCode.conflict, `rule ${r.id} is ${r.status}, not waiting for an answer`);
      if (q.accept && q.text !== undefined) this.#trigger(() => this.rules.update(r.id, { text: ruleText(q.text) }));
      const pending = r.approval === undefined ? undefined : this.store.approval(r.approval);
      if (pending !== undefined && pending.status === 'pending') {
        // 与审批卡同步：用同一条路径回答（接受时执行 rule.accept，拒绝时由信号标记 rejected）
        await this.answerApproval(pending.id, q.accept ? 'approved' : 'denied', viaOf(peer), { owner: isOwnerLevel(peer) });
      } else if (q.accept) {
        this.#ruleChanged(this.rules.update(r.id, { status: 'active', approval: null }), `工作规则已生效：${this.rules.get(r.id)!.text}`);
      } else {
        this.#ruleChanged(this.rules.update(r.id, { status: 'rejected', approval: null }), `没有采用规则：${r.text}`);
      }
      return this.rules.get(r.id)!;
    });
    h.set('rules.update', (p, { peer }) => {
      const q = (p ?? {}) as { id?: unknown; text?: unknown; status?: unknown; scope?: unknown };
      const r = ruleId(q.id);
      if (q.status !== undefined && q.status !== 'active' && q.status !== 'disabled') throw new RpcError(RpcErrorCode.invalidParams, 'status must be active or disabled (answer a proposal with rules.answer)');
      if (q.status !== undefined && r.status !== 'active' && r.status !== 'disabled') throw new RpcError(RpcErrorCode.conflict, `rule ${r.id} is ${r.status}; answer it with rules.answer`);
      const loosens = q.text !== undefined || q.scope !== undefined || (q.status === 'active' && r.status !== 'active');
      if (loosens) ownerOnly(peer, 'editing or re-enabling a rule');
      const patch: { text?: string; status?: RuleStatus; scope?: string | null } = {};
      if (q.text !== undefined) patch.text = this.#trigger(() => ruleText(q.text));
      if (q.status !== undefined) patch.status = q.status as RuleStatus;
      if (q.scope !== undefined) patch.scope = typeof q.scope === 'string' && q.scope.trim() !== '' ? q.scope.trim().slice(0, 200) : null;
      const u = this.rules.update(r.id, patch);
      const what = q.status === 'disabled' && r.status !== 'disabled' ? `停用了工作规则${viaOf(peer) === 'phone' ? '（手机）' : ''}：${u.text}` : q.status === 'active' && r.status !== 'active' ? `重新启用了工作规则：${u.text}` : `修改了工作规则：${u.text}`;
      this.#ruleChanged(u, what);
      return u;
    });
    h.set('rules.create', (p, { peer }) => {
      ownerOnly(peer, 'creating a rule');
      const q = (p ?? {}) as { task?: unknown; text?: unknown; scope?: unknown; plugin?: unknown };
      const task = q.task === undefined || q.task === null ? null : this.#taskParam(q.task, peer);
      if (q.plugin !== undefined && (typeof q.plugin !== 'string' || !this.plugins.has(q.plugin))) throw new RpcError(RpcErrorCode.invalidParams, `unknown plugin ${String(q.plugin)}`);
      const r = this.#trigger(() =>
        this.rules.create({
          task,
          ...(typeof q.plugin === 'string' ? { plugin: q.plugin } : {}),
          text: ruleText(q.text),
          ...(typeof q.scope === 'string' && q.scope.trim() !== '' ? { scope: q.scope.trim() } : {}),
          source: { kind: 'manual' },
          status: 'active',
          createdBy: callerLabel(peer),
        }),
      );
      this.#ruleChanged(r, `新的工作规则：${r.text}`);
      return r;
    });
    h.set('rules.remove', (p, { peer }) => {
      ownerOnly(peer, 'removing a rule');
      const r = ruleId((p as { id?: unknown } | undefined)?.id);
      this.rules.remove(r.id);
      this.feed.changed('rule', r.id);
      return { ok: true, id: r.id };
    });

    // 监测与触发（C8）：列出、暂停、恢复任何设备都可以；新建与删除只限本人级调用方（插件声明的只能暂停）
    const triggerId = (raw: unknown): string => {
      if (typeof raw !== 'string' || raw.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      const id = this.triggers.resolve(raw);
      if (id === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown trigger ${raw}`);
      return id;
    };
    h.set('triggers.list', (p, { peer }) => {
      const q = (p ?? {}) as { task?: unknown };
      return this.triggers.list(q.task === undefined ? undefined : this.#taskParam(q.task, peer));
    });
    h.set('triggers.create', (p, { peer }) => {
      ownerOnly(peer, 'creating a trigger');
      const q = (p ?? {}) as { task?: unknown; title?: unknown; watch?: unknown; say?: unknown };
      const task = this.#taskParam(q.task, peer);
      return this.#trigger(() => this.triggers.create(task, { title: q.title, watch: q.watch, say: q.say }, callerLabel(peer)));
    });
    h.set('triggers.remove', (p, { peer }) => {
      ownerOnly(peer, 'removing a trigger');
      const id = triggerId((p as { id?: unknown } | undefined)?.id);
      return this.#trigger(() => this.triggers.remove(id));
    });
    h.set('triggers.pause', (p) => this.triggers.setStatus(triggerId((p as { id?: unknown } | undefined)?.id), 'paused'));
    h.set('triggers.resume', (p) => this.triggers.setStatus(triggerId((p as { id?: unknown } | undefined)?.id), 'active'));
    h.set('agent.post', async (p, { peer }) => {
      const q = (p ?? {}) as { task?: unknown; text?: unknown; attachments?: unknown };
      const task = this.#taskParam(q.task, peer);
      if (q.text !== undefined && typeof q.text !== 'string') throw new RpcError(RpcErrorCode.invalidParams, 'text must be a string');
      const text = (q.text ?? '').trim().slice(0, 8_000);
      const attachments = await this.#attachments(task, q.attachments);
      if (text.length === 0 && attachments.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'text is required (or attach files)');
      const via = viaOf(peer);
      const message = this.say(task, 'user', text, undefined, attachments);
      // 没有工作区 agent 的路径（agent.ask、收件箱）只认文字：附件写成一行
      const plain = attachments.length === 0 ? text : `${text}${text.length > 0 ? '\n\n' : ''}附件（在工作区文件夹里）：${attachments.map((a) => a.path).join('、')}`;
      const agent = this.agent;
      if (agent !== undefined && agent.workspace === true) {
        // 工作区 agent（W3）：消息作为事件交给 agent 队列，宿主认领后在这个工作区的对话里处理；
        // 回答与卡片经 agent.message 推送。用户可以发完就走，宿主暂时离线时上线后再处理。
        const t = this.store.task(task)!;
        this.agentWake.userSpoke(task);
        this.emit({ type: EventTypes.agentPost, severity: 'info', dedupeKey: `agent-post:msg:${message.id}`, subject: {}, payload: { message: message.id, text, via, ...(attachments.length === 0 ? {} : { attachments }) }, owner: task, user: t.user });
        if (!this.agentDuty.online) {
          const note = this.say(task, 'system', '后台 agent 暂时不在线：消息已保存，它上线后会接着处理。');
          return { message, agent: true, note };
        }
        return { message, agent: true };
      }
      if (agent !== undefined) {
        // 回答经 agent.message 推送；这里不等
        void agent.ask(task, plain).then(
          (answer) => this.say(task, 'agent', answer),
          (error: unknown) => this.say(task, 'system', `后台 agent 无法回答：${error instanceof Error ? error.message : String(error)}`),
        );
        return { message, agent: true };
      }
      // 没有后台 agent：留言进任务收件箱，在 pi 里打开任务时看到
      const t = this.store.task(task)!;
      this.emit({ type: EventTypes.userMessage, severity: 'info', dedupeKey: `msg:${message.id}`, subject: {}, payload: { text: plain, via }, owner: task, user: t.user });
      const note = this.say(task, 'system', '后台 agent 没有启用：留言已保存，在 pi 里打开这个任务时会看到。');
      return { message, agent: false, note };
    });

    // 值守与离开摘要（W2）
    h.set('tasks.watch', async (p, { peer }) => this.watch(this.#taskParam((p as { task?: unknown } | undefined)?.task, peer)));
    h.set('tasks.away', (p, { peer }) => {
      const q = (p ?? {}) as { task?: unknown; since?: unknown };
      if (q.since !== undefined && (typeof q.since !== 'number' || !Number.isFinite(q.since))) throw new RpcError(RpcErrorCode.invalidParams, 'since must be epoch milliseconds');
      return this.away(this.#taskParam(q.task, peer), q.since as number | undefined);
    });

    // 常设授权（W2、T1）：放宽（新建、加次数、延期）只限本人级调用方（pi、本机图形客户端、主设备）；任何设备都能收紧与撤销
    const callerOf = (peer: RpcPeer): { device: boolean; by: string; phone: boolean } => ({ device: !isOwnerLevel(peer), by: callerLabel(peer), phone: viaOf(peer) === 'phone' });
    const grantId = (raw: unknown): string => {
      if (typeof raw !== 'string' || raw.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'id is required');
      const id = resolveId(raw, this.grants.list().map((g) => g.id)) ?? raw;
      if (this.grants.get(id) === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown grant ${raw}`);
      return id;
    };
    h.set('grants.actions', () => this.grantActions());
    h.set('grants.list', (p, { peer }) => {
      const q = (p ?? {}) as { task?: unknown };
      const now = Date.now();
      return this.grants.list(q.task === undefined ? {} : { task: this.#taskParam(q.task, peer) }).map((g) => this.grantView(g, now));
    });
    h.set('grants.create', (p, { peer }) => {
      const who = callerOf(peer);
      if (who.device) throw new RpcError(RpcErrorCode.denied, 'creating a grant loosens permissions and is owner-only (pi, the desktop client or an owner device); a phone can only tighten or revoke');
      const q = (p ?? {}) as { task?: unknown; action?: unknown; scope?: unknown; condition?: unknown; maxUses?: unknown; expiresAt?: unknown; expiresIn?: unknown; note?: unknown };
      let owner: string;
      if (q.task !== undefined) owner = this.#taskParam(q.task, peer);
      else {
        const sid = peer.state.get('session') as string | undefined;
        if (sid === undefined) throw new RpcError(RpcErrorCode.invalidParams, 'task is required');
        owner = this.ownerFor(sid);
      }
      if (typeof q.action !== 'string' || !this.grantActions().some((a) => a.id === q.action)) {
        throw new RpcError(RpcErrorCode.invalidParams, `action must be one of ${this.grantActions().map((a) => a.id).join(', ')}`);
      }
      let scope;
      try {
        scope = q.scope === undefined ? (isTaskId(owner) ? { task: owner } : undefined) : parseGrantScope(q.scope);
      } catch (error) {
        throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
      }
      if (scope === undefined) throw new RpcError(RpcErrorCode.invalidParams, 'scope is required when the grant does not belong to a task');
      if (q.condition !== undefined && (typeof q.condition !== 'object' || q.condition === null || Array.isArray(q.condition))) throw new RpcError(RpcErrorCode.invalidParams, 'condition must be an object of fact → value');
      if (q.maxUses !== undefined && (typeof q.maxUses !== 'number' || !Number.isInteger(q.maxUses) || q.maxUses < 1)) throw new RpcError(RpcErrorCode.invalidParams, 'maxUses must be a positive integer');
      const now = Date.now();
      let expiresAt: number | undefined;
      if (q.expiresIn !== undefined) {
        try {
          expiresAt = now + parseDelay(String(q.expiresIn));
        } catch (error) {
          throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
        }
      } else if (q.expiresAt !== undefined) {
        if (typeof q.expiresAt !== 'number' || q.expiresAt <= now) throw new RpcError(RpcErrorCode.invalidParams, 'expiresAt must be a future epoch-milliseconds time');
        expiresAt = q.expiresAt;
      }
      const g = this.grants.create({
        owner,
        action: q.action,
        scope,
        createdBy: who.by,
        ...(q.condition === undefined ? {} : { condition: q.condition as Record<string, unknown> }),
        ...(q.maxUses === undefined ? {} : { maxUses: q.maxUses as number }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(typeof q.note === 'string' && q.note.length > 0 ? { note: q.note.slice(0, 500) } : {}),
      }, now);
      this.feed.changed('grant', g.id);
      if (isTaskId(owner)) this.say(owner, 'system', `新的授权 ${g.id}：${grantSummary(g, this.#grantLabel(g.action))}`, { type: 'grant-created', grant: g.id, action: g.action });
      return this.grantView(g, now);
    });
    h.set('grants.update', (p, { peer }) => {
      const who = callerOf(peer);
      const q = (p ?? {}) as { id?: unknown; maxUses?: unknown; expiresAt?: unknown };
      const id = grantId(q.id);
      const g = this.grants.get(id)!;
      if (g.revokedAt !== undefined) throw new RpcError(RpcErrorCode.conflict, `grant ${id} is revoked`);
      if (q.maxUses !== undefined && (typeof q.maxUses !== 'number' || !Number.isInteger(q.maxUses) || q.maxUses < 0)) throw new RpcError(RpcErrorCode.invalidParams, 'maxUses must be a non-negative integer');
      if (q.expiresAt !== undefined && (typeof q.expiresAt !== 'number' || !Number.isFinite(q.expiresAt))) throw new RpcError(RpcErrorCode.invalidParams, 'expiresAt must be epoch milliseconds');
      const maxUses = q.maxUses as number | undefined;
      const expiresAt = q.expiresAt as number | undefined;
      const widens = (maxUses !== undefined && g.maxUses !== undefined && maxUses > g.maxUses) || (expiresAt !== undefined && (g.expiresAt === undefined || expiresAt > g.expiresAt));
      if (widens && who.device) throw new RpcError(RpcErrorCode.denied, 'widening a grant (more uses, later expiry) is owner-only; a phone can only tighten or revoke');
      const patch: { maxUses?: number; expiresAt?: number } = {};
      if (maxUses !== undefined) patch.maxUses = maxUses;
      if (expiresAt !== undefined) patch.expiresAt = expiresAt;
      const updated = this.grants.update(id, patch);
      this.feed.changed('grant', id);
      return this.grantView(updated);
    });
    h.set('grants.revoke', (p, { peer }) => {
      const id = grantId((p as { id?: unknown } | undefined)?.id);
      const before = this.grants.get(id)!;
      const g = this.grants.revoke(id);
      this.feed.changed('grant', id);
      if (before.revokedAt === undefined && isTaskId(g.owner)) {
        const who = callerOf(peer);
        this.say(g.owner, 'system', `授权 ${g.id}（${this.#grantLabel(g.action)}）已撤销${who.phone ? '（手机）' : ''}`, { type: 'grant-revoked', grant: g.id });
      }
      return this.grantView(g);
    });

    // 定时器（§15）
    h.set('timers.create', async (p, { peer }) => {
      const { id, state } = this.#session(peer);
      const q = p as { in?: string; at?: number; cron?: string; tz?: string; text: string; command?: TimerCommand };
      if (typeof q.text !== 'string' || q.text.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'timer text is required');
      if (q.command !== undefined) {
        if (q.command.cwd === undefined) q.command = { ...q.command, cwd: this.defaultCwd(q.command.exec ?? this.config.defaultExec, state.cwd) };
        const c = q.command;
        if ((typeof c.command !== 'string' && !Array.isArray(c.command)) || c.command.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'command must be a non-empty string or argv array');
        if (typeof c.cwd !== 'string' || c.cwd.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'command timers need an absolute cwd');
        if (c.category !== undefined && !['prep', 'check', 'analysis'].includes(c.category)) throw new RpcError(RpcErrorCode.invalidParams, 'scheduled commands can only be prep, check or analysis');
        if (c.exec !== undefined && !this.links.has(this.resolveExec(c.exec))) await this.callExec(c.exec, 'exec.info'); // 产生带可用列表的报错
      }
      const kind = q.command !== undefined ? 'command' : q.cron === undefined ? 'followup' : 'schedule';
      const req: Parameters<Timers['create']>[0] = { owner: this.ownerFor(id), user: state.user, kind, text: q.text };
      if (q.command !== undefined) req.command = q.command;
      if (q.in !== undefined) req.in = q.in;
      if (q.at !== undefined) req.at = q.at;
      if (q.cron !== undefined) req.cron = q.cron;
      if (q.tz !== undefined) req.tz = q.tz;
      try {
        return this.timers.create(req);
      } catch (error) {
        throw new RpcError(RpcErrorCode.invalidParams, error instanceof Error ? error.message : String(error));
      }
    });
    h.set('timers.list', (p, { peer }) => {
      const { scope } = (p ?? {}) as { scope?: Scope };
      const allowed = this.#allowedOwners(peer, scope ?? 'all');
      return this.timers.list().filter((t) => allowed === undefined || allowed.has(t.owner) || t.owner === 'system');
    });
    h.set('timers.cancel', (p) => {
      const raw = (p as { id: string }).id;
      const id = resolveId(raw, this.timers.list().map((t) => t.id)) ?? raw;
      this.timers.setStatus(id, 'done');
      return { ok: true };
    });

    // 领域包自己的方法
    for (const pack of this.#packs) {
      for (const [method, handler] of pack.handlers?.(this.#ctx()) ?? []) {
        if (!method.startsWith(`${pack.name}.`)) throw new Error(`pack ${pack.name} method ${method} must be prefixed with ${pack.name}.`);
        const gated = pack.extension !== undefined && !(pack.ungatedMethods ?? []).includes(method) ? pack.extension : undefined;
        h.set(method, (p, { peer }) => {
          if (gated !== undefined) this.requireExtension(gated);
          const { id, state } = this.#session(peer);
          return handler(p, { sessionId: id, owner: this.ownerFor(id), user: state.user, cwd: state.cwd });
        });
      }
    }
    return h;
  }
}

/** 审批动作声明的选项（action.choices = [{ value, label }]）；没有时为空。 */
function approvalChoices(action: Record<string, unknown>): { value: string; label: string }[] {
  const raw = action['choices'];
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is { value: string; label: string } => typeof c === 'object' && c !== null && typeof (c as { value?: unknown }).value === 'string' && typeof (c as { label?: unknown }).label === 'string');
}

const TIER_RANK: Record<NoticeTier, number> = { critical: 0, important: 1, activity: 2 };
const LEVEL_RANK: Record<NotifyLevel, number> = { critical: 0, important: 1, all: 2 };

/** 用户主动触发的消息（渠道测试、对“状态”或提问的回答）不受安静时段限制。 */
const USER_INITIATED = ['channels.test:', 'status:', 'answer:', 'answer-err:', 'agent-pause:', 'report:menu:'];

function userInitiated(dedupeKey: string): boolean {
  return USER_INITIATED.some((p) => dedupeKey.startsWith(p));
}

/** 临时静音（channel_kv 的命名空间）。 */
const MUTE_KV = 'hub-mute';
/** 只给 pi 终端用的方法（不在网关与协议 schema 里；daemon 不把它们交给网关）。 */
export const PI_ONLY_METHODS: readonly string[] = ['session.requestApproval', 'tasks.chat'];
/** 主人的决定本身（没有要执行的动作）。 */
export const DECISION_ACTION = 'decision';

function commandText(command: unknown): string {
  return Array.isArray(command) ? command.map(String).join(' ') : String(command ?? '');
}
/** 审批卡重新发到回复下面：只发建立超过 2 分钟的，同一条 10 分钟内最多一次。 */
const RESURFACE_MIN_AGE_MS = 2 * 60_000;
const RESURFACE_EVERY_MS = 10 * 60_000;
/** 群日报开关：key = 任务，value = '1'。 */
const DIGEST_KV = 'group-digest';
/** summarize：把讨论记成结论。 */
const NOTE_CMD = /^summarize$/i;
/** 群日报开关：daily on / off。 */
const DIGEST_CMD = /^daily\s+(on|off)$/i;
/** mute [2h|30m]。 */
const MUTE_CMD = /^mute(?:\s+(\d+(?:\.\d+)?)([hm]))?$/i;

/** grant 命令里的角色词（英文）；没有时 undefined。 */
function grantRole(t: string): MemberRole | undefined {
  const words = t.toLowerCase().split(/\s+/);
  for (const r of ['full', 'dev', 'qa', 'collaborator', 'viewer'] as const) if (words.includes(r)) return r;
  return undefined;
}

/** 值守页用到的作业字段（exec.jobs 的行）。 */
interface WatchJob {
  id: string;
  name: string;
  kind: string;
  state: string;
  owner: string;
  brief?: string;
  startedAt?: number;
  createdAt: number;
  spec?: { watch?: unknown[] };
}

/** 作业的“下一步”：有 ETA 时说预计何时完成，否则说进度或已运行多久。 */
function jobNext(j: WatchJob, progress: { done?: number; total?: number; eta?: number } | undefined, now: number): string {
  if (j.state === 'admitting') return '排队中，等资源';
  if (typeof progress?.eta === 'number' && Number.isFinite(progress.eta) && progress.eta >= 0) {
    return `预计 ${fmtWhen(now + progress.eta * 1_000, now)} 完成（还要${fmtDuration(progress.eta * 1_000)}）`;
  }
  if (typeof progress?.done === 'number' && typeof progress.total === 'number' && progress.total > 0) return `进度 ${progress.done}/${progress.total}`;
  return `运行中，已${fmtDuration(now - (j.startedAt ?? j.createdAt))}`;
}

/** 内核认识的交代单字段（审批超时策略，W2）。 */
function kernelDutyErrors(fields: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const ot = fields['onTimeout'];
  if (ot !== undefined && !ON_TIMEOUT.includes(ot as OnTimeout)) errors.push('onTimeout must be deny, pause or remind');
  const ms = fields['approvalTimeoutMs'];
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 60_000)) errors.push('approvalTimeoutMs must be a number of milliseconds ≥ 60000');
  return errors;
}

/** 工作区标题 → 文件夹名：去掉文件名里不能用的字符（Windows 也能用），最长 60 个字符。 */
export function folderName(title: string): string {
  let s = title
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (s.length > 60) s = s.slice(0, 60).trim();
  if (s === '' || /^_+$/.test(s)) s = '工作区';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `${s}_`;
  return s;
}

/** 群里的讨论（上一次 @ 之后）放在指令前面，交给 agent。 */
function withDiscussion(text: string, history: MessageContext['history']): string {
  if (history === undefined || history.length === 0) return text;
  const hhmm = (at: number): string => new Date(at).toTimeString().slice(0, 5);
  return `[群里之前的讨论]\n${history.map((h) => `${hhmm(h.at)} ${h.name}：${h.text}`).join('\n')}\n[讨论结束]\n\n${text}`;
}

/** 超长文字（>30 行或 >2500 字）：卡片只放开头，全文作为 .md 附件（渠道能发文件时随卡片发出）。 */
export function longText(text: string, prefix = '回答'): { body: string; attachment?: { name: string; text: string; as: 'inline' } } {
  const lines = text.split('\n');
  if (lines.length <= 30 && text.length <= 2_500) return { body: text };
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const head = lines.slice(0, 15).join('\n').slice(0, 1_500);
  return { body: `${head}\n\n……（共 ${lines.length} 行、${text.length} 字，全文见下方）`, attachment: { name: `${prefix}-${stamp}.md`, text, as: 'inline' } };
}

/** 渠道消息随文字带来的东西（见 #inboundOf）。 */
interface Inbound {
  channel?: Channel;
  messageId?: string;
  media?: InboundMedia[];
  /** 被引用的内容：我们发的通知（有 title）或别人的消息。 */
  quoted?: { title?: string; body: string; from?: string };
}

/** media.read 一次最多读多少字节（经 RPC 传 base64）。 */
const MEDIA_READ_MAX = 8 * 1024 * 1024;
/** 渠道给只有图片 / 文件、没有文字的消息构造的文字：“（发来 2 张图片）”。 */
const MEDIA_ONLY = /^（发来 [^）]*）$/;

function fmtBytes(n: number): string {
  return n < 1_048_576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1_048_576).toFixed(1)} MB`;
}

/**
 * 给后台 agent 的问题加上引用和附件说明。owner：写 hub 上的路径；dev：写工作树里的相对路径；
 * qa：只有文件名和大小（问答 agent 只读任务记录，模型看不了图片）。
 */
function withInbound(text: string, inbound: Inbound, mode: 'owner' | 'qa' | 'dev'): string {
  let out = text;
  const q = inbound.quoted;
  if (q !== undefined) {
    out =
      q.title !== undefined
        ? `[引用的通知] ${q.title}\n${q.body}\n[引用结束]\n\n${out}`
        : `[引用的消息${q.from === undefined ? '' : `（${q.from}）`}] ${q.body}\n[引用结束]\n\n${out}`;
  }
  const media = inbound.media ?? [];
  if (media.length > 0) {
    const KIND: Record<string, string> = { image: '图片', file: '文件', media: '视频' };
    const lines = media.map((m) => {
      const head = `${m.fromDiscussion === true ? '（讨论中）' : ''}${KIND[m.kind] ?? '文件'} ${m.name}（${fmtBytes(m.size)}）`;
      if (mode === 'qa') return `${head}${m.kind === 'image' ? '：你看不到图片内容' : '：你读不到这个文件'}`;
      return `${head}：${m.path}${mode === 'owner' && m.kind === 'image' ? '（这里只有路径，没有图片内容）' : ''}`;
    });
    out += `\n\n[附件]\n${lines.join('\n')}${mode === 'dev' ? '\n（路径相对于你的工作树，这些文件不会被提交）' : ''}`;
  }
  return out;
}

/** 开发成员：把收到的文件复制到工作树的 .sandbox-home/inbox（已被排除在提交之外），路径改成相对路径；复制失败的不列出。 */
export function copyIntoTree(folder: string, media: readonly InboundMedia[]): InboundMedia[] {
  const rel = join('.sandbox-home', 'inbox');
  const dir = join(folder, rel);
  const out: InboundMedia[] = [];
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return out;
  }
  for (const m of media) {
    // m.name 已由渠道做过安全处理（这里再去掉路径分隔符）；重名时加序号，不覆盖
    const base = (m.name.split(/[\\/]/).pop() ?? '').replace(/^\.+/, '') || 'file';
    for (let i = 0; i < 20; i++) {
      const name = i === 0 ? base : `${i}-${base}`;
      try {
        copyFileSync(m.path, join(dir, name), fsConstants.COPYFILE_EXCL);
        out.push({ ...m, path: join(rel, name) });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') break;
      }
    }
  }
  return out;
}

/**
 * 报告卡片的附加内容：字段、详情、曲线；正文超过卡片能显示的长度（>40 行或 >6000 字）时，全文另作附件
 * （飞书里按 longAs 发成 .md 文件或云文档），卡片正文不变。
 */
function reportExtra(r: NoticeContent, prefix: string): NoticeExtra {
  const out: NoticeExtra = {};
  if (r.fields !== undefined) out.fields = r.fields;
  if (r.details !== undefined) out.details = r.details;
  if (r.charts !== undefined && r.charts.length > 0) out.charts = r.charts;
  if (r.body.split('\n').length > 40 || r.body.length > 6_000) {
    const stamp = new Date().toISOString().slice(0, 10);
    out.attachment = { name: `${prefix}-${stamp}.md`, text: r.body };
  }
  return out;
}

/** ao_share 一次最多分享多少字节。 */
const SHARE_MAX = 20 * 1024 * 1024;
/** ao_share as=doc 一次最多带的图片数。 */
const SHARE_IMAGES_MAX = 50;

/** session.share 的 images 参数：校验形状、数量与合计大小。 */
function shareImages(raw: unknown[]): { ref: string; name: string; data: string }[] {
  if (raw.length > SHARE_IMAGES_MAX) throw new RpcError(RpcErrorCode.invalidParams, `at most ${SHARE_IMAGES_MAX} images`);
  let total = 0;
  return raw.map((x) => {
    const i = (x ?? {}) as { ref?: unknown; name?: unknown; data?: unknown };
    if (typeof i.ref !== 'string' || typeof i.name !== 'string' || typeof i.data !== 'string' || i.ref.length === 0 || i.data.length === 0) throw new RpcError(RpcErrorCode.invalidParams, 'images: each needs ref, name and data');
    total += Math.floor((i.data.length * 3) / 4);
    if (total > SHARE_MAX) throw new RpcError(RpcErrorCode.invalidParams, `images are about ${total} bytes in total; at most ${SHARE_MAX}`);
    return { ref: i.ref, name: i.name.split(/[\\/]/).pop() ?? i.name, data: i.data };
  });
}

/** 回复里“仅自己可见：”开头的那一行起，到结尾，是只给主人看的部分。 */
export function splitPrivate(text: string): { public: string; private?: string } {
  const m = /^[ \t>*_#-]*仅自己可见[ \t*_]*[：:][ \t*_]*/m.exec(text);
  if (m === null) return { public: text };
  const priv = text.slice(m.index + m[0].length).trim();
  return { public: text.slice(0, m.index).trim(), ...(priv.length === 0 ? {} : { private: priv }) };
}

/** 子 agent 状态板运行中时多久重画一次。 */
const SUBAGENT_REFRESH_MS = 30_000;

/** 成员 agent 的一次工具调用 → 进度卡上的一句话；不值得显示的（命令结束、范围记录）返回 undefined。 */
export function memberStepText(e: { kind: string; tool: string; summary: string; status: string }, folder?: string): string | undefined {
  let raw = e.summary.replace(/\s+/g, ' ').trim();
  if (e.tool === 'bash') {
    // 命令：去掉开头的 cd <工作目录> &&，工作目录的绝对路径改成相对路径
    if (folder !== undefined) raw = raw.split(`${folder}/`).join('').split(folder).join('.');
    raw = raw.replace(/^cd\s+(?:\.|"\."|'\.')?\s*(?:&&|;)\s*/, '');
  }
  const what = excerpt(raw, 60);
  if (e.kind === 'egress') return `下载依赖：${what.split(' ')[0]}`;
  if (e.kind !== 'tool') return undefined;
  switch (e.tool) {
    case 'read':
      return `查看 ${what}`;
    case 'write':
      return `写入 ${what}`;
    case 'edit':
      return `修改 ${what}`;
    case 'mkdir':
      return `新建文件夹 ${what}`;
    case 'grep':
    case 'search':
      return `搜索 ${what}`;
    case 'glob':
    case 'find':
    case 'list':
    case 'ls':
      return `浏览 ${what}`;
    case 'bash':
      return `运行命令：${what}`;
    case 'bash-exit':
      return undefined;
    default:
      return `${e.tool} ${what}`;
  }
}

/** 按完整的字截断（不切开代理对），超出时加省略号。 */
export function excerpt(text: string, max: number): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** 一条正在处理的群成员请求（进度卡、状态板用）。 */
interface MemberProgress {
  key: string;
  task: string;
  channel: Channel;
  messageId: string;
  name: string;
  request: string;
  startedAt: number;
  steps: number;
  last?: string;
  timer?: NodeJS.Timeout;
}

/** 成员 agent 状态板的卡片。 */
export function memberBoardCard(
  task: string,
  b: {
    now: number;
    subagents?: readonly SubagentItem[];
    jobs?: readonly { name: string; startedAt: number }[];
    approvals?: readonly { title: string; createdAt: number }[];
    rows: { name: string; progress?: { request: string; startedAt: number; steps: number; last?: string | undefined } | undefined; auto?: { round: number; waitingPi: boolean } | undefined; reviewing: boolean; today: number; last?: { at: number; text: string } }[];
  },
): Card {
  const dur = (ms: number): string => {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s} 秒` : s < 3_600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3_600)} 小时 ${Math.floor((s % 3_600) / 60)} 分`;
  };
  const hhmm = (at: number): string => new Date(at).toTimeString().slice(0, 5);
  const lines = b.rows.map((r) => {
    if (r.progress !== undefined) {
      const p = r.progress;
      return `🟢 **${r.name}** 处理中：「${p.request}」\n　已用 ${dur(b.now - p.startedAt)}${p.steps > 0 ? ` · 第 ${p.steps} 步` : ''} · ${p.last ?? '正在思考…'}`;
    }
    if (r.auto?.waitingPi === true) return `🔁 **${r.name}** 改动已交给 pi：合并并修正中`;
    if (r.reviewing) return `📝 **${r.name}** 等任务主人审阅`;
    const last = r.last === undefined ? '' : ` · 最近 ${hhmm(r.last.at)}「${excerpt(r.last.text, 24)}」`;
    return `⚪ **${r.name}** 空闲 · 今天 ${r.today} 次请求${last}`;
  });
  const busy = b.rows.filter((r) => r.progress !== undefined).length;
  const subs = b.subagents ?? [];
  const jobs = b.jobs ?? [];
  const approvals = b.approvals ?? [];
  const subRunning = subs.filter((x) => x.state === 'running').length;
  const sections: string[] = [];
  if (approvals.length > 0) sections.push(`**⚠ 待审批（${approvals.length}）**\n${approvals.slice(0, 5).map((a) => `· ${excerpt(a.title, 40)}（${dur(b.now - a.createdAt)}前）`).join('\n')}`);
  if (subs.length > 0) {
    const icon = { running: '⏳', completed: '✅', failed: '❌' } as const;
    sections.push(
      `**子 agent（${subRunning > 0 ? `${subRunning} 个运行中` : '都已结束'}）**\n${subs
        .map((x) => {
          const quiet = x.state === 'running' && x.lastActivityAt !== undefined && b.now - x.lastActivityAt > 5 * 60_000 ? ' · ⚠ 没有动静' : '';
          const meta = x.state === 'running' ? `已运行 ${dur(b.now - x.startedAt)}${x.steps !== undefined && x.steps > 0 ? ` · 第 ${x.steps} 步` : ''}${quiet}` : `用时 ${dur(x.durationMs ?? (x.endedAt ?? b.now) - x.startedAt)}`;
          const doing = x.state === 'running' && x.activity !== undefined ? `\n　最近：${excerpt(x.activity, 60)}` : x.error !== undefined ? `\n　原因：${excerpt(x.error, 80)}` : '';
          return `${icon[x.state]} ${excerpt(x.description, 40)} · ${meta}${doing}`;
        })
        .join('\n')}`,
    );
  }
  if (jobs.length > 0) sections.push(`**作业（${jobs.length} 个运行中）**\n${jobs.slice(0, 8).map((j) => `· ${excerpt(j.name, 40)} · 已运行 ${dur(b.now - j.startedAt)}`).join('\n')}${jobs.length > 8 ? `\n· 另 ${jobs.length - 8} 个` : ''}`);
  if (lines.length > 0) sections.push(`**成员 agent**\n${lines.join('\n\n')}`);
  const live = busy > 0 || subRunning > 0;
  const footer = `更新于 ${new Date(b.now).toTimeString().slice(0, 8)}${live ? '（运行中每 30 秒刷新）' : ''} · @我 board 可重新置顶`;
  const parts = [approvals.length > 0 ? `${approvals.length} 项待审批` : undefined, subRunning > 0 ? `${subRunning} 个子 agent` : undefined, jobs.length > 0 ? `${jobs.length} 个作业` : undefined, busy > 0 ? `${busy} 个成员处理中` : undefined].filter((x) => x !== undefined);
  return {
    severity: 'info',
    title: parts.length > 0 ? `任务状态：${parts.join(' · ')}` : '任务状态：都空闲',
    body: `${sections.join('\n\n') || '现在没有子 agent、作业或待审批。'}\n\n${footer}`,
    taskKey: task,
  };
}
