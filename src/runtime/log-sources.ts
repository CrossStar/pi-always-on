// 日志源读取：增量游标、按范围读取、只消费完整行（design.md §7.2、§16.3）。
// 起点来自旧仓库 src/persistent/log-sources.mjs 的 SourceCursor。

import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

export const RANGE_LIMIT = 49_152;

export interface CursorState {
  offset: number;
  identity?: string;
  /** 已读末尾的若干字节（base64），用于发现文件被截断或替换。 */
  anchor?: string;
}

export interface CursorRead {
  bytes: Buffer;
  start: number;
  nextOffset: number;
  size: number;
  identity: string;
  reset: boolean;
}

/** 有界增量读取；文件被替换或截断时从头开始并标记 reset。 */
export class SourceCursor {
  offset = 0;
  identity: string | undefined;
  #anchor: Buffer = Buffer.alloc(0);
  readonly #initialWindow: number;

  /** initialWindow：第一次读取时只读末尾这么多字节；读结构化事件时传 Infinity。 */
  constructor(initialWindow = RANGE_LIMIT, state?: CursorState) {
    this.#initialWindow = initialWindow;
    if (state !== undefined) {
      this.offset = state.offset;
      this.identity = state.identity;
      this.#anchor = state.anchor === undefined ? Buffer.alloc(0) : Buffer.from(state.anchor, 'base64');
    }
  }

  state(): CursorState {
    const out: CursorState = { offset: this.offset, anchor: this.#anchor.toString('base64') };
    if (this.identity !== undefined) out.identity = this.identity;
    return out;
  }

  read(file: string, maxBytes = RANGE_LIMIT): CursorRead {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error('log source is not a regular file');
      const identity = `${stat.dev}:${stat.ino}`;
      let reset = this.identity !== undefined && (identity !== this.identity || stat.size < this.offset);
      if (!reset && this.#anchor.length > 0 && this.offset <= stat.size) {
        const anchor = Buffer.alloc(this.#anchor.length);
        readSync(fd, anchor, 0, anchor.length, this.offset - anchor.length);
        reset = !anchor.equals(this.#anchor);
      }
      if (this.identity === undefined) this.offset = Number.isFinite(this.#initialWindow) ? Math.max(0, stat.size - this.#initialWindow) : this.offset;
      else if (reset) this.offset = 0;
      this.identity = identity;
      const start = this.offset;
      const bytes = Buffer.alloc(Math.min(maxBytes, Math.max(0, stat.size - start)));
      const count = readSync(fd, bytes, 0, bytes.length, start);
      this.offset += count;
      this.#anchor = Buffer.alloc(Math.min(64, this.offset));
      readSync(fd, this.#anchor, 0, this.#anchor.length, this.offset - this.#anchor.length);
      return { bytes: bytes.subarray(0, count), start, nextOffset: this.offset, size: stat.size, identity, reset };
    } finally {
      closeSync(fd);
    }
  }
}

/**
 * 读取一个文件的完整新行。BeeGFS buffered 缓存下内容可能延迟可见、最后一行可能不完整，
 * 所以只消费到最后一个换行；未完成的部分留给下一次。
 */
export class LineReader {
  readonly cursor: SourceCursor;
  #fragment = '';

  constructor(cursor: SourceCursor = new SourceCursor(Infinity)) {
    this.cursor = cursor;
  }

  /** 返回新出现的完整行；文件不存在时返回空数组。 */
  readLines(file: string, maxBytes = 1_048_576): { lines: string[]; reset: boolean } {
    let chunk: CursorRead;
    try {
      chunk = this.cursor.read(file, maxBytes);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { lines: [], reset: false };
      throw error;
    }
    if (chunk.reset) this.#fragment = '';
    const text = this.#fragment + chunk.bytes.toString('utf8');
    const end = text.lastIndexOf('\n');
    if (end < 0) {
      this.#fragment = text;
      return { lines: [], reset: chunk.reset };
    }
    this.#fragment = text.slice(end + 1);
    return { lines: text.slice(0, end).split('\n').map((l) => l.replace(/\r$/, '')), reset: chunk.reset };
  }

  /** 已经完整消费到的字节偏移（不含未完成片段）。 */
  committedOffset(): number {
    return this.cursor.offset - Buffer.byteLength(this.#fragment);
  }
}

export interface RangeRead {
  text: string;
  nextOffset: number;
  size: number;
  eof: boolean;
}

/** 按字节范围读；offset 为负数表示从末尾往前（读尾部）。 */
export function readRange(file: string, offset: number, maxBytes = RANGE_LIMIT): RangeRead {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1_048_576) {
    throw new Error('invalid log range');
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('log source is not a regular file');
    const start = offset < 0 ? Math.max(0, stat.size + offset) : Math.min(offset, stat.size);
    const bytes = Buffer.alloc(Math.min(maxBytes, Math.max(0, stat.size - start)));
    const count = readSync(fd, bytes, 0, bytes.length, start);
    return { text: bytes.subarray(0, count).toString('utf8'), nextOffset: start + count, size: stat.size, eof: start + count >= stat.size };
  } finally {
    closeSync(fd);
  }
}

// 完整的 ANSI/VT 序列（CSI、OSC/DCS 等字符串、两字节 ESC）在匹配和截断前去掉。
const ANSI_SEQUENCE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|\x1b[ -/]*[0-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE, '');
}

/**
 * 把 `\r` 进度条刷新合并：每一行只保留最后一次 `\r` 之后的内容。
 * 用于原始日志展示，避免一万行进度条。
 */
export function collapseCarriageReturns(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const parts = line.split('\r').filter((p) => p.length > 0);
      return parts.length === 0 ? '' : (parts[parts.length - 1] ?? '');
    })
    .join('\n');
}

/** 受限的关键行正则：只允许字面量候选、字符类和锚点，不允许重复、分组、反向引用。 */
export function keyRegex(pattern = 'loss|eval|step|error|Traceback|Warning|exception'): RegExp {
  if (pattern.length > 256 || /[()*+?{}]|\\[1-9]/.test(pattern)) {
    throw new Error('unsafe keyPattern: use literal alternatives or character classes; no repetition, groups or backreferences');
  }
  return new RegExp(pattern, 'i');
}
