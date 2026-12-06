// 测试用：假的 OpenAI 兼容模型服务（node:http）。按请求里的“文件：<标签>”返回确定的 JSON；
// 可以让某个标签第一次返回不合法的输出、第一次返回 429、一直返回不合法输出，或所有请求返回 401。

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateRawSync, crc32 } from 'node:zlib';

export interface FakeRequest {
  label: string | undefined;
  auth: string | undefined;
  model: string;
  /** 文字内容（图文混排的消息只取文字部分）。 */
  messages: { role: string; content: string }[];
  /** 原始请求体（断言图片部分等）。 */
  body: Record<string, unknown>;
}

export class FakeLlm {
  readonly requests: FakeRequest[] = [];
  readonly invalidOnce = new Set<string>();
  readonly invalidAlways = new Set<string>();
  readonly rateOnce = new Set<string>();
  authFail = false;
  delayMs = 0;
  /** 自定义回复（返回 undefined 时走默认的作文打分）。 */
  responder: ((req: FakeRequest, user: string) => string | undefined) | undefined;
  /** 闸门：设置后，第 holdAfter 个之后到达的请求挂起，直到 release()（测试据此在确定的位置停掉作业）。 */
  holdAfter: number | undefined;
  #held: (() => void)[] = [];
  #server: Server | undefined;
  #seen = new Map<string, number>();
  url = '';

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString('utf8')));
      req.on('end', () => {
        void this.#handle(req.url ?? '', req.headers['authorization'], body).then(({ status, json }) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(json));
        });
      });
    });
    await new Promise<void>((r) => this.#server!.listen(0, '127.0.0.1', () => r()));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1`;
    return this;
  }

  async close(): Promise<void> {
    this.release();
    this.#server?.closeAllConnections();
    await new Promise<void>((r) => this.#server?.close(() => r()) ?? r());
  }

  /** 正挂在闸门上的请求数。 */
  get blocked(): number {
    return this.#held.length;
  }

  /** 打开闸门：放行挂起的请求，之后的请求不再挂起。 */
  release(): void {
    this.holdAfter = undefined;
    for (const go of this.#held.splice(0)) go();
  }

  /** 某个标签收到的请求数。 */
  count(label: string): number {
    return this.requests.filter((r) => r.label === label).length;
  }

  async #handle(url: string, auth: string | string[] | undefined, raw: string): Promise<{ status: number; json: unknown }> {
    if (!url.endsWith('/chat/completions')) return { status: 404, json: { error: 'not found' } };
    const body = JSON.parse(raw) as { model: string; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
    const flat = (c: string | { type: string; text?: string }[]): string => (typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? (p.text ?? '') : '')).join(''));
    const messages = body.messages.map((m) => ({ role: m.role, content: flat(m.content) }));
    const user = messages.find((m) => m.role === 'user')?.content ?? '';
    const label = /^文件：(.*)$/m.exec(user)?.[1];
    const authStr = Array.isArray(auth) ? auth[0] : auth;
    const fr: FakeRequest = { label, auth: authStr, model: body.model, messages, body: body as unknown as Record<string, unknown> };
    this.requests.push(fr);
    if (this.holdAfter !== undefined && this.requests.length > this.holdAfter) await new Promise<void>((r) => this.#held.push(r));
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.authFail) return { status: 401, json: { error: { message: 'Authentication Fails, your api key is invalid' } } };
    if (label === undefined) return reply('{"ok": true}');
    const custom = this.responder?.(fr, user);
    if (custom !== undefined) return reply(custom);
    const n = (this.#seen.get(label) ?? 0) + 1;
    this.#seen.set(label, n);
    if (this.rateOnce.has(label) && n === 1) return { status: 429, json: { error: { message: 'Rate limit reached, slow down' } } };
    if (this.invalidAlways.has(label)) return reply('{"score": "very good"}');
    if (this.invalidOnce.has(label) && n === 1) return reply('this is not json');
    const text = user.split('\n\n').slice(1).join('\n\n');
    return reply(JSON.stringify({ score: text.length % 41, level: '良', comment: `评语 ${label}` }));
  }
}

function reply(content: string): { status: number; json: unknown } {
  return { status: 200, json: { choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } };
}

/** 作文批改的输出 schema（测试用）。 */
export const ESSAY_SCHEMA = {
  type: 'object',
  required: ['score', 'level', 'comment'],
  properties: {
    score: { type: 'integer', minimum: 0, maximum: 40 },
    level: { type: 'string', enum: ['优', '良', '中', '差'] },
    comment: { type: 'string' },
  },
};

// ---------------------------------------------------------------------------
// 最小 zip 写入：用来在测试里生成 .docx

export function zip(entries: { name: string; data: Buffer; store?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const comp = e.store === true ? e.data : deflateRawSync(e.data);
    const crc = crc32(e.data);
    const method = e.store === true ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, comp);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

/** 生成一个最小 .docx：每个字符串一段。 */
export function docx(paragraphs: string[], opts: { store?: boolean } = {}): Buffer {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body = paragraphs.map((p) => `<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:t xml:space="preserve">${esc(p)}</w:t></w:r></w:p>`).join('');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>') },
    { name: 'word/document.xml', data: Buffer.from(xml, 'utf8') },
  ];
  return zip(opts.store === true ? entries.map((e) => ({ ...e, store: true })) : entries);
}
