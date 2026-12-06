// 表格 → Excel 工作簿（.xlsx，SpreadsheetML）：每张表一个工作表；数字存为数字（kind=number 的列里像数字的文字也转成数字），
// 表头加粗、底色并冻结首行、带筛选；列宽按内容的显示宽度（中文算两个字符）。文字放共享字符串表。

import type { TableData } from '../artifacts.ts';
import { NS_R, opcPackage, relsXml } from './opc.ts';
import { CJK_FONT_DOC, displayWidth, esc, XML_HEAD } from './xml.ts';

const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_SHEET = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';
const REL_STYLES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';
const REL_STRINGS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings';
const MAX_CELL_CHARS = 32_767;

export interface SheetInput {
  name: string;
  table: TableData;
}

/** 列号 → 字母（0 → A，26 → AA）。 */
export function colName(i: number): string {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** 工作表名：去掉 Excel 不允许的字符，最长 31，不重名。 */
export function sheetNames(raw: readonly string[]): string[] {
  const used = new Set<string>();
  return raw.map((r, i) => {
    let base = r.replace(/[[\]:*?/\\]/g, '_').replace(/^'+|'+$/g, '').trim();
    if (base.length === 0) base = `Sheet${i + 1}`;
    base = [...base].slice(0, 31).join('');
    let name = base;
    for (let k = 2; used.has(name.toLowerCase()); k += 1) {
      const suffix = ` (${k})`;
      name = [...base].slice(0, 31 - suffix.length).join('') + suffix;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

const NUMERIC = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;

class Strings {
  readonly list: string[] = [];
  readonly #index = new Map<string, number>();
  count = 0;
  id(s: string): number {
    this.count += 1;
    const found = this.#index.get(s);
    if (found !== undefined) return found;
    const id = this.list.length;
    this.list.push(s);
    this.#index.set(s, id);
    return id;
  }
}

function sheetXml(t: TableData, strings: Strings, first: boolean): string {
  const ncol = t.columns.length;
  const last = `${colName(ncol - 1)}${t.rows.length + 1}`;
  const widths = t.columns.map((c) => {
    let w = displayWidth(c.label);
    for (const r of t.rows.slice(0, 2_000)) {
      const v = r[c.key];
      if (v !== null && v !== undefined) w = Math.max(w, displayWidth(String(v)));
    }
    return Math.min(60, Math.max(8, w + 2));
  });
  const cols = `<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`;
  const text = (s: string): string => String(strings.id(s.length > MAX_CELL_CHARS ? s.slice(0, MAX_CELL_CHARS) : s));
  const head = `<row r="1">${t.columns.map((c, i) => `<c r="${colName(i)}1" s="1" t="s"><v>${text(c.label)}</v></c>`).join('')}</row>`;
  const rows = t.rows
    .map((r, ri) => {
      const n = ri + 2;
      const cells = t.columns.map((c, i) => {
        const ref = `${colName(i)}${n}`;
        const v = r[c.key];
        if (v === null || v === undefined || v === '') return `<c r="${ref}" s="2"/>`;
        if (typeof v === 'number') return Number.isFinite(v) ? `<c r="${ref}" s="2"><v>${v}</v></c>` : `<c r="${ref}" s="2"/>`;
        const trimmed = v.trim();
        if (c.kind === 'number' && NUMERIC.test(trimmed) && Number.isFinite(Number(trimmed))) return `<c r="${ref}" s="2"><v>${Number(trimmed)}</v></c>`;
        return `<c r="${ref}" s="2" t="s"><v>${text(v)}</v></c>`;
      });
      return `<row r="${n}">${cells.join('')}</row>`;
    })
    .join('');
  const view =
    `<sheetViews><sheetView workbookViewId="0"${first ? ' tabSelected="1"' : ''}>` +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>';
  return (
    `${XML_HEAD}<worksheet xmlns="${S}" xmlns:r="${NS_R}"><dimension ref="A1:${last}"/>${view}<sheetFormatPr defaultRowHeight="15"/>${cols}` +
    `<sheetData>${head}${rows}</sheetData><autoFilter ref="A1:${last}"/>` +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>'
  );
}

function stylesXml(): string {
  const font = (bold: boolean): string => `<font>${bold ? '<b/>' : ''}<sz val="11"/><name val="${CJK_FONT_DOC}"/><family val="2"/><charset val="134"/></font>`;
  const side = (s: string): string => `<${s} style="thin"><color rgb="FFBFBFBF"/></${s}>`;
  return (
    `${XML_HEAD}<styleSheet xmlns="${S}">` +
    `<fonts count="2">${font(false)}${font(true)}</fonts>` +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF7"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${['left', 'right', 'top', 'bottom'].map(side).join('')}<diagonal/></border></borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles><dxfs count="0"/><tableStyles count="0"/></styleSheet>'
  );
}

/** 生成 Excel 工作簿。 */
export function buildXlsx(title: string, sheets: readonly SheetInput[], when?: Date): Buffer {
  const names = sheetNames(sheets.map((s) => s.name));
  const strings = new Strings();
  const sheetParts = sheets.map((s, i) => ({
    name: `xl/worksheets/sheet${i + 1}.xml`,
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml',
    xml: sheetXml(s.table, strings, i === 0),
  }));
  const quote = (n: string): string => `'${n.replace(/'/g, "''")}'`;
  const defined = sheets
    .map((s, i) => `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${esc(quote(names[i]!))}!$A$1:$${colName(s.table.columns.length - 1)}$${s.table.rows.length + 1}</definedName>`)
    .join('');
  const workbook =
    `${XML_HEAD}<workbook xmlns="${S}" xmlns:r="${NS_R}"><bookViews><workbookView activeTab="0"/></bookViews>` +
    `<sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>` +
    `<definedNames>${defined}</definedNames></workbook>`;
  const rels = relsXml([
    ...sheets.map((_, i) => ({ id: `rId${i + 1}`, type: REL_SHEET, target: `worksheets/sheet${i + 1}.xml` })),
    { id: `rId${sheets.length + 1}`, type: REL_STYLES, target: 'styles.xml' },
    { id: `rId${sheets.length + 2}`, type: REL_STRINGS, target: 'sharedStrings.xml' },
  ]);
  const sst = `${XML_HEAD}<sst xmlns="${S}" count="${strings.count}" uniqueCount="${strings.list.length}">${strings.list.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('')}</sst>`;
  return opcPackage({
    title,
    app: 'Microsoft Excel',
    main: 'xl/workbook.xml',
    ...(when === undefined ? {} : { when }),
    parts: [
      { name: 'xl/workbook.xml', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', xml: workbook },
      { name: 'xl/_rels/workbook.xml.rels', xml: rels },
      ...sheetParts,
      { name: 'xl/styles.xml', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml', xml: stylesXml() },
      { name: 'xl/sharedStrings.xml', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml', xml: sst },
    ],
  });
}
