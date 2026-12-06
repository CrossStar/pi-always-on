// Markdown → Word 文档（.docx，WordprocessingML）：标题 h1–h6（h4 以下同级）、段落、粗体 / 斜体 / 代码 / 删除线 / 链接、
// 无序与有序列表（可嵌套，每个有序列表从自己的起始号开始）、GFM 表格（表头加粗、底色、跨页重复）、引用、代码块、分隔线。
// 中文：默认字体的 eastAsia 为等线、语言 zh-CN，含中文的文字段再加 eastAsia 提示，Word / WPS / LibreOffice 都能正确显示。

import { parseMarkdown, type Align, type Block } from './markdown.ts';
import { NS_R, opcPackage, relsXml, type Rel } from './opc.ts';
import { CJK_FONT_DOC, displayWidth, esc, hasCjk, inlineRuns, LATIN_FONT, MONO_FONT, plainText, XML_HEAD, type Run } from './xml.ts';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_STYLES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';
const REL_NUMBERING = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering';
const REL_LINK = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink';
/** A4，页边距 2.54 cm：正文宽度（twip）。 */
const TEXT_WIDTH = 11906 - 2 * 1440;

class Doc {
  readonly links: Rel[] = [];
  /** 有序列表：每个列表一个编号实例（numId 从 2 起；1 为项目符号）。 */
  readonly ordered: { numId: number; start: number }[] = [];

  link(url: string): string | undefined {
    if (!/^(https?:|mailto:)/i.test(url)) return undefined;
    const found = this.links.find((l) => l.target === url);
    if (found !== undefined) return found.id;
    const id = `rIdL${this.links.length + 1}`;
    this.links.push({ id, type: REL_LINK, target: url, external: true });
    return id;
  }

  runs(runs: readonly Run[], base: { bold?: boolean; size?: number; color?: string } = {}): string {
    return runs.map((r) => this.run(r, base)).join('');
  }

  run(r: Run, base: { bold?: boolean; size?: number; color?: string }): string {
    const pr: string[] = [];
    if (r.link !== undefined && this.link(r.link) !== undefined) pr.push('<w:rStyle w:val="Hyperlink"/>');
    if (r.code === true) pr.push(`<w:rFonts w:ascii="${MONO_FONT}" w:hAnsi="${MONO_FONT}" w:cs="${MONO_FONT}"${hasCjk(r.text) ? ' w:hint="eastAsia"' : ''}/>`);
    else if (hasCjk(r.text)) pr.push('<w:rFonts w:hint="eastAsia"/>');
    if (r.bold === true || base.bold === true) pr.push('<w:b/><w:bCs/>');
    if (r.italic === true) pr.push('<w:i/><w:iCs/>');
    if (r.strike === true) pr.push('<w:strike/>');
    if (base.color !== undefined && r.link === undefined) pr.push(`<w:color w:val="${base.color}"/>`);
    if (r.code === true) pr.push(`<w:sz w:val="${Math.round((base.size ?? 22) * 0.9)}"/><w:szCs w:val="${Math.round((base.size ?? 22) * 0.9)}"/>`);
    else if (base.size !== undefined) pr.push(`<w:sz w:val="${base.size}"/><w:szCs w:val="${base.size}"/>`);
    if (r.code === true) pr.push('<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>');
    const rPr = pr.length > 0 ? `<w:rPr>${pr.join('')}</w:rPr>` : '';
    const body = textXml(r.text);
    const run = `<w:r>${rPr}${body}</w:r>`;
    const id = r.link === undefined ? undefined : this.link(r.link);
    return id === undefined ? run : `<w:hyperlink r:id="${id}" w:history="1">${run}</w:hyperlink>`;
  }
}

/** 文字 → <w:t>，换行变 <w:br/>，制表符变 <w:tab/>。 */
function textXml(text: string): string {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (i > 0) out.push('<w:br/>');
    line.split('\t').forEach((seg, j) => {
      if (j > 0) out.push('<w:tab/>');
      if (seg.length > 0) out.push(`<w:t xml:space="preserve">${esc(seg)}</w:t>`);
    });
  });
  return out.join('');
}

function para(pPr: string, runs: string): string {
  return `<w:p>${pPr.length > 0 ? `<w:pPr>${pPr}</w:pPr>` : ''}${runs}</w:p>`;
}

const JC: Record<string, string> = { left: 'left', center: 'center', right: 'right' };

function tableXml(doc: Doc, header: string[], align: Align[], rows: string[][]): string {
  const n = header.length;
  // 列宽按内容的显示宽度分配（每列 4–40 个字符宽），总宽为正文宽度
  const widths = header.map((h, k) => {
    const w = Math.max(displayWidth(plainText(h)), ...rows.map((r) => displayWidth(plainText(r[k] ?? ''))));
    return Math.min(40, Math.max(4, w));
  });
  const sum = widths.reduce((a, b) => a + b, 0);
  const tw = widths.map((w) => Math.max(400, Math.floor((TEXT_WIDTH * w) / sum)));
  const border = (side: string): string => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
  const tblPr =
    `<w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders>` +
    '<w:tblLayout w:type="autofit"/><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar>' +
    '<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/></w:tblPr>';
  const grid = `<w:tblGrid>${tw.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>`;
  const cell = (text: string, k: number, head: boolean): string => {
    const jc = align[k] === undefined ? '' : `<w:jc w:val="${JC[align[k]!]!}"/>`;
    const shd = head ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EEF7"/>' : '';
    return `<w:tc><w:tcPr><w:tcW w:w="${tw[k]!}" w:type="dxa"/>${shd}<w:vAlign w:val="center"/></w:tcPr>${para(`<w:spacing w:before="0" w:after="0"/>${jc}`, doc.runs(inlineRuns(text), head ? { bold: true } : {}))}</w:tc>`;
  };
  const head = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${header.map((h, k) => cell(h, k, true)).join('')}</w:tr>`;
  const body = rows.map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${Array.from({ length: n }, (_, k) => cell(r[k] ?? '', k, false)).join('')}</w:tr>`).join('');
  // 表格后面紧跟一个空段落，避免两个表格粘在一起
  return `<w:tbl>${tblPr}${grid}${head}${body}</w:tbl>${para('<w:spacing w:before="0" w:after="60"/>', '')}`;
}

function blocksXml(doc: Doc, blocks: readonly Block[], quote = false): string {
  const out: string[] = [];
  const q = quote ? '<w:pStyle w:val="Quote"/>' : '';
  for (const b of blocks) {
    switch (b.kind) {
      case 'heading': {
        const lvl = Math.min(b.level, 4);
        out.push(para(`<w:pStyle w:val="Heading${lvl}"/>`, doc.runs(inlineRuns(b.text))));
        break;
      }
      case 'para':
        out.push(para(q, doc.runs(inlineRuns(b.text))));
        break;
      case 'list': {
        let numId = 1;
        if (b.items.some((it) => it.ordered)) {
          numId = 2 + doc.ordered.length;
          doc.ordered.push({ numId, start: b.start });
        }
        for (const it of b.items) {
          out.push(para(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${it.level}"/><w:numId w:val="${it.ordered ? numId : 1}"/></w:numPr><w:spacing w:after="40"/>`, doc.runs(inlineRuns(it.text))));
        }
        break;
      }
      case 'table':
        out.push(tableXml(doc, b.header, b.align, b.rows));
        break;
      case 'quote':
        out.push(blocksXml(doc, b.blocks, true));
        break;
      case 'code': {
        const lines = b.text.split('\n');
        lines.forEach((line, i) => {
          const sp = `<w:spacing w:before="${i === 0 ? 60 : 0}" w:after="${i === lines.length - 1 ? 120 : 0}" w:line="240" w:lineRule="auto"/>`;
          out.push(para(`<w:pStyle w:val="CodeBlock"/>${sp}`, line.length === 0 ? '' : doc.run({ text: line }, {})));
        });
        break;
      }
      case 'rule':
        out.push(para('<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr>', ''));
        break;
    }
  }
  return out.join('');
}

function stylesXml(): string {
  const heading = (n: number, size: number, before: number): string =>
    `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>` +
    `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="120"/><w:outlineLvl w:val="${n - 1}"/></w:pPr>` +
    `<w:rPr><w:b/><w:bCs/><w:color w:val="1F3864"/><w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`;
  return (
    `${XML_HEAD}<w:styles xmlns:w="${W}">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${LATIN_FONT}" w:eastAsia="${CJK_FONT_DOC}" w:hAnsi="${LATIN_FONT}" w:cs="${LATIN_FONT}"/>` +
    '<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="312" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:jc w:val="both"/></w:pPr></w:style>' +
    '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="10"/><w:qFormat/>' +
    '<w:pPr><w:spacing w:before="240" w:after="360"/><w:jc w:val="center"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:bCs/><w:color w:val="1F3864"/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>' +
    heading(1, 32, 360) +
    heading(2, 28, 280) +
    heading(3, 26, 240) +
    heading(4, 24, 200) +
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="29"/><w:qFormat/>' +
    '<w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="BFBFBF"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:color w:val="595959"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:jc w:val="left"/></w:pPr></w:style>' +
    `<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F5F5F5"/><w:jc w:val="left"/></w:pPr>` +
    `<w:rPr><w:rFonts w:ascii="${MONO_FONT}" w:hAnsi="${MONO_FONT}" w:cs="${MONO_FONT}"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>` +
    '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>' +
    '</w:styles>'
  );
}

function numberingXml(ordered: readonly { numId: number; start: number }[]): string {
  const bullets = ['•', '◦', '▪', '•', '◦'];
  const lvl = (i: number, fmt: string, text: string): string =>
    `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/>` +
    `<w:pPr><w:ind w:left="${420 * (i + 1)}" w:hanging="420"/></w:pPr>${fmt === 'bullet' ? `<w:rPr><w:rFonts w:ascii="${LATIN_FONT}" w:hAnsi="${LATIN_FONT}" w:hint="default"/></w:rPr>` : ''}</w:lvl>`;
  const bullet = `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${bullets.map((b, i) => lvl(i, 'bullet', b)).join('')}</w:abstractNum>`;
  const decimal =
    '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>' +
    [lvl(0, 'decimal', '%1.'), lvl(1, 'decimal', '(%2)'), lvl(2, 'lowerLetter', '%3)'), lvl(3, 'lowerRoman', '%4.'), lvl(4, 'decimal', '%5.')].join('') +
    '</w:abstractNum>';
  const nums = ['<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>', ...ordered.map((o) => `<w:num w:numId="${o.numId}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${o.start}"/></w:lvlOverride></w:num>`)];
  return `${XML_HEAD}<w:numbering xmlns:w="${W}">${bullet}${decimal}${nums.join('')}</w:numbering>`;
}

/** 生成 Word 文档。Markdown 第一块不是一级标题时，把 title 作为文档标题放在最前面。 */
export function buildDocx(title: string, markdown: string, when?: Date): Buffer {
  const doc = new Doc();
  const blocks = parseMarkdown(markdown);
  const first = blocks[0];
  const head = first !== undefined && first.kind === 'heading' && first.level === 1 ? '' : para('<w:pStyle w:val="Title"/>', doc.runs(inlineRuns(title)));
  const body = head + blocksXml(doc, blocks);
  const sect = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/><w:cols w:space="425"/></w:sectPr>';
  const documentXml = `${XML_HEAD}<w:document xmlns:w="${W}" xmlns:r="${NS_R}"><w:body>${body}${sect}</w:body></w:document>`;
  const rels = relsXml([
    { id: 'rId1', type: REL_STYLES, target: 'styles.xml' },
    { id: 'rId2', type: REL_NUMBERING, target: 'numbering.xml' },
    ...doc.links,
  ]);
  return opcPackage({
    title,
    app: 'Microsoft Office Word',
    main: 'word/document.xml',
    ...(when === undefined ? {} : { when }),
    parts: [
      { name: 'word/document.xml', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', xml: documentXml },
      { name: 'word/styles.xml', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml', xml: stylesXml() },
      { name: 'word/numbering.xml', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml', xml: numberingXml(doc.ordered) },
      { name: 'word/_rels/document.xml.rels', xml: rels },
    ],
  });
}
