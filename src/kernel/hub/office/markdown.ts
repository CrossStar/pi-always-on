// Markdown（GFM 子集）→ 块：标题 h1–h6、段落、无序 / 有序列表（可嵌套）、表格、引用、代码块、分隔线。
// 只为生成 Word 文档用；不认识的写法按普通段落处理。

export type Align = 'left' | 'center' | 'right' | undefined;

export type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'para'; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: { text: string; level: number; ordered: boolean }[] }
  | { kind: 'table'; header: string[]; align: Align[]; rows: string[][] }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'rule' };

const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/** 表格的一行：按 | 拆开（\| 不拆），去掉首尾的空格。 */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let code = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (ch === '`') {
      code = !code;
      cur += ch;
    } else if (ch === '|' && !code) {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** 两行段落连起来：两边都是中文时不加空格。 */
function joinLines(a: string, b: string): string {
  if (a.length === 0) return b;
  const last = a[a.length - 1]!;
  const first = b[0] ?? '';
  return /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/.test(last) && /[\u2e80-\u9fff\uff00-\uffef\u3000-\u303f]/.test(first) ? a + b : `${a} ${b}`;
}

function indentOf(ws: string): number {
  let n = 0;
  for (const ch of ws) n += ch === '\t' ? 4 : 1;
  return n;
}

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    // 代码块
    const fence = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line);
    if (fence !== null) {
      const mark = fence[1]!;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith(mark)) {
        body.push(lines[i]!);
        i += 1;
      }
      i += 1;
      blocks.push({ kind: 'code', lang: fence[2] ?? '', text: body.join('\n') });
      continue;
    }
    // 标题
    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h !== null) {
      blocks.push({ kind: 'heading', level: h[1]!.length, text: h[2]! });
      i += 1;
      continue;
    }
    // 分隔线
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ kind: 'rule' });
      i += 1;
      continue;
    }
    // 引用：收集连续的 > 行，内部再解析
    if (/^\s{0,3}>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i]!)) {
        body.push(lines[i]!.replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      blocks.push({ kind: 'quote', blocks: parseMarkdown(body.join('\n')) });
      continue;
    }
    // 表格：表头行 + 分隔行
    const next = lines[i + 1];
    if (line.includes('|') && next !== undefined && TABLE_SEP.test(next) && next.includes('-')) {
      const header = splitRow(line);
      const align: Align[] = splitRow(next).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : undefined));
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|')) {
        const cells = splitRow(lines[i]!);
        rows.push(header.map((_, k) => cells[k] ?? ''));
        i += 1;
      }
      blocks.push({ kind: 'table', header, align: header.map((_, k) => align[k]), rows });
      continue;
    }
    // 列表：连续的列表项（缩进决定层级，续行接到上一项）
    const li = LIST_RE.exec(line);
    if (li !== null) {
      const ordered = /\d/.test(li[2]!);
      const start = ordered ? Number.parseInt(li[2]!, 10) : 1;
      const items: { text: string; level: number; ordered: boolean }[] = [];
      const indents: number[] = [];
      while (i < lines.length) {
        const l = lines[i]!;
        const m = LIST_RE.exec(l);
        if (m !== null) {
          const ind = indentOf(m[1]!);
          // 顶层的列表项换了种类（无序 ↔ 有序）：另起一个列表
          if (items.length > 0 && ind <= indents[0]! && /\d/.test(m[2]!) !== ordered) break;
          while (indents.length > 0 && ind < indents[indents.length - 1]!) indents.pop();
          if (indents.length === 0 || ind > indents[indents.length - 1]!) indents.push(ind);
          items.push({ text: m[3]!, level: Math.min(indents.length - 1, 4), ordered: /\d/.test(m[2]!) });
          i += 1;
        } else if (l.trim() !== '' && /^\s+/.test(l) && items.length > 0) {
          const last = items[items.length - 1]!;
          last.text = joinLines(last.text, l.trim());
          i += 1;
        } else if (l.trim() === '' && i + 1 < lines.length && LIST_RE.test(lines[i + 1]!)) {
          i += 1; // 松散列表：项之间的空行（下一项换了种类时由上面断开）
        } else break;
      }
      blocks.push({ kind: 'list', ordered, start, items });
      continue;
    }
    // 段落：直到空行或别的块开始
    let text = line.trim();
    i += 1;
    while (i < lines.length) {
      const l = lines[i]!;
      if (l.trim() === '' || /^\s{0,3}(#{1,6}\s|>|```|~~~)/.test(l) || LIST_RE.test(l) || /^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(l)) break;
      if (l.includes('|') && lines[i + 1] !== undefined && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) break;
      // 行尾两个空格或反斜杠：硬换行
      text = /( {2,}|\\)$/.test(lines[i - 1]!) ? `${text.replace(/\\$/, '')}\n${l.trim()}` : joinLines(text, l.trim());
      i += 1;
    }
    blocks.push({ kind: 'para', text });
  }
  return blocks;
}
