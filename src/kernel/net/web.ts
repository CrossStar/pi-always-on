// 工作区 agent 的 web_search / web_fetch（hub 侧，走出站代理设置；design.md §12.11、D46）。
// 搜索：duckduckgo（默认，HTML 端点，无需 key）、tavily、brave、exa、searxng。
// 抓取：只允许 http(s)；大小与时间有上限；HTML 转成可读文字（去掉 script/style/nav 等，保留标题、列表、表格、链接）。
// SSRF 防护：每一跳（含重定向）先解析域名，指向本机 / 内网 / 链路本地 / 云元数据地址的一律拒绝（hub.agent.web.allowPrivate 可放开）。
// 局限：检查与真正连接之间域名可能被改指（DNS rebinding）；经代理时由代理解析域名，本机解析失败时只能放行给代理。

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type WebProvider = 'duckduckgo' | 'tavily' | 'brave' | 'exa' | 'searxng';
export const WEB_PROVIDERS: readonly WebProvider[] = ['duckduckgo', 'tavily', 'brave', 'exa', 'searxng'];

export interface WebConfig {
  provider?: WebProvider;
  /** 存 API key 的环境变量名（tavily / brave / exa），默认 TAVILY_API_KEY / BRAVE_API_KEY / EXA_API_KEY。 */
  keyEnv?: string;
  /** searxng 的地址，或覆盖其他服务的 API 地址（测试用）。 */
  baseUrl?: string;
  /** 允许抓取本机与内网地址（默认不允许）。 */
  allowPrivate?: boolean;
}

export interface WebDeps {
  fetch: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** 域名解析（测试替换）。 */
  resolve?: (host: string) => Promise<string[]>;
  /** 是否经代理（本机解析失败时放行给代理解析）。 */
  proxied?: (url: string) => boolean;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export class WebError extends Error {}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 20_000;
const FETCH_MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;

// ---------------------------------------------------------------------------------------------
// 地址检查

function v4Private(ip: string): boolean {
  const p = ip.split('.').map(Number);
  const [a, b] = [p[0] ?? 0, p[1] ?? 0];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (p[2] ?? 0) === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** 本机、内网、链路本地、组播、云元数据等不该从 agent 访问的地址。 */
export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return v4Private(ip);
  if (kind !== 6) return true;
  const x = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (x === '::' || x === '::1') return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped !== null) return v4Private(mapped[1]!);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(x)) return true;
  if (/^f[cd]/.test(x)) return true; // fc00::/7
  if (/^fe[89ab]/.test(x)) return true; // fe80::/10
  if (/^ff/.test(x)) return true; // 组播
  return false;
}

async function defaultResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

/** 检查一个 URL 能不能抓；不能时抛 WebError。 */
export async function checkTarget(raw: string, cfg: WebConfig, deps: WebDeps): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebError(`invalid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebError(`only http and https URLs can be fetched (got ${url.protocol})`);
  if (url.username !== '' || url.password !== '') throw new WebError('URLs with credentials are not allowed');
  if (cfg.allowPrivate === true) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata') {
    throw new WebError(`refusing to fetch ${host}: local / internal addresses are blocked (hub.agent.web.allowPrivate)`);
  }
  if (isIP(host) !== 0) {
    if (isPrivateAddress(host)) throw new WebError(`refusing to fetch ${host}: private, loopback, link-local and metadata addresses are blocked (hub.agent.web.allowPrivate)`);
    return url;
  }
  let addrs: string[];
  try {
    addrs = await (deps.resolve ?? defaultResolve)(host);
  } catch (e) {
    if (deps.proxied?.(url.href) === true) return url; // 代理解析
    throw new WebError(`cannot resolve ${host}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const bad = addrs.find((a) => isPrivateAddress(a));
  if (bad !== undefined) throw new WebError(`refusing to fetch ${host}: it resolves to ${bad}, a private / loopback / link-local address (hub.agent.web.allowPrivate)`);
  return url;
}

// ---------------------------------------------------------------------------------------------
// HTML → 文字

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', laquo: '«', raquo: '»', middot: '·', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e.startsWith('#x') || e.startsWith('#X')) return safeChar(Number.parseInt(e.slice(2), 16), m);
    if (e.startsWith('#')) return safeChar(Number.parseInt(e.slice(1), 10), m);
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function safeChar(code: number, fallback: string): string {
  try {
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : fallback;
  } catch {
    return fallback;
  }
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** 可读文字：标题、正文（优先 main / article）、列表、表格、链接。 */
export function htmlToText(html: string, baseUrl?: string): { title: string; text: string } {
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleM === null ? '' : stripTags(titleM[1]!);
  let body = html.replace(/<!--[\s\S]*?-->/g, '');
  body = body.replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer|aside|form|button|select)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body) ?? /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(body);
  if (main !== null && stripTags(main[1]!).length > 200) body = main[1]!;
  body = body
    .replace(/<a\b[^>]*?href\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = stripTags(inner);
      let abs = '';
      try {
        abs = new URL(decodeEntities(href), baseUrl).href;
      } catch {
        abs = '';
      }
      if (label === '') return '';
      return /^https?:/.test(abs) && abs !== label ? `[${label}](${abs})` : label;
    })
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n: string, inner: string) => `\n\n${'#'.repeat(Number(n))} ${stripTags(inner)}\n\n`)
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<(td|th)\b[^>]*>/gi, ' | ')
    .replace(/<\/tr\s*>/gi, ' |\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|section|article|main|ul|ol|table|tr|thead|tbody|blockquote|pre|dl|dt|dd|figure|figcaption|header)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  const lines = decodeEntities(body)
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim());
  const out: string[] = [];
  for (const l of lines) {
    if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
    if (/^(\| )+\|?$/.test(l)) continue;
    out.push(l);
  }
  return { title, text: out.join('\n').trim() };
}

// ---------------------------------------------------------------------------------------------
// 抓取

async function readCapped(res: Response, max: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (res.body === null) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    n += value.length;
    if (n > max) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  const all = new Uint8Array(Math.min(n, max));
  let off = 0;
  for (const p of parts) {
    const take = Math.min(p.length, all.length - off);
    all.set(p.subarray(0, take), off);
    off += take;
    if (off >= all.length) break;
  }
  return { bytes: all, truncated };
}

function charsetOf(contentType: string): string {
  const m = /charset=([^;]+)/i.exec(contentType);
  return (m?.[1] ?? 'utf-8').trim().replace(/["']/g, '').toLowerCase();
}

export interface FetchResult {
  url: string;
  status: number;
  contentType: string;
  title: string;
  text: string;
  truncated: boolean;
}

export async function webFetch(raw: string, opts: { maxChars?: number; signal?: AbortSignal }, cfg: WebConfig, deps: WebDeps): Promise<FetchResult> {
  const maxChars = Math.max(1_000, Math.min(opts.maxChars ?? 40_000, 200_000));
  let url = await checkTarget(raw, cfg, deps);
  const signal = opts.signal === undefined ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : AbortSignal.any([opts.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    try {
      res = await deps.fetch(url.href, { redirect: 'manual', signal, headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' } });
    } catch (e) {
      throw new WebError(`fetch ${url.href} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location') !== null) {
      await res.body?.cancel().catch(() => undefined);
      if (hop >= MAX_REDIRECTS) throw new WebError(`too many redirects from ${raw}`);
      url = await checkTarget(new URL(res.headers.get('location')!, url).href, cfg, deps);
      continue;
    }
    break;
  }
  const contentType = res.headers.get('content-type') ?? '';
  const { bytes, truncated: byteCut } = await readCapped(res, FETCH_MAX_BYTES);
  if (/^(image|audio|video)\/|application\/(pdf|zip|octet-stream|x-|vnd\.)/i.test(contentType)) {
    throw new WebError(`${url.href} is ${contentType.split(';')[0]} (${bytes.length} bytes); web_fetch returns text pages only — download it with bash (curl -o) into the workspace if you need the file`);
  }
  let decoded: string;
  try {
    decoded = new TextDecoder(charsetOf(contentType)).decode(bytes);
  } catch {
    decoded = new TextDecoder().decode(bytes);
  }
  let title = '';
  let text = decoded;
  if (/html|xml/i.test(contentType) || (contentType === '' && /<html|<body|<!doctype/i.test(decoded.slice(0, 2_000)))) {
    const r = htmlToText(decoded, url.href);
    title = r.title;
    text = r.text;
  }
  const cut = text.length > maxChars;
  return { url: url.href, status: res.status, contentType: contentType.split(';')[0] ?? '', title, text: cut ? text.slice(0, maxChars) : text, truncated: cut || byteCut };
}

// ---------------------------------------------------------------------------------------------
// 搜索

/**
 * 网址监测（触发器，P3 C8）：带 If-None-Match / If-Modified-Since 的 GET，同样的 SSRF 防护（每一跳都核对）与大小、超时上限。
 * 304 时 notModified；否则返回可读文字（HTML 转文字，忽略脚本与样式带来的噪声）与新的 ETag / Last-Modified。
 */
export async function webPoll(
  raw: string,
  prev: { etag?: string; lastModified?: string },
  cfg: WebConfig,
  deps: WebDeps,
): Promise<{ url: string; status: number; notModified: boolean; etag?: string; lastModified?: string; title: string; text: string }> {
  let url = await checkTarget(raw, cfg, deps);
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const headers: Record<string, string> = { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' };
  if (prev.etag !== undefined) headers['if-none-match'] = prev.etag;
  if (prev.lastModified !== undefined) headers['if-modified-since'] = prev.lastModified;
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    try {
      res = await deps.fetch(url.href, { redirect: 'manual', signal, headers });
    } catch (e) {
      throw new WebError(`fetch ${url.href} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.status >= 300 && res.status < 400 && res.status !== 304 && res.headers.get('location') !== null) {
      await res.body?.cancel().catch(() => undefined);
      if (hop >= MAX_REDIRECTS) throw new WebError(`too many redirects from ${raw}`);
      url = await checkTarget(new URL(res.headers.get('location')!, url).href, cfg, deps);
      continue;
    }
    break;
  }
  const etag = res.headers.get('etag') ?? undefined;
  const lastModified = res.headers.get('last-modified') ?? undefined;
  const meta = { url: url.href, status: res.status, ...(etag === undefined ? {} : { etag }), ...(lastModified === undefined ? {} : { lastModified }) };
  if (res.status === 304) {
    await res.body?.cancel().catch(() => undefined);
    return { ...meta, notModified: true, title: '', text: '' };
  }
  if (res.status >= 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new WebError(`${url.href} returned HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  const { bytes } = await readCapped(res, FETCH_MAX_BYTES);
  let decoded: string;
  try {
    decoded = new TextDecoder(charsetOf(contentType)).decode(bytes);
  } catch {
    decoded = new TextDecoder().decode(bytes);
  }
  if (/html|xml/i.test(contentType) || (contentType === '' && /<html|<body|<!doctype/i.test(decoded.slice(0, 2_000)))) {
    const r = htmlToText(decoded, url.href);
    return { ...meta, notModified: false, title: r.title, text: r.text };
  }
  return { ...meta, notModified: false, title: '', text: decoded };
}

const DEFAULT_KEY_ENV: Partial<Record<WebProvider, string>> = { tavily: 'TAVILY_API_KEY', brave: 'BRAVE_API_KEY', exa: 'EXA_API_KEY' };

/** DuckDuckGo HTML 端点的结果页：.result__a 是标题链接（跳转链接里 uddg 是真实地址），.result__snippet 是摘要。 */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const out: SearchResult[] = [];
  const blocks = html.split(/(?=<div[^>]+class="[^"]*\bresult\b[^"]*")/i).slice(1);
  for (const b of blocks) {
    if (/result--ad\b/.test(b.slice(0, 300))) continue;
    const a = /<a[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b) ?? /<a[^>]+href="([^"]+)"[^>]+class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(b);
    if (a === null) continue;
    let href = decodeEntities(a[1]!);
    try {
      const u = new URL(href, 'https://duckduckgo.com');
      const real = u.searchParams.get('uddg');
      href = real ?? u.href;
      if (/duckduckgo\.com\/y\.js/.test(href)) continue; // 广告
    } catch {
      continue;
    }
    const s = /class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(a|div|td)>/i.exec(b);
    const title = stripTags(a[2]!);
    if (title === '' || !/^https?:/.test(href)) continue;
    if (out.some((r) => r.url === href)) continue;
    out.push({ title, url: href, snippet: s === null ? '' : stripTags(s[1]!) });
  }
  return out;
}

async function json(res: Response, what: string): Promise<Record<string, unknown>> {
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    throw new WebError(`${what} search failed: HTTP ${res.status}${body === '' ? '' : ` ${body}`}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? (v.filter((x) => typeof x === 'object' && x !== null) as Record<string, unknown>[]) : [];
}

function s(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export async function webSearch(query: string, opts: { count?: number; signal?: AbortSignal }, cfg: WebConfig, deps: WebDeps): Promise<{ provider: WebProvider; results: SearchResult[] }> {
  const q = query.trim();
  if (q.length === 0) throw new WebError('query is required');
  const count = Math.max(1, Math.min(opts.count ?? 8, 20));
  const provider = cfg.provider ?? 'duckduckgo';
  if (!WEB_PROVIDERS.includes(provider)) throw new WebError(`unknown web search provider ${String(provider)}; one of ${WEB_PROVIDERS.join(', ')}`);
  const env = deps.env ?? process.env;
  const signal = opts.signal === undefined ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : AbortSignal.any([opts.signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  const keyEnv = cfg.keyEnv ?? DEFAULT_KEY_ENV[provider];
  const key = keyEnv === undefined ? undefined : env[keyEnv];
  if (keyEnv !== undefined && (key === undefined || key === '')) throw new WebError(`${provider} search needs an API key in the hub's environment variable ${keyEnv}`);
  const call = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      return await deps.fetch(url, { ...init, signal });
    } catch (e) {
      throw new WebError(`${provider} search failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  let results: SearchResult[];
  switch (provider) {
    case 'duckduckgo': {
      const base = cfg.baseUrl ?? 'https://html.duckduckgo.com/html/';
      const res = await call(base, { method: 'POST', headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' }, body: new URLSearchParams({ q, kl: 'wt-wt' }).toString() });
      const html = await res.text();
      results = parseDuckDuckGo(html);
      if (results.length === 0 && (res.status !== 200 || /anomaly|captcha|unusual traffic|challenge/i.test(html))) {
        throw new WebError(`DuckDuckGo refused the request (HTTP ${res.status}, bot check or rate limit). Try again later, or set hub.agent.web.provider to tavily / brave / exa / searxng`);
      }
      break;
    }
    case 'tavily': {
      const res = await call(`${cfg.baseUrl ?? 'https://api.tavily.com'}/search`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ api_key: key, query: q, max_results: count }) });
      results = arr((await json(res, 'tavily'))['results']).map((r) => ({ title: s(r['title']), url: s(r['url']), snippet: s(r['content']) }));
      break;
    }
    case 'brave': {
      const res = await call(`${cfg.baseUrl ?? 'https://api.search.brave.com'}/res/v1/web/search?${new URLSearchParams({ q, count: String(count) })}`, { headers: { accept: 'application/json', 'x-subscription-token': key ?? '' } });
      const web = (await json(res, 'brave'))['web'] as Record<string, unknown> | undefined;
      results = arr(web?.['results']).map((r) => ({ title: s(r['title']), url: s(r['url']), snippet: stripTags(s(r['description'])) }));
      break;
    }
    case 'exa': {
      const res = await call(`${cfg.baseUrl ?? 'https://api.exa.ai'}/search`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key ?? '' }, body: JSON.stringify({ query: q, numResults: count, contents: { text: { maxCharacters: 400 } } }) });
      results = arr((await json(res, 'exa'))['results']).map((r) => ({ title: s(r['title']), url: s(r['url']), snippet: s(r['text']).replace(/\s+/g, ' ').slice(0, 400) }));
      break;
    }
    case 'searxng': {
      if (cfg.baseUrl === undefined) throw new WebError('searxng needs hub.agent.web.baseUrl (your SearXNG instance)');
      const res = await call(`${cfg.baseUrl.replace(/\/+$/, '')}/search?${new URLSearchParams({ q, format: 'json' })}`, { headers: { accept: 'application/json' } });
      results = arr((await json(res, 'searxng'))['results']).map((r) => ({ title: s(r['title']), url: s(r['url']), snippet: s(r['content']) }));
      break;
    }
  }
  return { provider, results: results.filter((r) => r.url !== '').slice(0, count) };
}
