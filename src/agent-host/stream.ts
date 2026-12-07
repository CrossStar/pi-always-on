// 工作区对话的实时片段（agent.wsStream → hub → agent.stream）：从 pi-durable 对话视图（Conversation.watch）
// 里读出正在生成的回答（pi.live 的 generation.message，约 100 ms 提交一次）与已经落下的回答条目，
// 拼成这一轮（一次 run，可能含多次生成与工具调用）按顺序的若干段：思考、回答文字、工具步骤，
// 节流后只把增量发给 hub。最终回答仍经 agent.wsSay（agent.message）到达，这里还汇总这一轮的思考文字随回答存下。

import type { WsStreamParams, WsStreamPart, WsThinking } from './api.ts';

type Kind = WsStreamPart['kind'];

interface Part {
  kind: Kind;
  text: string;
  title?: string;
  /** 出现的时刻与最后一次变化（或下一段出现）的时刻，估计思考耗时。 */
  start: number;
  end: number;
}

interface Sent {
  kind: Kind;
  len: number;
  title?: string;
}

/** 对话视图里用到的部分（Conversation.watch 的值）。 */
export interface StreamView {
  readonly entries: readonly { readonly id: number; readonly model?: readonly unknown[] }[];
  readonly docs: Readonly<Record<string, unknown>>;
}

interface Block {
  type?: string;
  text?: string;
  thinking?: string;
  name?: string;
  arguments?: unknown;
}

/** 每批每段最多发这么多字，余下的下一批再发（hub 侧也按这个上限截）。 */
const MAX_DELTA = 16_000;

/** 工具步骤的一行说明：工具名加上最有代表性的一个参数（命令、路径、查询…），截短。 */
export function toolTitle(name: string, args: unknown): string {
  const a = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
  for (const k of ['command', 'path', 'file', 'query', 'url', 'pattern', 'title', 'name', 'id', 'action']) {
    const v = a[k];
    if (typeof v === 'string' && v.trim().length > 0) {
      const one = v.trim().replace(/\s+/g, ' ');
      return `${name} · ${one.length > 80 ? `${one.slice(0, 79)}…` : one}`;
    }
  }
  return name;
}

/** 条目里助手消息的内容块（工具结果、用户输入等不算）。 */
function assistantBlocks(model: readonly unknown[] | undefined): Block[][] {
  const out: Block[][] = [];
  for (const m of model ?? []) {
    const msg = m as { role?: string; content?: unknown };
    if (msg.role === 'assistant' && Array.isArray(msg.content)) out.push(msg.content as Block[]);
  }
  return out;
}

/** 回答条目自身的思考文字（没有实时片段时的退路）。 */
export function entryThinking(entry: { model?: readonly unknown[] } | undefined): string {
  const out: string[] = [];
  for (const blocks of assistantBlocks(entry?.model)) {
    for (const b of blocks) if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim().length > 0) out.push(b.thinking.trim());
  }
  return out.join('\n\n');
}

export interface WsStreamerOptions {
  task: string;
  /** 发给 hub；抛错时这一批丢掉（界面以最终回答为准）。 */
  send: (p: WsStreamParams) => Promise<void>;
  now?: () => number;
  /** 节流间隔（默认 100 ms）。 */
  intervalMs?: number;
  /** 发送失败（例如旧 hub 没有 agent.wsStream）时调用；返回 true 表示以后不再发。 */
  onError?: (e: unknown) => boolean;
}

export class WsStreamer {
  readonly #o: Required<Omit<WsStreamerOptions, 'onError'>> & Pick<WsStreamerOptions, 'onError'>;
  #turn: string | undefined;
  #turnInput: unknown;
  #seq = 0;
  #parts: Part[] = [];
  #sent: Sent[] = [];
  /** 从这一段起要通知客户端作废（模型重试或内容被替换）。 */
  #resetFrom: number | undefined;
  /** 当前生成的第一段在 #parts 里的位置。 */
  #base = 0;
  #attempt: unknown;
  #lastEntry = -1;
  #primed = false;
  #done = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending = false;
  #disabled = false;
  #closed = false;
  #waiters: { entry: number; resolve: () => void }[] = [];
  #sentDone: string | undefined;

  constructor(o: WsStreamerOptions) {
    this.#o = { now: Date.now, intervalMs: 100, ...o };
  }

  /** 喂入对话视图的一个新值。 */
  feed(view: StreamView): void {
    if (this.#closed) return;
    const live = (view.docs['pi.live'] ?? {}) as {
      run?: { inputs?: unknown[] };
      generation?: { attempt?: unknown; message?: { content?: unknown } };
    };
    const run = live.run;
    if (!this.#primed) {
      // 第一次：此前的条目都不算这一轮
      this.#primed = true;
      for (const e of view.entries) this.#lastEntry = Math.max(this.#lastEntry, Number(e.id));
    }
    const input = run?.inputs?.[0];
    if (run !== undefined && (this.#turn === undefined || this.#done || (input !== undefined && this.#turnInput !== undefined && input !== this.#turnInput))) {
      if (this.#turn !== undefined && !this.#done) this.#finish();
      this.#begin(input);
    } else if (run !== undefined && this.#turnInput === undefined && input !== undefined) this.#turnInput = input;
    // 已经落下的回答：按条目里的最终内容定稿这一次生成
    for (const e of view.entries) {
      const id = Number(e.id);
      if (id <= this.#lastEntry) continue;
      this.#lastEntry = id;
      if (this.#turn === undefined || this.#done) continue;
      for (const blocks of assistantBlocks(e.model)) {
        blocks.forEach((b, k) => this.#setBlock(this.#base + k, b));
        this.#base += blocks.length;
        this.#attempt = undefined;
      }
    }
    // 正在生成的回答
    const gen = live.generation;
    if (this.#turn !== undefined && !this.#done && gen !== undefined) {
      if (this.#attempt !== undefined && gen.attempt !== this.#attempt) this.#truncate(this.#base);
      this.#attempt = gen.attempt;
      const content = gen.message?.content;
      if (Array.isArray(content)) (content as Block[]).forEach((b, k) => this.#setBlock(this.#base + k, b));
    }
    if (run === undefined && this.#turn !== undefined && !this.#done) this.#finish();
    else this.#schedule();
    this.#wake();
  }

  /** 这一轮（或刚结束的一轮）的思考文字与大致耗时；没有时 undefined。 */
  thinking(): WsThinking | undefined {
    const parts = this.#parts.filter((p) => p.kind === 'thinking' && p.text.trim().length > 0);
    if (parts.length === 0) return undefined;
    const ms = parts.reduce((s, p) => s + Math.max(0, p.end - p.start), 0);
    return { text: parts.map((p) => p.text.trim()).join('\n\n'), ms: Math.round(ms) };
  }

  /** 等到视图里出现了这个条目（回答已经定稿进这一轮），最多等 timeoutMs。 */
  seen(entry: number, timeoutMs: number): Promise<void> {
    if (this.#lastEntry >= entry || this.#closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const w = { entry, resolve };
      this.#waiters.push(w);
      setTimeout(() => {
        this.#waiters = this.#waiters.filter((x) => x !== w);
        resolve();
      }, timeoutMs).unref?.();
    });
  }

  close(): void {
    if (this.#closed) return;
    if (this.#turn !== undefined && !this.#done) this.#finish();
    this.#closed = true;
    for (const w of this.#waiters) w.resolve();
    this.#waiters = [];
  }

  #wake(): void {
    const ready = this.#waiters.filter((w) => this.#lastEntry >= w.entry);
    if (ready.length === 0) return;
    this.#waiters = this.#waiters.filter((w) => this.#lastEntry < w.entry);
    for (const w of ready) w.resolve();
  }

  #begin(input: unknown): void {
    this.#seq++;
    this.#turn = `${this.#o.now().toString(36)}-${this.#seq}`;
    this.#turnInput = input;
    this.#parts = [];
    this.#sent = [];
    this.#resetFrom = undefined;
    this.#base = 0;
    this.#attempt = undefined;
    this.#done = false;
  }

  #finish(): void {
    this.#done = true;
    const last = this.#parts.at(-1);
    if (last !== undefined) last.end = Math.max(last.end, last.start);
    this.#schedule(true);
  }

  #truncate(from: number): void {
    if (from >= this.#parts.length && from >= this.#sent.length) return;
    this.#parts.length = Math.min(this.#parts.length, from);
    if (from < this.#sent.length) this.#resetFrom = Math.min(this.#resetFrom ?? from, from);
  }

  #setBlock(i: number, b: Block): void {
    let kind: Kind;
    let text = '';
    let title: string | undefined;
    if (b.type === 'thinking') {
      kind = 'thinking';
      text = typeof b.thinking === 'string' ? b.thinking : '';
    } else if (b.type === 'text') {
      kind = 'text';
      text = typeof b.text === 'string' ? b.text : '';
    } else if (b.type === 'toolCall') {
      kind = 'tool';
      title = toolTitle(typeof b.name === 'string' ? b.name : 'tool', b.arguments);
    } else return;
    const now = this.#o.now();
    // 中间缺的段（例如没有文字的块）补成空段，序号与内容块一致
    while (this.#parts.length < i) this.#parts.push({ kind: 'text', text: '', start: now, end: now });
    const cur = this.#parts[i];
    if (cur !== undefined && (cur.kind !== kind || !text.startsWith(cur.text))) this.#truncate(i);
    const p = this.#parts[i];
    if (p === undefined) {
      const prev = this.#parts[i - 1];
      if (prev !== undefined && prev.kind === 'thinking') prev.end = Math.max(prev.end, now);
      this.#parts[i] = { kind, text, ...(title === undefined ? {} : { title }), start: now, end: now };
      return;
    }
    if (p.text !== text) {
      p.text = text;
      p.end = now;
    }
    if (title !== undefined) p.title = title;
  }

  #schedule(now = false): void {
    if (this.#disabled || this.#turn === undefined) return;
    if (this.#sending) return; // 发完会再看一次
    if (now) {
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      this.#timer = undefined;
      void this.#flush();
      return;
    }
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#flush();
    }, this.#o.intervalMs);
    this.#timer.unref?.();
  }

  /** 这一批要发的段（同时把它们记为已发）。 */
  #take(): WsStreamPart[] {
    const out: WsStreamPart[] = [];
    if (this.#resetFrom !== undefined) {
      const from = this.#resetFrom;
      this.#resetFrom = undefined;
      this.#sent.length = Math.min(this.#sent.length, from);
      const p = this.#parts[from];
      out.push({ i: from, kind: p?.kind ?? 'text', reset: true });
    }
    this.#parts.forEach((p, i) => {
      let s = this.#sent[i];
      if (s !== undefined && s.kind !== p.kind) s = undefined;
      const len = s?.len ?? 0;
      const delta = p.text.slice(len, len + MAX_DELTA);
      const title = p.title !== undefined && p.title !== s?.title ? p.title : undefined;
      if (delta.length === 0 && title === undefined) return;
      this.#sent[i] = { kind: p.kind, len: len + delta.length, ...(p.title === undefined ? {} : { title: p.title }) };
      const prev = out.find((x) => x.i === i && x.reset === true);
      const part: WsStreamPart = { i, kind: p.kind, ...(delta.length > 0 ? { delta } : {}), ...(title === undefined ? {} : { title }) };
      if (prev !== undefined) Object.assign(prev, part);
      else out.push(part);
    });
    return out;
  }

  #pending(): boolean {
    if (this.#resetFrom !== undefined) return true;
    // 与 #take 的判断保持一致：只有 #take 真会发出东西时才算“还有没发的”。
    // 否则一个空段（例如模型给了空的思考块，从未发过）会让 done 之后的 #flush → #schedule(true) → #flush
    // 在微任务里无限循环（进程内 agent 时整个 hub 卡死、100% CPU）。
    return this.#parts.some((p, i) => {
      let s = this.#sent[i];
      if (s !== undefined && s.kind !== p.kind) s = undefined;
      return (s?.len ?? 0) < p.text.length || (p.title !== undefined && p.title !== s?.title);
    });
  }

  async #flush(): Promise<void> {
    if (this.#disabled || this.#turn === undefined || this.#sending) return;
    const turn = this.#turn;
    if (this.#sentDone === turn) return;
    const parts = this.#take();
    const done = this.#done;
    if (parts.length === 0 && !done) return;
    this.#sending = true;
    try {
      await this.#o.send({ task: this.#o.task, turn, parts, ...(done ? { done: true } : {}) });
    } catch (e) {
      if (this.#o.onError?.(e) === true) this.#disabled = true;
    } finally {
      this.#sending = false;
    }
    // 这一轮已经告诉界面结束了（且没有余下的字，或这次已经无字可发）：之后同一轮不再发
    if (done && turn === this.#turn && (parts.length === 0 || !this.#pending())) this.#sentDone = turn;
    if (this.#sentDone === this.#turn) return;
    if (this.#pending() || this.#done) this.#schedule(this.#done);
  }
}
