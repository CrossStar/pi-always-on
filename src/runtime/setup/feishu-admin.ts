// ao setup feishu 用的飞书开放平台接口（直接 HTTP，凭据只在本进程内存里）。daemon 的渠道走 FeishuApi；
// 这里是配置时一次性的检查与设置：取 tenant token、查机器人、查已开通权限、发欢迎消息、建话题群、设机器人菜单、切长连接。
// 全部经注入的 fetch，测试用假实现。

export const FEISHU_OPEN = 'https://open.feishu.cn';

/** 飞书接口返回非 0 错误码。 */
export class FeishuSetupError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status?: number,
  ) {
    super(`飞书错误 ${code}：${message}`);
    this.name = 'FeishuSetupError';
  }
}

export interface BotInfo {
  openId: string;
  name?: string;
  /** 0 未激活、1 已上线…（飞书 bot/v3/info 的 activate_status）。 */
  activateStatus?: number;
}

/** 应用已开通的权限（application/v6/applications/{app_id} 的 scopes；退而用 application/v6/scopes 的授权状态）。 */
export interface ScopeStatus {
  granted: string[];
  /** 已申请、还没授权（等管理员审批）。 */
  pending: string[];
}

export interface FeishuAdmin {
  /** 取 tenant_access_token；凭据不对时抛 FeishuSetupError（10003 / 10014 等）。 */
  tenantToken(): Promise<string>;
  botInfo(): Promise<BotInfo>;
  scopes(appId: string): Promise<ScopeStatus>;
  /** 给某人（open_id）或群（chat_id）发一张简单卡片，返回 message_id。 */
  sendCard(receiveIdType: 'open_id' | 'chat_id', receiveId: string, title: string, body: string): Promise<string>;
  /** 建群（消息形式为话题）：群主是 owner，只有 owner 和机器人；uuid 让重复请求只建一个群。返回 chat_id。 */
  createTopicGroup(ownerOpenId: string, name: string, uuid: string): Promise<string>;
  /** 群是否还在、机器人是否在群里。 */
  chatAlive(chatId: string): Promise<boolean>;
  /** 只给 owner 看的机器人菜单（bot/v3/bot_menu）。 */
  setOwnerMenu(ownerOpenId: string, items: { name: string; eventKey: string }[]): Promise<void>;
  /** 把事件与回调的订阅方式改成长连接，并订阅需要的事件、回调（application.v7 application-config patch）。 */
  useLongConnection(appId: string, events: string[], callbacks: string[]): Promise<void>;
}

type Fetch = typeof fetch;

export function httpFeishuAdmin(appId: string, appSecret: string, fetchImpl: Fetch = fetch, base = FEISHU_OPEN): FeishuAdmin {
  let token: { value: string; until: number } | undefined;
  const parse = async (res: Response): Promise<Record<string, unknown>> => {
    const text = await res.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new FeishuSetupError(-1, `HTTP ${res.status}：${text.slice(0, 200)}`, res.status);
    }
    const code = typeof body['code'] === 'number' ? body['code'] : res.ok ? 0 : -1;
    if (code !== 0) throw new FeishuSetupError(code, String(body['msg'] ?? `HTTP ${res.status}`), res.status);
    return body;
  };
  const tenantToken = async (): Promise<string> => {
    if (token !== undefined && token.until > Date.now()) return token.value;
    const res = await fetchImpl(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    });
    const body = await parse(res);
    const value = body['tenant_access_token'];
    if (typeof value !== 'string' || value.length === 0) throw new FeishuSetupError(-1, '没有返回 tenant_access_token');
    const expire = typeof body['expire'] === 'number' ? body['expire'] : 3600;
    token = { value, until: Date.now() + Math.max(60, expire - 120) * 1000 };
    return value;
  };
  const api = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const t = await tenantToken();
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json; charset=utf-8' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return parse(res);
  };
  const data = (r: Record<string, unknown>): Record<string, unknown> => (typeof r['data'] === 'object' && r['data'] !== null ? (r['data'] as Record<string, unknown>) : {});
  return {
    tenantToken,
    async botInfo() {
      const r = await api('GET', '/open-apis/bot/v3/info');
      const bot = (r['bot'] ?? data(r)['bot'] ?? {}) as Record<string, unknown>;
      const openId = bot['open_id'];
      if (typeof openId !== 'string') throw new FeishuSetupError(-1, '应用没有机器人能力（bot/v3/info 没有 open_id）');
      return { openId, ...(typeof bot['app_name'] === 'string' ? { name: bot['app_name'] } : {}), ...(typeof bot['activate_status'] === 'number' ? { activateStatus: bot['activate_status'] } : {}) };
    },
    async scopes(id) {
      // 线上版本里已开通的应用身份权限（需要“获取应用信息”类权限，一键创建的应用默认有 application:application:self_manage）
      try {
        const r = await api('GET', `/open-apis/application/v6/applications/${encodeURIComponent(id)}?lang=zh_cn`);
        const app = (data(r)['app'] ?? {}) as { scopes?: { scope?: unknown; token_types?: unknown }[] };
        if (Array.isArray(app.scopes)) {
          const granted = app.scopes.filter((s) => typeof s.scope === 'string' && (!Array.isArray(s.token_types) || s.token_types.includes('tenant'))).map((s) => s.scope as string);
          return { granted, pending: [] };
        }
      } catch {
        // 退而查租户授权状态
      }
      const r = await api('GET', '/open-apis/application/v6/scopes');
      const list = (data(r)['scopes'] ?? []) as { scope_name?: unknown; grant_status?: unknown; scope_type?: unknown }[];
      const granted: string[] = [];
      const pending: string[] = [];
      for (const s of list) {
        if (typeof s.scope_name !== 'string' || s.scope_type === 'user') continue;
        (s.grant_status === 1 ? granted : pending).push(s.scope_name);
      }
      return { granted, pending };
    },
    async sendCard(receiveIdType, receiveId, title, body) {
      const card = {
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
        body: { elements: [{ tag: 'markdown', content: body }] },
      };
      const r = await api('POST', `/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, { receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(card) });
      return String(data(r)['message_id'] ?? '');
    },
    async createTopicGroup(ownerOpenId, name, uuid) {
      const r = await api('POST', `/open-apis/im/v1/chats?user_id_type=open_id&set_bot_manager=true&uuid=${encodeURIComponent(uuid)}`, {
        name,
        description: 'pi-always-on：每个任务一个话题。只有你和机器人。',
        owner_id: ownerOpenId,
        user_id_list: [ownerOpenId],
        group_message_type: 'thread',
        chat_mode: 'group',
        chat_type: 'private',
      });
      const id = data(r)['chat_id'];
      if (typeof id !== 'string' || id.length === 0) throw new FeishuSetupError(-1, '建群没有返回 chat_id');
      return id;
    },
    async chatAlive(chatId) {
      try {
        await api('GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
        return true;
      } catch (error) {
        if (error instanceof FeishuSetupError && error.code !== -1) return false;
        throw error;
      }
    },
    async setOwnerMenu(ownerOpenId, items) {
      await api('POST', '/open-apis/bot/v3/bot_menu?user_id_type=open_id', {
        user_id: ownerOpenId,
        bot_menu: {
          bot_menu_items: items.map((it) => ({
            name: it.name,
            i18n_name: { zh_cn: it.name },
            behaviors: [{ type: 'event_key', event_key: it.eventKey, is_primary: true }],
          })),
        },
      });
    },
    async useLongConnection(id, events, callbacks) {
      await api('PATCH', `/open-apis/application/v7/applications/${encodeURIComponent(id)}/config`, {
        event: { subscription_type: 'websocket', add_events: events },
        callback: { callback_type: 'websocket', add_callbacks: callbacks },
      });
    },
  };
}
