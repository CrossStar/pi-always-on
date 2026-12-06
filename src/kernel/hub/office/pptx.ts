// 幻灯片 → PowerPoint 演示文稿（.pptx，PresentationML）：16:9，一张标题页 + 每个条目一页（标题、要点、表格、演讲者备注）。
// 默认主题：白底、深蓝标题、强调色条；中文字体为微软雅黑（主题字体的 ea 与每个文字段都写上），没有这字体的机器自动替换。
// 要点可以用缩进（每两个空格一级，最多三级）和行内 Markdown（**粗体** 等）；表格的行数、列数有上限，超了让 agent 拆页。

import type { TableData } from '../artifacts.ts';
import { NS_R, opcPackage, relsXml, type Part, type Rel } from './opc.ts';
import { CJK_FONT_SLIDES, displayWidth, esc, inlineRuns, LATIN_FONT, MONO_FONT, XML_HEAD, type Run } from './xml.ts';

export interface SlideInput {
  title: string;
  bullets?: string[];
  table?: TableData;
  notes?: string;
}

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS = `xmlns:a="${A}" xmlns:r="${NS_R}" xmlns:p="${P}"`;
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.presentationml';

/** 16:9 幻灯片尺寸（EMU）。 */
const SW = 12192000;
const SH = 6858000;
const MX = 609600;
const CW = SW - 2 * MX;
const ACCENT = '1F4E79';
const TITLE_COLOR = '1F3864';

export const MAX_SLIDE_BULLETS = 15;
export const MAX_SLIDE_TABLE_ROWS = 20;
export const MAX_SLIDE_TABLE_COLUMNS = 10;

const GRP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

function xfrm(x: number, y: number, cx: number, cy: number): string {
  return `<a:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${Math.round(cx)}" cy="${Math.round(cy)}"/></a:xfrm>`;
}

function fonts(code = false): string {
  return `<a:latin typeface="${code ? MONO_FONT : LATIN_FONT}"/><a:ea typeface="${CJK_FONT_SLIDES}"/>`;
}

function runXml(r: Run, o: { sz: number; bold?: boolean; color?: string }): string {
  const attrs = [`lang="zh-CN"`, `altLang="en-US"`, `sz="${o.sz}"`];
  if (r.bold === true || o.bold === true) attrs.push('b="1"');
  if (r.italic === true) attrs.push('i="1"');
  if (r.strike === true) attrs.push('strike="sngStrike"');
  if (r.link !== undefined) attrs.push('u="sng"');
  attrs.push('dirty="0"');
  const color = r.link !== undefined ? '0563C1' : o.color;
  const fill = color === undefined ? '' : `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
  // 文字里的换行在幻灯片里用 <a:br/>
  return r.text
    .split('\n')
    .map((t) => `<a:r><a:rPr ${attrs.join(' ')}>${fill}${fonts(r.code === true)}</a:rPr><a:t>${esc(t)}</a:t></a:r>`)
    .join(`<a:br><a:rPr lang="zh-CN" sz="${o.sz}"/></a:br>`);
}

function paraXml(text: string, o: { sz: number; bold?: boolean; color?: string; lvl?: number; algn?: string; plain?: boolean }): string {
  const runs = o.plain === true ? [{ text }] : inlineRuns(text);
  const pPr = o.lvl !== undefined || o.algn !== undefined ? `<a:pPr${o.lvl !== undefined && o.lvl > 0 ? ` lvl="${o.lvl}"` : ''}${o.algn === undefined ? '' : ` algn="${o.algn}"`}/>` : '';
  const body = runs.map((r) => runXml(r, o)).join('');
  return `<a:p>${pPr}${body}<a:endParaRPr lang="zh-CN" altLang="en-US" sz="${o.sz}" dirty="0"/></a:p>`;
}

function textShape(id: number, name: string, ph: string, frame: string, bodyPr: string, paras: string, extraSpPr = ''): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"/><p:cNvSpPr>${ph.length > 0 ? '<a:spLocks noGrp="1"/>' : '<a:spLocks/>'}</p:cNvSpPr><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
    `<p:spPr>${frame}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${extraSpPr}</p:spPr><p:txBody>${bodyPr}<a:lstStyle/>${paras}</p:txBody></p:sp>`
  );
}

function rect(id: number, name: string, x: number, y: number, cx: number, cy: number, color: string): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(x, y, cx, cy)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
}

/** 要点：前导空格决定层级（两个一级），去掉开头的 - * • 记号。 */
function bulletItems(bullets: readonly string[]): { text: string; lvl: number }[] {
  return bullets.map((b) => {
    const m = /^(\s*)(?:[-*•·]\s+)?(.*)$/s.exec(b.replace(/\t/g, '    '))!;
    return { text: m[2]!.trim(), lvl: Math.min(2, Math.floor(m[1]!.length / 2)) };
  });
}

function bulletSize(items: readonly { text: string }[], height: number): number {
  const total = items.reduce((s, it) => s + displayWidth(it.text), 0);
  // 估计行数：每行约 CW / (字号 * 0.5) 个半角宽
  for (const sz of [2400, 2200, 2000, 1800, 1600, 1400]) {
    const perLine = Math.floor(CW / ((sz / 100) * 12700 * 0.55));
    const lines = items.reduce((s, it) => s + Math.max(1, Math.ceil(displayWidth(it.text) / perLine)), 0);
    if (lines * (sz / 100) * 12700 * 1.5 <= height) return sz;
  }
  return total > 0 ? 1200 : 2400;
}

function tableFrame(id: number, t: TableData, x: number, y: number, cx: number, maxH: number): string {
  const n = t.rows.length + 1;
  const sz = n <= 8 ? 1400 : n <= 14 ? 1200 : 1000;
  const rowH = Math.max(Math.min(Math.floor(maxH / n), 457200), Math.round((sz / 100) * 12700 * 1.9));
  const widths = t.columns.map((c) => Math.min(30, Math.max(4, displayWidth(c.label), ...t.rows.map((r) => displayWidth(r[c.key] === null || r[c.key] === undefined ? '' : String(r[c.key]))))));
  const sum = widths.reduce((a, b) => a + b, 0);
  const cols = widths.map((w) => Math.floor((cx * w) / sum));
  const line = (side: string): string => `<a:${side} w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="BFBFBF"/></a:solidFill><a:prstDash val="solid"/></a:${side}>`;
  const cell = (text: string, head: boolean, fill: string, num: boolean): string =>
    `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>${paraXml(text, { sz, bold: head, ...(head ? { color: 'FFFFFF' } : {}), ...(num && !head ? { algn: 'r' } : {}), plain: true })}</a:txBody>` +
    `<a:tcPr marL="91440" marR="91440" marT="45720" marB="45720" anchor="ctr">${['lnL', 'lnR', 'lnT', 'lnB'].map(line).join('')}<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr></a:tc>`;
  const head = `<a:tr h="${rowH}">${t.columns.map((c) => cell(c.label, true, ACCENT, false)).join('')}</a:tr>`;
  const rows = t.rows
    .map((r, i) => `<a:tr h="${rowH}">${t.columns.map((c) => cell(r[c.key] === null || r[c.key] === undefined ? '' : String(r[c.key]), false, i % 2 === 0 ? 'FFFFFF' : 'F2F5FA', c.kind === 'number' || typeof r[c.key] === 'number')).join('')}</a:tr>`)
    .join('');
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="表格 ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${Math.round(x)}" y="${Math.round(y)}"/><a:ext cx="${cols.reduce((a, b) => a + b, 0)}" cy="${rowH * n}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/>` +
    `<a:tblGrid>${cols.map((w) => `<a:gridCol w="${w}"/>`).join('')}</a:tblGrid>${head}${rows}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

const TITLE_PH = '<p:ph type="title"/>';
const BODY_PH = '<p:ph type="body" idx="1"/>';

function slideDoc(tree: string): string {
  return `${XML_HEAD}<p:sld ${NS}><p:cSld><p:spTree>${GRP}${tree}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

function titleSlide(title: string, subtitle: string): string {
  return slideDoc(
    rect(2, '色条', 0, 0, SW, 182880, ACCENT) +
      textShape(3, '标题 1', TITLE_PH, xfrm(MX, 2057400, CW, 1600200), '<a:bodyPr anchor="b"><a:normAutofit/></a:bodyPr>', paraXml(title, { sz: 4000, bold: true, color: TITLE_COLOR, algn: 'ctr' })) +
      rect(4, '分隔线', SW / 2 - 914400, 3810000, 1828800, 38100, ACCENT) +
      textShape(5, '副标题 2', '', xfrm(MX, 4000500, CW, 685800), '<a:bodyPr wrap="square" anchor="t"/>', paraXml(subtitle, { sz: 1800, color: '595959', algn: 'ctr', plain: true })),
  );
}

function contentSlide(s: SlideInput, index: number, total: number): string {
  const parts: string[] = [rect(2, '色条', 0, 0, SW, 91440, ACCENT)];
  parts.push(textShape(3, '标题 1', TITLE_PH, xfrm(MX, 304800, CW, 914400), '<a:bodyPr anchor="b"><a:normAutofit/></a:bodyPr>', paraXml(s.title, { sz: 3000, bold: true, color: TITLE_COLOR })));
  parts.push(rect(4, '标题下划线', MX, 1295400, 1219200, 38100, ACCENT));
  const top = 1524000;
  const bottom = SH - 533400;
  let y = top;
  const items = bulletItems(s.bullets ?? []);
  if (items.length > 0) {
    const h = s.table === undefined ? bottom - top : Math.min(Math.round((bottom - top) * 0.4), 380000 + items.length * 420000);
    const sz = bulletSize(items, h);
    const paras = items.map((it) => paraXml(it.text, { sz: Math.max(1200, sz - it.lvl * 200), lvl: it.lvl })).join('');
    parts.push(textShape(5, '内容 2', BODY_PH, xfrm(MX, y, CW, h), '<a:bodyPr wrap="square" anchor="t"><a:normAutofit/></a:bodyPr>', paras));
    y += h + 152400;
  }
  if (s.table !== undefined) parts.push(tableFrame(6, s.table, MX, y, CW, bottom - y));
  // 页码
  parts.push(textShape(7, '页码', '', xfrm(SW - MX - 1219200, SH - 457200, 1219200, 304800), '<a:bodyPr wrap="none" anchor="ctr"/>', paraXml(`${index} / ${total}`, { sz: 1100, color: '8C8C8C', algn: 'r', plain: true })));
  return slideDoc(parts.join(''));
}

function notesXml(text: string): string {
  const paras = text.split(/\r?\n/).map((l) => paraXml(l, { sz: 1200, plain: true })).join('');
  return (
    `${XML_HEAD}<p:notes ${NS}><p:cSld><p:spTree>${GRP}` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="幻灯片图像占位符 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>' +
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="备注占位符 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paras}</p:txBody></p:sp>` +
    '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>'
  );
}

function themeXml(name: string): string {
  const clr = (n: string, v: string): string => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const font = (latin: string): string => `<a:latin typeface="${latin}"/><a:ea typeface="${CJK_FONT_SLIDES}"/><a:cs typeface=""/><a:font script="Hans" typeface="${CJK_FONT_SLIDES}"/>`;
  const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const ln = (w: number): string => `<a:ln w="${w}" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>`;
  return (
    `${XML_HEAD}<a:theme xmlns:a="${A}" name="${esc(name)}"><a:themeElements>` +
    `<a:clrScheme name="${esc(name)}"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
    clr('dk2', '1F3864') +
    clr('lt2', 'E7E6E6') +
    clr('accent1', ACCENT) +
    clr('accent2', 'ED7D31') +
    clr('accent3', 'A5A5A5') +
    clr('accent4', 'FFC000') +
    clr('accent5', '5B9BD5') +
    clr('accent6', '70AD47') +
    clr('hlink', '0563C1') +
    clr('folHlink', '954F72') +
    '</a:clrScheme>' +
    `<a:fontScheme name="${esc(name)}"><a:majorFont>${font(LATIN_FONT)}</a:majorFont><a:minorFont>${font(LATIN_FONT)}</a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="${esc(name)}"><a:fillStyleLst>${solid}${solid}${solid}</a:fillStyleLst><a:lnStyleLst>${ln(6350)}${ln(12700)}${ln(19050)}</a:lnStyleLst>` +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    `<a:bgFillStyleLst>${solid}${solid}${solid}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`
  );
}

const CLR_MAP = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';

function lvl(i: number, sz: number, bullet: string | undefined, extra = ''): string {
  const marL = bullet === undefined ? 0 : 342900 + i * 457200;
  const bu = bullet === undefined ? '<a:buNone/>' : `<a:buFont typeface="Arial" panose="020B0604020202020204"/><a:buChar char="${bullet}"/>`;
  return (
    `<a:lvl${i + 1}pPr marL="${marL}" indent="${bullet === undefined ? 0 : -342900}" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1">` +
    `<a:lnSpc><a:spcPct val="${bullet === undefined ? 90000 : 110000}"/></a:lnSpc><a:spcBef><a:spcPts val="${bullet === undefined ? 0 : 600}"/></a:spcBef>${bu}` +
    `<a:defRPr sz="${sz}" kern="1200"${extra}><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl${i + 1}pPr>`
  );
}

function masterXml(): string {
  const title = textShape(2, '标题占位符 1', TITLE_PH, xfrm(MX, 304800, CW, 914400), '<a:bodyPr vert="horz" anchor="b"><a:normAutofit/></a:bodyPr>', '<a:p><a:endParaRPr lang="zh-CN"/></a:p>');
  const body = textShape(3, '文本占位符 2', BODY_PH, xfrm(MX, 1524000, CW, 4800600), '<a:bodyPr vert="horz" anchor="t"><a:normAutofit/></a:bodyPr>', '<a:p><a:pPr lvl="0"/><a:endParaRPr lang="zh-CN"/></a:p>');
  const titleStyle = `<p:titleStyle>${lvl(0, 3000, undefined, ' b="1"')}</p:titleStyle>`;
  const bodyStyle = `<p:bodyStyle>${lvl(0, 2400, '•')}${lvl(1, 2000, '–')}${lvl(2, 1800, '•')}</p:bodyStyle>`;
  const otherStyle = `<p:otherStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr>${lvl(0, 1800, undefined)}</p:otherStyle>`;
  return (
    `${XML_HEAD}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${GRP}${title}${body}</p:spTree></p:cSld>` +
    `<p:clrMap ${CLR_MAP}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>` +
    `<p:txStyles>${titleStyle}${bodyStyle}${otherStyle}</p:txStyles></p:sldMaster>`
  );
}

function layoutXml(): string {
  const title = textShape(2, '标题 1', TITLE_PH, '', '<a:bodyPr/>', '<a:p><a:endParaRPr lang="zh-CN"/></a:p>');
  const body = textShape(3, '内容占位符 2', BODY_PH, '', '<a:bodyPr/>', '<a:p><a:pPr lvl="0"/><a:endParaRPr lang="zh-CN"/></a:p>');
  return `${XML_HEAD}<p:sldLayout ${NS} type="obj" preserve="1"><p:cSld name="标题和内容"><p:spTree>${GRP}${title}${body}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
}

function notesMasterXml(): string {
  const img = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="幻灯片图像占位符 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(381000, 685800, 6096000, 3429000)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="12700"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln></p:spPr></p:sp>`;
  const body = textShape(3, '备注占位符 2', '<p:ph type="body" sz="quarter" idx="1"/>', xfrm(685800, 4343400, 5486400, 4114800), '<a:bodyPr vert="horz" anchor="t"/>', '<a:p><a:pPr lvl="0"/><a:endParaRPr lang="zh-CN"/></a:p>');
  const style = `<p:notesStyle>${lvl(0, 1200, undefined)}</p:notesStyle>`;
  return `${XML_HEAD}<p:notesMaster ${NS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GRP}${img}${body}</p:spTree></p:cSld><p:clrMap ${CLR_MAP}/>${style}</p:notesMaster>`;
}

/** 生成演示文稿：标题页（标题 + subtitle，默认为日期）+ 每个条目一页。 */
export function buildPptx(title: string, slides: readonly SlideInput[], opts: { subtitle?: string; when?: Date } = {}): Buffer {
  const when = opts.when ?? new Date();
  const subtitle = opts.subtitle ?? `${when.getFullYear()}年${when.getMonth() + 1}月${when.getDate()}日`;
  const withNotes = slides.some((s) => s.notes !== undefined && s.notes.trim().length > 0);
  const total = slides.length + 1;
  const parts: Part[] = [];
  const presRels: Rel[] = [
    { id: 'rId1', type: `${RT}/slideMaster`, target: 'slideMasters/slideMaster1.xml' },
    { id: 'rId2', type: `${RT}/theme`, target: 'theme/theme1.xml' },
    { id: 'rId3', type: `${RT}/presProps`, target: 'presProps.xml' },
    { id: 'rId4', type: `${RT}/viewProps`, target: 'viewProps.xml' },
    { id: 'rId5', type: `${RT}/tableStyles`, target: 'tableStyles.xml' },
  ];
  if (withNotes) presRels.push({ id: 'rId6', type: `${RT}/notesMaster`, target: 'notesMasters/notesMaster1.xml' });
  const all: { xml: string; notes?: string }[] = [{ xml: titleSlide(title, subtitle) }, ...slides.map((s, i) => ({ xml: contentSlide(s, i + 2, total), ...(s.notes !== undefined && s.notes.trim().length > 0 ? { notes: s.notes } : {}) }))];
  all.forEach((s, i) => {
    const n = i + 1;
    presRels.push({ id: `rId${10 + i}`, type: `${RT}/slide`, target: `slides/slide${n}.xml` });
    parts.push({ name: `ppt/slides/slide${n}.xml`, type: `${CT}.slide+xml`, xml: s.xml });
    const rels: Rel[] = [{ id: 'rId1', type: `${RT}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' }];
    if (s.notes !== undefined) {
      rels.push({ id: 'rId2', type: `${RT}/notesSlide`, target: `../notesSlides/notesSlide${n}.xml` });
      parts.push({ name: `ppt/notesSlides/notesSlide${n}.xml`, type: `${CT}.notesSlide+xml`, xml: notesXml(s.notes) });
      parts.push({
        name: `ppt/notesSlides/_rels/notesSlide${n}.xml.rels`,
        xml: relsXml([
          { id: 'rId1', type: `${RT}/notesMaster`, target: '../notesMasters/notesMaster1.xml' },
          { id: 'rId2', type: `${RT}/slide`, target: `../slides/slide${n}.xml` },
        ]),
      });
    }
    parts.push({ name: `ppt/slides/_rels/slide${n}.xml.rels`, xml: relsXml(rels) });
  });
  const presentation =
    `${XML_HEAD}<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    (withNotes ? '<p:notesMasterIdLst><p:notesMasterId r:id="rId6"/></p:notesMasterIdLst>' : '') +
    `<p:sldIdLst>${all.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${10 + i}"/>`).join('')}</p:sldIdLst>` +
    `<p:sldSz cx="${SW}" cy="${SH}"/><p:notesSz cx="6858000" cy="9144000"/>` +
    `<p:defaultTextStyle><a:defPPr><a:defRPr lang="zh-CN"/></a:defPPr>${lvl(0, 1800, undefined)}</p:defaultTextStyle></p:presentation>`;
  parts.unshift(
    { name: 'ppt/presentation.xml', type: `${CT}.presentation.main+xml`, xml: presentation },
    { name: 'ppt/_rels/presentation.xml.rels', xml: relsXml(presRels) },
    { name: 'ppt/slideMasters/slideMaster1.xml', type: `${CT}.slideMaster+xml`, xml: masterXml() },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      xml: relsXml([
        { id: 'rId1', type: `${RT}/slideLayout`, target: '../slideLayouts/slideLayout1.xml' },
        { id: 'rId2', type: `${RT}/theme`, target: '../theme/theme1.xml' },
      ]),
    },
    { name: 'ppt/slideLayouts/slideLayout1.xml', type: `${CT}.slideLayout+xml`, xml: layoutXml() },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', xml: relsXml([{ id: 'rId1', type: `${RT}/slideMaster`, target: '../slideMasters/slideMaster1.xml' }]) },
    { name: 'ppt/theme/theme1.xml', type: 'application/vnd.openxmlformats-officedocument.theme+xml', xml: themeXml('pi-always-on') },
    { name: 'ppt/presProps.xml', type: `${CT}.presProps+xml`, xml: `${XML_HEAD}<p:presentationPr ${NS}/>` },
    { name: 'ppt/viewProps.xml', type: `${CT}.viewProps+xml`, xml: `${XML_HEAD}<p:viewPr ${NS}><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>` },
    { name: 'ppt/tableStyles.xml', type: `${CT}.tableStyles+xml`, xml: `${XML_HEAD}<a:tblStyleLst xmlns:a="${A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>` },
  );
  if (withNotes) {
    parts.push(
      { name: 'ppt/notesMasters/notesMaster1.xml', type: `${CT}.notesMaster+xml`, xml: notesMasterXml() },
      { name: 'ppt/notesMasters/_rels/notesMaster1.xml.rels', xml: relsXml([{ id: 'rId1', type: `${RT}/theme`, target: '../theme/theme2.xml' }]) },
      { name: 'ppt/theme/theme2.xml', type: 'application/vnd.openxmlformats-officedocument.theme+xml', xml: themeXml('pi-always-on notes') },
    );
  }
  return opcPackage({ title, app: 'Microsoft Office PowerPoint', main: 'ppt/presentation.xml', when, parts });
}
