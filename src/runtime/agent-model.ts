// 工作区 agent 的模型（D46）：hub.agent.model { provider, model, baseUrl?, thinking }，省略 provider 时沿用 docs 模型。
// provider 可以是 hub.agent.providers 里的 id、docs 的厂商（预设 deepseek、qwen、doubao、kimi、zhipu、openai、anthropic 与用户自定义的；
// 注册成 ao-agent，接口格式与 key AO_LLM_API_KEY_<厂商> 同 docs），或 pi-ai 内置的其他 provider（google、openrouter…，key 用它们的环境变量）。
// thinking 省略时由宿主决定：推理模型 medium，其余 off。网关 agent.model.get / set（本人级）读写这里。

import type { AoConfig } from '../kernel/common/config.ts';
import { isReasoningModelId, THINKING_LEVELS, thinkingFormatFor, type ThinkingLevel } from '../kernel/common/models.ts';
import { RpcError, RpcErrorCode } from '../kernel/rpc/peer.ts';
import { guessVision, keyEnvFor, PROVIDERS } from '../kernel/models/llm.ts';

type AgentCfg = AoConfig['hub']['agent'];
type ProviderEntry = NonNullable<NonNullable<AgentCfg>['providers']>[number];

/** 没有单独配置 agent 模型时，借用 docs.models.set 设的模型（W3）。 */
export const DOCS_MODEL_PROVIDER = 'ao-docs';
/** 单独为 agent 选的 OpenAI 兼容厂商（D46）。 */
export const AGENT_MODEL_PROVIDER = 'ao-agent';

export interface DocsModel {
  provider: string;
  model: string;
  baseUrl: string;
  /** 接口格式（docs 的厂商决定，D45）。 */
  api?: 'chat-completions' | 'responses' | 'anthropic-messages';
  vision?: boolean;
  headers?: Record<string, string>;
}

/**
 * docs 的厂商（内置预设与用户自定义的）→ 完整的模型选择；厂商 docs 不认识时返回 undefined。
 * daemon 传 DocsHubPack.resolveModel；省略时只认内置预设。
 */
export type DocsChoice = (provider: string, model: string | undefined, baseUrl: string | undefined) => DocsModel | undefined;

export interface ResolvedAgentModel {
  /** 用户看到的厂商与模型。 */
  provider: string;
  model: string;
  /** 宿主里的 "provider/model"。 */
  spec: string;
  /** 需要注册的 provider（OpenAI 兼容 / responses / anthropic-messages）。 */
  entry?: ProviderEntry;
  thinking?: ThinkingLevel;
  reasoning: boolean;
  inherited: boolean;
}

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

function entryFor(id: string, label: string, d: DocsModel): ProviderEntry {
  const api = d.api ?? 'chat-completions';
  const fmt = api === 'chat-completions' ? thinkingFormatFor(d.provider) : undefined;
  return {
    id,
    name: label,
    baseUrl: d.baseUrl,
    keyEnv: keyEnvFor(d.provider),
    api,
    vision: d.vision === true,
    ...(d.headers === undefined ? {} : { headers: d.headers }),
    models: [{ id: d.model, reasoning: isReasoningModelId(d.model), ...(fmt === undefined ? {} : { thinkingFormat: fmt }) }],
  };
}

/** 只认内置预设的 DocsChoice（测试与没有 docs 包时）。 */
export const presetChoice: DocsChoice = (provider, model) => {
  const preset = PROVIDERS.find((x) => x.id === provider);
  if (preset === undefined) return undefined;
  const m = model ?? preset.model;
  if (m === '') throw bad(`provider ${provider} needs a model name`);
  return { provider, model: m, baseUrl: preset.baseUrl, api: preset.api, vision: m === preset.model ? preset.vision : guessVision(provider, m) };
};

/** 解析出宿主用的模型；配置不完整时抛参数错误。没有任何模型时返回 undefined。 */
export function resolveAgentModel(agent: AgentCfg, docs: DocsModel | undefined, docsChoice: DocsChoice = presetChoice): ResolvedAgentModel | undefined {
  const m = agent?.model;
  const thinking = m?.thinking !== undefined && (THINKING_LEVELS as readonly string[]).includes(m.thinking) ? m.thinking : undefined;
  const withThinking = (r: Omit<ResolvedAgentModel, 'thinking'>): ResolvedAgentModel => (thinking === undefined ? r : { ...r, thinking });
  const provider = m?.provider;
  if (provider === undefined || provider === '') {
    if (docs === undefined) return undefined;
    return withThinking({ provider: docs.provider, model: docs.model, spec: `${DOCS_MODEL_PROVIDER}/${docs.model}`, entry: entryFor(DOCS_MODEL_PROVIDER, `docs 模型（${docs.provider}）`, docs), reasoning: isReasoningModelId(docs.model), inherited: true });
  }
  // hub.agent.providers 里自己登记的
  const own = (agent?.providers ?? []).find((p) => p.id === provider);
  if (own !== undefined) {
    const first = own.models[0];
    const model = m?.model ?? (typeof first === 'string' ? first : first?.id);
    if (model === undefined) throw bad(`provider ${provider} has no models`);
    const declared = own.models.map((x) => (typeof x === 'string' ? { id: x } : x)).find((x) => x.id === model);
    return withThinking({ provider, model, spec: `${provider}/${model}`, reasoning: declared?.reasoning ?? isReasoningModelId(model), inherited: false });
  }
  // docs 的厂商（预设与用户自定义的）：注册成 ao-agent，接口格式、能否看图、key 都跟 docs 一致
  const d = docsChoice(provider, m?.model, m?.baseUrl);
  if (d !== undefined) {
    return withThinking({ provider, model: d.model, spec: `${AGENT_MODEL_PROVIDER}/${d.model}`, entry: entryFor(AGENT_MODEL_PROVIDER, `agent 模型（${provider}）`, d), reasoning: isReasoningModelId(d.model), inherited: false });
  }
  // pi-ai 内置的 provider（google、openrouter…）：模型目录在宿主上，宿主会核对
  if (m?.model === undefined || m.model === '') throw bad(`provider ${provider} needs a model name`);
  return withThinking({ provider, model: m.model, spec: `${provider}/${m.model}`, reasoning: isReasoningModelId(m.model), inherited: false });
}

/**
 * hub 配置中的宿主配置（接任时下发给宿主）。hub.agent.models（按角色的完整配置）优先；其次 hub.agent.model；
 * 再其次 docs 包设好的模型（key 在宿主环境变量 AO_LLM_API_KEY_<厂商> 里，不下发）。
 */
export function hubAgentHostConfig(agent: AgentCfg, docsModel?: DocsModel, docsChoice?: DocsChoice): Record<string, unknown> | undefined {
  let out: Record<string, unknown>;
  if (agent?.models !== undefined) {
    out = { models: agent.models };
    if (agent.providers !== undefined) out['providers'] = agent.providers;
  } else {
    let r: ResolvedAgentModel | undefined;
    try {
      r = resolveAgentModel(agent, docsModel, docsChoice);
    } catch {
      // hub.agent.model 不完整：退回 docs 模型
      r = resolveAgentModel(agent === undefined ? undefined : { ...agent, model: { ...(agent.model?.thinking === undefined ? {} : { thinking: agent.model.thinking }) } }, docsModel);
    }
    if (r === undefined) return undefined;
    out = { models: { default: { model: r.spec, ...(r.thinking === undefined ? {} : { thinking: r.thinking }) } } };
    const providers = [...(agent?.providers ?? []), ...(r.entry === undefined ? [] : [r.entry])];
    if (providers.length > 0) out['providers'] = providers;
  }
  out['tools'] = agent?.tools ?? 'pi';
  if (agent?.dailyBudgetUsd !== undefined) out['dailyBudgetUsd'] = agent.dailyBudgetUsd;
  if (agent?.maxWakesPerTaskPerDay !== undefined) out['maxWakesPerTaskPerDay'] = agent.maxWakesPerTaskPerDay;
  if (agent?.runTimeoutMinutes !== undefined) out['runTimeoutMs'] = agent.runTimeoutMinutes * 60_000;
  return out;
}

/** agent.model.get 的结果。 */
export function agentModelView(agent: AgentCfg, docs: DocsModel | undefined, docsChoice?: DocsChoice): Record<string, unknown> {
  let r: ResolvedAgentModel | undefined;
  let error: string | undefined;
  try {
    r = resolveAgentModel(agent, docs, docsChoice);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const legacy = agent?.models !== undefined;
  const reasoning = r?.reasoning ?? false;
  const thinking: ThinkingLevel = r?.thinking ?? (reasoning ? 'medium' : 'off');
  return {
    provider: legacy ? null : (r?.provider ?? null),
    model: legacy ? (agent?.models?.default.model ?? null) : (r?.model ?? null),
    thinking: legacy ? ((agent?.models?.default.thinking as ThinkingLevel | undefined) ?? 'off') : thinking,
    thinkingAuto: legacy ? agent?.models?.default.thinking === undefined : r?.thinking === undefined,
    reasoning,
    inherited: legacy ? false : (r?.inherited ?? true),
    tools: agent?.tools ?? 'pi',
    ...(legacy ? { legacy: true } : {}),
    ...(error === undefined ? {} : { error }),
  };
}

/** agent.model.set 的参数核对；返回新的 hub.agent.model（undefined 表示删掉整项）。 */
export function nextAgentModel(cur: NonNullable<AgentCfg>['model'], p: { provider?: unknown; model?: unknown; baseUrl?: unknown; thinking?: unknown }): NonNullable<AgentCfg>['model'] | undefined {
  const next: NonNullable<NonNullable<AgentCfg>['model']> = { ...(cur ?? {}) };
  if (p.provider === null) {
    delete next.provider;
    delete next.model;
    delete next.baseUrl;
  } else if (p.provider !== undefined) {
    if (typeof p.provider !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(p.provider)) throw bad('provider must be a short name (a docs provider such as deepseek / qwen / openai / anthropic or one you defined, a hub.agent.providers id, or another pi-ai provider such as google), or null to use the docs model');
    if (p.provider !== next.provider) {
      delete next.model;
      delete next.baseUrl;
    }
    next.provider = p.provider;
  }
  if (p.model === null) delete next.model;
  else if (p.model !== undefined) {
    if (typeof p.model !== 'string' || p.model.trim() === '' || p.model.length > 200) throw bad('model must be a model name');
    if (next.provider === undefined) throw bad('choose a provider together with the model (or provider: null to use the docs model)');
    next.model = p.model.trim();
  }
  if (p.baseUrl === null) delete next.baseUrl;
  else if (p.baseUrl !== undefined) {
    if (typeof p.baseUrl !== 'string' || !/^https?:\/\//.test(p.baseUrl)) throw bad('baseUrl must be an http(s) URL');
    next.baseUrl = p.baseUrl.replace(/\/+$/, '');
  }
  if (p.thinking === null) delete next.thinking;
  else if (p.thinking !== undefined) {
    if (!(THINKING_LEVELS as readonly unknown[]).includes(p.thinking)) throw bad(`thinking must be one of ${THINKING_LEVELS.join(', ')} (or null for the default: medium for reasoning models, off otherwise)`);
    next.thinking = p.thinking as ThinkingLevel;
  }
  return Object.keys(next).length === 0 ? undefined : next;
}
