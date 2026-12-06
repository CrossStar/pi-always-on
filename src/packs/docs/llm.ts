// OpenAI 兼容接口的最小客户端（framework.md §2）：POST {baseUrl}/chat/completions，JSON 输出。
// 不引入 SDK；key 只在内存里，不写日志、不出现在错误信息里。

export type ErrorKind = 'format' | 'auth' | 'quota' | 'rate' | 'network' | 'model' | 'unsupported' | 'missing';

export class LlmError extends Error {
  readonly kind: ErrorKind;
  readonly status: number | undefined;
  constructor(kind: ErrorKind, message: string, status?: number) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatRequest {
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
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface ChatResult {
  content: string;
  usage?: Usage;
  attempts: number;
}

/** 内置的国内厂商（都兼容 OpenAI 接口）；custom 由用户填 baseUrl 与模型名。 */
export const PROVIDERS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'qwen', name: '通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'kimi', name: 'Kimi', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-32k' },
  { id: 'zhipu', name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { id: 'custom', name: '自定义（OpenAI 兼容）', baseUrl: '', model: '' },
] as const;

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
};

export function describeKind(kind: ErrorKind): string {
  return KIND_TEXT[kind];
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 一次 JSON 输出的对话补全；可重试的错误按退避重试，最终失败抛 LlmError。 */
export async function chatJson(req: ChatRequest): Promise<ChatResult> {
  const tries = Math.max(1, req.tries ?? 3);
  const base = req.retryBaseMs ?? 1_000;
  const sleep = req.sleep ?? defaultSleep;
  const doFetch = req.fetchImpl ?? fetch;
  const url = `${req.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body: Record<string, unknown> = { model: req.model, messages: req.messages, response_format: { type: 'json_object' }, temperature: 0 };
  if (req.maxTokens !== undefined) body['max_tokens'] = req.maxTokens;
  let last: LlmError | undefined;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    let waitMs = base * 2 ** (attempt - 1);
    let res: Response;
    let text: string;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${req.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(req.timeoutMs ?? 120_000),
      });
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
    let json: { choices?: { message?: { content?: unknown } }[]; usage?: Record<string, unknown> };
    try {
      json = JSON.parse(text) as typeof json;
    } catch {
      throw new LlmError('model', `response is not JSON: ${scrub(text, req.apiKey).slice(0, 200)}`, res.status);
    }
    const content = json.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new LlmError('model', 'response has no choices[0].message.content', res.status);
    const out: ChatResult = { content, attempts: attempt };
    const u = json.usage;
    if (u !== undefined && typeof u === 'object' && u !== null) {
      const usage: Usage = {};
      if (typeof u['prompt_tokens'] === 'number') usage.promptTokens = u['prompt_tokens'];
      if (typeof u['completion_tokens'] === 'number') usage.completionTokens = u['completion_tokens'];
      if (typeof u['total_tokens'] === 'number') usage.totalTokens = u['total_tokens'];
      out.usage = usage;
    }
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

/** 从模型回复里取出 JSON 对象（容忍 ```json 代码块）。 */
export function parseJsonObject(content: string): { value?: Record<string, unknown>; error?: string } {
  let s = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence !== null) s = fence[1] ?? '';
  try {
    const v = JSON.parse(s) as unknown;
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return { error: 'output is not a JSON object' };
    return { value: v as Record<string, unknown> };
  } catch (error) {
    return { error: `output is not valid JSON (${error instanceof Error ? error.message : String(error)})` };
  }
}
