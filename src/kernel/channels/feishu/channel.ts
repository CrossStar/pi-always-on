import { readFileSync } from 'node:fs';
// 飞书渠道（design.md §14、D18、D33）：实现内核的 Channel 接口。
// - 每个任务一个话题：任务的第一张卡作为话题根消息，之后用 reply_in_thread 回复；总览卡片发在话题外；
// - 审批卡（运维类与研究类）带按钮（一次性令牌），只有主人能批；按钮回调 1 秒内回 toast，执行在 hub 后台进行，卡片随后原地更新；
// - 只有白名单中的 open_id 能点审批按钮、发消息（协作者只能回答提问、处理审阅卡）；
// - 按用户节流（≤5 次/秒），230020 退避重试；230071（会话不支持话题）回退为普通消息；
// - 卡片超过 13 天不再原地更新，补发新卡接替；重要事项应用内加急，同一类每小时最多一次。

import { createHash, randomBytes } from 'node:crypto';
import type { Card, CardKind, Channel, InboundMedia, MemberRole, MessageContext, SubagentItem, TaskDocKind, TaskMember } from '../../hub/interfaces.ts';
import type { Outgoing } from '../../hub/store.ts';
import { FeishuApiError, FeishuCodes, isPermissionError, parseText, ResourceTooLargeError, sdkApi, type CardActionEvent, type CardActionResponse, type DocImagesResult, type FeishuApi, type MenuEvent, type MessageEvent, type MessageResource, type ReceiveIdType } from './api.ts';
import { buildCard, cardKind, foldLong, linkCard, MAX_CARD_BYTES, wantsButtons } from './cards.ts';
import { applyDocShare, type DocShareMode } from './doc-share.ts';
import { defaultTranscode, extForMime, fmtSize, MAX_MEDIA_BYTES, safeFileName, saveMedia, sniffMime } from './media.ts';

/** 渠道状态的持久化钩子（话题根消息、消息元数据、一次性令牌）。hub 可以用自己的数据库实现。 */
export interface FeishuStore {
  get(key: string): string | undefined;
  set(key: string, value: string | undefined): void;
  /** 键以 prefix 开头的所有条目（没有实现时，按前缀找的功能不可用）。 */
  entries?(prefix: string): [string, string][];
}

export class MemoryFeishuStore implements FeishuStore {
  readonly map = new Map<string, string>();
  get(key: string): string | undefined {
    return this.map.get(key);
  }
  set(key: string, value: string | undefined): void {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
  entries(prefix: string): [string, string][] {
    return [...this.map.entries()].filter(([k]) => k.startsWith(prefix));
  }
}

export interface FeishuConfig {
  /** 语音识别：local（默认：本地识别；没装时先用飞书识别，并提示安装命令）或 feishu（飞书识别，失败时有本地识别就兜底）。 */
  asr?: 'feishu' | 'local';
  /** 存放 App ID / App Secret 的环境变量名（密钥不写进配置文件）。 */
  appIdEnv?: string;
  appSecretEnv?: string;
  /** 接收消息的用户 open_id（与机器人单聊）。 */
  userOpenId: string;
  /** 允许操作的 open_id 白名单；默认只有 userOpenId。 */
  allowedOpenIds?: string[];
  /** 话题组织方式：thread = 单聊内每个任务一个话题（默认）；group = 私有话题群；off = 不用话题。 */
  /**
   * 任务的消息发到哪里：group 话题群里每个任务一个话题；chat 每个任务自动建一个普通群（你 + 机器人，任务关闭时解散；
   * 没有任务的消息发到 groupChatId 或单聊）；thread 单聊里的话题；off 单聊逐条。
   */
  topics?: 'thread' | 'group' | 'chat' | 'off';
  /** topics = group 时的话题群 chat_id。 */
  groupChatId?: string;
  /** 应用内加急：只对列出的卡片类型（或 card.urgent）生效，同一类每小时最多一次。 */
  urgent?: { enabled: boolean; kinds?: CardKind[] };
  /** 向同一用户发送的频率上限（飞书限制 5 次/秒），默认 4。 */
  rateLimitPerSecond?: number;
  /** 交给 pi 的消息怎么显示进展：reaction = 只加表情标记（默认）；card = 另发一张“处理中”卡片显示最新一步，回复直接替换它。 */
  progress?: 'reaction' | 'card';
  /** pi 会话里子 agent 的状态板：card = 在任务话题或绑定群里显示一张原地更新的卡片（默认）；off = 不显示。 */
  subagents?: 'card' | 'off';
  /** 超长内容（卡片的附件）怎么发：file = .md 文件（默认）；doc = 飞书云文档（失败时退回文件）。 */
  longAs?: 'file' | 'doc';
  /** longAs = doc 时云文档建在哪个文件夹（folder_token）；省略时建在应用自己的空间。 */
  docFolderToken?: string;
  /**
   * 任务群顶部的文档标签页（“任务状态”“结论”）：auto（默认）= 只在自动建的任务专属群里挂；all = 手动 bind 的项目群也挂；off = 不挂。
   * 话题群不支持标签页。
   */
  tabs?: 'auto' | 'all' | 'off';
  /** 云文档的可阅读范围：chat = 只有链接卡片所在的群和你（默认）；tenant = 再加组织内获得链接的人；anyone = 获得链接的任何人（群里有外部成员时需要）。 */
  docShare?: DocShareMode;
}

export interface FeishuChannelOptions {
  /** 测试注入；省略时用官方 SDK（按环境变量读取凭据）。 */
  api?: FeishuApi;
  store?: FeishuStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  env?: Record<string, string | undefined>;
  /** 按钮回调须在 3 秒内响应；hub 处理超过该时间时先回“正在处理”。默认 2500 毫秒。 */
  actionTimeoutMs?: number;
  /** 230020 最多重试次数，默认 4。 */
  maxRetries?: number;
  name?: string;
  /** 收到的图片、文件存放的目录（daemon 给 <hub 数据目录>/inbox-media）；省略时不接收。 */
  mediaDir?: string;
  /** 命令速查表 PDF（“cheatsheet”命令发它；daemon 给包里的 docs/cheatsheet/cheatsheet.pdf）。 */
  cheatsheet?: string;
  /** 语音（opus）→ 16k PCM；返回 undefined 表示不能转码（没有 ffmpeg）。默认用 PATH 里的 ffmpeg。 */
  transcode?: (opus: Buffer) => Promise<Buffer | undefined>;
  /**
   * 本地语音识别（16k 单声道 16 位 PCM → 文字），例如 daemon 按 hub.channels.feishu.asrCommand 调用本机 whisper。
   * 给出时：飞书语音识别限流或失败后用它兜底；asr = 'local' 时只用它。
   */
  localAsr?: (pcm: Buffer) => Promise<string>;
  /** 本地识别现在能不能用（例如装好了没有）；省略时只看 localAsr 有没有给。每条语音检查一次，装好后不用重启。 */
  localAsrReady?: () => boolean;
  /** 本地识别没装时，第一次收到语音提示的安装命令（daemon 给 “ao asr install”）。 */
  asrInstallHint?: string;
}

interface MsgMeta {
  sentAt: number;
  taskKey?: string;
  hash?: string;
  token?: string;
  /**
   * 审批卡已处理到哪一步（resolvedStage）：true 为旧记录（等同 1）。之后只接受更靠后的一步的更新，
   * 避免晚到的“正在执行…”盖掉“已执行：…”，也避免同一步重复更新。
   */
  resolved?: boolean | number;
  /** 被新卡接替后的新消息 ID。 */
  alias?: string;
  /** 卡片里的图片（原地更新时沿用）。 */
  imageKeys?: string[];
}

interface TokenEntry {
  approval: string;
  messageId?: string;
  expiresAt: number;
}

const DAY = 86_400_000;
/** 飞书只能更新 14 天内的消息；留一天余量。 */
export const UPDATE_WINDOW_MS = 13 * DAY;
const URGENT_INTERVAL_MS = 3_600_000;

const hash = (s: string): string => createHash('sha1').update(s).digest('hex');

/** 表情回复：已交给 pi / agent（“马上就做”）、已回答。emoji_type 区分大小写（见飞书《表情文案说明》）。 */
export const WORKING_EMOJI = 'OnIt';
export const DONE_EMOJI = 'DONE';
/** 一条消息最多下载几个资源；@ 时顺带下载讨论里最近几张图。 */
const MAX_RESOURCES_PER_MESSAGE = 6;
const MAX_DISCUSSION_MEDIA = 3;
/** 进度卡至少隔多久更新一次。 */
const PROGRESS_INTERVAL_MS = 3_000;
/** 作为图片消息直接显示的附件（飞书图片接口支持的格式）。 */
const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp)$/i;
const RESOURCE_PERMISSION_HINT = '需要给应用开通“获取与上传图片或文件资源”权限（im:resource），发布新版本后生效。';

/** 讨论记录里一条消息带的资源（@ 时再下载）。 */
interface HistoryMedia extends MessageResource {
  msg: string;
}

/** 资源在文字里的写法：[图片]、[文件 a.pdf]、[语音]、[视频 b.mp4]。 */
function resourceLabel(r: MessageResource): string {
  if (r.kind === 'image') return '[图片]';
  if (r.kind === 'audio') return '[语音]';
  return `[${r.kind === 'media' ? '视频' : '文件'}${r.name === undefined ? '' : ` ${r.name.slice(0, 80)}`}]`;
}

export class FeishuChannel implements Channel {
  readonly remote = true;
  readonly name: string;
  readonly label = '飞书';
  readonly config: FeishuConfig;
  readonly api: FeishuApi;
  readonly store: FeishuStore;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #log: (line: string) => void;
  readonly #allowed: Set<string>;
  readonly #intervalMs: number;
  readonly #actionTimeoutMs: number;
  readonly #maxRetries: number;
  /** 待处理的审批卡（按钮回调后据此生成已处理状态）。 */
  readonly #seenMessages = new Set<string>();
  readonly #mediaDir: string | undefined;
  readonly #transcode: (opus: Buffer) => Promise<Buffer | undefined>;
  readonly #localAsr: ((pcm: Buffer) => Promise<string>) | undefined;
  readonly #asrInstallHint: string | undefined;
  readonly #localAsrReady: () => boolean;
  /** 加了“处理中”表情的消息 → reaction_id。 */
  readonly #reactions = new Map<string, string>();
  /** 交出去的消息在哪里（进度卡发到同一个地方）。 */
  readonly #incoming = new Map<string, { task?: string; replyTo?: string }>();
  /** 进度卡：收到的消息 → 进度卡的消息 ID。 */
  readonly #progress = new Map<string, { ref?: string; at: number; sending?: Promise<void> | undefined }>();
  #nextSlot = 0;
  #actionCb: ((value: Record<string, unknown>, user: string) => Promise<string | undefined>) | undefined;
  #messageCb: ((user: string, text: string, context?: MessageContext) => Promise<void>) | undefined;

  constructor(config: FeishuConfig, opts: FeishuChannelOptions = {}) {
    if (config.userOpenId.length === 0) throw new Error('feishu: userOpenId is required');
    if (config.topics === 'group' && (config.groupChatId === undefined || config.groupChatId.length === 0)) throw new Error('feishu: topics=group needs groupChatId');
    this.name = opts.name ?? 'feishu';
    this.config = config;
    this.store = opts.store ?? new MemoryFeishuStore();
    this.#now = opts.now ?? Date.now;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.#log = opts.log ?? (() => {});
    this.#allowed = new Set(config.allowedOpenIds ?? [config.userOpenId]);
    this.#intervalMs = 1000 / Math.min(5, Math.max(0.1, config.rateLimitPerSecond ?? 4));
    this.#actionTimeoutMs = opts.actionTimeoutMs ?? 1000;
    this.#maxRetries = opts.maxRetries ?? 4;
    this.#mediaDir = opts.mediaDir;
    this.#cheatsheet = opts.cheatsheet;
    this.#transcode = opts.transcode ?? defaultTranscode;
    this.#localAsr = opts.localAsr;
    this.#asrInstallHint = opts.asrInstallHint;
    this.#localAsrReady = opts.localAsrReady ?? (() => opts.localAsr !== undefined);
    if (opts.api !== undefined) {
      this.api = opts.api;
    } else {
      const env = opts.env ?? process.env;
      const idVar = config.appIdEnv ?? 'FEISHU_APP_ID';
      const secretVar = config.appSecretEnv ?? 'FEISHU_APP_SECRET';
      const appId = env[idVar];
      const appSecret = env[secretVar];
      if (appId === undefined || appId.length === 0 || appSecret === undefined || appSecret.length === 0) throw new Error(`feishu: set ${idVar} and ${secretVar} in the daemon environment`);
      this.api = sdkApi(appId, appSecret, this.#log);
    }
  }

  // -------------------------------------------------------------------------
  // 生命周期与回调

  onAction(cb: (value: Record<string, unknown>, user: string) => Promise<string | undefined>): void {
    this.#actionCb = cb;
  }

  onMessage(cb: (user: string, text: string, context?: MessageContext) => Promise<void>): void {
    this.#messageCb = cb;
  }

  async start(): Promise<void> {
    await this.api.startWs({ onCardAction: (evt) => this.handleCardAction(evt), onMessage: (evt) => this.handleMessage(evt), onMenu: (evt) => this.handleMenu(evt) });
    // 机器人自己的 open_id：群里读到所有消息时（开通了“获取群组中所有消息”），只有 @ 了它才触发
    this.#botId = await this.api.botOpenId?.().catch(() => undefined);
    // 群成员名字：启动时刷新一次，之后每 30 分钟
    void this.refreshNames().catch(() => undefined);
    this.#namesTimer = setInterval(() => void this.refreshNames().catch(() => undefined), 30 * 60_000);
    this.#namesTimer.unref?.();
    this.#log(`[feishu] connected (topics=${this.config.topics === 'chat' ? 'chat' : this.#topicMode()}${this.#botId === undefined ? '' : `, bot ${this.#botId.slice(0, 10)}…`})`);
  }

  #botId: string | undefined;

  /** 这条群消息是否 @ 了我们的机器人。没有 @ 信息的旧格式事件视为 @ 了（只开通 @ 消息权限时，推来的都是 @ 消息）。 */
  #mentionsUs(evt: MessageEvent): boolean {
    if (evt.mentionedIds === undefined) return true;
    if (this.#botId !== undefined) return evt.mentionedIds.includes(this.#botId);
    return evt.mentionsBot === true;
  }

  /** 记下群里没有 @ 机器人的消息（讨论），@ 时作为上下文交出去。最多 200 条、24 小时。 */
  #remember(evt: MessageEvent): void {
    const key = `history:${evt.chatId}`;
    const now = this.#now();
    const list = (JSON.parse(this.store.get(key) ?? '[]') as { id: string; text: string; at: number; seq?: number; media?: HistoryMedia[] }[]).filter((x) => now - x.at < 86_400_000);
    // 递增序号：“上一次 @ 之后”按序号判断（同一毫秒的消息也不会漏）
    const seq = Number(this.store.get(`historyseq:${evt.chatId}`) ?? 0) + 1;
    this.store.set(`historyseq:${evt.chatId}`, String(seq));
    // 图片、文件先只记下 key，@ 机器人时再下载（最近几个）
    const resources = evt.resources ?? [];
    const text = [evt.text, ...resources.map(resourceLabel)].filter((x) => x !== undefined && x.length > 0).join(' ');
    const media = resources.filter((r) => r.kind !== 'audio').slice(0, 4).map((r) => ({ msg: evt.messageId, ...r }));
    list.push({ id: evt.senderOpenId, text: (text.length > 0 ? text : `[${evt.messageType}]`).slice(0, 2_000), at: now, seq, ...(media.length === 0 ? {} : { media }), ...(evt.rootId === undefined ? {} : { root: evt.rootId }) });
    this.store.set(key, JSON.stringify(list.slice(-200)));
    if (this.store.get(`name:${evt.senderOpenId}`) === undefined) void this.#fetchNames(evt.chatId);
  }

  /** 上一次 @ 之后的讨论（6 小时内、最多 40 条、总长 6000 字以内）。 */
  #discussion(chat: string): { name: string; text: string; at: number }[] {
    const now = this.#now();
    const afterSeq = Number(this.store.get(`lasttrigger:${chat}`) ?? 0);
    const list = (JSON.parse(this.store.get(`history:${chat}`) ?? '[]') as { id: string; text: string; at: number; seq?: number }[])
      .filter((x) => (x.seq ?? 0) > afterSeq && now - x.at < 6 * 3_600_000)
      .slice(-40);
    const out = list.map((x) => ({ name: this.store.get(`name:${x.id}`) ?? `成员 ${x.id.slice(0, 10)}…`, text: x.text, at: x.at }));
    let total = out.reduce((n, x) => n + x.text.length, 0);
    while (total > 6_000 && out.length > 0) total -= out.shift()!.text.length;
    return out;
  }

  /** 上一次 @ 之后的讨论里的图片、文件（最近 3 个），@ 时下载。 */
  #discussionMedia(chat: string): HistoryMedia[] {
    const now = this.#now();
    const afterSeq = Number(this.store.get(`lasttrigger:${chat}`) ?? 0);
    return (JSON.parse(this.store.get(`history:${chat}`) ?? '[]') as { at: number; seq?: number; media?: HistoryMedia[] }[])
      .filter((x) => (x.seq ?? 0) > afterSeq && now - x.at < 6 * 3_600_000)
      .slice(-40)
      .flatMap((x) => x.media ?? [])
      .slice(-MAX_DISCUSSION_MEDIA);
  }

  /** 群成员名字（需要“获取群成员信息”权限）：每个群 6 小时最多取一次。 */
  async #fetchNames(chat: string, minIntervalMs = 6 * 3_600_000): Promise<void> {
    if (this.api.chatMemberNames === undefined) return;
    const key = `memberfetch:${chat}`;
    if (this.#now() - Number(this.store.get(key) ?? 0) < minIntervalMs) return;
    this.store.set(key, String(this.#now()));
    try {
      const names = await this.api.chatMemberNames(chat);
      for (const [id, name] of Object.entries(names)) this.#rememberName(id, name);
    } catch (error) {
      this.#log(`[feishu] chat members not readable (grant "获取群成员信息" to show names): ${errText(error)}`);
    }
  }

  /** 记下（或更新）一个人的名字；和原来不同时更新任务成员表里的名字，并告诉 hub。 */
  /** 飞书里的名字（@ 提及、群成员名单）：设了备注名的人不覆盖。 */
  #rememberName(id: string, name: string): void {
    if (this.store.get(`alias:${id}`) !== undefined) return;
    this.#setName(id, name);
  }

  /** 改一个人的名字并传播（名字表、任务成员表、hub 的成员工作区）。 */
  #setName(id: string, name: string): void {
    if (name.length === 0) return;
    const prev = this.store.get(`name:${id}`);
    if (prev === name) return;
    this.store.set(`name:${id}`, name);
    if (prev === undefined) return;
    // 任务成员表（授权记录）里的名字
    for (const [task] of this.#boundTasks()) {
      const raw = this.store.get(`member:${task}`);
      if (raw === undefined) continue;
      const members = JSON.parse(raw) as Record<string, { name?: string }>;
      if (members[id] !== undefined && members[id]!.name !== name) {
        members[id]!.name = name;
        this.store.set(`member:${task}`, JSON.stringify(members));
      }
    }
    this.#log(`[feishu] ${id.slice(0, 12)}… renamed: ${prev} → ${name}`);
    this.#renames?.push({ from: prev, to: name });
    this.#namesCb?.([{ id, name }]);
  }

  #namesCb: ((changes: { id: string; name: string }[]) => void) | undefined;

  onNamesChanged(cb: (changes: { id: string; name: string }[]) => void): void {
    this.#namesCb = cb;
  }

  /** 绑定了群的任务：[任务, 群]。 */
  *#boundTasks(): Generator<[string, string]> {
    for (const [k, v] of this.store.entries?.('taskchat:') ?? []) yield [k.slice('taskchat:'.length), v];
  }

  /** 定期（每 30 分钟）刷新绑定群和你的话题群的成员名字：有人在飞书里改了名，机器人这边跟着改。 */
  async refreshNames(opts: { force?: boolean } = {}): Promise<{ chats: number; changed: { from: string; to: string }[] }> {
    const chats = new Set<string>([...[...this.#boundTasks()].map(([, chat]) => chat), ...(this.config.groupChatId === undefined ? [] : [this.config.groupChatId])]);
    const changed: { from: string; to: string }[] = [];
    this.#renames = changed;
    try {
      for (const chat of chats) await this.#fetchNames(chat, opts.force === true ? 0 : 25 * 60_000);
    } finally {
      this.#renames = undefined;
    }
    return { chats: chats.size, changed };
  }

  /** refreshNames 期间收集改名（给“names”的回复用）。 */
  #renames: { from: string; to: string }[] | undefined;

  #namesTimer: NodeJS.Timeout | undefined;

  readonly #cheatsheet: string | undefined;

  /** 把命令速查表 PDF 作为文件回复到这条消息所在的地方。 */
  async #sendCheatsheet(evt: MessageEvent): Promise<void> {
    const where = async (content: string, msgType: string): Promise<unknown> =>
      evt.chatType === 'group' ? this.#call(() => this.api.replyMessage(evt.messageId, msgType, content, evt.rootId !== undefined)) : this.#sendTo('open_id', evt.senderOpenId, content, msgType);
    try {
      if (this.#cheatsheet === undefined || this.api.uploadFile === undefined) throw new Error('no cheatsheet configured');
      const key = await this.#call(() => this.api.uploadFile!('pi-always-on 命令速查.pdf', readFileSync(this.#cheatsheet!)));
      await where(JSON.stringify({ file_key: key }), 'file');
    } catch (error) {
      this.#log(`[feishu] cheatsheet failed: ${errText(error)}`);
      await where(JSON.stringify(buildCard({ severity: 'info', title: '命令速查表没能发出', body: '需要开通“获取与上传图片或文件资源”权限；也可以发“help”看简要说明。' })), 'interactive').catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.#namesTimer !== undefined) clearInterval(this.#namesTimer);
    await this.api.close();
  }

  get topicsUnsupported(): boolean {
    return this.store.get('topics:unsupported') === '1';
  }

  #topicMode(): 'thread' | 'group' | 'off' {
    // 默认：配了话题群（groupChatId）就用 group 模式，否则用单聊话题。
    // chat（每个任务一个群）：任务的消息走绑定的群；建群失败的任务和不属于任务的消息，按有没有话题群退到 group / thread
    const has = this.config.groupChatId !== undefined && this.config.groupChatId.length > 0;
    const set = this.config.topics === 'chat' ? undefined : this.config.topics;
    const mode = set ?? (has ? 'group' : 'thread');
    // 230071 降级只针对单聊话题；改成 group 后不受之前的标记影响
    return mode === 'thread' && this.topicsUnsupported ? 'off' : mode;
  }

  // -------------------------------------------------------------------------
  // 发送与更新

  /**
   * as = inline 的文字附件（超长回复）：全文折叠进卡片本身（开头作正文，其余放进“展开全文”面板），不发文件；
   * 卡片放不下（> MAX_CARD_BYTES）时卡片只放开头，全文做成云文档发链接卡片；云文档也不行时才发 .md 文件。
   */
  #foldInline(card: Card): Card {
    const a = card.attachment;
    if (a === undefined || a.as !== 'inline' || a.data !== undefined) return card;
    const f = foldLong(a.text);
    const { attachment: _a, ...rest } = card;
    const folded: Card = { ...rest, body: f.body, details: { title: `展开全文（其余 ${f.restLines} 行）`, text: f.rest, format: 'markdown' } };
    if (Buffer.byteLength(JSON.stringify(buildCard(folded, { token: 'x'.repeat(16) }))) <= MAX_CARD_BYTES) return folded;
    return { ...card, attachment: { ...a, as: 'doc' } };
  }

  async send(original: Card, _message?: Outgoing): Promise<string | undefined> {
    const card = this.#foldInline(original);
    // 回答收到的消息：有进度卡时把它更新成回答；之后把那些消息的表情换成“完成”
    if (card.answers !== undefined && card.answers.length > 0) {
      const replaced = await this.#replaceProgress(card);
      if (replaced !== undefined) {
        if (card.attachment !== undefined) await this.#sendAttachment(card);
        await this.#markDone(card.answers);
        return replaced;
      }
    }
    const kind = cardKind(card);
    const token = wantsButtons(card) ? randomBytes(12).toString('base64url') : undefined;
    const imageKeys = await this.#uploadImages(card);
    let content = JSON.stringify(buildCard(card, { ...(token === undefined ? {} : { token }), ...(imageKeys.length === 0 ? {} : { imageKeys }) }));
    // 回复到指定的话题（你在话题群里自己开的话题）；失败时退回正常投递
    const post = async (): Promise<string> => {
      if (card.replyTo !== undefined) {
        try {
          return await this.#call(() => this.api.replyMessage(card.replyTo!, 'interactive', content, true));
        } catch (error) {
          this.#log(`[feishu] reply in thread failed, sending normally: ${errText(error)}`);
        }
      }
      return this.#deliver(card.taskKey, content);
    };
    let id: string;
    try {
      id = await post();
    } catch (error) {
      // 图表或图片不被接受（接口校验不过等）：去掉它们再发一次，不让这条通知一直卡在发件箱
      if (!(error instanceof FeishuApiError) || error.code === FeishuCodes.rateLimited || (imageKeys.length === 0 && (card.charts?.length ?? 0) === 0)) throw error;
      this.#log(`[feishu] card with charts/images rejected, sending without them: ${errText(error)}`);
      const { charts: _charts, images: _images, ...plain } = card;
      content = JSON.stringify(buildCard(plain, token === undefined ? {} : { token }));
      imageKeys.length = 0;
      id = await post();
    }
    const meta: MsgMeta = { sentAt: this.#now(), hash: hash(content) };
    if (imageKeys.length > 0) meta.imageKeys = imageKeys;
    if (card.taskKey !== undefined) meta.taskKey = card.taskKey;
    if (token !== undefined) {
      meta.token = token;
      this.#putToken(token, { approval: tokenRef(card), messageId: id, expiresAt: card.approval?.expiresAt ?? this.#now() + DAY });
    }
    this.#putMeta(id, meta);
    await this.#maybeUrgent(kind, card, id);
    if (card.attachment !== undefined) await this.#sendAttachment(card);
    if (card.answers !== undefined && card.answers.length > 0) await this.#markDone(card.answers);
    return id;
  }

  async update(ref: string, card: Card): Promise<string | undefined> {
    let id = ref;
    let meta = this.#meta(id);
    for (let i = 0; meta?.alias !== undefined && i < 16; i++) {
      id = meta.alias;
      meta = this.#meta(id);
    }
    const changedRef = (): string | undefined => (id === ref ? undefined : id);
    const stage = resolvedStage(card);
    const resolved = stage > 0;
    const done = meta?.resolved === true ? 1 : typeof meta?.resolved === 'number' ? meta.resolved : 0;
    if (resolved && stage <= done) return changedRef();
    // 令牌是一次性的：上一个已被用掉（例如问卷的回答被拒绝后重新显示按钮）就换一个新的
    const reuse = meta?.token !== undefined && this.#token(meta.token) !== undefined ? meta.token : undefined;
    const token = wantsButtons(card) ? (reuse ?? randomBytes(12).toString('base64url')) : undefined;
    if (token !== undefined && token !== reuse) this.#putToken(token, { approval: tokenRef(card), messageId: id, expiresAt: card.approval?.expiresAt ?? this.#now() + DAY });
    const content = JSON.stringify(buildCard(card, { ...(token === undefined ? {} : { token }), ...(meta?.imageKeys === undefined ? {} : { imageKeys: meta.imageKeys }) }));
    if (meta?.hash === hash(content)) return changedRef();

    if (meta !== undefined && this.#now() - meta.sentAt > UPDATE_WINDOW_MS) {
      // 超过更新期限：补发新卡接替旧卡，旧卡标为“已迁移”
      const taskKey = card.taskKey ?? meta.taskKey;
      const newId = await this.#deliver(taskKey, content);
      const next: MsgMeta = { sentAt: this.#now(), hash: hash(content) };
      if (taskKey !== undefined) next.taskKey = taskKey;
      if (token !== undefined) {
        next.token = token;
        this.#putToken(token, { approval: tokenRef(card), messageId: newId, expiresAt: card.approval?.expiresAt ?? this.#now() + DAY });
      }
      if (resolved) next.resolved = stage;
      this.#putMeta(newId, next);
      this.#putMeta(id, { ...meta, alias: newId });
      try {
        await this.#call(() => this.api.patchMessage(id, JSON.stringify(buildCard(card, { migrated: true }))));
      } catch (error) {
        this.#log(`[feishu] mark migrated failed for ${id}: ${errText(error)}`);
      }
      this.#log(`[feishu] message ${id} older than 13 days; replaced by ${newId}`);
      return newId;
    }

    const next: MsgMeta = { ...(meta ?? { sentAt: this.#now() }) };
    if (resolved) {
      // 先占位，避免 hub 刷新与按钮回调重复更新
      next.resolved = stage;
      this.#putMeta(id, next);
    }
    await this.#call(() => this.api.patchMessage(id, content));
    next.hash = hash(content);
    if (token !== undefined) next.token = token;
    this.#putMeta(id, next);
    return changedRef();
  }

  /** 投递到话题（taskKey）或话题外。 */
  async #deliver(taskKey: string | undefined, content: string, msgType = 'interactive'): Promise<string> {
    // 绑定了群的任务：直接发到那个群（群里只有这一个任务，不再开话题）
    const shared = taskKey === undefined ? undefined : this.store.get(`taskchat:${taskKey}`);
    if (shared !== undefined) return this.#sendTo('chat_id', shared, content, msgType);
    const mode = this.#topicMode();
    if (taskKey === undefined || mode === 'off') return this.#sendTo('open_id', this.config.userOpenId, content, msgType);
    const key = `topic:${taskKey}`;
    const root = this.store.get(key);
    if (root === undefined) {
      const id = mode === 'group' ? await this.#sendTo('chat_id', this.config.groupChatId ?? '', content, msgType) : await this.#sendTo('open_id', this.config.userOpenId, content, msgType);
      this.store.set(key, id);
      this.store.set(`topicroot:${id}`, taskKey); // 反查：话题内的回复 → 任务
      return id;
    }
    try {
      return await this.#call(() => this.api.replyMessage(root, msgType, content, true));
    } catch (error) {
      if (error instanceof FeishuApiError && error.code === FeishuCodes.threadUnsupported) {
        this.store.set('topics:unsupported', '1');
        this.#log(`[feishu] chat does not support topic replies (230071); falling back to plain messages. Consider hub.channels.feishu.topics = "group"`);
        return this.#sendTo('open_id', this.config.userOpenId, content, msgType);
      }
      throw error;
    }
  }

  #sendTo(type: ReceiveIdType, id: string, content: string, msgType = 'interactive'): Promise<string> {
    return this.#call(() => this.api.sendMessage(type, id, msgType, content));
  }

  /** 新任务：topics = chat 时建一个普通群并绑定；话题群模式下马上发一张卡片开出这个任务的话题（已经有话题或绑定了群时不发）。 */
  async taskCreated(task: string, title: string, body: string): Promise<void> {
    if (this.config.topics === 'chat' && this.store.get(`taskchat:${task}`) === undefined) {
      try {
        await this.#createTaskChat(task, title, `${body}\n`);
        return;
      } catch (error) {
        this.#log(`[feishu] topics=chat: creating a chat for ${task} failed: ${errText(error)}; this task's messages go to ${this.config.groupChatId === undefined ? 'the private chat' : 'the topic group'}`);
      }
    }
    if (this.#topicMode() !== 'group' || this.store.get(`topic:${task}`) !== undefined || this.store.get(`taskchat:${task}`) !== undefined) return;
    await this.send({ severity: 'info', title: `[${title}] 新任务`, body, taskKey: task });
  }

  /** 给已有任务补建专属群（/ao task chat、飞书里的 chat）；已经绑定了群就返回那个群。 */
  async taskChat(task: string, title: string): Promise<{ chat: string; created: boolean }> {
    const bound = this.store.get(`taskchat:${task}`);
    if (bound !== undefined) return { chat: bound, created: false };
    const topic = this.store.get(`topic:${task}`) !== undefined;
    const chat = await this.#createTaskChat(task, title, topic ? '这个任务之后的消息都发到这个群；话题群里原来的话题保留，不再更新。\n' : '', topic);
    return { chat, created: true };
  }

  /** 建一个普通群（主人 + 机器人）并绑定到任务；任务关闭时解散。原来的话题（有的话）里留一句“已搬到新群”。 */
  async #createTaskChat(task: string, title: string, intro: string, movedFromTopic = false): Promise<string> {
    if (this.api.createChat === undefined) throw new Error('这个飞书连接不能建群');
    let chat: string;
    try {
      chat = await this.#call(() => this.api.createChat!({ name: title.slice(0, 60), description: `pi-always-on 任务「${title}」：在这个群里说话就是和驱动这个任务的 pi 对话（只有你和我时不用 @；有别人发言后要 @我）；任务关闭时群会自动解散。`, ownerOpenId: this.config.userOpenId, uuid: task.slice(-50) }));
    } catch (error) {
      throw new Error(`${isPermissionError(error) ? '缺建群权限 im:chat:create（在 pi 里运行 /ao setup feishu --add-scopes 补上）：' : ''}${errText(error)}`);
    }
    if (movedFromTopic) {
      // 先在原话题里留一句，再绑定（绑定后这个任务的消息就都去新群了）
      await this.send({ severity: 'info', title: `[${title}] 已搬到专属群`, body: `这个任务之后的消息都发到群「${title.slice(0, 60)}」；这个话题不再更新。`, taskKey: task }).catch(() => undefined);
    }
    this.bindChat(task, chat);
    this.store.set(`autochat:${chat}`, task);
    this.store.set(`chatname:${chat}`, title.slice(0, 50)); // 自动建的群：任务关闭时解散
    await this.send({ severity: 'info', title: `[${title}] ${movedFromTopic ? '专属群' : '新任务'}`, body: `${intro}在这里直接说话就是和驱动这个任务的 pi 对话，不用 @ 我；拉别人进群、有人发言后，要 @ 我才会处理（免得你们的讨论打断 pi）。\n这个群是为这个任务自动建的；任务关闭（/ao task close）时会自动解散，群里的聊天记录也会一起删掉（要保留的结论先让我“summarize”或存成文档）。`, taskKey: task });
    return chat;
  }

  /**
   * 任务群的文档标签页。文档和标签记在 kv：taskdoc:<task>:<kind> = {doc, url, chat, tab}。
   * 群换了（重新绑定）就在新群重新挂标签；标签被人删了也重新挂。写入失败（文档被删）时建一篇新的。
   * 话题群不支持标签页：只在绑定了普通群的任务上做。
   */
  async taskDoc(task: string, kind: TaskDocKind, title: string, markdown: string): Promise<boolean> {
    const chat = this.store.get(`taskchat:${task}`);
    if (chat === undefined || chat === this.config.groupChatId) return false;
    const mode = this.config.tabs ?? 'auto';
    if (mode === 'off' || (mode === 'auto' && this.store.get(`autochat:${chat}`) !== task)) return false;
    const api = this.api;
    if (api.createDoc === undefined || api.grantDoc === undefined || api.addDocTab === undefined || api.rewriteDoc === undefined || api.appendDoc === undefined) return false;
    if (this.store.get(`tabsoff:${chat}`) !== undefined) return false;
    const key = `taskdoc:${task}:${kind}`;
    const name = kind === 'status' ? '任务状态' : '结论';
    let rec = this.#taskDocRec(key);
    if (rec !== undefined) {
      try {
        if (kind === 'status') await this.#call(() => api.rewriteDoc!(rec!.doc, markdown));
        else await this.#call(() => api.appendDoc!(rec!.doc, markdown));
      } catch (error) {
        this.#log(`[feishu] ${name} doc ${rec.doc} of ${task} could not be written, creating a new one: ${errText(error)}`);
        rec = undefined;
      }
    }
    if (rec === undefined) {
      const head = kind === 'status' ? markdown : `群里“summarize”记下的结论按时间追加在这里；任务关闭、群解散后这篇文档仍然保留。\n\n${markdown}`;
      const doc = await this.#call(() => api.createDoc!(`${title} · ${name}`.slice(0, 200), head, this.config.docFolderToken));
      await applyDocShare(api, doc.documentId, { userOpenId: this.config.userOpenId, mode: this.config.docShare ?? 'chat', chat }, (line) => this.#log(line), (fn) => this.#call(fn));
      this.#rememberDoc(doc.documentId, `${title} · ${name}`, chat);
      rec = { doc: doc.documentId, url: doc.url, chat };
    }
    // 标签：没有、换了群、或者被人删了时挂上
    if (rec.chat !== chat || rec.tab === undefined || !(await this.#tabExists(chat, rec.tab))) {
      if (rec.chat !== chat) await this.#call(() => api.grantDoc!(rec!.doc, 'openchat', chat, 'view')).catch((error: unknown) => this.#log(`[feishu] could not grant chat ${chat} view on ${rec!.doc}: ${errText(error)}`));
      try {
        rec = { ...rec, chat, tab: await this.#call(() => api.addDocTab!(chat, name, rec!.url)) };
        this.#log(`[feishu] task ${task}: "${name}" tab added to chat ${chat}`);
      } catch (error) {
        // 话题群（232050）等不支持标签页的群：记下，不再试
        if (error instanceof FeishuApiError && error.code === 232050) this.store.set(`tabsoff:${chat}`, '1');
        this.#log(`[feishu] task ${task}: could not add the "${name}" tab to chat ${chat}${isPermissionError(error) ? ' (needs im:chat or im:chat.tabs:write_only)' : ''}: ${errText(error)}`);
        const { tab: _tab, ...rest } = rec;
        rec = { ...rest, chat };
      }
    }
    this.store.set(key, JSON.stringify(rec));
    return true;
  }

  #taskDocRec(key: string): { doc: string; url: string; chat: string; tab?: string } | undefined {
    const raw = this.store.get(key);
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(raw) as { doc: string; url: string; chat: string; tab?: string };
    } catch {
      return undefined;
    }
  }

  /** 标签还在不在（列不出来时当作在，免得重复挂）。 */
  async #tabExists(chat: string, tab: string): Promise<boolean> {
    if (this.api.listChatTabs === undefined) return true;
    try {
      return (await this.#call(() => this.api.listChatTabs!(chat))).some((t) => t.id === tab);
    } catch {
      return true;
    }
  }

  /** 任务关闭：自动建的群（topics = chat）解散；手动绑定的群不动。 */
  async taskClosed(task: string): Promise<void> {
    const chat = this.store.get(`taskchat:${task}`);
    if (chat === undefined || this.store.get(`autochat:${chat}`) !== task) return;
    this.unbindChat(task);
    this.store.set(`autochat:${chat}`, undefined);
    this.store.set(`chatshared:${chat}`, undefined);
    try {
      if (this.api.deleteChat === undefined) throw new Error('this connection cannot delete chats');
      await this.#call(() => this.api.deleteChat!(chat));
      this.#log(`[feishu] task ${task} closed: chat ${chat} disbanded`);
    } catch (error) {
      this.#log(`[feishu] task ${task} closed but its chat ${chat} could not be disbanded${isPermissionError(error) ? ' (needs im:chat:delete and im:chat:operate_as_owner: ao setup feishu --add-scopes)' : ''}: ${errText(error)}`);
      // 解散不了：至少改名标记已结束
      try {
        await this.#call(() => this.api.renameChat?.(chat, `〔已结束〕${this.store.get(`chatname:${chat}`) ?? ''}`.slice(0, 60)) ?? Promise.resolve());
      } catch {
        // 忽略
      }
    }
  }

  /** 为这个任务自动建的专属群，且除了主人还没有别人在里面说过话（chatshared 未设）：当作私密场合（免 @、回复不拆“仅自己可见”）。 */
  #privateTaskChat(chat: string, task: string): boolean {
    return this.store.get(`autochat:${chat}`) === task && this.store.get(`chatshared:${chat}`) === undefined;
  }

  /** 任务绑定了共享群时，描述谁能看到发给这个任务的回复（见 Channel.audience）。 */
  audience(task: string): string | undefined {
    const chat = this.store.get(`taskchat:${task}`);
    if (chat === undefined) return undefined;
    // 自动建的专属群，还没有别人说过话：只有主人和机器人，不算共享群（与免 @ 用同一个判断）
    if (this.#privateTaskChat(chat, task)) return undefined;
    const members = Object.keys(JSON.parse(this.store.get(`member:${task}`) ?? '{}') as Record<string, unknown>).length;
    const everyone = this.store.get(`defaultrole:${task}`) !== undefined;
    return `the shared Feishu project group (everyone in the group sees it${members > 0 ? `; ${members} members have roles` : ''}${everyone ? '; all members have a default role' : ''})`;
  }

  /** 附件：上传成文件（longAs = doc 时先试云文档），发到卡片所在的地方（同一话题 / 群 / 单聊）。没有上传权限时发一张提示卡。 */
  async #sendAttachment(card: Card): Promise<void> {
    const a = card.attachment;
    if (a === undefined) return;
    const target = async (content: string, msgType: string): Promise<string> =>
      card.replyTo !== undefined ? this.#call(() => this.api.replyMessage(card.replyTo!, msgType, content, true)) : this.#deliver(card.taskKey, content, msgType);
    const asDoc = a.data === undefined && (a.as === 'doc' || (a.as === undefined && this.config.longAs === 'doc'));
    if (asDoc && (await this.#sendAsDoc(card, a, target))) return;
    // 图片（png / jpg / gif / webp，≤ 10 MB）：作为图片消息发，聊天里直接显示；上传失败时再按文件发
    if (a.data !== undefined && IMAGE_NAME_RE.test(a.name) && this.api.uploadImage !== undefined) {
      const bytes = Buffer.from(a.data, 'base64');
      if (bytes.byteLength > 0 && bytes.byteLength <= 10 * 1024 * 1024) {
        try {
          const key = await this.#call(() => this.api.uploadImage!(a.name, bytes));
          await target(JSON.stringify({ image_key: key }), 'image');
          return;
        } catch (error) {
          this.#log(`[feishu] image message failed, sending ${a.name} as a file instead: ${errText(error)}`);
        }
      }
    }
    try {
      if (this.api.uploadFile === undefined) throw new Error('this API cannot upload files');
      const bytes = a.data === undefined ? Buffer.from(a.text, 'utf8') : Buffer.from(a.data, 'base64');
      const key = await this.#call(() => this.api.uploadFile!(a.name, bytes));
      await target(JSON.stringify({ file_key: key }), 'file');
    } catch (error) {
      this.#log(`[feishu] attachment upload failed (grant "获取与上传图片或文件资源" im:resource): ${errText(error)}`);
      await target(JSON.stringify(buildCard({ severity: 'info', title: '完整内容没能作为文件发出', body: '需要给应用开通“获取与上传图片或文件资源”权限；完整内容请在 pi 里看。' })), 'interactive').catch(() => undefined);
    }
  }

  /** 卡片里的图片：先上传（im:resource），得到 image_key 再放进卡片。最多 4 张、每张 ≤ 10MB；失败的跳过并记日志。 */
  async #uploadImages(card: Card): Promise<string[]> {
    const images = (card.images ?? []).slice(0, 4);
    if (images.length === 0) return [];
    if (this.api.uploadImage === undefined) return [];
    const keys: string[] = [];
    for (const img of images) {
      if (img.data.byteLength === 0 || img.data.byteLength > 10 * 1024 * 1024) {
        this.#log(`[feishu] image ${img.name} skipped (${img.data.byteLength} bytes; feishu accepts up to 10MB)`);
        continue;
      }
      try {
        keys.push(await this.#call(() => this.api.uploadImage!(img.name, Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength))));
      } catch (error) {
        this.#log(`[feishu] image upload failed (grant "获取与上传图片或文件资源" im:resource): ${errText(error)}`);
        break;
      }
    }
    return keys;
  }

  /**
   * 长内容做成云文档：新建 docx、写入 markdown、给你开可管理权限、给卡片所在的群（绑定群 / 话题群）开可阅读权限，再发一张带链接的卡片。
   * 任何一步失败（群授权除外）返回 false，由调用方退回 .md 文件。
   */
  async #sendAsDoc(card: Card, a: { name: string; text: string; images?: { ref: string; name: string; data: string }[] }, target: (content: string, msgType: string) => Promise<string>): Promise<boolean> {
    if (this.api.createDoc === undefined || this.api.grantDoc === undefined) return false;
    const title = a.name.replace(/\.md$/i, '');
    let doc: { documentId: string; url: string; images?: DocImagesResult };
    // Markdown 里引用的本地图片（ao_share 一起发来的字节）：建文档时上传并替换对应的图片块
    const images = (a.images ?? []).map((i) => ({ ref: i.ref, name: i.name, data: Buffer.from(i.data, 'base64') }));
    try {
      doc = await this.#call(() => this.api.createDoc!(title, a.text, this.config.docFolderToken, images));
      // 可阅读范围：主人可管理；链接卡片发到哪个群就给哪个群可阅读；再按 docShare 设公开范围
      const chat = await this.#docChat(card);
      await applyDocShare(this.api, doc.documentId, { userOpenId: this.config.userOpenId, mode: this.config.docShare ?? 'chat', ...(chat === undefined ? {} : { chat }) }, (line) => this.#log(line), (fn) => this.#call(fn));
      this.#rememberDoc(doc.documentId, title, chat);
    } catch (error) {
      this.#log(`[feishu] cloud doc failed, sending a .md file instead (grant docx:document, docx:document.block:convert, docs:permission.member:create): ${errText(error)}`);
      return false;
    }
    try {
      const im = doc.images;
      const svgHint = im !== undefined && im.failed.some((f) => /\.svg$/i.test(f)) ? '；SVG 要先转成 PNG：在 hub 所在电脑安装 librsvg2-bin（sudo apt install librsvg2-bin），或在 SVG 旁边放一张同名的 PNG' : '';
      const note = im === undefined || im.failed.length === 0 ? '' : im.permission !== undefined ? `\n${im.failed.length} 张图片没能放进文档：${im.permission}。` : `\n${im.failed.length} 张图片没能放进文档（${im.failed.slice(0, 5).join('、')}${im.failed.length > 5 ? ' 等' : ''}${svgHint}）。`;
      await target(JSON.stringify(linkCard('完整内容', `「${title}」已保存为飞书云文档。${note}`, '打开文档', doc.url)), 'interactive');
    } catch (error) {
      this.#log(`[feishu] doc link card failed: ${errText(error)}`);
    }
    return true;
  }

  /** 文档链接卡片会发到的群（与 #sendAttachment 的 target 一致）：回复某条消息时是那条消息所在的群；绑定群的任务是那个群；话题群模式是话题群；单聊为 undefined。 */
  async #docChat(card: Card): Promise<string | undefined> {
    if (card.replyTo !== undefined && this.api.getMessage !== undefined) {
      try {
        const m = await this.#call(() => this.api.getMessage!(card.replyTo!));
        // 只认已知的群（话题群、绑定了任务的群）；其他（单聊）不授权
        if (m?.chatId !== undefined) return m.chatId === this.config.groupChatId || this.store.get(`chattask:${m.chatId}`) !== undefined ? m.chatId : undefined;
      } catch (error) {
        this.#log(`[feishu] could not look up the chat of message ${card.replyTo}: ${errText(error)}`);
      }
    }
    const shared = card.taskKey === undefined ? undefined : this.store.get(`taskchat:${card.taskKey}`);
    if (shared !== undefined) return shared;
    const mode = this.#topicMode();
    if (mode === 'group' && (card.taskKey !== undefined || card.replyTo !== undefined)) return this.config.groupChatId;
    return undefined;
  }

  /** 记下建过的云文档（scripts/feishu-reshare-docs.ts 据此重新应用分享设置）：doc:<ID> → {title, chat, at}，doc:index 最多 500 个。 */
  #rememberDoc(documentId: string, title: string, chat: string | undefined): void {
    this.store.set(`doc:${documentId}`, JSON.stringify({ title, ...(chat === undefined ? {} : { chat }), at: this.#now() }));
    const index = (JSON.parse(this.store.get('doc:index') ?? '[]') as string[]).filter((x) => x !== documentId);
    index.push(documentId);
    this.store.set('doc:index', JSON.stringify(index.slice(-500)));
  }

  /** 节流（每用户每秒最多 rateLimitPerSecond 次）并在 230020 时退避重试。 */
  async #call<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const now = this.#now();
      const wait = this.#nextSlot - now;
      this.#nextSlot = Math.max(now, this.#nextSlot) + this.#intervalMs;
      if (wait > 0) await this.#sleep(wait);
      try {
        return await fn();
      } catch (error) {
        if (error instanceof FeishuApiError && (error.code === FeishuCodes.rateLimited || error.code === FeishuCodes.frequencyLimit) && attempt < this.#maxRetries) {
          const backoff = 1000 * 2 ** attempt;
          this.#log(`[feishu] rate limited (${error.code}); retry ${attempt + 1}/${this.#maxRetries} in ${backoff}ms`);
          await this.#sleep(backoff);
          continue;
        }
        throw error;
      }
    }
  }

  async #maybeUrgent(kind: CardKind, card: Card, messageId: string): Promise<void> {
    const u = this.config.urgent;
    if (u?.enabled !== true) return;
    if (!(u.kinds ?? ['error']).includes(kind) && card.urgent !== true) return;
    const key = `urgent:${kind}`;
    const last = this.store.get(key);
    const now = this.#now();
    if (last !== undefined && now - Number(last) < URGENT_INTERVAL_MS) {
      this.#log(`[feishu] urgent for ${kind} skipped (at most once per hour)`);
      return;
    }
    this.store.set(key, String(now));
    try {
      await this.#call(() => this.api.urgentApp(messageId, [this.config.userOpenId]));
    } catch (error) {
      this.#log(`[feishu] urgent failed: ${errText(error)}`);
    }
  }

  // -------------------------------------------------------------------------
  // 回调：按钮与消息

  /** 卡片按钮回调；必须在 3 秒内返回。每次都记一行用时（[feishu] card action <种类> answered in <ms>ms）。 */
  async handleCardAction(evt: CardActionEvent): Promise<CardActionResponse> {
    const started = Date.now();
    const v = evt.value;
    const kind = typeof v['ao'] === 'string' ? 'ao' : typeof v['cmd'] === 'string' ? 'command' : v['approval'] !== undefined ? 'approval' : v['question'] !== undefined ? 'question' : v['review'] !== undefined ? 'review' : 'other';
    try {
      return await this.#cardAction(evt);
    } finally {
      this.#log(`[feishu] card action ${kind} answered in ${Date.now() - started}ms`);
    }
  }

  async #cardAction(evt: CardActionEvent): Promise<CardActionResponse> {
    const owner = this.#allowed.has(evt.operatorOpenId);
    // 控制台按钮（ao 命令）：只有主人能点；等于主人在这张卡所在的地方发“ao <命令>”（任务卡限在这个任务）
    if (typeof evt.value['ao'] === 'string') {
      if (!owner) return { toast: { type: 'error', content: '只有任务主人可以用' } };
      const args = evt.value['ao'].trim();
      const meta = evt.messageId === undefined ? undefined : this.#meta(evt.messageId);
      const context: MessageContext = {};
      // 卡片所在群绑定了任务：就是这个任务（群里只有这一个任务）；否则看卡片自己属于哪个任务
      const bound = evt.chatId === undefined ? undefined : this.store.get(`chattask:${evt.chatId}`);
      const task = bound ?? meta?.taskKey;
      if (task !== undefined) context.task = task;
      // 卡片在有别人的群里（共享项目群）：结果同样按“只贴这个任务的内容”处理
      if (evt.chatId !== undefined && bound !== undefined && !this.#privateTaskChat(evt.chatId, bound)) context.sharedChat = true;
      void this.#messageCb?.(evt.operatorOpenId, `ao ${args}`, context).catch((error: unknown) => this.#log(`[feishu] ao button failed: ${errText(error)}`));
      return { toast: { type: 'info', content: /--yes$/.test(args) ? '已确认，正在执行' : `ao ${args.replace(/\s+\S{12,}$/, '')}`.slice(0, 40) } };
    }
    // 指令按钮（交接卡）：只有主人能点；按机器人菜单的方式执行，限在这张卡所属的任务
    if (typeof evt.value['cmd'] === 'string') {
      const text = MENU_TEXT[evt.value['cmd']];
      if (!owner) return { toast: { type: 'error', content: '只有任务主人可以用' } };
      if (text === undefined) return { toast: { type: 'warning', content: '这个按钮已不支持' } };
      const task = evt.messageId === undefined ? undefined : this.#meta(evt.messageId)?.taskKey;
      void this.#messageCb?.(evt.operatorOpenId, text, task === undefined ? {} : { task }).catch((error: unknown) => this.#log(`[feishu] command button failed: ${errText(error)}`));
      return { toast: { type: 'success', content: `已执行：${text}` } };
    }
    // 审批按钮：只有主人能批（群里的协作者也不行）
    if (evt.value['approval'] !== undefined && !owner) {
      this.#log(`[feishu] rejected approval button from ${evt.operatorOpenId} (not the owner)`);
      return { toast: { type: 'error', content: '只有任务主人可以审批' } };
    }
    let actor: { name: string } | undefined;
    if (!owner) {
      // 协作者：只能回答自己被授权的那个任务的提问、处理审阅卡
      const task = evt.messageId === undefined ? undefined : this.#meta(evt.messageId)?.taskKey;
      const role = task === undefined ? undefined : this.#role(task, evt.operatorOpenId);
      if (role === undefined || RANK[role] < RANK.collaborator) {
        this.#log(`[feishu] rejected card action from ${evt.operatorOpenId} (${role ?? 'not a member'})`);
        return { toast: { type: 'error', content: role === 'viewer' ? '你只有查看权限，需要任务主人授权协作' : '只有本人可以操作' } };
      }
      actor = { name: this.store.get(`name:${evt.operatorOpenId}`) ?? evt.operatorOpenId.slice(0, 10) };
    }
    const { token, ...value } = evt.value;
    const entry = typeof token === 'string' ? this.#token(token) : undefined;
    const ref = value['approval'] ?? value['question'] ?? value['review'];
    if (typeof token !== 'string' || entry === undefined || entry.expiresAt < this.#now() || (entry.approval.length > 0 && entry.approval !== ref)) {
      return { toast: { type: 'warning', content: '按钮已失效，请在 pi 中处理' } };
    }
    this.store.set(`token:${token}`, undefined); // 一次性
    const cb = this.#actionCb;
    if (cb === undefined) return { toast: { type: 'error', content: 'hub 未就绪，请在 pi 中处理' } };
    // 卡片的后续状态（已同意、正在执行、已执行）由 hub 原地更新；这里只回 toast
    const pending = cb(actor === undefined ? value : { ...value, via: `feishu:${actor.name}` }, evt.operatorOpenId);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), this.#actionTimeoutMs);
    });
    try {
      const status = await Promise.race([pending, timeout]);
      if (status === 'timeout') {
        void pending.catch((error: unknown) => this.#log(`[feishu] action failed: ${errText(error)}`));
        return { toast: { type: 'info', content: '已收到，正在处理' } };
      }
      if (status === 'approved') return { toast: { type: 'success', content: '已同意，正在执行' } };
      if (status === 'denied') return { toast: { type: 'success', content: '已拒绝' } };
      if (status === 'expired') return { toast: { type: 'warning', content: '这条审批已经过期或撤回' } };
      if (status === 'question:sent') return { toast: { type: 'success', content: '已提交，pi 收到后会更新这张卡片' } };
      if (status === 'question:closed') return { toast: { type: 'info', content: '这个问题已经回答过了' } };
      if (status === 'question:expired') return { toast: { type: 'warning', content: 'pi 会话已关闭，提问已失效' } };
      if (status?.startsWith('question:invalid:') === true) return { toast: { type: 'warning', content: status.slice('question:invalid:'.length) } };
      // 成员审阅卡：hub 返回 review:<给人看的结果>
      if (status?.startsWith('review:') === true) return { toast: { type: 'info', content: status.slice('review:'.length).slice(0, 100) } };
      return { toast: { type: 'info', content: status === undefined ? '无法处理此按钮' : `已处理（${status}）` } };
    } catch (error) {
      this.#log(`[feishu] action failed: ${errText(error)}`);
      return { toast: { type: 'error', content: `处理失败：${errText(error).slice(0, 80)}` } };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async handleMessage(evt: MessageEvent): Promise<void> {
    const owner = this.#allowed.has(evt.senderOpenId);
    const boundTask = evt.chatType === 'group' ? this.store.get(`chattask:${evt.chatId}`) : undefined;
    if (evt.senderType === 'app') return; // 机器人（包括我们自己）的消息
    // 绑定群里的成员：记下他属于哪些任务（机器人菜单里的“状态”只给他看这些任务）
    if (!owner && boundTask !== undefined) this.#noteMemberTask(evt.senderOpenId, boundTask);
    // 自动建的任务专属群里有别人发言了：从此按共享群处理（要 @ 才触发）
    const autoChat = evt.chatType === 'group' && boundTask !== undefined && this.store.get(`autochat:${evt.chatId}`) === boundTask;
    if (autoChat && !owner && evt.senderType !== 'app' && this.store.get(`chatshared:${evt.chatId}`) === undefined) {
      this.store.set(`chatshared:${evt.chatId}`, evt.senderOpenId);
      this.#log(`[feishu] task chat ${evt.chatId}: someone else spoke, messages there now need an @ again`);
    }
    // 群里没有 @ 机器人的消息：只记下来（已绑定任务的群、私人话题群），不触发
    // 只有你和机器人的群（配置的 groupChatId；自动建的任务专属群，还没有别人发过言）：你发的消息不用 @ 也处理；共享的项目群里必须 @
    const privateGroup = owner && (evt.chatId === this.config.groupChatId || (boundTask !== undefined && this.#privateTaskChat(evt.chatId, boundTask)));
    if (evt.chatType === 'group' && !privateGroup && !this.#mentionsUs(evt)) {
      if ((boundTask !== undefined || evt.chatId === this.config.groupChatId) && !this.#seenMessages.has(evt.messageId)) {
        this.#seenMessages.add(evt.messageId);
        this.#remember(evt);
      }
      return;
    }

    // 不是你：只有在绑定了任务的群里才处理（群成员对这个任务有查看权限）
    if (!owner && boundTask === undefined) {
      // 打印 open_id 和 chat_id，供首次配置时抄写（见 docs/feishu.md）
      this.#log(`[feishu] ignored message from non-whitelisted ${evt.senderOpenId} (chat_type=${evt.chatType} chat_id=${evt.chatId})`);
      return;
    }
    if (owner && evt.chatType === 'group' && evt.chatId !== this.config.groupChatId && boundTask === undefined) this.#log(`[feishu] message in group chat_id=${evt.chatId} (not the configured groupChatId; say "bind <task>" here to share a task with this group)`);
    if (this.#seenMessages.has(evt.messageId)) return; // 重推去重
    this.#seenMessages.add(evt.messageId);
    if (this.#seenMessages.size > 1000) this.#seenMessages.delete(this.#seenMessages.values().next().value as string);
    const task = boundTask ?? (evt.rootId === undefined ? undefined : this.store.get(`topicroot:${evt.rootId}`));
    const resources = evt.resources ?? [];
    // 每条消息记一行：排查“发了没反应”时能看出卡在哪一步
    this.#log(`[feishu] message ${evt.messageType} in ${evt.chatType}${evt.rootId === undefined ? '' : ' thread'}${task === undefined ? '' : ` (task ${task})`}${owner ? '' : ` from member ${evt.senderOpenId.slice(0, 12)}`}: ${evt.text === undefined ? (resources.length === 0 ? 'no text, ignored' : resources.map((r) => r.kind).join('+')) : `${evt.text.length} chars${resources.length === 0 ? '' : ` + ${resources.map((r) => r.kind).join('+')}`}`}`);
    // 记下见过的名字（@ 提及里带名字），以后显示名字而不是 ID
    for (const m of evt.mentions ?? []) this.#rememberName(m.openId, m.name);
    if ((evt.text === undefined || evt.text.trim().length === 0) && resources.length === 0) return;
    // 主人：给人设备注名（之后所有地方都用它，飞书里的名字不再覆盖）/ 取消备注
    const aliasCmd = owner ? /^(un)?alias(?:\s+([\s\S]*))?$/i.exec((evt.text ?? '').trim()) : null;
    if (aliasCmd !== null) {
      const reply = async (title: string, body: string): Promise<void> => {
        const content = JSON.stringify(buildCard({ severity: 'info', title, body }));
        await (evt.chatType === 'group' ? this.#call(() => this.api.replyMessage(evt.messageId, 'interactive', content, evt.rootId !== undefined)) : this.#sendTo('open_id', evt.senderOpenId, content)).catch((error: unknown) => this.#log(`[feishu] alias reply failed: ${errText(error)}`));
      };
      const target = (evt.mentions ?? [])[0];
      if (target === undefined) {
        await reply('给谁备注？', '用法：@我 alias @某人 新名字；@我 unalias @某人');
        return;
      }
      if (aliasCmd[1] !== undefined) {
        this.store.set(`alias:${target.openId}`, undefined);
        // 恢复飞书里的名字：重新拉一次名单（按一次改名处理，成员表和 hub 的记录跟着改回）
        await this.refreshNames({ force: true });
        await reply('已取消备注', `以后用飞书里的名字：${this.store.get(`name:${target.openId}`) ?? target.name}`);
        return;
      }
      let alias = aliasCmd[2] ?? '';
      for (const m of evt.mentions ?? []) alias = alias.split(`@${m.name}`).join('').split(`@${this.store.get(`name:${m.openId}`) ?? m.name}`).join('');
      alias = alias.replace(/@\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
      if (alias.length === 0) {
        await reply('备注名是什么？', `用法：@我 alias @${target.name} 新名字`);
        return;
      }
      const before = this.store.get(`name:${target.openId}`) ?? target.name;
      this.store.set(`alias:${target.openId}`, alias);
      this.#setName(target.openId, alias);
      await reply('已设置备注名', `${before} → ${alias}。状态板、进度卡、审阅卡和提交作者都会用这个名字；“@我 unalias @${alias}”恢复用飞书里的名字。`);
      return;
    }
    // 命令速查表：发 PDF 到这里（主人和成员都能要）
    if (/^cheatsheet$/i.test((evt.text ?? '').trim())) {
      await this.#sendCheatsheet(evt);
      return;
    }
    // 主人：立即刷新群成员的名字（平时每 30 分钟一次）
    if (owner && /^names$/i.test((evt.text ?? '').trim())) {
      const r = await this.refreshNames({ force: true });
      const body = r.changed.length > 0 ? `有 ${r.changed.length} 人改了名：${r.changed.map((c) => `${c.from} → ${c.to}`).join('、')}` : `没有人改名（查了 ${r.chats} 个群）。名字显示成“用户123456”的，是本人在飞书里还没设置名字。`;
      const content = JSON.stringify(buildCard({ severity: 'info', title: '已刷新名字', body }));
      await (evt.chatType === 'group' ? this.#call(() => this.api.replyMessage(evt.messageId, 'interactive', content, evt.rootId !== undefined)) : this.#sendTo('open_id', evt.senderOpenId, content)).catch((error: unknown) => this.#log(`[feishu] refresh names reply failed: ${errText(error)}`));
      return;
    }
    const context: MessageContext = {};
    if ((evt.mentions?.length ?? 0) > 0) context.mentions = evt.mentions!.map((m) => ({ id: m.openId, name: this.store.get(`alias:${m.openId}`) ?? m.name }));
    if (evt.mentionAll === true) context.mentionAll = true;
    const name = this.store.get(`name:${evt.senderOpenId}`);
    if (name !== undefined) context.senderName = name;
    if (task !== undefined) context.task = task;
    // 你自己在话题群里开的话题（不属于任何任务）：回复发回这个话题，而不是单聊
    else if (evt.chatType === 'group') context.replyTo = evt.rootId ?? evt.messageId;
    let discussionMedia: HistoryMedia[] = [];
    if (evt.chatType === 'group') {
      context.chat = evt.chatId;
      if (evt.rootId !== undefined) context.root = evt.rootId;
      // 上一次 @ 之后群里的讨论，随这条指令一起交出去
      const discussion = this.#discussion(evt.chatId);
      if (discussion.length > 0) context.history = discussion;
      discussionMedia = this.#discussionMedia(evt.chatId);
      this.store.set(`lasttrigger:${evt.chatId}`, this.store.get(`historyseq:${evt.chatId}`) ?? '0');
    }
    if (!owner) {
      context.member = true;
      context.role = task === undefined ? 'viewer' : this.#role(task, evt.senderOpenId);
    }
    if (evt.chatType === 'group' && !privateGroup) context.sharedChat = true;
    // 消息 ID：交给 pi / agent 时加表情标记、进度卡发到同一个地方
    context.messageId = evt.messageId;
    this.#incoming.set(evt.messageId, { ...(task === undefined ? {} : { task }), ...(context.replyTo === undefined ? {} : { replyTo: context.replyTo }) });
    if (this.#incoming.size > 200) this.#incoming.delete(this.#incoming.keys().next().value as string);
    // 图片、文件、语音：下载（语音转成文字）；引用的消息：带上它的内容
    const text = await this.#inbound(evt, context, task ?? (evt.chatType === 'group' ? `chat-${evt.chatId}` : 'dm'), discussionMedia);
    if (text === undefined) return;
    await this.#quote(evt, context);
    await this.#messageCb?.(evt.senderOpenId, text, context);
  }

  /**
   * 消息里的资源：语音识别成文字（“（语音）…”），图片 / 文件 / 视频下载到 mediaDir（每个最多 20 MB），放进 context.media。
   * 返回要交出去的文字；undefined 表示没有可交的内容（已经用小卡片告诉发送人原因）。
   */
  async #inbound(evt: MessageEvent, context: MessageContext, group: string, discussion: HistoryMedia[]): Promise<string | undefined> {
    let text = evt.text?.trim() ?? '';
    const resources = evt.resources ?? [];
    const problems: string[] = [];
    let permission = false;
    const audio = resources.find((r) => r.kind === 'audio');
    if (audio !== undefined) {
      const r = await this.#transcribe(evt.messageId, audio.key);
      if ('error' in r) {
        await this.#hint(evt.messageId, '没能听懂这条语音', r.error);
        return undefined;
      }
      text = `（语音）${r.text}`;
    }
    const media: InboundMedia[] = [];
    const files = resources.filter((r) => r.kind !== 'audio');
    const wanted = [...files.slice(0, MAX_RESOURCES_PER_MESSAGE).map((r) => ({ ...r, msg: evt.messageId, fromDiscussion: false })), ...discussion.map((r) => ({ ...r, fromDiscussion: true }))];
    if (files.length > MAX_RESOURCES_PER_MESSAGE) problems.push(`一条消息最多接收 ${MAX_RESOURCES_PER_MESSAGE} 个图片或文件，其余的没有下载。`);
    if (wanted.length > 0 && (this.#mediaDir === undefined || this.api.downloadResource === undefined)) {
      this.#log('[feishu] incoming image/file ignored: this hub has no media directory or the API cannot download');
      if (files.length > 0) problems.push('这个 hub 不能接收图片和文件。');
    } else {
      for (const r of wanted) {
        try {
          media.push(await this.#download(r.msg, r, group, r.fromDiscussion));
        } catch (error) {
          if (r.fromDiscussion) {
            this.#log(`[feishu] discussion ${r.kind} not downloaded: ${errText(error)}`);
            if (isPermissionError(error)) permission = true;
            continue;
          }
          if (error instanceof ResourceTooLargeError) problems.push(`${resourceLabel(r)} 超过 ${MAX_MEDIA_BYTES / 1_048_576} MB，没有接收。`);
          else if (isPermissionError(error)) permission = true;
          else problems.push(`${resourceLabel(r)} 没能下载：${errText(error).slice(0, 120)}`);
          this.#log(`[feishu] ${r.kind} download failed${isPermissionError(error) ? ' (grant "获取与上传图片或文件资源" im:resource)' : ''}: ${errText(error)}`);
        }
      }
    }
    if (permission) problems.unshift(RESOURCE_PERMISSION_HINT);
    if (problems.length > 0) await this.#hint(evt.messageId, '图片或文件没能接收', problems.join('\n'));
    if (media.length > 0) context.media = media;
    const own = media.filter((m) => m.fromDiscussion !== true);
    if (text.length === 0) {
      if (own.length === 0) return undefined;
      const images = own.filter((m) => m.kind === 'image').length;
      const others = own.length - images;
      text = `（发来 ${[images > 0 ? `${images} 张图片` : '', others > 0 ? `${others} 个文件` : ''].filter((x) => x.length > 0).join('、')}）`;
    }
    return text;
  }

  async #download(messageId: string, r: MessageResource, group: string, fromDiscussion: boolean): Promise<InboundMedia> {
    const got = await this.#call(() => this.api.downloadResource!(messageId, r.key, r.kind === 'image' ? 'image' : 'file', MAX_MEDIA_BYTES));
    if (got.data.length > MAX_MEDIA_BYTES) throw new ResourceTooLargeError(MAX_MEDIA_BYTES);
    const mime = sniffMime(got.data, got.mime, r.name);
    const name = safeFileName(r.name, `${r.kind === 'image' ? 'image' : 'file'}-${safeFileName(r.key.slice(-10), 'x')}${extForMime(mime)}`);
    const path = saveMedia(this.#mediaDir!, group, name, got.data, new Date(this.#now()));
    this.#log(`[feishu] saved ${r.kind} ${fmtSize(got.data.length)} → ${path}`);
    return { kind: r.kind === 'image' ? 'image' : r.kind === 'media' ? 'media' : 'file', path, name, mime, size: got.data.length, ...(fromDiscussion ? { fromDiscussion: true } : {}) };
  }

  /** 语音消息 → 文字：下载 opus，转成 16k PCM（ffmpeg），飞书语音识别。 */
  async #transcribe(messageId: string, key: string): Promise<{ text: string } | { error: string }> {
    const haveLocal = this.#localAsr !== undefined && this.#localAsrReady();
    const localOnly = (this.config.asr ?? 'local') === 'local' && haveLocal;
    // 默认用本地识别但还没装：第一次收到语音时提示安装命令（只提示一次），这次先用飞书识别
    if ((this.config.asr ?? 'local') === 'local' && !haveLocal && this.#asrInstallHint !== undefined && this.store.get('asr:hinted') !== '1') {
      this.store.set('asr:hinted', '1');
      await this.#hint(
        messageId,
        '语音识别：建议装本地识别',
        `这台机器还没装本地语音识别，这条先用飞书的识别（它有调用频率限制，忙的时候会失败）。\n在 hub 所在的机器上运行一次：\n\`${this.#asrInstallHint}\`\n装好后语音都在本机识别（约 500 MB，CPU 即可），不用重启。`,
      );
    }
    if (this.api.downloadResource === undefined || (this.api.speechToText === undefined && !haveLocal)) return { error: '这个连接不支持语音识别，请改发文字。' };
    let opus: Buffer;
    try {
      opus = (await this.#call(() => this.api.downloadResource!(messageId, key, 'file', MAX_MEDIA_BYTES))).data;
    } catch (error) {
      this.#log(`[feishu] voice download failed${isPermissionError(error) ? ' (grant "获取与上传图片或文件资源" im:resource)' : ''}: ${errText(error)}`);
      return { error: isPermissionError(error) ? RESOURCE_PERMISSION_HINT : `语音没能下载：${errText(error).slice(0, 120)}` };
    }
    let pcm: Buffer | undefined;
    try {
      pcm = await this.#transcode(opus);
    } catch (error) {
      this.#log(`[feishu] voice transcode failed: ${errText(error)}`);
      return { error: `语音转码失败：${errText(error).slice(0, 120)}` };
    }
    if (pcm === undefined) {
      this.#log('[feishu] voice message needs ffmpeg on PATH (opus → 16k PCM for speech_to_text); install ffmpeg on the hub machine');
      return { error: '识别语音需要 hub 所在的机器装有 ffmpeg（在 PATH 里）；现在请改发文字。' };
    }
    const local = async (why: string): Promise<{ text: string } | { error: string }> => {
      try {
        const text = (await this.#localAsr!(pcm)).trim();
        this.#log(`[feishu] voice recognized locally (${why}): ${text.length} chars`);
        return text.length === 0 ? { error: '没有识别出文字，请重说一次或改发文字。' } : { text };
      } catch (error) {
        this.#log(`[feishu] local asr failed: ${errText(error)}`);
        return { error: `本地语音识别失败：${errText(error).slice(0, 120)}` };
      }
    };
    if (localOnly || this.api.speechToText === undefined) return local('asr=local');
    try {
      const text = (await this.#call(() => this.api.speechToText!(pcm))).trim();
      if (text.length === 0) return { error: '没有识别出文字，请重说一次或改发文字。' };
      return { text };
    } catch (error) {
      this.#log(`[feishu] speech_to_text failed${isPermissionError(error) ? ' (grant "语音识别" speech_to_text:speech)' : ''}: ${errText(error)}`);
      // 飞书识别不可用（限流、权限、免费版）：有本地识别就用它
      if (haveLocal) return local(error instanceof FeishuApiError ? `feishu ${error.code}` : 'feishu failed');
      if (error instanceof FeishuApiError && error.code === FeishuCodes.frequencyLimit) return { error: '飞书语音识别现在太忙（调用频率超限），请过一会儿再发，或改发文字。' };
      return { error: isPermissionError(error) ? '需要给应用开通“语音识别”权限（speech_to_text:speech），发布新版本后生效。' : `语音识别失败：${errText(error).slice(0, 120)}` };
    }
  }

  /**
   * 引用回复：被引用的是我们发的卡片 → context.quotedRef（hub 查发件箱）；是别人的消息 → 读出文字放进 context.quoted。
   * 话题里的普通回复（parent 就是话题根）不算引用。
   */
  async #quote(evt: MessageEvent, context: MessageContext): Promise<void> {
    const parent = evt.parentId;
    if (parent === undefined || parent === evt.messageId) return;
    if (evt.threadId !== undefined && parent === evt.rootId) return;
    if (this.#meta(parent) !== undefined) {
      context.quotedRef = parent;
      return;
    }
    if (this.api.getMessage === undefined) return;
    try {
      const m = await this.#call(() => this.api.getMessage!(parent));
      if (m === undefined) return;
      const text = parseText(m.messageType, m.content) ?? (m.messageType === 'interactive' ? '[卡片]' : m.messageType === 'image' ? '[图片]' : m.messageType === 'file' ? '[文件]' : `[${m.messageType}]`);
      const from = m.senderType === 'app' ? '机器人' : m.senderId === undefined ? undefined : this.store.get(`name:${m.senderId}`);
      context.quoted = { text: text.slice(0, 2_000), ...(from === undefined ? {} : { from }) };
    } catch (error) {
      this.#log(`[feishu] quoted message ${parent} not readable: ${errText(error)}`);
    }
  }

  /** 回复发送人一张小提示卡（引用他的消息）。 */
  async #hint(messageId: string, title: string, body: string): Promise<void> {
    try {
      await this.#call(() => this.api.replyMessage(messageId, 'interactive', JSON.stringify(buildCard({ severity: 'warn', title, body })), false));
    } catch (error) {
      this.#log(`[feishu] hint card failed: ${errText(error)}`);
    }
  }

  // -------------------------------------------------------------------------
  // 处理中 / 已完成（表情回复）与进度卡

  /** 消息已交给 pi 或 agent：加“马上就做”表情。 */
  async acknowledge(messageId: string): Promise<void> {
    if (this.api.addReaction === undefined || this.#reactions.has(messageId)) return;
    try {
      const id = await this.#call(() => this.api.addReaction!(messageId, WORKING_EMOJI));
      if (id.length > 0) this.#reactions.set(messageId, id);
      if (this.#reactions.size > 500) this.#reactions.delete(this.#reactions.keys().next().value as string);
    } catch (error) {
      this.#log(`[feishu] reaction failed (needs im:message or im:message.reactions:write_only): ${errText(error)}`);
    }
  }

  /** 回答发出后：去掉“马上就做”，加“完成”。 */
  async #markDone(messageIds: readonly string[]): Promise<void> {
    if (this.api.addReaction === undefined) return;
    for (const id of new Set(messageIds)) {
      const working = this.#reactions.get(id);
      this.#reactions.delete(id);
      this.#incoming.delete(id);
      try {
        if (working !== undefined) await this.#call(() => this.api.deleteReaction?.(id, working) ?? Promise.resolve());
        await this.#call(() => this.api.addReaction!(id, DONE_EMOJI));
      } catch (error) {
        this.#log(`[feishu] done reaction failed: ${errText(error)}`);
      }
    }
  }

  /** 进度卡（progress = card）：第一次发一张“处理中…”，之后原地更新成最新一步（至少隔 3 秒）。 */
  /**
   * 子 agent 状态板：每个任务一张卡片，在任务话题或绑定群里原地更新（至少隔 3 秒，期间的变化合并到下一次）。
   * 上一张卡上的子 agent 都已结束超过 30 分钟时另起一张（不在旧消息上改，免得被刷上去看不到）。配置 subagents: off 时不发。
   */
  async subagents(task: string, items: readonly SubagentItem[]): Promise<void> {
    if (this.config.subagents === 'off') return;
    const st = this.#boards.get(task) ?? { pending: undefined as readonly SubagentItem[] | undefined, busy: false, at: 0 };
    this.#boards.set(task, st);
    st.pending = items;
    if (st.busy) return;
    st.busy = true;
    try {
      while (st.pending !== undefined) {
        const wait = PROGRESS_INTERVAL_MS - (this.#now() - st.at);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const list = st.pending;
        st.pending = undefined;
        st.at = this.#now();
        const card = subagentCard(task, list, this.#now());
        const key = `subagentcard:${task}`;
        const prev = JSON.parse(this.store.get(key) ?? 'null') as { ref: string; quietSince?: number } | null;
        const running = list.some((x) => x.state === 'running');
        try {
          if (prev !== null && (prev.quietSince === undefined || this.#now() - prev.quietSince < 30 * 60_000)) {
            const ref = (await this.update(prev.ref, card)) ?? prev.ref;
            this.store.set(key, JSON.stringify({ ref, ...(running ? {} : { quietSince: prev.quietSince ?? this.#now() }) }));
          } else {
            // 新的一轮：只列这次的（运行中的和刚结束的）
            const fresh = prev === null ? list : list.filter((x) => x.state === 'running' || (x.endedAt ?? 0) > (prev.quietSince ?? 0));
            const ref = await this.send(subagentCard(task, fresh.length > 0 ? fresh : list, this.#now()));
            if (ref !== undefined) this.store.set(key, JSON.stringify({ ref, ...(running ? {} : { quietSince: this.#now() }) }));
          }
        } catch (error) {
          this.#log(`[feishu] subagent card failed: ${errText(error)}`);
        }
      }
    } finally {
      st.busy = false;
    }
  }

  readonly #boards = new Map<string, { pending: readonly SubagentItem[] | undefined; busy: boolean; at: number }>();

  /**
   * 成员 agent 状态板：绑定群里一张卡片，第一次发出时设为群置顶（不行就 Pin），之后原地更新；renew 时重新发一张并置顶。
   * 同一张卡至少隔 3 秒更新一次（期间的变化合并到下一次）。
   */
  async memberBoard(task: string, card: Card, opts: { renew?: boolean } = {}): Promise<void> {
    const chat = this.store.get(`taskchat:${task}`);
    if (chat === undefined) return;
    const st = this.#memberBoards.get(task) ?? { pending: undefined as Card | undefined, renew: false, busy: false, at: 0 };
    this.#memberBoards.set(task, st);
    st.pending = card;
    if (opts.renew === true) st.renew = true;
    if (st.busy) return;
    st.busy = true;
    try {
      while (st.pending !== undefined) {
        const wait = PROGRESS_INTERVAL_MS - (this.#now() - st.at);
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const c = st.pending;
        const renew = st.renew;
        st.pending = undefined;
        st.renew = false;
        st.at = this.#now();
        const key = `memberboard:${task}`;
        const prev = JSON.parse(this.store.get(key) ?? 'null') as { ref: string; chat: string } | null;
        try {
          if (prev !== null && prev.chat === chat && !renew) {
            const ref = (await this.update(prev.ref, c)) ?? prev.ref;
            if (ref !== prev.ref) {
              this.store.set(key, JSON.stringify({ ref, chat }));
              await this.#pinBoard(chat, ref); // 超过更新期限换了新消息：重新置顶
            }
          } else {
            const ref = await this.send({ ...c, taskKey: task });
            if (ref !== undefined) {
              this.store.set(key, JSON.stringify({ ref, chat }));
              await this.#pinBoard(chat, ref);
            }
          }
        } catch (error) {
          this.#log(`[feishu] member board failed: ${errText(error)}`);
        }
      }
    } finally {
      st.busy = false;
    }
  }

  readonly #memberBoards = new Map<string, { pending: Card | undefined; renew: boolean; busy: boolean; at: number }>();

  /** 任务状态卡置顶在哪个群：绑定了普通群（不是话题群）时就是那个群；子 agent、作业、待审批都合进这张卡。 */
  boardChat(task: string): string | undefined {
    const chat = this.store.get(`taskchat:${task}`);
    if (chat === undefined || chat === this.config.groupChatId) return undefined;
    return chat;
  }

  hasBoard(task: string): boolean {
    return this.store.get(`memberboard:${task}`) !== undefined;
  }

  /** 群置顶；不行就 Pin；都不行记日志（缺权限时写明）。 */
  async #pinBoard(chat: string, ref: string): Promise<void> {
    try {
      if (this.api.putTopNotice === undefined) throw new Error('this API cannot set a top notice');
      await this.#call(() => this.api.putTopNotice!(chat, ref));
      return;
    } catch (error) {
      this.#log(`[feishu] member board: group top notice failed (needs a chat-update scope such as im:chat, and the group may restrict pinning to owners/admins): ${errText(error)}`);
    }
    try {
      if (this.api.pinMessage === undefined) return;
      await this.#call(() => this.api.pinMessage!(ref));
    } catch (error) {
      this.#log(`[feishu] member board: pin failed (needs im:message.pins:write_only or im:message): ${errText(error)}`);
    }
  }

  async progress(messageId: string, text: string, opts: { force?: boolean; title?: string } = {}): Promise<void> {
    // 主人的 pi：配置了进度卡才显示；群成员的后台 agent：总是显示（force）
    if (this.config.progress !== 'card' && opts.force !== true) return;
    const place = this.#incoming.get(messageId);
    if (place === undefined) return;
    const now = this.#now();
    const cur = this.#progress.get(messageId);
    if (cur !== undefined && (cur.sending !== undefined || now - cur.at < PROGRESS_INTERVAL_MS)) return;
    const card: Card = { severity: 'info', kind: 'progress', title: opts.title ?? 'pi 处理中…', body: text.trim().slice(0, 600) || '…', ...(place.task === undefined ? {} : { taskKey: place.task }) };
    const entry = cur ?? { at: now };
    entry.at = now;
    this.#progress.set(messageId, entry);
    if (this.#progress.size > 200) this.#progress.delete(this.#progress.keys().next().value as string);
    entry.sending = (async () => {
      try {
        if (entry.ref !== undefined) {
          entry.ref = (await this.update(entry.ref, card)) ?? entry.ref;
          return;
        }
        const content = JSON.stringify(buildCard(card));
        const id = place.replyTo !== undefined ? await this.#call(() => this.api.replyMessage(place.replyTo!, 'interactive', content, true)) : await this.#deliver(place.task, content);
        this.#putMeta(id, { sentAt: this.#now(), hash: hash(content), ...(place.task === undefined ? {} : { taskKey: place.task }) });
        entry.ref = id;
      } catch (error) {
        this.#log(`[feishu] progress card failed: ${errText(error)}`);
      }
    })();
    try {
      await entry.sending;
    } finally {
      entry.sending = undefined;
    }
  }

  /** 回答卡：有进度卡时把它更新成回答（返回消息 ID）；没有或更新失败时 undefined（照常发新卡）。 */
  async #replaceProgress(card: Card): Promise<string | undefined> {
    for (const id of [...(card.answers ?? [])].reverse()) {
      const p = this.#progress.get(id);
      if (p === undefined) continue;
      this.#progress.delete(id);
      await p.sending;
      if (p.ref === undefined) continue;
      const { answers: _answers, attachment: _attachment, ...rest } = this.#foldInline(card);
      try {
        return (await this.update(p.ref, rest)) ?? p.ref;
      } catch (error) {
        this.#log(`[feishu] progress card not replaced, sending the answer as a new card: ${errText(error)}`);
        return undefined;
      }
    }
    return undefined;
  }

  // 任务绑定的群（共享）：chattask:<群> → 任务，taskchat:<任务> → 群
  bindChat(task: string, chat: string): void {
    const prevChat = this.store.get(`taskchat:${task}`);
    if (prevChat !== undefined) this.store.set(`chattask:${prevChat}`, undefined);
    const prevTask = this.store.get(`chattask:${chat}`);
    if (prevTask !== undefined) this.store.set(`taskchat:${prevTask}`, undefined);
    this.store.set(`chattask:${chat}`, task);
    this.store.set(`taskchat:${task}`, chat);
    this.#log(`[feishu] task ${task} bound to chat ${chat}`);
  }

  unbindChat(task: string): string | undefined {
    const chat = this.store.get(`taskchat:${task}`);
    if (chat === undefined) return undefined;
    this.store.set(`taskchat:${task}`, undefined);
    this.store.set(`chattask:${chat}`, undefined);
    this.#log(`[feishu] task ${task} unbound from chat ${chat}`);
    return chat;
  }

  boundChat(task: string): string | undefined {
    return this.store.get(`taskchat:${task}`);
  }

  // 协作者：member:<任务> → JSON（open_id → TaskMember）
  setMember(task: string, id: string, member: TaskMember | undefined): void {
    const all = this.#membersMap(task);
    if (member === undefined) delete all[id];
    else all[id] = member;
    this.store.set(`member:${task}`, Object.keys(all).length === 0 ? undefined : JSON.stringify(all));
    if (member !== undefined && member.name.length > 0) this.store.set(`name:${id}`, member.name);
    if (member !== undefined) this.#noteMemberTask(id, task);
  }

  /** 成员 → 他所在的绑定群的任务（membertasks:<open_id>，最多 20 个）。 */
  #noteMemberTask(id: string, task: string): void {
    const key = `membertasks:${id}`;
    const list = JSON.parse(this.store.get(key) ?? '[]') as string[];
    if (list.includes(task)) return;
    this.store.set(key, JSON.stringify([...list, task].slice(-20)));
  }

  /** 成员当前仍然绑定着群的任务。 */
  memberTasks(id: string): string[] {
    return (JSON.parse(this.store.get(`membertasks:${id}`) ?? '[]') as string[]).filter((t) => this.store.get(`taskchat:${t}`) !== undefined);
  }

  /**
   * 群里记下的讨论（没有 @ 机器人的消息），从游标 cursor 上次推进处开始：“记下来”和群日报各用一个游标，互不影响，
   * 也不影响 @ 时随指令交出去的讨论。默认 24 小时内（历史本身只留 24 小时、200 条），总长 20000 字以内（保留最新的）。
   */
  discussion(chat: string, cursor: string, opts: { root?: string; maxAgeMs?: number; advance?: boolean } = {}): { name: string; text: string; at: number }[] {
    const now = this.#now();
    const key = `cursor:${cursor}:${chat}${opts.root === undefined ? '' : `:${opts.root}`}`;
    const after = Number(this.store.get(key) ?? 0);
    const maxAge = opts.maxAgeMs ?? DAY;
    const list = (JSON.parse(this.store.get(`history:${chat}`) ?? '[]') as { id: string; text: string; at: number; seq?: number; root?: string }[]).filter(
      (x) => (x.seq ?? 0) > after && now - x.at < maxAge && (opts.root === undefined || x.root === opts.root),
    );
    const out = list.map((x) => ({ name: this.store.get(`name:${x.id}`) ?? `成员 ${x.id.slice(0, 10)}…`, text: x.text, at: x.at }));
    let total = out.reduce((n, x) => n + x.text.length, 0);
    while (total > 20_000 && out.length > 0) total -= out.shift()!.text.length;
    if (opts.advance === true) this.store.set(key, this.store.get(`historyseq:${chat}`) ?? '0');
    return out;
  }

  /**
   * 机器人自定义菜单（event_key）：console / status / report / mute2h / unmute / help，等同于在单聊里发对应的文字指令（console = ao，控制台卡片）。
   * 只有你（白名单）能静音；群成员的“status / report”只针对他所在的绑定群的任务，结果发在那个群里。
   */
  async handleMenu(evt: MenuEvent): Promise<void> {
    const key = evt.eventKey.trim().toLowerCase();
    const text = MENU_TEXT[key];
    const owner = this.#allowed.has(evt.operatorOpenId);
    this.#log(`[feishu] menu ${key || '(empty)'} from ${owner ? 'owner' : `member ${evt.operatorOpenId.slice(0, 12)}`}${text === undefined ? ' (unknown event_key, ignored)' : ''}`);
    if (text === undefined || evt.operatorOpenId.length === 0) return;
    if (owner) {
      await this.#messageCb?.(evt.operatorOpenId, text, {});
      return;
    }
    const dm = async (title: string, body: string): Promise<void> => {
      try {
        await this.#sendTo('open_id', evt.operatorOpenId, JSON.stringify(buildCard({ severity: 'info', title, body })));
      } catch (error) {
        this.#log(`[feishu] menu reply to member failed: ${errText(error)}`);
      }
    };
    if (key === 'help') {
      await dm('可以做什么', '在绑定了任务的群里 @机器人：status、logs、report、summarize（协作以上）、cheatsheet。\n菜单里的“status / report”会把你所在群的任务状态发到那个群里。mute 只有任务主人能用。');
      return;
    }
    if (key !== 'status' && key !== 'report') {
      await dm('只有主人可以用', '控制台和静音只有任务主人能用。');
      return;
    }
    const tasks = this.memberTasks(evt.operatorOpenId);
    if (tasks.length === 0) {
      await dm('没有可看的任务', '你还不在任何绑定了任务的群里（或还没在群里说过话）。在群里 @机器人 发“status”也可以。');
      return;
    }
    for (const task of tasks.slice(0, 5)) {
      const context: MessageContext = { task, member: true, role: this.#role(task, evt.operatorOpenId), chat: this.store.get(`taskchat:${task}`)! };
      const name = this.store.get(`name:${evt.operatorOpenId}`);
      if (name !== undefined) context.senderName = name;
      await this.#messageCb?.(evt.operatorOpenId, text, context);
    }
  }

  members(task: string): TaskMember[] {
    const now = this.#now();
    return Object.values(this.#membersMap(task)).filter((m) => m.until === undefined || m.until > now);
  }

  setDefaultRole(task: string, role: MemberRole | undefined, until?: number): void {
    this.store.set(`defaultrole:${task}`, role === undefined || role === 'viewer' ? undefined : JSON.stringify({ role, ...(until === undefined ? {} : { until }) }));
  }

  defaultRole(task: string): { role: MemberRole; until?: number } | undefined {
    const raw = this.store.get(`defaultrole:${task}`);
    return raw === undefined ? undefined : (JSON.parse(raw) as { role: MemberRole; until?: number });
  }

  #membersMap(task: string): Record<string, TaskMember> {
    const raw = this.store.get(`member:${task}`);
    return raw === undefined ? {} : (JSON.parse(raw) as Record<string, TaskMember>);
  }

  /** 群成员在这个任务里的权限：协作者（未过期）或查看。 */
  #role(task: string, id: string): MemberRole {
    const now = this.#now();
    const m = this.#membersMap(task)[id];
    const own: MemberRole = m !== undefined && (m.until === undefined || m.until > now) ? m.role : 'viewer';
    const all = this.defaultRole(task);
    const base: MemberRole = all !== undefined && (all.until === undefined || all.until > now) ? all.role : 'viewer';
    // 单独授权与“所有人”的默认权限取较高的一档
    return RANK[own] >= RANK[base] ? own : base;
  }

  // -------------------------------------------------------------------------
  // 状态存取

  #meta(id: string): MsgMeta | undefined {
    const raw = this.store.get(`msg:${id}`);
    return raw === undefined ? undefined : (JSON.parse(raw) as MsgMeta);
  }

  #putMeta(id: string, meta: MsgMeta): void {
    this.store.set(`msg:${id}`, JSON.stringify(meta));
  }

  #token(token: string): TokenEntry | undefined {
    const raw = this.store.get(`token:${token}`);
    return raw === undefined ? undefined : (JSON.parse(raw) as TokenEntry);
  }

  #putToken(token: string, entry: TokenEntry): void {
    this.store.set(`token:${token}`, JSON.stringify(entry));
  }
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 从 config.json 的 hub.channels.feishu 构造渠道（校验字段）。 */
export function feishuChannelFromConfig(raw: Record<string, unknown>, opts: FeishuChannelOptions = {}): FeishuChannel {
  const str = (k: string): string | undefined => {
    const v = raw[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') throw new Error(`feishu: ${k} must be a string`);
    return v;
  };
  const userOpenId = str('userOpenId');
  if (userOpenId === undefined) throw new Error('feishu: userOpenId is required');
  const config: FeishuConfig = { userOpenId };
  const appIdEnv = str('appIdEnv');
  const appSecretEnv = str('appSecretEnv');
  const groupChatId = str('groupChatId');
  if (appIdEnv !== undefined) config.appIdEnv = appIdEnv;
  if (appSecretEnv !== undefined) config.appSecretEnv = appSecretEnv;
  if (groupChatId !== undefined) config.groupChatId = groupChatId;
  const topics = raw['topics'];
  if (topics !== undefined) {
    if (topics !== 'thread' && topics !== 'group' && topics !== 'chat' && topics !== 'off') throw new Error('feishu: topics must be "thread", "group", "chat" or "off"');
    config.topics = topics;
  }
  const allowed = raw['allowedOpenIds'];
  if (allowed !== undefined) {
    if (!Array.isArray(allowed) || !allowed.every((x) => typeof x === 'string')) throw new Error('feishu: allowedOpenIds must be a string array');
    config.allowedOpenIds = allowed as string[];
  }
  const urgent = raw['urgent'];
  if (urgent !== undefined) {
    if (typeof urgent !== 'object' || urgent === null) throw new Error('feishu: urgent must be an object');
    const u = urgent as Record<string, unknown>;
    const kinds = u['kinds'];
    if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.every((x) => typeof x === 'string'))) throw new Error('feishu: urgent.kinds must be a string array');
    config.urgent = { enabled: u['enabled'] === true };
    if (kinds !== undefined) config.urgent.kinds = kinds as CardKind[];
  }
  const rate = raw['rateLimitPerSecond'];
  if (rate !== undefined) {
    if (typeof rate !== 'number' || !(rate > 0) || rate > 5) throw new Error('feishu: rateLimitPerSecond must be in (0, 5]');
    config.rateLimitPerSecond = rate;
  }
  const subagents = raw['subagents'];
  if (subagents !== undefined) {
    if (subagents !== 'card' && subagents !== 'off') throw new Error('feishu: subagents must be "card" or "off"');
    config.subagents = subagents;
  }
  const tabs = raw['tabs'];
  if (tabs !== undefined) {
    if (tabs !== 'auto' && tabs !== 'all' && tabs !== 'off') throw new Error('feishu: tabs must be "auto", "all" or "off"');
    config.tabs = tabs;
  }
  const progress = raw['progress'];
  if (progress !== undefined) {
    if (progress !== 'reaction' && progress !== 'card') throw new Error('feishu: progress must be "reaction" or "card"');
    config.progress = progress;
  }
  const longAs = raw['longAs'];
  if (longAs !== undefined) {
    if (longAs !== 'file' && longAs !== 'doc') throw new Error('feishu: longAs must be "file" or "doc"');
    config.longAs = longAs;
  }
  const asr = raw['asr'];
  if (asr !== undefined) {
    if (asr !== 'feishu' && asr !== 'local') throw new Error('feishu: asr must be "feishu" or "local"');
    config.asr = asr;
  }
  const folder = str('docFolderToken');
  if (folder !== undefined && folder.length > 0) config.docFolderToken = folder;
  const docShare = raw['docShare'];
  if (docShare !== undefined) {
    if (docShare !== 'chat' && docShare !== 'tenant' && docShare !== 'anyone') throw new Error('feishu: docShare must be "chat", "tenant" or "anyone"');
    config.docShare = docShare;
  }
  return new FeishuChannel(config, opts);
}

/** 按钮令牌绑定的对象：审批 ID 或问卷 ID。 */
function tokenRef(card: Card): string {
  return card.approval?.id ?? card.question?.id ?? card.review?.id ?? String(card.actions?.[0]?.value['approval'] ?? '');
}

const RANK: Record<MemberRole, number> = { viewer: 0, collaborator: 1, qa: 2, dev: 3, full: 4 };

/** 审批卡处理到哪一步：0 待处理（或不是审批卡）、1 已回答、2 正在执行、3 执行完（已执行 / 执行失败 / 已排队）。 */
function resolvedStage(card: Card): number {
  const a = card.approval;
  if (a === undefined || a.status === 'pending') return 0;
  if (a.outcome === undefined) return 1;
  return a.outcome === '正在执行…' ? 2 : 3;
}

/** 机器人菜单的 event_key → 等价的文字指令（docs/feishu.md）。 */
export const MENU_TEXT: Record<string, string> = { console: 'ao', status: 'status', report: 'report', mute2h: 'mute 2h', unmute: 'unmute', help: 'help' };

/** 子 agent 状态板的卡片：运行中的在前，每个一行（状态、描述、类型、用时、工具调用次数、token；失败的附原因）。 */
export function subagentCard(task: string, items: readonly SubagentItem[], now: number): Card {
  const dur = (ms: number): string => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} 分钟` : `${(ms / 3_600_000).toFixed(1)} 小时`);
  const tok = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n));
  const icon = { running: '⏳', completed: '✅', failed: '❌' } as const;
  const lines = items.map((x) => {
    const took = x.durationMs ?? (x.endedAt ?? now) - x.startedAt;
    // 运行中却超过 5 分钟没有动静（模型消息的用量上报也算动静）：多半卡住了，或者 pi 会话已关
    const quiet = x.state === 'running' && x.lastActivityAt !== undefined && now - x.lastActivityAt > 5 * 60_000 ? `⚠ ${dur(now - x.lastActivityAt)}没有动静` : undefined;
    const meta = [x.type, x.state === 'running' ? `已运行 ${dur(now - x.startedAt)}` : `用时 ${dur(took)}`, x.state === 'running' && x.steps !== undefined && x.steps > 0 ? `第 ${x.steps} 步` : undefined, quiet, x.toolUses === undefined ? undefined : `${x.toolUses} 次工具调用`, x.tokens === undefined ? undefined : `${tok(x.tokens)} token`].filter((v) => v !== undefined && v !== '').join(' · ');
    const doing = x.state === 'running' && x.activity !== undefined ? `\n最近：${x.activity}` : '';
    return `${icon[x.state]} **${x.description}**\n${meta}${doing}${x.error === undefined ? '' : `\n原因：${x.error.split('\n')[0]!.slice(0, 200)}`}`;
  });
  const running = items.filter((x) => x.state === 'running').length;
  const failed = items.filter((x) => x.state === 'failed').length;
  const title = running > 0 ? `子 agent：${running} 个运行中` : failed > 0 ? `子 agent：已结束（${failed} 个失败）` : '子 agent：全部完成';
  const at = new Date(now).toTimeString().slice(0, 8);
  const footer = `更新于 ${at}`;
  return { severity: failed > 0 && running === 0 ? 'warn' : 'info', title, body: `${lines.join('\n\n') || '（没有子 agent）'}\n\n${footer}`, taskKey: task };
}
