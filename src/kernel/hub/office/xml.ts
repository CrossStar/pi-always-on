// Office 生成共用的小工具：XML 转义、中文字体、行内 Markdown（**粗体**、*斜体*、`代码`、~~删除线~~、[链接](url)）。

/** 中文字体：Word / Excel 用等线（Office 2016+ 默认），PowerPoint 用微软雅黑；没有这些字体的机器（WPS、LibreOffice）会自动替换。 */
export const CJK_FONT_DOC = '等线';
export const CJK_FONT_SLIDES = '微软雅黑';
export const LATIN_FONT = 'Calibri';
export const MONO_FONT = 'Consolas';

/** XML 1.0 不允许的控制字符（除 \t \n \r）与孤立代理项去掉，再转义。 */
export function esc(s: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');
  return clean.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** 文字里有中日韩字符。 */
export function hasCjk(s: string): boolean {
  return /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/.test(s);
}

/** 显示宽度（中日韩全角算 2），用于列宽。 */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) || ch.codePointAt(0)! > 0xffff ? 2 : 1;
  return w;
}

export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  strike?: boolean;
  link?: string;
}

interface Style {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
}

function push(out: Run[], text: string, st: Style, extra: Partial<Run> = {}): void {
  if (text.length === 0) return;
  const r: Run = { text };
  if (st.bold === true) r.bold = true;
  if (st.italic === true) r.italic = true;
  if (st.strike === true) r.strike = true;
  Object.assign(r, extra);
  const prev = out[out.length - 1];
  if (prev !== undefined && prev.code === undefined && r.code === undefined && prev.link === undefined && r.link === undefined && prev.bold === r.bold && prev.italic === r.italic && prev.strike === r.strike) {
    prev.text += r.text;
    return;
  }
  out.push(r);
}

const WORDISH = /[\p{L}\p{N}]/u;

/** 行内 Markdown → 一串带样式的文字段。认不出的标记原样保留。 */
export function inlineRuns(s: string, st: Style = {}, out: Run[] = []): Run[] {
  let buf = '';
  const flush = (): void => {
    push(out, buf, st);
    buf = '';
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < s.length && /[\\`*_~[\]()#>|!-]/.test(s[i + 1]!)) {
      buf += s[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '`') {
      let n = 1;
      while (s[i + n] === '`') n += 1;
      const fence = '`'.repeat(n);
      const end = s.indexOf(fence, i + n);
      if (end > i + n - 1) {
        flush();
        push(out, s.slice(i + n, end).trim() === '' ? s.slice(i + n, end) : s.slice(i + n, end).replace(/^ (.*) $/, '$1'), st, { code: true });
        i = end + n;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && s[i + 1] === ch) {
      const d = ch + ch;
      const end = s.indexOf(d, i + 2);
      if (end > i + 2 && s[i + 2] !== ' ') {
        flush();
        inlineRuns(s.slice(i + 2, end), { ...st, bold: true }, out);
        i = end + 2;
        continue;
      }
    }
    if (ch === '~' && s[i + 1] === '~') {
      const end = s.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        inlineRuns(s.slice(i + 2, end), { ...st, strike: true }, out);
        i = end + 2;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && s[i + 1] !== ' ' && s[i + 1] !== undefined) {
      // 下划线只在词边界起作用（snake_case 里的 _ 不算）
      const okStart = ch === '*' || i === 0 || !WORDISH.test(s[i - 1]!);
      let end = -1;
      for (let j = i + 1; j < s.length; j += 1) {
        if (s[j] === ch && s[j + 1] !== ch && s[j - 1] !== ' ' && s[j - 1] !== ch && (ch === '*' || j + 1 >= s.length || !WORDISH.test(s[j + 1]!))) {
          end = j;
          break;
        }
      }
      if (okStart && end > i + 1) {
        flush();
        inlineRuns(s.slice(i + 1, end), { ...st, italic: true }, out);
        i = end + 1;
        continue;
      }
    }
    if (ch === '[') {
      const m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(s.slice(i));
      if (m !== null) {
        flush();
        push(out, m[1]!, st, { link: m[2]! });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '!' && s[i + 1] === '[') {
      // 图片：Office 文件里只留替代文字
      const m = /^!\[([^\]]*)\]\(([^)]+)\)/.exec(s.slice(i));
      if (m !== null) {
        buf += m[1]!.length > 0 ? `[图片：${m[1]!}]` : '[图片]';
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return out;
}

/** 去掉行内标记，只要文字（例如表格里算列宽、幻灯片标题）。 */
export function plainText(s: string): string {
  return inlineRuns(s)
    .map((r) => r.text)
    .join('');
}

/** 一个简单的标签平衡检查（测试与自检用）：每个开始标签都有对应的结束标签，属性引号成对。 */
export function xmlWellFormed(xml: string): string | undefined {
  const body = xml.replace(/^<\?xml[^?]*\?>\s*/, '');
  const stack: string[] = [];
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|(<)|(&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);))/g;
  let m: RegExpExecArray | null;
  let roots = 0;
  while ((m = re.exec(body)) !== null) {
    if (m[5] !== undefined) return `malformed tag near offset ${m.index}: ${body.slice(m.index, m.index + 60)}`;
    if (m[6] !== undefined) return `bare & near offset ${m.index}`;
    if (m[2] === undefined) continue;
    if (m[1] === '/') {
      const top = stack.pop();
      if (top !== m[2]) return `</${m[2]}> closes <${top ?? '(nothing)'}>`;
    } else if (m[4] !== '/') {
      if (stack.length === 0) roots += 1;
      stack.push(m[2]);
    } else if (stack.length === 0) roots += 1;
  }
  if (stack.length > 0) return `unclosed <${stack[stack.length - 1]!}>`;
  if (roots !== 1) return `expected one root element, found ${roots}`;
  return undefined;
}
