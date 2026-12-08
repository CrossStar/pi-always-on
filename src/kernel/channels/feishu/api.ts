// 飞书开放平台的最小接口（design.md §14.7）。渠道只依赖 FeishuApi，测试用假实现；
// 真实实现 sdkApi 懒加载官方 SDK `@larksuiteoapi/node-sdk`（可选依赖，未安装时在启动时报错）。

export type ReceiveIdType = 'open_id' | 'chat_id' | 'user_id' | 'union_id' | 'email';

/** 飞书接口返回非 0 错误码时抛出。 */
export class FeishuApiError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`feishu error ${code}: ${message}`);
    this.name = 'FeishuApiError';
    this.code = code;
  }
}

/** 已知错误码（§14.7）。 */
export const FeishuCodes = {
  /** 发送频率超限。 */
  rateLimited: 230020,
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

/** 云文档协作者：用户（open_id）或群（chat_id）。 */
export type DocMemberType = 'openid' | 'openchat';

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
  /** 新建云文档（docx）并写入 markdown（转换成文档块），返回文档 ID 与链接。folderToken 省略时建在应用自己的空间。 */
  createDoc?(title: string, markdown: string, folderToken?: string): Promise<{ documentId: string; url: string }>;
  /** 给云文档加协作者（用户或群）。 */
  grantDoc?(documentId: string, memberType: DocMemberType, memberId: string, perm: 'view' | 'edit' | 'full_access'): Promise<void>;
  /** 机器人自己的 open_id（GET /open-apis/bot/v3/info）。 */
  botOpenId?(): Promise<string | undefined>;
  /** 下载消息里的资源（需要“获取与上传图片或文件资源”权限 im:resource）。超过 maxBytes 抛 ResourceTooLargeError。 */
  downloadResource?(messageId: string, key: string, type: 'image' | 'file', maxBytes: number): Promise<DownloadedResource>;
  /** 读一条消息（被引用的消息）：类型、内容 JSON、发送者类型。 */
  getMessage?(messageId: string): Promise<{ messageType: string; content: string; senderType?: string; senderId?: string } | undefined>;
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
    if (data !== undefined && typeof data?.code === 'number') throw new FeishuApiError(data.code, String(data.msg ?? ''));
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
    async createDoc(title, markdown, folderToken) {
      const c = await ready();
      const created = (await call(() => c.docx.v1.document.create({ data: { title: title.slice(0, 200), ...(folderToken === undefined ? {} : { folder_token: folderToken }) } }))) as Loose;
      const documentId = created?.data?.document?.document_id;
      if (typeof documentId !== 'string') throw new Error(`document.create returned no document_id: ${JSON.stringify(created).slice(0, 200)}`);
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
      let index = 0;
      let batch: { ids: string[]; blocks: Loose[] } = { ids: [], blocks: [] };
      const flush = async (): Promise<void> => {
        if (batch.ids.length === 0) return;
        const b = batch;
        batch = { ids: [], blocks: [] };
        await call(() => c.docx.v1.documentBlockDescendant.create({ path: { document_id: documentId, block_id: documentId }, data: { children_id: b.ids, index, descendants: b.blocks } }));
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
      let url = `https://feishu.cn/docx/${documentId}`;
      try {
        const meta = (await c.drive.v1.meta.batchQuery({ data: { request_docs: [{ doc_token: documentId, doc_type: 'docx' }], with_url: true } })) as Loose;
        const u = meta?.data?.metas?.[0]?.url;
        if (typeof u === 'string' && u.startsWith('https://')) url = u;
      } catch (error) {
        log(`[feishu] doc url lookup failed (using ${url}): ${error instanceof Error ? error.message : String(error)}`);
      }
      return { documentId, url };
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
