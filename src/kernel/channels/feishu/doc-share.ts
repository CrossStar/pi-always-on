// 云文档的分享：给主人可管理权限、给卡片所在的群可阅读权限，再按 docShare 设置公开范围。
// 渠道新建文档时用；scripts/feishu-reshare-docs.ts 对已经建好的文档重新应用（不发消息）。
import { isPermissionError, type FeishuApi } from './api.ts';

/** 云文档的可阅读范围：chat = 只有卡片所在的群（和你）；tenant = 再加组织内获得链接的人；anyone = 互联网上获得链接的人（含外部成员）。 */
export type DocShareMode = 'chat' | 'tenant' | 'anyone';

export interface DocShareTarget {
  /** 主人（给可管理权限）。 */
  userOpenId: string;
  /** 文档链接卡片发到的群；单聊时省略（只有主人能看）。 */
  chat?: string;
  mode: DocShareMode;
}

/** 一次分享的结果；owner 失败时抛错（调用方按“建文档失败”处理），群与公开设置失败只记日志并在结果里标出。 */
export interface DocShareResult {
  chat: 'granted' | 'failed' | 'none';
  public: 'set' | 'failed' | 'skipped';
}

export async function applyDocShare(api: Pick<FeishuApi, 'grantDoc' | 'setDocPublic'>, documentId: string, t: DocShareTarget, log: (line: string) => void, call: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()): Promise<DocShareResult> {
  if (api.grantDoc === undefined) throw new Error('this API cannot grant doc permissions');
  await call(() => api.grantDoc!(documentId, 'openid', t.userOpenId, 'full_access'));
  const out: DocShareResult = { chat: 'none', public: 'skipped' };
  if (t.chat !== undefined) {
    try {
      await call(() => api.grantDoc!(documentId, 'openchat', t.chat!, 'view'));
      out.chat = 'granted';
      log(`[feishu] doc ${documentId}: chat ${t.chat} can view`);
    } catch (error) {
      out.chat = 'failed';
      log(`[feishu] doc ${documentId}: could not grant chat ${t.chat} view (the bot must be in the group; docs:permission.member:create): ${errText(error)}`);
    }
  } else {
    log(`[feishu] doc ${documentId}: shared in the private chat; only the owner is granted`);
  }
  if (t.mode !== 'chat') {
    if (api.setDocPublic === undefined) {
      out.public = 'failed';
      log(`[feishu] doc ${documentId}: this API cannot change public settings (docShare=${t.mode})`);
    } else {
      try {
        await call(() => api.setDocPublic!(documentId, t.mode as 'tenant' | 'anyone'));
        out.public = 'set';
        log(`[feishu] doc ${documentId}: link readable by ${t.mode === 'anyone' ? 'anyone with the link (external access on)' : 'the organization'}`);
      } catch (error) {
        out.public = 'failed';
        const hint = isPermissionError(error) ? ' (grant docs:permission.setting:write_only or drive:drive)' : t.mode === 'anyone' ? ' (the tenant admin may forbid sharing outside the organization)' : '';
        log(`[feishu] doc ${documentId}: could not set public permission ${t.mode}${hint}: ${errText(error)}`);
      }
    }
  }
  return out;
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
