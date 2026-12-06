// 自定义 OpenAI 兼容模型服务（W3）：让后台 agent 用用户自己的国内模型 key（DeepSeek、通义千问、Kimi、智谱，或任何 OpenAI 兼容网关）。
// pi-ai 内置了 deepseek、moonshotai(-cn)、qwen-token-plan(-cn)、zai(-coding-cn)、minimax-cn 等 provider（key 取各自的环境变量）；
// 内置目录里没有的（例如 DashScope 兼容模式、智谱开放平台 v4、自建网关），在这里用 createProvider + openai-completions 注册。
// key 只从宿主进程的环境变量读取（keyEnv），不写进配置、不进日志。

import type { Model, MutableModels, Provider } from '@earendil-works/pi-ai';
import { envApiKeyAuth } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createProvider } from '@earendil-works/pi-ai/models';
import type { CustomProviderConfig } from './api.ts';
import { isReasoningModelId } from '../kernel/common/models.ts';

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** 校验并构造一个 provider；配置错误时抛出带原因的错误。 */
export function customProvider(spec: CustomProviderConfig): Provider {
  if (typeof spec.id !== 'string' || !ID.test(spec.id)) throw new Error(`agent provider id must be lowercase letters, digits, _ or - (got ${String(spec.id)})`);
  if (typeof spec.baseUrl !== 'string' || !/^https?:\/\//.test(spec.baseUrl)) throw new Error(`agent provider ${spec.id} needs an http(s) baseUrl`);
  if (typeof spec.keyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(spec.keyEnv)) throw new Error(`agent provider ${spec.id} needs keyEnv (an environment variable name)`);
  if (!Array.isArray(spec.models) || spec.models.length === 0) throw new Error(`agent provider ${spec.id} needs at least one model`);
  const baseUrl = spec.baseUrl.replace(/\/+$/, '');
  const models: Model<'openai-completions'>[] = spec.models.map((m) => {
    const o = typeof m === 'string' ? { id: m } : m;
    if (typeof o.id !== 'string' || o.id.length === 0) throw new Error(`agent provider ${spec.id}: model id is required`);
    return {
      id: o.id,
      name: o.id,
      api: 'openai-completions',
      provider: spec.id,
      baseUrl,
      // 推理模型（D45）：配置里没写时按模型名认出常见的推理模型，默认打开 thinking
      reasoning: o.reasoning ?? isReasoningModelId(o.id),
      input: ['text'],
      // 单价未知：花费按 0 记（每日预算只对报告了花费的 provider 生效，见 README）
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: o.contextWindow ?? 128_000,
      maxTokens: o.maxTokens ?? 16_384,
      ...(o.thinkingFormat === undefined ? {} : { compat: { thinkingFormat: o.thinkingFormat } }),
    } as Model<'openai-completions'>;
  });
  return createProvider({
    id: spec.id,
    name: spec.name ?? spec.id,
    baseUrl,
    auth: { apiKey: envApiKeyAuth(spec.name ?? spec.id, [spec.keyEnv]) },
    models,
    api: openAICompletionsApi(),
  });
}

/** 把配置里的自定义 provider 注册进模型目录（同名覆盖内置的）。 */
export function registerCustomProviders(models: MutableModels, specs: readonly CustomProviderConfig[] | undefined): void {
  for (const spec of specs ?? []) models.setProvider(customProvider(spec));
}
