// 模型接口的最小客户端（framework.md §2，D45）：三种接口格式，JSON 输出，可带图片。
// - chat-completions：OpenAI Chat Completions 兼容（POST {baseUrl}/chat/completions；国内厂商大多是这种）；
// - responses：OpenAI Responses（POST {baseUrl}/responses；instructions + input 里的 input_text / input_image，text.format 结构化输出）；
// - anthropic-messages：Anthropic Messages（POST {baseUrl}/messages；x-api-key + anthropic-version，system 在顶层，图片为 base64 块，
//   没有 JSON 模式：靠指令要求只输出 JSON，再从回复里稳健地取出对象）。
// 属于内核（模型设置与 agent 共用；docs 包的批量处理也用它）。不引入 SDK；key 只在内存里，不写日志、不出现在错误信息里。

export type ErrorKind = 'format' | 'auth' | 'quota' | 'rate' | 'network' | 'model' | 'unsupported' | 'missing' | 'vision';

/** 模型的接口格式。 */
export type ModelApi = 'chat-completions' | 'responses' | 'anthropic-messages';
export const MODEL_APIS: readonly ModelApi[] = ['chat-completions', 'responses', 'anthropic-messages'];

export function isModelApi(v: unknown): v is ModelApi {
  return typeof v === 'string' && (MODEL_APIS as readonly string[]).includes(v);
}

export class LlmError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | undefined;
  constructor(kind: ErrorKind, message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** 消息内容的一段：文字，或一张图片（base64，不带 data: 前缀）。 */
export type ContentPart = { type: 'text'; text: string } | { type: 'image'; mime: string; data: string };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatRequest {
  /** 接口格式，默认 chat-completions。 */
  api?: ModelApi;
  baseUrl: string;
  model: string;
  apiKey: string;
  messages: ChatMessage[];
  /** 429 / 5xx / 网络错误的总尝试次数（默认 3）。 */
  tries?: number;
  /** 退避基数（毫秒，默认 1000；第 n 次重试等 base × 2^(n-1)）。 */
  retryBaseMs?: number;
  timeoutMs?: number;
  maxTokens?: number;
  /** 输出的 JSON Schema：responses 用它做结构化输出（text.format json_schema，非 strict）；其他格式只靠指令。 */
  jsonSchema?: Record<string, unknown>;
  /** 额外的请求头（用户自定义厂商的网关要求的，例如组织 ID）；不能覆盖鉴权头。 */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface ChatResult {
  content: string;
  usage?: Usage;
  attempts: number;
}

/**
 * 内置的厂商预设：接口格式（api）与默认模型能否看图（vision），用户不能改；其他服务由用户自定义厂商（models.ts）。
 * 同一厂商里能否看图因模型而异，见 guessVision。
 */
export const PROVIDERS: readonly { id: string; name: string; baseUrl: string; model: string; api: ModelApi; vision: boolean }[] = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', api: 'chat-completions', vision: false },
  { id: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', api: 'chat-completions', vision: false },
  { id: 'doubao', name: '豆包（火山方舟）', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-1-6-250615', api: 'chat-completions', vision: true },
  { id: 'kimi', name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k', api: 'chat-completions', vision: false },
  { id: 'zhipu', name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', api: 'chat-completions', vision: false },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', api: 'responses', vision: true },
  { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5', api: 'anthropic-messages', vision: true },
];

/** 按厂商与模型名猜能否看图（用户没有明确设置 vision 时用）。 */
export function guessVision(provider: string, model: string): boolean {
  const m = model.toLowerCase();
  if (/(^|[-_/])(vl|vision|qvq|omni)([-_.]|$)|-vl-|4v|4\.\dv|glm-4v|moonshot-v1-[0-9]+k-vision|kimi-.*vision/.test(m)) return true;
  if (provider === 'openai' || provider === 'anthropic') return !/embedding|whisper|tts|audio|o1-mini|o3-mini/.test(m);
  if (provider === 'doubao') return /seed-1-[68]|vision|-vl|1-5-thinking-vision/.test(m);
  return false;
}

/** 厂商的 key 在 secrets.env / 环境变量里的名字。 */
export function keyEnvFor(provider: string): string {
  return `AO_LLM_API_KEY_${provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

const QUOTA_HINT = /insufficient[_ ]?(quota|balance)|quota|balance|arrear|余额|欠费|额度/i;

/** 按 HTTP 状态与响应体分类；可重试的返回 retry = true。 */
export function classifyHttp(status: number, body: string): { kind: ErrorKind; retry: boolean } {
  if (status === 401 || status === 403) return { kind: 'auth', retry: false };
  if (status === 402) return { kind: 'quota', retry: false };
  if (status === 429) return QUOTA_HINT.test(body) ? { kind: 'quota', retry: false } : { kind: 'rate', retry: true };
  if (status >= 500) return { kind: 'model', retry: true };
  return { kind: 'model', retry: false };
}

const KIND_TEXT: Record<ErrorKind, string> = {
  format: '输出格式不符',
  auth: 'API key 无效',
  quota: '额度用完',
  rate: '限流',
  network: '网络错误',
  model: '模型服务出错',
  unsupported: '格式不支持',
  missing: '文件不存在',
  vision: '需要能看图的模型',
};

export function describeKind(kind: ErrorKind): string {
  return KIND_TEXT[kind];
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function dataUrl(p: { mime: string; data: string }): string {
  return `data:${p.mime};base64,${p.data}`;
}

function parts(c: string | ContentPart[]): ContentPart[] {
  return typeof c === 'string' ? [{ type: 'text', text: c }] : c;
}

function textOf(c: string | ContentPart[]): string {
  return typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
}

/** 按接口格式构造请求（URL、头、体）。 */
export function buildRequest(req: ChatRequest): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const api = req.api ?? 'chat-completions';
  const base = req.baseUrl.replace(/\/+$/, '');
  if (api === 'responses') {
    const instructions = req.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n\n');
    const input = req.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content: parts(m.content).map((p) => (p.type === 'text' ? { type: m.role === 'assistant' ? 'output_text' : 'input_text', text: p.text } : { type: 'input_image', image_url: dataUrl(p) })),
      }));
    const body: Record<string, unknown> = {
      model: req.model,
      input,
      // 结构化输出：给了 schema 用 json_schema（非 strict：strict 要求每个属性都 required、禁止额外属性）；否则 json_object
      text: { format: req.jsonSchema !== undefined ? { type: 'json_schema', name: 'output', schema: req.jsonSchema, strict: false } : { type: 'json_object' } },
      store: false,
    };
    if (instructions.length > 0) body['instructions'] = instructions;
    if (req.maxTokens !== undefined) body['max_output_tokens'] = req.maxTokens;
    return { url: `${base}/responses`, headers: { 'content-type': 'application/json', authorization: `Bearer ${req.apiKey}` }, body };
  }
  if (api === 'anthropic-messages') {
    const system = req.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n\n');
    const messages = req.messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role,
        content: parts(m.content).map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } })),
      }));
    const body: Record<string, unknown> = { model: req.model, max_tokens: req.maxTokens ?? 8_192, messages, temperature: 0 };
    if (system.length > 0) body['system'] = system;
    return { url: `${base}/messages`, headers: { 'content-type': 'application/json', 'x-api-key': req.apiKey, 'anthropic-version': '2023-06-01' }, body };
  }
  const messages = req.messages.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url', image_url: { url: dataUrl(p) } })),
  }));
  const body: Record<string, unknown> = { model: req.model, messages, response_format: { type: 'json_object' }, temperature: 0 };
  if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
  return { url: `${base}/chat/completions`, headers: { 'content-type': 'application/json', authorization: `Bearer ${req.apiKey}` }, body };
}

/** 按接口格式取出回复文字与用量；取不到时抛 LlmError。 */
export function parseResponse(api: ModelApi, json: Record<string, unknown>, status: number): { content: string; usage?: Usage } {
  const u = json['usage'] as Record<string, unknown> | undefined;
  const num = (k: string): number | undefined => (u !== undefined && typeof u[k] === 'number' ? (u[k] as number) : undefined);
  const usage: Usage = {};
  let content: string | undefined;
  if (api === 'responses') {
    if (typeof json['output_text'] === 'string') content = json['output_text'];
    else if (Array.isArray(json['output'])) {
      const texts: string[] = [];
      for (const o of json['output'] as { type?: string; content?: { type?: string; text?: unknown; refusal?: unknown }[] }[]) {
        for (const c of o.content ?? []) {
          if (c.type === 'output_text' && typeof c.text === 'string') texts.push(c.text);
          if (c.type === 'refusal' && typeof c.refusal === 'string') throw new LlmError('model', `the model refused: ${c.refusal.slice(0, 200)}`, status);
        }
      }
      if (texts.length > 0) content = texts.join('');
    }
    const i = num('input_tokens');
    const o = num('output_tokens');
    if (i !== undefined) usage.promptTokens = i;
    if (o !== undefined) usage.completionTokens = o;
    const t = num('total_tokens') ?? (i !== undefined && o !== undefined ? i + o : undefined);
    if (t !== undefined) usage.totalTokens = t;
    if (content === undefined) throw new LlmError('model', `response has no output text (status ${String(json['status'] ?? '?')})`, status);
  } else if (api === 'anthropic-messages') {
    if (Array.isArray(json['content'])) {
      const texts = (json['content'] as { type?: string; text?: unknown }[]).filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text as string);
      if (texts.length > 0) content = texts.join('');
    }
    const i = num('input_tokens');
    const o = num('output_tokens');
    if (i !== undefined) usage.promptTokens = i;
    if (o !== undefined) usage.completionTokens = o;
    if (i !== undefined && o !== undefined) usage.totalTokens = i + o;
    if (content === undefined) throw new LlmError('model', 'response has no text content', status);
  } else {
    const c = (json['choices'] as { message?: { content?: unknown } }[] | undefined)?.[0]?.message?.content;
    if (typeof c !== 'string') throw new LlmError('model', 'response has no choices[0].message.content', status);
    content = c;
    const p = num('prompt_tokens');
    const co = num('completion_tokens');
    const t = num('total_tokens');
    if (p !== undefined) usage.promptTokens = p;
    if (co !== undefined) usage.completionTokens = co;
    if (t !== undefined) usage.totalTokens = t;
  }
  return Object.keys(usage).length > 0 ? { content, usage } : { content };
}

/** 一次 JSON 输出的模型调用；可重试的错误按退避重试，最终失败抛 LlmError。 */
export async function chatJson(req: ChatRequest): Promise<ChatResult> {
  const tries = Math.max(1, req.tries ?? 3);
  const base = req.retryBaseMs ?? 1_000;
  const sleep = req.sleep ?? defaultSleep;
  const doFetch = req.fetchImpl ?? fetch;
  const api = req.api ?? 'chat-completions';
  const built = buildRequest(req);
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    const lk = k.toLowerCase();
    if (lk !== 'authorization' && lk !== 'x-api-key' && lk !== 'content-type') built.headers[lk] = v;
  }
  let last: LlmError | undefined;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    let waitMs = base * 2 ** (attempt - 1);
    let res: Response;
    let text: string;
    try {
      res = await doFetch(built.url, { method: 'POST', headers: built.headers, body: JSON.stringify(built.body), signal: AbortSignal.timeout(req.timeoutMs ?? 120_000) });
      text = await res.text();
    } catch (error) {
      const msg = error instanceof Error ? (error.name === 'TimeoutError' ? 'request timed out' : `${error.message}${causeText(error)}`) : String(error);
      last = new LlmError('network', `network error: ${scrub(msg, req.apiKey)}`);
      if (attempt < tries) await sleep(waitMs);
      continue;
    }
    if (!res.ok) {
      const c = classifyHttp(res.status, text);
      last = new LlmError(c.kind, `HTTP ${res.status} ${KIND_TEXT[c.kind]}: ${scrub(text, req.apiKey).slice(0, 300)}`, res.status);
      if (!c.retry) throw last;
      const ra = Number(res.headers.get('retry-after'));
      if (Number.isFinite(ra) && ra > 0) waitMs = Math.min(20_000, ra * 1_000);
      if (attempt < tries) await sleep(waitMs);
      continue;
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new LlmError('model', `response is not JSON: ${scrub(text, req.apiKey).slice(0, 200)}`, res.status);
    }
    const r = parseResponse(api, json, res.status);
    const out: ChatResult = { content: r.content, attempts: attempt };
    if (r.usage !== undefined) out.usage = r.usage;
    return out;
  }
  throw last ?? new LlmError('network', 'request failed');
}

function causeText(e: Error): string {
  const c = (e as { cause?: unknown }).cause;
  return c instanceof Error ? ` (${c.message})` : '';
}

function scrub(text: string, key: string): string {
  return key.length >= 4 ? text.split(key).join('***') : text;
}

/** 从模型回复里取出 JSON 对象（容忍 ```json 代码块，以及对象前后的说明文字：取第一个括号配平的对象）。 */
export function parseJsonObject(content: string): { value?: Record<string, unknown>; error?: string } {
  let s = content.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(s);
  if (fence !== null) s = fence[1] ?? '';
  const tryParse = (x: string): { value?: Record<string, unknown>; error?: string } => {
    try {
      const v = JSON.parse(x) as unknown;
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return { error: 'output is not a JSON object' };
      return { value: v as Record<string, unknown> };
    } catch (error) {
      return { error: `output is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
    }
  };
  const first = tryParse(s);
  if (first.value !== undefined) return first;
  for (const obj of balancedObjects(s)) {
    const r = tryParse(obj);
    if (r.value !== undefined) return r;
  }
  return first;
}

/** 文字里依次出现的括号配平的 {...}（跳过字符串里的括号）。 */
function* balancedObjects(s: string): Generator<string> {
  for (let start = s.indexOf('{'); start >= 0; start = s.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    for (let i = start; i < s.length; i += 1) {
      const ch = s[i];
      if (inStr) {
        if (ch === '\\') i += 1;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          yield s.slice(start, i + 1);
          break;
        }
      }
    }
  }
}
