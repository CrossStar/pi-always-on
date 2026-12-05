// 日志的终端渲染：把原始输出（含 \r 进度条、光标移动、清行、颜色）交给无头终端 @xterm/headless“播放”一遍，
// 取最终屏幕内容。tqdm/rich 的进度条只剩最新一行，颜色保留为 SGR 序列（colors=false 时输出纯文本给 agent）。
// 依赖只在需要时加载；加载失败时退回简单处理（折叠 \r、去掉控制序列）。

import type { Terminal as XTerminal, IBufferCell } from '@xterm/headless';

export interface RenderOptions {
  /** 终端宽度（列）。 */
  cols: number;
  /** 保留 SGR 颜色；false 时输出纯文本。 */
  colors: boolean;
  /** 最多保留的行数（从末尾算）。 */
  maxLines?: number;
}

type TerminalCtor = new (options: Record<string, unknown>) => XTerminal;
let ctor: Promise<TerminalCtor | undefined> | undefined;

async function loadTerminal(): Promise<TerminalCtor | undefined> {
  ctor ??= import('@xterm/headless').then(
    (m) => ((m as unknown as { Terminal?: TerminalCtor; default?: { Terminal: TerminalCtor } }).Terminal ?? (m as unknown as { default: { Terminal: TerminalCtor } }).default.Terminal),
    () => undefined,
  );
  return ctor;
}

/** 没有 xterm 时的退路：按行折叠 \r（取最后一段），去掉 ANSI 序列。 */
export function plainFallback(text: string, maxLines = 2_000): string[] {
  const out = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r').filter((p) => p.length > 0);
      return (parts.at(-1) ?? '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b[\]P^_][^\u0007\u001b]*(\u0007|\u001b\\)?/g, '');
    });
  while (out.length > 0 && out.at(-1) === '') out.pop();
  return out.slice(-maxLines);
}

export async function renderTerminalText(text: string, opts: RenderOptions): Promise<string[]> {
  const maxLines = opts.maxLines ?? 2_000;
  const Terminal = await loadTerminal();
  if (Terminal === undefined) return plainFallback(text, maxLines);
  const term = new Terminal({ cols: Math.max(20, Math.min(400, opts.cols)), rows: 50, scrollback: maxLines + 100, convertEol: true, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => term.write(text, resolve));
    const buf = term.buffer.active;
    const lines: string[] = [];
    const cell = buf.getNullCell();
    for (let y = 0; y < buf.length; y += 1) {
      const line = buf.getLine(y);
      if (line === undefined) continue;
      // 被软换行拆开的行接回去（终端宽度不影响逻辑行）
      const rendered = opts.colors ? styledLine(line, cell) : line.translateToString(true);
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += rendered;
      else lines.push(rendered);
    }
    while (lines.length > 0 && stripSgr(lines.at(-1) ?? '').trim() === '') lines.pop();
    return lines.slice(-maxLines);
  } finally {
    term.dispose();
  }
}

function stripSgr(s: string): string {
  return s.replace(/\u001b\[[0-9;]*m/g, '');
}

/** 一行的单元格 → 带 SGR 的字符串（只在样式变化处输出转义序列，行尾复位）。 */
function styledLine(line: { length: number; getCell(x: number, c?: IBufferCell): IBufferCell | undefined; translateToString(trim?: boolean): string }, reuse: IBufferCell): string {
  const width = line.translateToString(true).length === 0 ? 0 : line.length;
  let out = '';
  let current = '';
  let pending = ''; // 行尾空白先缓冲，遇到非空白再输出（去掉行尾空格）
  for (let x = 0; x < width; x += 1) {
    const c = line.getCell(x, reuse);
    if (c === undefined) break;
    if (c.getWidth() === 0) continue; // 宽字符的第二格
    const chars = c.getChars() || ' ';
    const style = sgrOf(c);
    if (chars === ' ' && style === '') {
      pending += ' ';
      continue;
    }
    if (pending.length > 0) {
      if (current !== '') {
        out += '\u001b[0m';
        current = '';
      }
      out += pending;
      pending = '';
    }
    if (style !== current) {
      out += `\u001b[0m${style}`;
      current = style;
    }
    out += chars;
  }
  return current !== '' ? `${out}\u001b[0m` : out;
}

function colorCode(isDefault: boolean, isRgb: boolean, isPalette: boolean, value: number, base: 30 | 40): string {
  if (isDefault) return '';
  if (isRgb) return `${base + 8};2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}`;
  if (isPalette) {
    if (value < 8) return String(base + value);
    if (value < 16) return String(base + 60 + value - 8);
    return `${base + 8};5;${value}`;
  }
  return '';
}

function sgrOf(c: IBufferCell): string {
  const parts: string[] = [];
  if (c.isBold()) parts.push('1');
  if (c.isDim()) parts.push('2');
  if (c.isItalic()) parts.push('3');
  if (c.isUnderline()) parts.push('4');
  if (c.isInverse()) parts.push('7');
  const fg = colorCode(c.isFgDefault(), c.isFgRGB(), c.isFgPalette(), c.getFgColor(), 30);
  const bg = colorCode(c.isBgDefault(), c.isBgRGB(), c.isBgPalette(), c.getBgColor(), 40);
  if (fg !== '') parts.push(fg);
  if (bg !== '') parts.push(bg);
  return parts.length === 0 ? '' : `\u001b[${parts.join(';')}m`;
}
