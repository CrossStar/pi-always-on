// 自定义模型服务（W3，D45）：让后台 agent 用用户自己的模型 key（DeepSeek、通义千问、Kimi、智谱、豆包、OpenAI、Anthropic，或任何网关）。
// pi-ai 内置了 deepseek、moonshotai(-cn)、qwen-token-plan(-cn)、zai(-coding-cn)、minimax-cn 等 provider（key 取各自的环境变量）；
// 内置目录里没有的（例如 DashScope 兼容模式、智谱开放平台 v4、自建网关），在这里用 createProvider 注册。
// 接口格式由厂商决定（api）：chat-completions → pi-ai openai-completions；responses → openai-responses；anthropic-messages → anthropic-messages。
// vision 为 true 时模型的 input 含 image（agent 能直接看扫描页）。
// key 只从宿主进程的环境变量读取（keyEnv），不写进配置、不进日志。

import type { Api, Model, MutableModels, Provider, ProviderStreams } from '@earendil-works/pi-ai';
import { envApiKeyAuth } from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { createProvider } from '@earendil-works/pi-ai/models';
import type { CustomProviderConfig } from './api.ts';
import { isReasoningModelId } from '../kernel/common/models.ts';

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** 配置里的接口格式 → pi-ai 的 api 名与实现。 */
export function piApiFor(api: CustomProviderConfig['api']): { api: Api; impl: () => ProviderStreams } {
  switch (api ?? 'chat-completions') {
    case 'responses':
      return { api: 'openai-responses', impl: openAIResponsesApi };
    case 'anthropic-messages':
      return { api: 'anthropic-messages', impl: anthropicMessagesApi };
    case 'chat-completions':
      return { api: 'openai-completions', impl: openAICompletionsApi };
    default:
      throw new Error(`unknown model api ${String(api)} (chat-completions, responses or anthropic-messages)`);
  }
}

/** 校验并构造一个 provider；配置错误时抛出带原因的错误。 */
export function customProvider(spec: CustomProviderConfig): Provider {
  if (typeof spec.id !== 'string' || !ID.test(spec.id)) throw new Error(`agent provider id must be lowercase letters, digits, _ or - (got ${String(spec.id)})`);
  if (typeof spec.baseUrl !== 'string' || !/^https?:\/\//.test(spec.baseUrl)) throw new Error(`agent provider ${spec.id} needs an http(s) baseUrl`);
  if (typeof spec.keyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(spec.keyEnv)) throw new Error(`agent provider ${spec.id} needs keyEnv (an environment variable name)`);
  if (!Array.isArray(spec.models) || spec.models.length === 0) throw new Error(`agent provider ${spec.id} needs at least one model`);
  const { api, impl } = piApiFor(spec.api);
  let baseUrl = spec.baseUrl.replace(/\/+$/, '');
  // 配置里的 baseUrl 统一含 /v1（与 docs 批量处理一致）；pi-ai 的 Anthropic 客户端自己加 /v1/messages
  if (api === 'anthropic-messages') baseUrl = baseUrl.replace(/\/v1$/, '');
  const models: Model<Api>[] = spec.models.map((m) => {
    const o = typeof m === 'string' ? { id: m } : m;
    if (typeof o.id !== 'string' || o.id.length === 0) throw new Error(`agent provider ${spec.id}: model id is required`);
    const vision = 'vision' in o && typeof o.vision === 'boolean' ? o.vision : spec.vision === true;
    return {
      id: o.id,
      name: o.id,
      api,
      provider: spec.id,
      baseUrl,
      // 推理模型（D46）：配置里没写时按模型名认出常见的推理模型，默认打开 thinking
      reasoning: o.reasoning ?? isReasoningModelId(o.id),
      input: vision ? ['text', 'image'] : ['text'],
      // 单价未知：花费按 0 记（每日预算只对报告了花费的 provider 生效，见 docs/engine.md）
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: o.contextWindow ?? 128_000,
      maxTokens: o.maxTokens ?? 16_384,
      // OpenAI 兼容服务的 thinking 参数写法（D46）：deepseek、qwen、zai 各不相同
      ...('thinkingFormat' in o && typeof o.thinkingFormat === 'string' && api === 'openai-completions' ? { compat: { thinkingFormat: o.thinkingFormat } } : {}),
    } as Model<Api>;
  });
  return createProvider({
    id: spec.id,
    name: spec.name ?? spec.id,
    baseUrl,
    auth: { apiKey: envApiKeyAuth(spec.name ?? spec.id, [spec.keyEnv]) },
    models,
    api: impl(),
    ...(spec.headers === undefined ? {} : { headers: spec.headers }),
  });
}

/** 把配置里的自定义 provider 注册进模型目录（同名覆盖内置的）。 */
export function registerCustomProviders(models: MutableModels, specs: readonly CustomProviderConfig[] | undefined): void {
  for (const spec of specs ?? []) models.setProvider(customProvider(spec));
}
