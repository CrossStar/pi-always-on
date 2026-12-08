// 模型设置的网关方法（D45）：服务商与 key、选中的模型、连接测试。属于内核：agent 的模型（agent.model.*）也依赖这里的
// 服务商与 key，所以不随 docs 包的开关消失。方法名沿用 docs.models.* 前缀，与已有客户端兼容。

import type { Handler } from '../rpc/peer.ts';
import type { ModelSettings } from './settings.ts';

/** 模型设置的方法名（hub 方法表里不属于任何包）。 */
export const MODEL_METHODS = [
  'docs.models.providers',
  'docs.models.providers.save',
  'docs.models.providers.key',
  'docs.models.providers.remove',
  'docs.models.get',
  'docs.models.set',
  'docs.models.test',
] as const;

export function modelHandlers(models: ModelSettings): Map<string, Handler> {
  return new Map<string, Handler>([
    ['docs.models.providers', () => models.providers()],
    ['docs.models.providers.save', (p) => models.saveProvider((p ?? {}) as Record<string, unknown>)],
    ['docs.models.providers.key', (p) => models.setKey((p ?? {}) as { id?: unknown; apiKey?: unknown })],
    ['docs.models.providers.remove', (p) => models.removeProvider((p ?? {}) as { id?: unknown })],
    ['docs.models.get', () => models.info()],
    ['docs.models.set', (p) => models.set((p ?? {}) as Record<string, unknown>)],
    ['docs.models.test', (p) => models.test((p ?? {}) as { provider?: string; model?: string; baseUrl?: string; apiKey?: string })],
  ]);
}
