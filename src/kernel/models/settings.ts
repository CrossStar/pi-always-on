// 模型设置（docs.models.*，D45）。属于内核（agent 也用它选模型），不随 docs 包的开关消失；方法名与 config.json 里的
// docs.model / docs.customProviders 沿用 docs 前缀，保持与已有客户端和配置兼容。
// 厂商决定接口格式（api）与是否能看图（vision）。
// 内置厂商预设的 api 固定；用户可以自定义厂商（config.json 的 docs.customProviders），key 只在 secrets.env（AO_LLM_API_KEY_<ID>）。
// 选中的模型存 config.json 的 docs.model { provider, model }（另存一份解析结果 baseUrl/api/vision 便于人读，读取时以厂商为准）。
// 旧版的 provider 'custom'（自带 baseUrl）在读取时迁成一个 id 为 custom 的自定义厂商。
// 批量处理可以跟随工作区 agent 的模型：docs.model 存 { inherit: 'agent' }，读取时按 hub.agent.model 的厂商与模型解析。
// 每个厂商最近一次测试的结果存 config.json 的 docs.providerTests（连同所测 key 的短指纹，换了 key 就不再显示）。

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../common/atomic-file.ts';
import { RpcError, RpcErrorCode } from '../rpc/peer.ts';
import { chatJson, describeKind, guessVision, isModelApi, keyEnvFor, LlmError, MODEL_APIS, PROVIDERS, type ErrorKind, type ModelApi } from './llm.ts';

export interface ModelSettingsConfig {
  home: string;
  env: NodeJS.ProcessEnv;
  saveSecret(key: string, value: string): void;
  fetchImpl?: typeof fetch;
  /** 工作区 agent 当前单独选的厂商与模型（hub.agent.model）；批量处理跟随 agent 时用。 */
  agentModel?: () => { provider?: string | undefined; model?: string | undefined } | undefined;
}

/** 厂商最近一次测试的结果。 */
export interface ProviderTest {
  ok: boolean;
  at: number;
  model: string;
  latencyMs: number;
  errorKind?: ErrorKind;
}

/** 用户自定义的厂商。 */
export interface CustomProvider {
  id: string;
  name: string;
  api: ModelApi;
  baseUrl: string;
  vision: boolean;
  models: string[];
  headers?: Record<string, string>;
}

/** 解析后的模型选择（交给批次与 agent）。 */
export interface ModelChoice {
  provider: string;
  model: string;
  baseUrl: string;
  api: ModelApi;
  vision: boolean;
  headers?: Record<string, string>;
}

/** docs.models.providers 的一项。 */
export interface ProviderEntry {
  id: string;
  name: string;
  api: ModelApi;
  baseUrl: string;
  /** 默认模型。 */
  model: string;
  models?: string[];
  vision: boolean;
  custom: boolean;
  keyEnv: string;
  keyPresent: boolean;
  /** key 的末 4 位（…abcd）。 */
  keyHint?: string;
  /** 用当前 key 最近一次测试的结果。 */
  lastTest?: ProviderTest;
}

const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED_HEADERS = new Set(['authorization', 'x-api-key', 'content-type', 'content-length', 'host', 'anthropic-version']);

/** key 的短指纹：只用来判断测试结果是不是当前这把 key 的。 */
function keyPrint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

/** 由名字生成 id：ASCII 字母数字转小写、其他字符变 -；全是中文时用 provider-<n>。 */
export function slugOf(name: string, taken: (id: string) => boolean): string {
  let base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (base.length === 0 || !PROVIDER_ID.test(base)) base = 'provider';
  if (!taken(base)) return base;
  for (let i = 2; i < 1_000; i += 1) if (!taken(`${base}-${i}`)) return `${base}-${i}`;
  throw bad('too many providers with this name');
}

export class ModelSettings {
  readonly #cfg: ModelSettingsConfig;

  constructor(cfg: ModelSettingsConfig) {
    this.#cfg = cfg;
  }

  #readConfig(): Record<string, unknown> {
    const file = join(this.#cfg.home, 'config.json');
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
  }

  #writeDocs(update: (docs: Record<string, unknown>) => void): void {
    const raw = this.#readConfig();
    const docs = (typeof raw['docs'] === 'object' && raw['docs'] !== null ? { ...(raw['docs'] as Record<string, unknown>) } : {}) as Record<string, unknown>;
    update(docs);
    raw['docs'] = docs;
    writeFileAtomic(join(this.#cfg.home, 'config.json'), `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  }

  #keyPresent(id: string): boolean {
    const k = this.#cfg.env[keyEnvFor(id)];
    return k !== undefined && k.length > 0;
  }

  /** 厂商的 key 状态与当前 key 的最近测试结果。 */
  #keyView(id: string): { keyPresent: boolean; keyHint?: string; lastTest?: ProviderTest } {
    const key = this.#cfg.env[keyEnvFor(id)];
    if (key === undefined || key.length === 0) return { keyPresent: false };
    const tests = ((this.#readConfig()['docs'] ?? {}) as { providerTests?: Record<string, (ProviderTest & { key?: string }) | undefined> }).providerTests;
    const t = tests?.[id];
    const out: { keyPresent: boolean; keyHint?: string; lastTest?: ProviderTest } = { keyPresent: true, keyHint: `…${key.slice(-4)}` };
    if (t !== undefined && t.key === keyPrint(key)) {
      const { key: _k, ...shown } = t;
      out.lastTest = shown;
    }
    return out;
  }

  #recordTest(id: string, key: string, t: ProviderTest): void {
    this.#writeDocs((d) => {
      const prev = (typeof d['providerTests'] === 'object' && d['providerTests'] !== null ? d['providerTests'] : {}) as Record<string, unknown>;
      d['providerTests'] = { ...prev, [id]: { ...t, key: keyPrint(key) } };
    });
  }

  /** 批量处理是否跟随工作区 agent 的模型。 */
  followsAgent(): boolean {
    const m = ((this.#readConfig()['docs'] ?? {}) as { model?: { inherit?: unknown } }).model;
    return m?.inherit === 'agent';
  }

  /** 自定义厂商；顺带把旧版的 custom 选择迁成自定义厂商（写回 config.json）。 */
  customProviders(): CustomProvider[] {
    const raw = this.#readConfig();
    const docs = (raw['docs'] ?? {}) as { customProviders?: unknown; model?: { provider?: unknown; model?: unknown; baseUrl?: unknown } };
    const list = Array.isArray(docs.customProviders) ? (docs.customProviders as CustomProvider[]).filter((p) => typeof p?.id === 'string' && PROVIDER_ID.test(p.id)) : [];
    const m = docs.model;
    if (m?.provider === 'custom' && typeof m.baseUrl === 'string' && !list.some((p) => p.id === 'custom')) {
      const migrated: CustomProvider = { id: 'custom', name: '自定义', api: 'chat-completions', baseUrl: m.baseUrl, vision: false, models: typeof m.model === 'string' && m.model.length > 0 ? [m.model] : [] };
      list.push(migrated);
      this.#writeDocs((d) => {
        d['customProviders'] = list;
      });
    }
    return list.map((p) => ({ ...p, api: isModelApi(p.api) ? p.api : 'chat-completions', vision: p.vision === true, models: Array.isArray(p.models) ? p.models.filter((x) => typeof x === 'string') : [] }));
  }

  providers(): ProviderEntry[] {
    const presets: ProviderEntry[] = PROVIDERS.map((p) => ({ id: p.id, name: p.name, api: p.api, baseUrl: p.baseUrl, model: p.model, vision: p.vision, custom: false, keyEnv: keyEnvFor(p.id), ...this.#keyView(p.id) }));
    const custom: ProviderEntry[] = this.customProviders().map((p) => ({
      id: p.id,
      name: p.name,
      api: p.api,
      baseUrl: p.baseUrl,
      model: p.models[0] ?? '',
      models: p.models,
      vision: p.vision,
      custom: true,
      keyEnv: keyEnvFor(p.id),
      ...this.#keyView(p.id),
    }));
    return [...presets, ...custom];
  }

  /** 选中厂商与模型 → 完整的模型选择。baseUrl 覆盖只对旧版 custom 有效（兼容）。 */
  choice(provider: string, model: string | undefined, baseUrlOverride?: string): ModelChoice {
    const preset = PROVIDERS.find((x) => x.id === provider);
    if (preset !== undefined) {
      const m = model ?? preset.model;
      if (m.length === 0) throw bad(`provider ${provider} needs a model name`);
      return { provider, model: m, baseUrl: preset.baseUrl, api: preset.api, vision: m === preset.model ? preset.vision : guessVision(provider, m) };
    }
    const c = this.customProviders().find((x) => x.id === provider);
    if (c === undefined) throw bad(`unknown provider ${provider}; use one of ${this.providers().map((p) => p.id).join(', ')}, or define it with docs.models.providers.save`);
    const m = model ?? c.models[0];
    if (m === undefined || m.length === 0) throw bad(`provider ${provider} needs a model name`);
    const baseUrl = provider === 'custom' && baseUrlOverride !== undefined ? baseUrlOverride : c.baseUrl;
    if (!/^https?:\/\//.test(baseUrl)) throw bad(`provider ${provider} needs an http(s) baseUrl`);
    const out: ModelChoice = { provider, model: m, baseUrl, api: c.api, vision: c.vision };
    if (c.headers !== undefined && Object.keys(c.headers).length > 0) out.headers = c.headers;
    return out;
  }

  configured(): ModelChoice | undefined {
    const custom = this.customProviders(); // 先迁移
    const m = ((this.#readConfig()['docs'] ?? {}) as { model?: { provider?: unknown; model?: unknown; inherit?: unknown } }).model;
    if (m?.inherit === 'agent') {
      const a = this.#cfg.agentModel?.();
      if (a?.provider === undefined || a.provider === '') return undefined;
      try {
        return this.choice(a.provider, a.model === '' ? undefined : a.model);
      } catch {
        return undefined;
      }
    }
    if (m === undefined || typeof m.provider !== 'string' || typeof m.model !== 'string') return undefined;
    if (PROVIDERS.every((p) => p.id !== m.provider) && custom.every((p) => p.id !== m.provider)) return undefined;
    try {
      return this.choice(m.provider, m.model);
    } catch {
      return undefined;
    }
  }

  /** 参数里的选择优先，其次已选的模型，再其次厂商的默认模型。 */
  resolve(p: { provider?: string; model?: string; baseUrl?: string } | undefined): ModelChoice {
    const cfg = this.configured();
    const provider = p?.provider ?? cfg?.provider;
    if (provider === undefined) throw bad('no model configured; choose one with docs.models.set');
    const same = cfg?.provider === provider ? cfg : undefined;
    return this.choice(provider, p?.model ?? same?.model, p?.baseUrl);
  }

  info(): Record<string, unknown> {
    const m = this.configured();
    const inherit = this.followsAgent() ? { inherit: 'agent' } : {};
    if (m === undefined) return { configured: false, keyPresent: false, ...inherit };
    const keyEnv = keyEnvFor(m.provider);
    const key = this.#cfg.env[keyEnv];
    const present = key !== undefined && key.length > 0;
    const { headers: _h, ...shown } = m;
    return { configured: true, ...shown, keyEnv, keyPresent: present, ...(present ? { keyHint: `…${key.slice(-4)}` } : {}), ...inherit };
  }

  #saveKey(id: string, apiKey: unknown): void {
    if (apiKey === undefined) return;
    if (typeof apiKey !== 'string' || apiKey.trim().length < 8 || /\s/.test(apiKey.trim())) throw bad('apiKey looks invalid (expected a single token)');
    const keyEnv = keyEnvFor(id);
    this.#cfg.saveSecret(keyEnv, apiKey.trim());
    this.#cfg.env[keyEnv] = apiKey.trim();
  }

  /** 设置或清除一个厂商的 key（不改选中的模型）。apiKey 为 null 或空串时清除。 */
  setKey(p: { id?: unknown; apiKey?: unknown }): ProviderEntry {
    const id = p.id;
    if (typeof id !== 'string') throw bad('id is required');
    const entry = this.providers().find((x) => x.id === id);
    if (entry === undefined) throw bad(`unknown provider ${id}`);
    if (p.apiKey === null || p.apiKey === '') this.#clearKey(id);
    else this.#saveKey(id, p.apiKey);
    return this.providers().find((x) => x.id === id)!;
  }

  #clearKey(id: string): void {
    const keyEnv = keyEnvFor(id);
    if (!this.#keyPresent(id)) return;
    this.#cfg.saveSecret(keyEnv, '');
    delete this.#cfg.env[keyEnv];
  }

  set(p: { provider?: unknown; model?: unknown; baseUrl?: unknown; apiKey?: unknown; inherit?: unknown }): Record<string, unknown> {
    // 批量处理跟随工作区 agent：agent 得先单独选好模型（否则两边互相跟随）
    if (p.inherit !== undefined) {
      if (p.inherit !== 'agent') throw bad("inherit must be 'agent'");
      if (p.provider !== undefined || p.model !== undefined || p.apiKey !== undefined) throw bad('inherit cannot be combined with provider, model or apiKey');
      const a = this.#cfg.agentModel?.();
      if (a?.provider === undefined || a.provider === '') throw new RpcError(RpcErrorCode.conflict, 'the agent model follows the batch model; choose the agent model first (agent.model.set)');
      this.choice(a.provider, a.model === '' ? undefined : a.model); // agent 用的不是 docs 认识的厂商时报错
      this.#writeDocs((d) => {
        d['model'] = { inherit: 'agent' };
      });
      return this.info();
    }
    if (typeof p.provider !== 'string' || !PROVIDER_ID.test(p.provider)) throw bad(`provider must be one of ${this.providers().map((x) => x.id).join(', ')}`);
    const model = typeof p.model === 'string' && p.model.length > 0 ? p.model : undefined;
    // 兼容旧版：provider 'custom' + baseUrl 建立（或更新）id 为 custom 的自定义厂商
    if (p.provider === 'custom' && typeof p.baseUrl === 'string' && p.baseUrl.length > 0) {
      const existing = this.customProviders().find((x) => x.id === 'custom');
      this.saveProvider({
        id: 'custom',
        name: existing?.name ?? '自定义',
        api: existing?.api ?? 'chat-completions',
        baseUrl: p.baseUrl,
        vision: existing?.vision ?? false,
        models: [...new Set([...(model === undefined ? [] : [model]), ...(existing?.models ?? [])])],
        ...(existing?.headers === undefined ? {} : { headers: existing.headers }),
      });
    } else if (p.baseUrl !== undefined && p.baseUrl !== '') {
      throw bad('baseUrl belongs to the provider; change it with docs.models.providers.save');
    }
    const choice = this.choice(p.provider, model);
    this.#saveKey(choice.provider, p.apiKey);
    this.#writeDocs((d) => {
      d['model'] = { provider: choice.provider, model: choice.model, baseUrl: choice.baseUrl, api: choice.api, vision: choice.vision };
    });
    return this.info();
  }

  saveProvider(p: Record<string, unknown>): ProviderEntry {
    const list = this.customProviders();
    const name = typeof p['name'] === 'string' ? p['name'].trim() : '';
    if (name.length === 0 || name.length > 60) throw bad('name is required (at most 60 characters)');
    if (!isModelApi(p['api'])) throw bad(`api must be one of ${MODEL_APIS.join(', ')}`);
    const baseUrl = typeof p['baseUrl'] === 'string' ? p['baseUrl'].trim().replace(/\/+$/, '') : '';
    if (!/^https?:\/\/\S+$/.test(baseUrl)) throw bad('baseUrl must be an http(s) URL (usually ending in /v1)');
    if (p['vision'] !== undefined && typeof p['vision'] !== 'boolean') throw bad('vision must be true or false');
    const models = p['models'];
    if (!Array.isArray(models) || models.length === 0 || models.length > 50 || models.some((m) => typeof m !== 'string' || m.trim().length === 0 || m.length > 120)) {
      throw bad('models must be a non-empty list of model names (the first is the default)');
    }
    let headers: Record<string, string> | undefined;
    if (p['headers'] !== undefined && p['headers'] !== null) {
      const h = p['headers'];
      if (typeof h !== 'object' || Array.isArray(h)) throw bad('headers must be an object of header name → value');
      headers = {};
      for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
        if (!HEADER_NAME.test(k) || RESERVED_HEADERS.has(k.toLowerCase())) throw bad(`header ${k} is not allowed`);
        if (typeof v !== 'string' || v.length > 500 || /[\r\n]/.test(v)) throw bad(`header ${k} must be a single-line string`);
        headers[k] = v;
      }
      if (Object.keys(headers).length > 20) throw bad('at most 20 headers');
    }
    const presetIds = new Set(PROVIDERS.map((x) => x.id));
    let id: string;
    if (p['id'] !== undefined) {
      if (typeof p['id'] !== 'string' || !PROVIDER_ID.test(p['id'])) throw bad('id must be lowercase letters, digits, _ or - (at most 40)');
      id = p['id'];
      if (presetIds.has(id)) throw bad(`${id} is a built-in provider; built-in providers cannot be changed (choose another id)`);
    } else id = slugOf(name, (x) => presetIds.has(x) || list.some((c) => c.id === x));
    const entry: CustomProvider = { id, name, api: p['api'], baseUrl, vision: p['vision'] === true, models: [...new Set((models as string[]).map((m) => m.trim()))] };
    if (headers !== undefined && Object.keys(headers).length > 0) entry.headers = headers;
    if (p['apiKey'] !== undefined && p['apiKey'] !== null && p['apiKey'] !== '') this.#saveKey(id, p['apiKey']);
    const next = [...list.filter((c) => c.id !== id), entry];
    this.#writeDocs((d) => {
      d['customProviders'] = next;
      // 已选中这个厂商时，同步人读的解析结果
      const m = d['model'] as { provider?: unknown; model?: unknown } | undefined;
      if (m?.provider === id) d['model'] = { provider: id, model: typeof m.model === 'string' && entry.models.includes(m.model) ? m.model : entry.models[0], baseUrl, api: entry.api, vision: entry.vision };
    });
    return this.providers().find((x) => x.id === id)!;
  }

  removeProvider(p: { id?: unknown }): { ok: true; id: string } {
    if (typeof p.id !== 'string') throw bad('id is required');
    const id = p.id;
    if (PROVIDERS.some((x) => x.id === id)) throw bad(`${id} is a built-in provider and cannot be removed`);
    const list = this.customProviders();
    if (!list.some((c) => c.id === id)) throw bad(`unknown provider ${id}`);
    if (this.configured()?.provider === id) throw new RpcError(RpcErrorCode.conflict, `provider ${id} is the selected model's provider; choose another model first (docs.models.set)`);
    if (this.#cfg.agentModel?.()?.provider === id) throw new RpcError(RpcErrorCode.conflict, `provider ${id} is the agent model's provider; choose another agent model first (agent.model.set)`);
    this.#clearKey(id);
    this.#writeDocs((d) => {
      d['customProviders'] = list.filter((c) => c.id !== id);
      const tests = d['providerTests'];
      if (typeof tests === 'object' && tests !== null) delete (tests as Record<string, unknown>)[id];
    });
    return { ok: true, id };
  }

  /** 用选中的接口格式发一次最小请求；结果按厂商记下（连同所测 key 的指纹）。 */
  async test(p: { provider?: string; model?: string; baseUrl?: string; apiKey?: string }): Promise<Record<string, unknown>> {
    const choice = this.resolve(p);
    const { headers, ...shown } = choice;
    const apiKey = p.apiKey ?? this.#cfg.env[keyEnvFor(choice.provider)];
    if (apiKey === undefined || apiKey.length === 0) return { ok: false, ...shown, latencyMs: 0, errorKind: 'auth', error: `no API key for ${choice.provider}` };
    // 旧版 custom 临时换地址测试时不记
    const record = p.baseUrl === undefined || p.baseUrl === '';
    const t0 = Date.now();
    try {
      const req: Parameters<typeof chatJson>[0] = {
        api: choice.api,
        baseUrl: choice.baseUrl,
        model: choice.model,
        apiKey,
        tries: 1,
        timeoutMs: 20_000,
        maxTokens: 32,
        messages: [{ role: 'user', content: 'Reply with the JSON object {"ok": true} and nothing else.' }],
      };
      if (headers !== undefined) req.headers = headers;
      if (this.#cfg.fetchImpl !== undefined) req.fetchImpl = this.#cfg.fetchImpl;
      await chatJson(req);
      const latencyMs = Date.now() - t0;
      if (record) this.#recordTest(choice.provider, apiKey, { ok: true, at: Date.now(), model: choice.model, latencyMs });
      return { ok: true, ...shown, latencyMs };
    } catch (error) {
      const kind: ErrorKind = error instanceof LlmError ? error.kind : 'network';
      const msg = error instanceof Error ? error.message : String(error);
      const latencyMs = Date.now() - t0;
      if (record) this.#recordTest(choice.provider, apiKey, { ok: false, at: Date.now(), model: choice.model, latencyMs, errorKind: kind });
      return { ok: false, ...shown, latencyMs, errorKind: kind, error: `${describeKind(kind)}: ${msg.split(apiKey).join('***')}` };
    }
  }
}
