// 飞书渠道（design.md §14、D18、D33）：实现内核的 Channel 接口。
// - 每个任务一个话题：任务的第一张卡作为话题根消息，之后用 reply_in_thread 回复；总览卡片发在话题外；
// - 运维审批卡带按钮（一次性令牌），研究类审批只通知；处理后原地更新为“✓ 已同意 · via · 时间”；
// - 只有白名单中的 open_id 能点按钮、发消息；
// - 按用户节流（≤5 次/秒），230020 退避重试；230071（会话不支持话题）回退为普通消息；
// - 卡片超过 13 天不再原地更新，补发新卡接替；重要事项应用内加急，同一类每小时最多一次。

import { createHash, randomBytes } from 'node:crypto';
import type { Card, CardKind, Channel, MemberRole, MessageContext, TaskMember } from '../../hub/interfaces.ts';
import type { Outgoing } from '../../hub/store.ts';
import { FeishuApiError, FeishuCodes, sdkApi, type CardActionEvent, type CardActionResponse, type FeishuApi, type MessageEvent, type ReceiveIdType } from './api.ts';
import { buildCard, cardKind, wantsButtons } from './cards.ts';

/** 渠道状态的持久化钩子（话题根消息、消息元数据、一次性令牌）。hub 可以用自己的数据库实现。 */
export interface FeishuStore {
  get(key: string): string | undefined;
  set(key: string, value: string | undefined): void;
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
}

export interface FeishuConfig {
  /** 存放 App ID / App Secret 的环境变量名（密钥不写进配置文件）。 */
  appIdEnv?: string;
  appSecretEnv?: string;
  /** 接收消息的用户 open_id（与机器人单聊）。 */
  userOpenId: string;
  /** 允许操作的 open_id 白名单；默认只有 userOpenId。 */
  allowedOpenIds?: string[];
  /** 话题组织方式：thread = 单聊内每个任务一个话题（默认）；group = 私有话题群；off = 不用话题。 */
  topics?: 'thread' | 'group' | 'off';
  /** topics = group 时的话题群 chat_id。 */
  groupChatId?: string;
  /** 应用内加急：只对列出的卡片类型（或 card.urgent）生效，同一类每小时最多一次。 */
  urgent?: { enabled: boolean; kinds?: CardKind[] };
  /** 向同一用户发送的频率上限（飞书限制 5 次/秒），默认 4。 */
  rateLimitPerSecond?: number;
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
}

interface MsgMeta {
  sentAt: number;
  taskKey?: string;
  hash?: string;
  token?: string;
  resolved?: boolean;
  /** 被新卡接替后的新消息 ID。 */
  alias?: string;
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

export class FeishuChannel implements Channel {
  readonly remote = true;
  readonly name: string;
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
  readonly #cards = new Map<string, Card>();
  readonly #seenMessages = new Set<string>();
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
    this.#actionTimeoutMs = opts.actionTimeoutMs ?? 2500;
    this.#maxRetries = opts.maxRetries ?? 4;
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
    await this.api.startWs({ onCardAction: (evt) => this.handleCardAction(evt), onMessage: (evt) => this.handleMessage(evt) });
    // 机器人自己的 open_id：群里读到所有消息时（开通了“获取群组中所有消息”），只有 @ 了它才触发
    this.#botId = await this.api.botOpenId?.().catch(() => undefined);
    this.#log(`[feishu] connected (topics=${this.#topicMode()}${this.#botId === undefined ? '' : `, bot ${this.#botId.slice(0, 10)}…`})`);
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
    const list = (JSON.parse(this.store.get(key) ?? '[]') as { id: string; text: string; at: number; seq?: number }[]).filter((x) => now - x.at < 86_400_000);
    // 递增序号：“上一次 @ 之后”按序号判断（同一毫秒的消息也不会漏）
    const seq = Number(this.store.get(`historyseq:${evt.chatId}`) ?? 0) + 1;
    this.store.set(`historyseq:${evt.chatId}`, String(seq));
    list.push({ id: evt.senderOpenId, text: (evt.text ?? `[${evt.messageType}]`).slice(0, 2_000), at: now, seq });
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

  /** 群成员名字（需要“获取群成员信息”权限）：每个群 6 小时最多取一次。 */
  async #fetchNames(chat: string): Promise<void> {
    if (this.api.chatMemberNames === undefined) return;
    const key = `memberfetch:${chat}`;
    if (this.#now() - Number(this.store.get(key) ?? 0) < 6 * 3_600_000) return;
    this.store.set(key, String(this.#now()));
    try {
      const names = await this.api.chatMemberNames(chat);
      for (const [id, name] of Object.entries(names)) if (name.length > 0) this.store.set(`name:${id}`, name);
    } catch (error) {
      this.#log(`[feishu] chat members not readable (grant "获取群成员信息" to show names): ${errText(error)}`);
    }
  }

  async close(): Promise<void> {
    await this.api.close();
  }

  get topicsUnsupported(): boolean {
    return this.store.get('topics:unsupported') === '1';
  }

  #topicMode(): 'thread' | 'group' | 'off' {
    const mode = this.config.topics ?? 'thread';
    // 230071 降级只针对单聊话题；改成 group 后不受之前的标记影响
    return mode === 'thread' && this.topicsUnsupported ? 'off' : mode;
  }

  // -------------------------------------------------------------------------
  // 发送与更新

  async send(card: Card, _message?: Outgoing): Promise<string | undefined> {
    const kind = cardKind(card);
    const token = wantsButtons(card) ? randomBytes(12).toString('base64url') : undefined;
    const content = JSON.stringify(buildCard(card, token === undefined ? {} : { token }));
    // 回复到指定的话题（你在话题群里自己开的话题）；失败时退回正常投递
    let id: string;
    if (card.replyTo !== undefined) {
      try {
        id = await this.#call(() => this.api.replyMessage(card.replyTo!, 'interactive', content, true));
      } catch (error) {
        this.#log(`[feishu] reply in thread failed, sending normally: ${errText(error)}`);
        id = await this.#deliver(card.taskKey, content);
      }
    } else id = await this.#deliver(card.taskKey, content);
    const meta: MsgMeta = { sentAt: this.#now(), hash: hash(content) };
    if (card.taskKey !== undefined) meta.taskKey = card.taskKey;
    if (token !== undefined) {
      meta.token = token;
      this.#putToken(token, { approval: tokenRef(card), messageId: id, expiresAt: card.approval?.expiresAt ?? this.#now() + DAY });
    }
    this.#putMeta(id, meta);
    if (kind === 'ops-approval' && (card.approval === undefined || card.approval.status === 'pending')) this.#cards.set(id, card);
    await this.#maybeUrgent(kind, card, id);
    if (card.attachment !== undefined) await this.#sendAttachment(card);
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
    const resolved = card.approval !== undefined && card.approval.status !== 'pending';
    if (resolved && meta?.resolved === true) return changedRef();
    // 令牌是一次性的：上一个已被用掉（例如问卷的回答被拒绝后重新显示按钮）就换一个新的
    const reuse = meta?.token !== undefined && this.#token(meta.token) !== undefined ? meta.token : undefined;
    const token = wantsButtons(card) ? (reuse ?? randomBytes(12).toString('base64url')) : undefined;
    if (token !== undefined && token !== reuse) this.#putToken(token, { approval: tokenRef(card), messageId: id, expiresAt: card.approval?.expiresAt ?? this.#now() + DAY });
    const content = JSON.stringify(buildCard(card, token === undefined ? {} : { token }));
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
      if (resolved) next.resolved = true;
      this.#putMeta(newId, next);
      this.#putMeta(id, { ...meta, alias: newId });
      const old = this.#cards.get(id);
      this.#cards.delete(id);
      if (old !== undefined && !resolved) this.#cards.set(newId, card);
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
      next.resolved = true;
      this.#putMeta(id, next);
      this.#cards.delete(id);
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

  /** 附件：上传成文件，发到卡片所在的地方（同一话题 / 群 / 单聊）。没有上传权限时发一张提示卡。 */
  async #sendAttachment(card: Card): Promise<void> {
    const a = card.attachment;
    if (a === undefined) return;
    const target = async (content: string, msgType: string): Promise<string> =>
      card.replyTo !== undefined ? this.#call(() => this.api.replyMessage(card.replyTo!, msgType, content, true)) : this.#deliver(card.taskKey, content, msgType);
    try {
      if (this.api.uploadFile === undefined) throw new Error('this API cannot upload files');
      const key = await this.#call(() => this.api.uploadFile!(a.name, Buffer.from(a.text, 'utf8')));
      await target(JSON.stringify({ file_key: key }), 'file');
    } catch (error) {
      this.#log(`[feishu] attachment upload failed (grant "获取与上传图片或文件资源" im:resource): ${errText(error)}`);
      await target(JSON.stringify(buildCard({ severity: 'info', title: '完整内容没能作为文件发出', body: '需要给应用开通“获取与上传图片或文件资源”权限；完整内容请在 pi 里看。' })), 'interactive').catch(() => undefined);
    }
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
        if (error instanceof FeishuApiError && error.code === FeishuCodes.rateLimited && attempt < this.#maxRetries) {
          const backoff = 1000 * 2 ** attempt;
          this.#log(`[feishu] rate limited (230020); retry ${attempt + 1}/${this.#maxRetries} in ${backoff}ms`);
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

  /** 卡片按钮回调；必须在 3 秒内返回。 */
  async handleCardAction(evt: CardActionEvent): Promise<CardActionResponse> {
    const owner = this.#allowed.has(evt.operatorOpenId);
    let actor: { name: string } | undefined;
    if (!owner) {
      // 协作者：只能处理自己被授权的那个任务的运维审批和提问（研究类审批本来就没有按钮）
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
    const ref = value['approval'] ?? value['question'];
    if (typeof token !== 'string' || entry === undefined || entry.expiresAt < this.#now() || (entry.approval.length > 0 && entry.approval !== ref)) {
      return { toast: { type: 'warning', content: '按钮已失效，请在 pi 中处理' } };
    }
    this.store.set(`token:${token}`, undefined); // 一次性
    const cb = this.#actionCb;
    if (cb === undefined) return { toast: { type: 'error', content: 'hub 未就绪，请在 pi 中处理' } };
    const messageId = evt.messageId ?? entry.messageId;
    const pending = cb(actor === undefined ? value : { ...value, via: `feishu:${actor.name}` }, evt.operatorOpenId);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), this.#actionTimeoutMs);
    });
    try {
      const status = await Promise.race([pending, timeout]);
      if (status === 'timeout') {
        void pending.then(
          (s) => this.#afterAction(messageId, s),
          (error: unknown) => this.#log(`[feishu] action failed: ${errText(error)}`),
        );
        return { toast: { type: 'info', content: '已收到，正在处理' } };
      }
      void this.#afterAction(messageId, status);
      if (status === 'approved') return { toast: { type: 'success', content: '已同意' } };
      if (status === 'denied') return { toast: { type: 'success', content: '已拒绝' } };
      if (status === 'question:sent') return { toast: { type: 'success', content: '已提交，pi 收到后会更新这张卡片' } };
      if (status === 'question:closed') return { toast: { type: 'info', content: '这个问题已经回答过了' } };
      if (status === 'question:expired') return { toast: { type: 'warning', content: 'pi 会话已关闭，提问已失效' } };
      if (status?.startsWith('question:invalid:') === true) return { toast: { type: 'warning', content: status.slice('question:invalid:'.length) } };
      return { toast: { type: 'info', content: status === undefined ? '无法处理此按钮' : `已处理（${status}）` } };
    } catch (error) {
      this.#log(`[feishu] action failed: ${errText(error)}`);
      return { toast: { type: 'error', content: `处理失败：${errText(error).slice(0, 80)}` } };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 回调后把卡片原地更新为已处理状态（hub 也会更新；update 会去重）。 */
  async #afterAction(messageId: string | undefined, status: string | undefined): Promise<void> {
    if (messageId === undefined || status === undefined || status === 'pending') return;
    const card = this.#cards.get(messageId);
    if (card === undefined) return;
    const approval = { ...(card.approval ?? { id: '', kind: 'ops' as const }), status, via: 'feishu', answeredAt: this.#now() };
    const { actions: _actions, ...rest } = card;
    try {
      await this.update(messageId, { ...rest, approval });
    } catch (error) {
      this.#log(`[feishu] update after action failed: ${errText(error)}`);
    }
  }

  async handleMessage(evt: MessageEvent): Promise<void> {
    const owner = this.#allowed.has(evt.senderOpenId);
    const boundTask = evt.chatType === 'group' ? this.store.get(`chattask:${evt.chatId}`) : undefined;
    if (evt.senderType === 'app') return; // 机器人（包括我们自己）的消息
    // 群里没有 @ 机器人的消息：只记下来（已绑定任务的群、私人话题群），不触发
    if (evt.chatType === 'group' && !this.#mentionsUs(evt)) {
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
    if (owner && evt.chatType === 'group' && evt.chatId !== this.config.groupChatId && boundTask === undefined) this.#log(`[feishu] message in group chat_id=${evt.chatId} (not the configured groupChatId; say "绑定 <任务>" here to share a task with this group)`);
    if (this.#seenMessages.has(evt.messageId)) return; // 重推去重
    this.#seenMessages.add(evt.messageId);
    if (this.#seenMessages.size > 1000) this.#seenMessages.delete(this.#seenMessages.values().next().value as string);
    const task = boundTask ?? (evt.rootId === undefined ? undefined : this.store.get(`topicroot:${evt.rootId}`));
    // 每条消息记一行：排查“发了没反应”时能看出卡在哪一步
    this.#log(`[feishu] message ${evt.messageType} in ${evt.chatType}${evt.rootId === undefined ? '' : ' thread'}${task === undefined ? '' : ` (task ${task})`}${owner ? '' : ` from member ${evt.senderOpenId.slice(0, 12)}`}: ${evt.text === undefined ? 'no text, ignored' : `${evt.text.length} chars`}`);
    // 记下见过的名字（@ 提及里带名字），以后显示名字而不是 ID
    for (const m of evt.mentions ?? []) if (m.name.length > 0) this.store.set(`name:${m.openId}`, m.name);
    if (evt.text === undefined || evt.text.trim().length === 0) return;
    const context: MessageContext = {};
    if ((evt.mentions?.length ?? 0) > 0) context.mentions = evt.mentions!.map((m) => ({ id: m.openId, name: m.name }));
    if (evt.mentionAll === true) context.mentionAll = true;
    const name = this.store.get(`name:${evt.senderOpenId}`);
    if (name !== undefined) context.senderName = name;
    if (task !== undefined) context.task = task;
    // 你自己在话题群里开的话题（不属于任何任务）：回复发回这个话题，而不是单聊
    else if (evt.chatType === 'group') context.replyTo = evt.rootId ?? evt.messageId;
    if (evt.chatType === 'group') {
      context.chat = evt.chatId;
      // 上一次 @ 之后群里的讨论，随这条指令一起交出去
      const discussion = this.#discussion(evt.chatId);
      if (discussion.length > 0) context.history = discussion;
      this.store.set(`lasttrigger:${evt.chatId}`, this.store.get(`historyseq:${evt.chatId}`) ?? '0');
    }
    if (!owner) {
      context.member = true;
      context.role = task === undefined ? 'viewer' : this.#role(task, evt.senderOpenId);
    }
    await this.#messageCb?.(evt.senderOpenId, evt.text, context);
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
    if (topics !== 'thread' && topics !== 'group' && topics !== 'off') throw new Error('feishu: topics must be "thread", "group" or "off"');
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
  return new FeishuChannel(config, opts);
}

/** 按钮令牌绑定的对象：审批 ID 或问卷 ID。 */
function tokenRef(card: Card): string {
  return card.approval?.id ?? card.question?.id ?? String(card.actions?.[0]?.value['approval'] ?? '');
}

const RANK: Record<MemberRole, number> = { viewer: 0, collaborator: 1, qa: 2, dev: 3, full: 4 };
