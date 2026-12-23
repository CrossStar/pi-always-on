// 飞书开放平台的最小接口（design.md §14.7）。渠道只依赖 FeishuApi，测试用假实现；
// 真实实现 sdkApi 懒加载官方 SDK `@larksuiteoapi/node-sdk`（可选依赖，未安装时在启动时报错）。

export type ReceiveIdType = 'open_id' | 'chat_id' | 'user_id' | 'union_id' | 'email';

/** 飞书接口返回非 0 错误码时抛出。 */
export class FeishuApiError extends Error {
  readonly code: number;
  /** HTTP 状态码（知道时）。 */
  readonly status: number | undefined;
  constructor(code: number, message: string, status?: number) {
    super(`feishu error ${code}: ${message}`);
    this.name = 'FeishuApiError';
    this.code = code;
    this.status = status;
  }
}

/** 已知错误码（§14.7）。 */
export const FeishuCodes = {
  /** 发送频率超限。 */
  rateLimited: 230020,
  /** 开放平台通用的调用频率超限（例如语音识别 speech_to_text）。 */
  frequencyLimit: 99991400,
  /** 该会话不支持话题回复。 */
  threadUnsupported: 230071,
} as const;

/** 卡片按钮回调 `card.action.trigger`（已规范化）。 */
export interface CardActionEvent {
  operatorOpenId: string;
  /** 卡片所在消息。 */
  messageId: string | undefined;
  chatId: string | undefined;
  /** 按钮 behaviors.callback.value。 */
  value: Record<string, unknown>;
}

export interface CardActionResponse {
  toast?: { type: 'success' | 'info' | 'warning' | 'error'; content: string };
}

/** 收到的用户消息 `im.message.receive_v1`（已规范化）。 */
export interface MessageEvent {
  senderOpenId: string;
  messageId: string;
  chatId: string;
  chatType: string;
  messageType: string;
  /** 文本消息的正文；其他类型为 undefined。 */
  text: string | undefined;
  rootId: string | undefined;
  threadId: string | undefined;
  /** 被 @ 的人（不含机器人）：open_id 与名字，按出现顺序。 */
  mentions?: { openId: string; name: string }[];
  /** 消息里 @所有人（正文里的 @_all；飞书有时不放进 mentions）。 */
  mentionAll?: boolean;
  /** 被 @ 的所有 open_id（含机器人），用来判断是否 @ 了我们的机器人。 */
  mentionedIds?: string[];
  /** 有机器人被 @（mentioned_type = bot）。 */
  mentionsBot?: boolean;
  /** user 或 app（机器人自己发的消息不处理）。 */
  senderType?: string;
  /** 被回复（引用）的那条消息。 */
  parentId?: string;
  /** 消息里的图片、文件、语音、视频（file_key / image_key），按出现顺序。 */
  resources?: MessageResource[];
}

/** 消息里可下载的资源（im.v1.messageResource.get）。 */
export interface MessageResource {
  kind: 'image' | 'file' | 'audio' | 'media';
  key: string;
  /** 文件名（文件、视频有；图片没有）。 */
  name?: string;
}

/** 下载到的资源。 */
export interface DownloadedResource {
  data: Buffer;
  /** 响应头里的类型（可能没有）。 */
  mime?: string;
}

/** 资源超过上限：下载中途停下。 */
export class ResourceTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`resource larger than ${Math.round(maxBytes / 1_048_576)} MB`);
    this.name = 'ResourceTooLargeError';
  }
}

/** 缺少权限（应用没开通对应的 scope）。99991672：应用身份缺权限；99991679：用户身份缺权限。 */
export function isPermissionError(error: unknown): boolean {
  if (error instanceof FeishuApiError && (error.code === 99991672 || error.code === 99991679 || error.code === 99991663)) return true;
  return /scope|permission|access denied|权限/i.test(error instanceof Error ? error.message : String(error));
}

export interface FeishuHandlers {
  /** 必须在 3 秒内返回。 */
  onCardAction(evt: CardActionEvent): Promise<CardActionResponse>;
  onMessage(evt: MessageEvent): Promise<void>;
  /** 机器人自定义菜单 `application.bot.menu_v6`。 */
  onMenu?(evt: MenuEvent): Promise<void>;
}

/** 机器人自定义菜单被点击（已规范化）。 */
export interface MenuEvent {
  operatorOpenId: string;
  /** 开发者后台里给菜单项填的 event_key。 */
  eventKey: string;
}

/** 群顶部的一个标签页（message 是自带的“消息”标签）。 */
export interface ChatTab {
  id: string;
  name: string;
  type: string;
  /** doc / url 标签指向的链接。 */
  url?: string;
}

/** 云文档协作者：用户（open_id）或群（chat_id）。 */
export type DocMemberType = 'openid' | 'openchat';

/** 云文档里要嵌入的本地图片：ref 是 markdown 里写的路径原文（![](ref) 或 <img src="ref">）。 */
export interface DocImage {
  ref: string;
  name: string;
  data: Buffer;
}

/** 云文档图片的处理结果。 */
export interface DocImagesResult {
  /** 文档里的图片块总数。 */
  total: number;
  uploaded: number;
  /** 没能上传的图片（名字或 markdown 里的路径），已换成文字占位（占位失败时只记日志）。 */
  failed: string[];
  /** 应用缺少上传云文档图片的权限时，给人看的说明（要开通哪个 scope）。 */
  permission?: string;
}

export interface FeishuApi {
  /** 发送消息，返回 message_id。content 为 JSON 字符串。 */
  sendMessage(receiveIdType: ReceiveIdType, receiveId: string, msgType: string, content: string): Promise<string>;
  /** 回复消息；replyInThread 为 true 时以话题形式回复。返回新消息的 message_id。 */
  replyMessage(messageId: string, msgType: string, content: string, replyInThread: boolean): Promise<string>;
  /** 更新共享卡片（14 天内，前后都要 update_multi）。 */
  patchMessage(messageId: string, content: string): Promise<void>;
  /** 应用内加急。 */
  urgentApp(messageId: string, userOpenIds: string[]): Promise<void>;
  /** 上传文件（需要“获取与上传图片或文件资源”权限），返回 file_key。 */
  uploadFile?(name: string, data: Buffer): Promise<string>;
  /** 上传消息图片（im:resource），返回 image_key。 */
  uploadImage?(name: string, data: Buffer): Promise<string>;
  /**
   * 新建云文档（docx）并写入 markdown（转换成文档块），返回文档 ID 与链接。folderToken 省略时建在应用自己的空间。
   * images：markdown 里引用的本地图片（ref 是 markdown 里写的路径原文）；上传后替换对应的图片块，结果在返回的 images 里。
   */
  createDoc?(title: string, markdown: string, folderToken?: string, images?: DocImage[]): Promise<{ documentId: string; url: string; images?: DocImagesResult }>;
  /**
   * 云文档的公开设置（drive.v1.permissionPublic.patch）：tenant = 组织内获得链接的人可阅读；anyone = 互联网上获得链接的人可阅读（同时允许分享到组织外）。
   * 两种都让可阅读的人能评论，只有可管理的人能再分享。
   */
  setDocPublic?(documentId: string, mode: 'tenant' | 'anyone'): Promise<void>;
  /** 用 markdown 整篇替换已有云文档的正文（删掉根块下的全部块再插入；不处理图片）。 */
  rewriteDoc?(documentId: string, markdown: string): Promise<void>;
  /** 在已有云文档末尾追加 markdown（不处理图片）。 */
  appendDoc?(documentId: string, markdown: string): Promise<void>;
  /** 群标签页：列出（普通群才有；话题群返回 232050）。 */
  listChatTabs?(chatId: string): Promise<ChatTab[]>;
  /** 群标签页：加一个指向云文档的标签，返回 tab_id。 */
  addDocTab?(chatId: string, name: string, docUrl: string): Promise<string>;
  /** 给云文档加协作者（用户或群）。 */
  grantDoc?(documentId: string, memberType: DocMemberType, memberId: string, perm: 'view' | 'edit' | 'full_access'): Promise<void>;
  /** 把群里的一条消息设为群置顶（需要“更新群信息”类权限）。 */
  putTopNotice?(chatId: string, messageId: string): Promise<void>;
  /** 建一个普通群（主人 + 机器人，机器人是管理员），返回 chat_id；需要 im:chat:create。uuid 防重复创建。 */
  createChat?(p: { name: string; description: string; ownerOpenId: string; uuid: string }): Promise<string>;
  /** 解散群（机器人是群主或管理员时；需要 im:chat 或 im:chat:delete 一类权限）。 */
  deleteChat?(chatId: string): Promise<void>;
  /** 改群名。 */
  renameChat?(chatId: string, name: string): Promise<void>;
  /** Pin 一条消息（群置顶不可用时退而求其次）。 */
  pinMessage?(messageId: string): Promise<void>;
  /** 机器人自己的 open_id（GET /open-apis/bot/v3/info）。 */
  botOpenId?(): Promise<string | undefined>;
  /** 下载消息里的资源（需要“获取与上传图片或文件资源”权限 im:resource）。超过 maxBytes 抛 ResourceTooLargeError。 */
  downloadResource?(messageId: string, key: string, type: 'image' | 'file', maxBytes: number): Promise<DownloadedResource>;
  /** 读一条消息（被引用的消息）：类型、内容 JSON、发送者类型。 */
  getMessage?(messageId: string): Promise<{ messageType: string; content: string; senderType?: string; senderId?: string; chatId?: string } | undefined>;
  /** 给消息加表情回复，返回 reaction_id。 */
  addReaction?(messageId: string, emojiType: string): Promise<string>;
  deleteReaction?(messageId: string, reactionId: string): Promise<void>;
  /** 语音识别（需要“语音识别”权限 speech_to_text:speech）：16k 单声道 16 位 PCM，60 秒以内。 */
  speechToText?(pcm: Buffer): Promise<string>;
  /** 群成员的名字（需要“获取群成员信息”权限）：open_id → 名字。 */
  chatMemberNames?(chatId: string): Promise<Record<string, string>>;
  /** 建立长连接，接收卡片回调与消息。 */
  startWs(handlers: FeishuHandlers): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// 官方 SDK 实现。SDK 是可选依赖，这里用宽松类型，未安装时 tsc 仍能通过。

/* eslint-disable @typescript-eslint/no-explicit-any */
type Loose = any;

const SDK = '@larksuiteoapi/node-sdk';

async function loadSdk(): Promise<Loose> {
  try {
    const name: string = SDK;
    const mod: Loose = await import(name);
    return mod.default !== undefined && mod.Client === undefined ? mod.default : mod;
  } catch (error) {
    throw new Error(`feishu channel needs the optional dependency ${SDK} (npm i ${SDK}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 统一处理 SDK 返回：code ≠ 0 或 HTTP 错误都转成 FeishuApiError。 */
async function call(fn: () => Promise<Loose>): Promise<Loose> {
  let res: Loose;
  try {
    res = await fn();
  } catch (error) {
    const data: Loose = (error as Loose)?.response?.data;
    if (data !== undefined && typeof data?.code === 'number') throw new FeishuApiError(data.code, String(data.msg ?? ''), (error as Loose)?.response?.status);
    throw error;
  }
  if (res !== undefined && res !== null && typeof res.code === 'number' && res.code !== 0) throw new FeishuApiError(res.code, String(res.msg ?? ''));
  return res;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function parseText(messageType: string, content: unknown): string | undefined {
  if (typeof content !== 'string') return undefined;
  try {
    const c = JSON.parse(content) as Record<string, unknown>;
    if (messageType === 'text') {
      const t = c['text'];
      // 群里 @机器人 时正文带 @_user_N 占位符，去掉
      return typeof t === 'string' ? t.replace(/@_user_\d+|@_all/g, '').trim() : undefined;
    }
    if (messageType === 'post') {
      // 富文本（话题里回复、带格式的消息）：{ title, content: [[{tag:'text',text}, {tag:'at'}, {tag:'a',text}], …] }，
      // 有时外面还包一层语言（zh_cn / en_us）
      const body = (Array.isArray(c['content']) ? c : (Object.values(c).find((v) => typeof v === 'object' && v !== null && Array.isArray((v as Record<string, unknown>)['content'])) as Record<string, unknown> | undefined)) ?? {};
      const lines: string[] = [];
      if (typeof body['title'] === 'string' && body['title'].trim().length > 0) lines.push(body['title'].trim());
      for (const para of (body['content'] as unknown[] | undefined) ?? []) {
        if (!Array.isArray(para)) continue;
        const parts = para.map((el) => {
          const e = (el ?? {}) as Record<string, unknown>;
          if (e['tag'] === 'text' || e['tag'] === 'a' || e['tag'] === 'code_block') return String(e['text'] ?? '');
          if (e['tag'] === 'md') return String(e['text'] ?? '');
          return ''; // at、img、emotion 等不计入正文
        });
        lines.push(parts.join(''));
      }
      const text = lines.join('\n').replace(/@_user_\d+|@_all/g, '').trim();
      return text.length > 0 ? text : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 把 SDK 回调数据（v2 schema，header 与 event 已被 SDK 展开）规范化。 */
export function normalizeCardAction(data: Loose): CardActionEvent {
  const ev: Loose = data?.event ?? data;
  const value: unknown = ev?.action?.value;
  return {
    operatorOpenId: String(ev?.operator?.open_id ?? ''),
    messageId: str(ev?.context?.open_message_id),
    chatId: str(ev?.context?.open_chat_id),
    value: {
      ...(typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}),
      // 表单提交（问卷）：各控件的值在 action.form_value 里
      ...(typeof ev?.action?.form_value === 'object' && ev.action.form_value !== null ? { formValue: ev.action.form_value as Record<string, unknown> } : {}),
    },
  };
}

export function normalizeMessage(data: Loose): MessageEvent {
  const ev: Loose = data?.event ?? data;
  const msg: Loose = ev?.message ?? {};
  const messageType = String(msg.message_type ?? '');
  return {
    senderOpenId: String(ev?.sender?.sender_id?.open_id ?? ''),
    messageId: String(msg.message_id ?? ''),
    chatId: String(msg.chat_id ?? ''),
    chatType: String(msg.chat_type ?? ''),
    messageType,
    text: parseText(messageType, msg.content),
    rootId: str(msg.root_id),
    threadId: str(msg.thread_id),
    mentions: (Array.isArray(msg.mentions) ? (msg.mentions as Loose[]) : [])
      .filter((m) => m?.mentioned_type !== 'bot' && typeof m?.id?.open_id === 'string')
      .map((m) => ({ openId: String(m.id.open_id), name: String(m.name ?? '') })),
    mentionAll: typeof msg.content === 'string' && msg.content.includes('@_all'),
    mentionedIds: (Array.isArray(msg.mentions) ? (msg.mentions as Loose[]) : []).map((m) => String(m?.id?.open_id ?? '')).filter((x) => x.length > 0),
    mentionsBot: (Array.isArray(msg.mentions) ? (msg.mentions as Loose[]) : []).some((m) => m?.mentioned_type === 'bot'),
    senderType: String(ev?.sender?.sender_type ?? 'user'),
    ...(str(msg.parent_id) === undefined ? {} : { parentId: str(msg.parent_id)! }),
    ...(() => {
      const r = parseResources(messageType, msg.content);
      return r.length === 0 ? {} : { resources: r };
    })(),
  };
}

/** 消息里的资源：图片 {image_key}、文件 {file_key,file_name}、语音 {file_key}、视频 {file_key,file_name}、富文本里的 img / media。 */
export function parseResources(messageType: string, content: unknown): MessageResource[] {
  if (typeof content !== 'string') return [];
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return [];
  }
  const s = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
  if (messageType === 'image') return s(c['image_key']) === undefined ? [] : [{ kind: 'image', key: s(c['image_key'])! }];
  if (messageType === 'file' || messageType === 'media') {
    const key = s(c['file_key']);
    if (key === undefined) return [];
    const name = s(c['file_name']);
    return [{ kind: messageType, key, ...(name === undefined ? {} : { name }) }];
  }
  if (messageType === 'audio') return s(c['file_key']) === undefined ? [] : [{ kind: 'audio', key: s(c['file_key'])! }];
  if (messageType === 'post') {
    const body = (Array.isArray(c['content']) ? c : (Object.values(c).find((v) => typeof v === 'object' && v !== null && Array.isArray((v as Record<string, unknown>)['content'])) as Record<string, unknown> | undefined)) ?? {};
    const out: MessageResource[] = [];
    for (const para of (body['content'] as unknown[] | undefined) ?? []) {
      if (!Array.isArray(para)) continue;
      for (const el of para) {
        const e = (el ?? {}) as Record<string, unknown>;
        if (e['tag'] === 'img' && s(e['image_key']) !== undefined) out.push({ kind: 'image', key: s(e['image_key'])! });
        if (e['tag'] === 'media' && s(e['file_key']) !== undefined) out.push({ kind: 'media', key: s(e['file_key'])!, ...(s(e['file_name']) === undefined ? {} : { name: s(e['file_name'])! }) });
      }
    }
    return out;
  }
  return [];
}

/** 从可读流读到上限为止（超过时中止并抛 ResourceTooLargeError）。 */
async function readCapped(stream: AsyncIterable<unknown> & { destroy?: () => void }, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += b.length;
    if (total > maxBytes) {
      stream.destroy?.();
      throw new ResourceTooLargeError(maxBytes);
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

export function normalizeMenu(data: Loose): MenuEvent {
  const ev: Loose = data?.event ?? data;
  return { operatorOpenId: String(ev?.operator?.operator_id?.open_id ?? ''), eventKey: String(ev?.event_key ?? '') };
}

export function sdkApi(appId: string, appSecret: string, log: (line: string) => void = () => {}): FeishuApi {
  let lark: Loose;
  let client: Loose;
  let ws: Loose;
  const ready = async (): Promise<Loose> => {
    lark ??= await loadSdk();
    client ??= new lark.Client({ appId, appSecret, appType: lark.AppType?.SelfBuild, domain: lark.Domain?.Feishu });
    return client;
  };
  return {
    async sendMessage(receiveIdType, receiveId, msgType, content) {
      const c = await ready();
      const res = await call(() => c.im.v1.message.create({ params: { receive_id_type: receiveIdType }, data: { receive_id: receiveId, msg_type: msgType, content } }));
      return String(res?.data?.message_id ?? '');
    },
    async replyMessage(messageId, msgType, content, replyInThread) {
      const c = await ready();
      const res = await call(() => c.im.v1.message.reply({ path: { message_id: messageId }, data: { msg_type: msgType, content, reply_in_thread: replyInThread } }));
      return String(res?.data?.message_id ?? '');
    },
    async patchMessage(messageId, content) {
      const c = await ready();
      await call(() => c.im.v1.message.patch({ path: { message_id: messageId }, data: { content } }));
    },
    async putTopNotice(chatId, messageId) {
      const c = await ready();
      await call(() => c.im.v1.chatTopNotice.putTopNotice({ path: { chat_id: chatId }, data: { chat_top_notice: [{ action_type: '1', message_id: messageId }] } }));
    },
    async createChat({ name, description, ownerOpenId, uuid }) {
      const c = await ready();
      const r = (await call(() =>
        c.im.v1.chat.create({ params: { user_id_type: 'open_id', set_bot_manager: true, uuid }, data: { name, description, owner_id: ownerOpenId, user_id_list: [ownerOpenId], chat_mode: 'group', chat_type: 'private' } }),
      )) as Loose;
      const id = r?.data?.chat_id;
      if (typeof id !== 'string' || id.length === 0) throw new Error('create chat returned no chat_id');
      return id;
    },
    async deleteChat(chatId) {
      const c = await ready();
      await call(() => c.im.v1.chat.delete({ path: { chat_id: chatId } }));
    },
    async renameChat(chatId, name) {
      const c = await ready();
      await call(() => c.im.v1.chat.update({ path: { chat_id: chatId }, data: { name } }));
    },
    async pinMessage(messageId) {
      const c = await ready();
      await call(() => c.im.v1.pin.create({ data: { message_id: messageId } }));
    },
    async urgentApp(messageId, userOpenIds) {
      const c = await ready();
      await call(() => c.im.v1.message.urgentApp({ path: { message_id: messageId }, params: { user_id_type: 'open_id' }, data: { user_id_list: userOpenIds } }));
    },
    async uploadFile(name, data) {
      const c = await ready();
      const r = (await call(() => c.im.v1.file.create({ data: { file_type: 'stream', file_name: name, file: data } }))) as Loose;
      const key = r?.file_key ?? r?.data?.file_key;
      if (typeof key !== 'string') throw new Error(`upload returned no file_key: ${JSON.stringify(r).slice(0, 200)}`);
      return key;
    },
    async uploadImage(_name, data) {
      const c = await ready();
      const r = (await call(() => c.im.v1.image.create({ data: { image_type: 'message', image: data } }))) as Loose;
      const key = r?.image_key ?? r?.data?.image_key;
      if (typeof key !== 'string') throw new Error(`upload returned no image_key: ${JSON.stringify(r).slice(0, 200)}`);
      return key;
    },
    async createDoc(title, markdown, folderToken, images) {
      return createDocWith(await ready(), title, markdown, folderToken, images, log);
    },
    async rewriteDoc(documentId, markdown) {
      const c = await ready();
      const n = await docChildCount(c, documentId);
      if (n > 0) await call(() => c.docx.v1.documentBlockChildren.batchDelete({ path: { document_id: documentId, block_id: documentId }, data: { start_index: 0, end_index: n } }));
      await insertMarkdown(c, documentId, markdown, 0);
    },
    async appendDoc(documentId, markdown) {
      const c = await ready();
      await insertMarkdown(c, documentId, markdown, await docChildCount(c, documentId));
    },
    async listChatTabs(chatId) {
      const c = await ready();
      const r = (await call(() => c.im.v1.chatTab.listTabs({ path: { chat_id: chatId } }))) as Loose;
      return chatTabs(r);
    },
    async addDocTab(chatId, name, docUrl) {
      const c = await ready();
      const r = (await call(() => c.im.v1.chatTab.create({ path: { chat_id: chatId }, data: { chat_tabs: [{ tab_name: name, tab_type: 'doc', tab_content: { doc: docUrl } }] } }))) as Loose;
      const tab = chatTabs(r).find((t) => t.name === name && t.url === docUrl);
      if (tab === undefined) throw new Error('chat tab create returned no matching tab');
      return tab.id;
    },
    async setDocPublic(documentId, mode) {
      const c = await ready();
      await call(() => c.drive.v1.permissionPublic.patch({ path: { token: documentId }, params: { type: 'docx' }, data: docPublicSettings(mode) }));
    },
    async grantDoc(documentId, memberType, memberId, perm) {
      const c = await ready();
      await call(() => c.drive.v1.permissionMember.create({ path: { token: documentId }, params: { type: 'docx', need_notification: false }, data: { member_type: memberType, member_id: memberId, perm } }));
    },
    async botOpenId() {
      const c = await ready();
      try {
        const r = (await c.request({ url: '/open-apis/bot/v3/info', method: 'GET' })) as Loose;
        const id = r?.bot?.open_id ?? r?.data?.bot?.open_id;
        return typeof id === 'string' ? id : undefined;
      } catch (error) {
        log(`[feishu] bot/v3/info failed: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    },
    async chatMemberNames(chatId) {
      const c = await ready();
      const out: Record<string, string> = {};
      let pageToken: string | undefined;
      for (let i = 0; i < 10; i += 1) {
        const r = (await call(() => c.im.v1.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: 'open_id', page_size: 100, ...(pageToken === undefined ? {} : { page_token: pageToken }) } }))) as Loose;
        for (const m of (r?.data?.items ?? []) as Loose[]) if (typeof m?.member_id === 'string' && typeof m?.name === 'string') out[m.member_id] = m.name;
        if (r?.data?.has_more !== true || typeof r?.data?.page_token !== 'string') break;
        pageToken = r.data.page_token;
      }
      return out;
    },
    async downloadResource(messageId, key, type, maxBytes) {
      const c = await ready();
      let r: Loose;
      try {
        r = await c.im.v1.messageResource.get({ params: { type }, path: { message_id: messageId, file_key: key } });
      } catch (error) {
        // 下载接口的错误体可能是流：读出来（最多 64 KB）再解析错误码
        const data: Loose = (error as Loose)?.response?.data;
        let parsed: Loose = data;
        if (data !== undefined && data !== null && typeof data[Symbol.asyncIterator] === 'function') {
          try {
            parsed = JSON.parse((await readCapped(data, 65_536)).toString('utf8'));
          } catch {
            parsed = undefined;
          }
        }
        if (parsed !== undefined && typeof parsed?.code === 'number') throw new FeishuApiError(parsed.code, String(parsed.msg ?? ''));
        throw error;
      }
      if (r !== undefined && typeof r?.code === 'number' && r.code !== 0) throw new FeishuApiError(r.code, String(r.msg ?? ''));
      const data = await readCapped(r.getReadableStream(), maxBytes);
      const type0 = r?.headers?.['content-type'];
      return { data, ...(typeof type0 === 'string' && type0.length > 0 ? { mime: type0.split(';')[0]!.trim() } : {}) };
    },
    async getMessage(messageId) {
      const c = await ready();
      const r = (await call(() => c.im.v1.message.get({ path: { message_id: messageId }, params: { user_id_type: 'open_id' } }))) as Loose;
      const item: Loose = r?.data?.items?.[0];
      if (item === undefined) return undefined;
      return {
        messageType: String(item.msg_type ?? ''),
        content: String(item.body?.content ?? ''),
        ...(typeof item.sender?.sender_type === 'string' ? { senderType: item.sender.sender_type as string } : {}),
        ...(typeof item.sender?.id === 'string' ? { senderId: item.sender.id as string } : {}),
        ...(typeof item.chat_id === 'string' ? { chatId: item.chat_id as string } : {}),
      };
    },
    async addReaction(messageId, emojiType) {
      const c = await ready();
      const r = (await call(() => c.im.v1.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } } }))) as Loose;
      return String(r?.data?.reaction_id ?? '');
    },
    async deleteReaction(messageId, reactionId) {
      const c = await ready();
      await call(() => c.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }));
    },
    async speechToText(pcm) {
      const c = await ready();
      // file_id：16 位字母数字（调用方生成）；format 只支持 pcm，engine_type 只支持 16k_auto
      const fileId = Array.from({ length: 16 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('');
      const r = (await call(() => c.speech_to_text.v1.speech.fileRecognize({ data: { speech: { speech: pcm.toString('base64') }, config: { file_id: fileId, format: 'pcm', engine_type: '16k_auto' } } }))) as Loose;
      return String(r?.data?.recognition_text ?? '');
    },
    async startWs(handlers) {
      await ready();
      const dispatcher = new lark.EventDispatcher({}).register({
        'im.message.receive_v1': async (data: Loose) => {
          try {
            await handlers.onMessage(normalizeMessage(data));
          } catch (error) {
            log(`[feishu] message handler failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
        'card.action.trigger': async (data: Loose) => {
          try {
            return await handlers.onCardAction(normalizeCardAction(data));
          } catch (error) {
            log(`[feishu] card action handler failed: ${error instanceof Error ? error.message : String(error)}`);
            return { toast: { type: 'error', content: '处理失败，请在 pi 中处理' } };
          }
        },
        'application.bot.menu_v6': async (data: Loose) => {
          try {
            await handlers.onMenu?.(normalizeMenu(data));
          } catch (error) {
            log(`[feishu] menu handler failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        },
      });
      ws = new lark.WSClient({ appId, appSecret, domain: lark.Domain?.Feishu, loggerLevel: lark.LoggerLevel?.warn });
      await ws.start({ eventDispatcher: dispatcher });
    },
    async close() {
      try {
        ws?.close?.({ force: true });
      } catch {
        // 忽略：旧版 SDK 没有 close
      }
      ws = undefined;
    },
  };
}

// ---------------------------------------------------------------------------
// 云文档：markdown → 文档块，并把 markdown 里引用的本地图片上传进去。

/** 云文档公开设置（docShare = tenant / anyone）对应的 permissionPublic 字段。 */
export function docPublicSettings(mode: 'tenant' | 'anyone'): Record<string, unknown> {
  return mode === 'anyone'
    ? { external_access: true, link_share_entity: 'anyone_readable', comment_entity: 'anyone_can_view', share_entity: 'only_full_access' }
    : { link_share_entity: 'tenant_readable', comment_entity: 'anyone_can_view', share_entity: 'only_full_access' };
}

/** 文档块类型：文本、图片（docx 文档块的 block_type）。 */
const BLOCK_TEXT = 2;
const BLOCK_IMAGE = 27;
/** 图片在文档里的最大显示宽度（像素），更宽的按比例缩小。 */
const DOC_IMAGE_MAX_WIDTH = 1200;
/** 上传云文档图片要开通的权限（任选其一；docs:document.media:upload 最小）。 */
export const DOC_IMAGE_SCOPE = 'docs:document.media:upload（上传云文档中的图片和附件），或 drive:drive';

/**
 * 用一个飞书 SDK 客户端（或测试里的假客户端）新建云文档：document.create → document.convert（markdown → 块）→
 * documentBlockDescendant.create 分批插入；再把图片块逐个换成上传的图片（drive.v1.media.uploadAll + documentBlock.patch 的 replace_image）。
 * 找不到对应图片或上传失败的图片块换成一行文字占位，避免文档里留下一直“加载中”的空图片。
 */
export async function createDocWith(
  c: Loose,
  title: string,
  markdown: string,
  folderToken: string | undefined,
  images: DocImage[] | undefined,
  log: (line: string) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ documentId: string; url: string; images?: DocImagesResult }> {
  const created = (await call(() => c.docx.v1.document.create({ data: { title: title.slice(0, 200), ...(folderToken === undefined ? {} : { folder_token: folderToken }) } }))) as Loose;
  const documentId = created?.data?.document?.document_id;
  if (typeof documentId !== 'string') throw new Error(`document.create returned no document_id: ${JSON.stringify(created).slice(0, 200)}`);
  const { conv, firsts, blocks, byId, realId } = await insertMarkdown(c, documentId, markdown, 0);
  const imageUrls = new Map<string, string>();
  for (const m of (conv?.data?.block_id_to_image_urls ?? []) as Loose[]) if (typeof m?.block_id === 'string') imageUrls.set(m.block_id, String(m.image_url ?? ''));
  const imageBlocks = blocks.filter((b) => b?.block_type === BLOCK_IMAGE).map((b) => String(b.block_id));
  const result = imageBlocks.length === 0 ? undefined : await fillDocImages(c, documentId, firsts, byId, realId, imageBlocks, imageUrls, images ?? [], log, sleep);
  let url = `https://feishu.cn/docx/${documentId}`;
  try {
    const meta = (await c.drive.v1.meta.batchQuery({ data: { request_docs: [{ doc_token: documentId, doc_type: 'docx' }], with_url: true } })) as Loose;
    const u = meta?.data?.metas?.[0]?.url;
    if (typeof u === 'string' && u.startsWith('https://')) url = u;
  } catch (error) {
    log(`[feishu] doc url lookup failed (using ${url}): ${error instanceof Error ? error.message : String(error)}`);
  }
  return { documentId, url, ...(result === undefined ? {} : { images: result }) };
}

/** 文档根块下的顶层块数（追加时插在最后、整篇替换时全部删掉）。 */
async function docChildCount(c: Loose, documentId: string): Promise<number> {
  const r = (await call(() => c.docx.v1.documentBlock.get({ path: { document_id: documentId, block_id: documentId } }))) as Loose;
  return ((r?.data?.block?.children ?? []) as unknown[]).length;
}

function chatTabs(r: Loose): ChatTab[] {
  return ((r?.data?.chat_tabs ?? []) as Loose[]).map((t) => {
    const content = (t?.tab_content ?? {}) as Loose;
    const url = typeof content.doc === 'string' ? content.doc : typeof content.url === 'string' ? content.url : undefined;
    return { id: String(t?.tab_id ?? ''), name: String(t?.tab_name ?? ''), type: String(t?.tab_type ?? ''), ...(url === undefined ? {} : { url }) };
  });
}

/** markdown → 文档块（document.convert），从根块的第 index 个位置起分批插入。返回转换结果和临时块 ID → 真实块 ID。 */
export async function insertMarkdown(c: Loose, documentId: string, markdown: string, startIndex: number): Promise<{ conv: Loose; firsts: string[]; blocks: Loose[]; byId: Map<string, Loose>; realId: Map<string, string> }> {
  const conv = (await call(() => c.docx.v1.document.convert({ data: { content_type: 'markdown', content: markdown } }))) as Loose;
  const firsts: string[] = conv?.data?.first_level_block_ids ?? [];
  // 表格块的 merge_info 是只读字段，插入前要去掉
  const blocks: Loose[] = ((conv?.data?.blocks ?? []) as Loose[]).map((b) => {
    if (b?.table?.property?.merge_info === undefined) return b;
    const { merge_info: _m, ...property } = b.table.property;
    return { ...b, table: { ...b.table, property } };
  });
  // 一次最多插 1000 个块：按顶层块分批（每批带上它们的全部子孙）
  const byId = new Map<string, Loose>(blocks.map((b) => [String(b.block_id), b]));
  const subtree = (id: string, out: Loose[]): void => {
    const b = byId.get(id);
    if (b === undefined) return;
    out.push(b);
    for (const child of (b.children ?? []) as string[]) subtree(child, out);
  };
  // 临时块 ID → 插入后的真实块 ID
  const realId = new Map<string, string>();
  let index = startIndex;
  let batch: { ids: string[]; blocks: Loose[] } = { ids: [], blocks: [] };
  const flush = async (): Promise<void> => {
    if (batch.ids.length === 0) return;
    const b = batch;
    batch = { ids: [], blocks: [] };
    const r = (await call(() => c.docx.v1.documentBlockDescendant.create({ path: { document_id: documentId, block_id: documentId }, data: { children_id: b.ids, index, descendants: b.blocks } }))) as Loose;
    for (const rel of (r?.data?.block_id_relations ?? []) as Loose[]) if (typeof rel?.temporary_block_id === 'string' && typeof rel?.block_id === 'string') realId.set(rel.temporary_block_id, rel.block_id);
    index += b.ids.length;
  };
  for (const id of firsts) {
    const tree: Loose[] = [];
    subtree(id, tree);
    if (batch.blocks.length + tree.length > 900) await flush();
    batch.ids.push(id);
    batch.blocks.push(...tree);
  }
  await flush();
  return { conv, firsts, blocks, byId, realId };
}

/** 逐个处理图片块（顺序进行，限流 / 5xx 时退避重试）：上传并替换，或换成文字占位。 */
async function fillDocImages(
  c: Loose,
  documentId: string,
  firsts: string[],
  byId: Map<string, Loose>,
  realId: Map<string, string>,
  imageBlocks: string[],
  imageUrls: Map<string, string>,
  images: DocImage[],
  log: (line: string) => void,
  sleep: (ms: number) => Promise<void>,
): Promise<DocImagesResult> {
  const out: DocImagesResult = { total: imageBlocks.length, uploaded: 0, failed: [] };
  const retry = <T>(fn: () => Promise<T>): Promise<T> => withRetry(() => call(fn as () => Promise<Loose>) as Promise<T>, sleep, log);
  const parentOf = new Map<string, string>();
  for (const b of byId.values()) for (const child of (b.children ?? []) as string[]) parentOf.set(child, String(b.block_id));
  for (const temp of imageBlocks) {
    const ref = imageUrls.get(temp) ?? '';
    const img = images.find((i) => sameRef(i.ref, ref));
    const label = img?.name ?? (ref.length > 0 ? ref : '（无路径）');
    const block = realId.get(temp);
    let reason = img === undefined ? '没有找到这个本地文件' : '上传失败';
    if (img !== undefined && block !== undefined && out.permission === undefined) {
      try {
        const up = (await retry(() =>
          c.drive.v1.media.uploadAll({ data: { file_name: img.name, parent_type: 'docx_image', parent_node: block, size: img.data.byteLength, extra: JSON.stringify({ drive_route_token: documentId }), file: img.data } }),
        )) as Loose;
        const token = up?.file_token ?? up?.data?.file_token;
        if (typeof token !== 'string' || token.length === 0) throw new Error(`upload returned no file_token: ${JSON.stringify(up).slice(0, 200)}`);
        const size = imageSize(img.data);
        const scaled = size === undefined ? undefined : size.width > DOC_IMAGE_MAX_WIDTH ? { width: DOC_IMAGE_MAX_WIDTH, height: Math.max(1, Math.round((size.height * DOC_IMAGE_MAX_WIDTH) / size.width)) } : size;
        await retry(() => c.docx.v1.documentBlock.patch({ path: { document_id: documentId, block_id: block }, data: { replace_image: { token, ...(scaled ?? {}) } } }));
        out.uploaded += 1;
        continue;
      } catch (error) {
        if (isPermissionError(error)) {
          out.permission = `飞书应用缺少上传云文档图片的权限，请在开发者后台开通 ${DOC_IMAGE_SCOPE}`;
          log(`[feishu] doc image upload not permitted (grant ${DOC_IMAGE_SCOPE}): ${error instanceof Error ? error.message : String(error)}`);
        } else {
          log(`[feishu] doc image ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (img !== undefined && out.permission !== undefined) reason = '应用缺少上传权限';
    out.failed.push(label);
    // 空图片块会一直显示“加载中”：删掉，在原位置插一行文字
    const parentTemp = parentOf.get(temp);
    const parent = parentTemp === undefined ? documentId : realId.get(parentTemp);
    const at = parentTemp === undefined ? firsts.indexOf(temp) : ((byId.get(parentTemp)?.children ?? []) as string[]).indexOf(temp);
    if (parent === undefined || at < 0 || block === undefined) {
      log(`[feishu] doc image ${label}: ${reason}; could not locate the block to replace it with a placeholder`);
      continue;
    }
    try {
      await retry(() => c.docx.v1.documentBlockChildren.batchDelete({ path: { document_id: documentId, block_id: parent }, data: { start_index: at, end_index: at + 1 } }));
      await retry(() =>
        c.docx.v1.documentBlockChildren.create({ path: { document_id: documentId, block_id: parent }, data: { index: at, children: [{ block_type: BLOCK_TEXT, text: { elements: [{ text_run: { content: `（图片 ${label} ${reason}）` } }] } }] } }),
      );
    } catch (error) {
      log(`[feishu] doc image ${label}: placeholder failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out;
}

/** markdown 里的图片路径与 convert 返回的 image_url 是否指同一个：原文相同，或去掉 ./、URL 解码后相同。 */
export function sameRef(a: string, b: string): boolean {
  if (a === b) return true;
  const norm = (s: string): string => {
    let t = s.trim().replace(/^<|>$/g, '');
    try {
      t = decodeURI(t);
    } catch {
      // 保留原文
    }
    return t.replace(/^\.\//, '');
  };
  return norm(a) === norm(b);
}

/** 限流（HTTP 429、99991400）或服务端错误（5xx）时退避重试，最多 4 次。 */
async function withRetry<T>(fn: () => Promise<T>, sleep: (ms: number) => Promise<void>, log: (line: string) => void): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const status = error instanceof FeishuApiError ? error.status : (error as Loose)?.response?.status;
      const retriable = status === 429 || (typeof status === 'number' && status >= 500) || (error instanceof FeishuApiError && error.code === 99991400);
      if (!retriable || attempt >= 3) throw error;
      const wait = 500 * 2 ** attempt;
      log(`[feishu] doc API ${status ?? ''} ${error instanceof Error ? error.message : ''}; retry ${attempt + 1}/3 in ${wait}ms`);
      await sleep(wait);
    }
  }
}

/** 从图片字节里读宽高（PNG、JPEG、GIF、WebP）；认不出时返回 undefined。 */
export function imageSize(b: Buffer): { width: number; height: number } | undefined {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('ascii', 12, 16) === 'IHDR') return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 30 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
    const kind = b.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    return undefined;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // JPEG：逐段找 SOF0..SOF15（除去 DHT C4、JPG C8、DAC CC）
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return undefined;
      const marker = b[i + 1]!;
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return undefined;
}
