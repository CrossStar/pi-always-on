// D43 Office 生成（kernel/hub/office/*）：自己写的 ZIP（CRC、deflate、UTF-8 文件名）、Word / Excel / PowerPoint 的必需部件与关系、
// XML 标签平衡、中文字体与语言、数字存为数字、表头冻结、幻灯片尺寸与备注；行内 Markdown 与块解析。
// 本机装了 libreoffice / soffice 时另把每个样例转成 PDF（没有就跳过）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, unzip, zip } from '../src/kernel/hub/office/zip.ts';
import { inlineRuns, xmlWellFormed } from '../src/kernel/hub/office/xml.ts';
import { parseMarkdown } from '../src/kernel/hub/office/markdown.ts';
import { buildDocx } from '../src/kernel/hub/office/docx.ts';
import { buildXlsx, colName, sheetNames } from '../src/kernel/hub/office/xlsx.ts';
import { buildPptx } from '../src/kernel/hub/office/pptx.ts';
import { mimeOf, officeSource, renderOffice, validateSheets, validateSlides } from '../src/kernel/hub/artifacts.ts';

const MD = [
  '# 三班期中成绩分析',
  '',
  '本次考试共 **42** 人参加，平均分 *78.5*，用 `pandas` 统计；详见 [说明](https://example.com/a?b=1&c=2)。',
  '',
  '## 分数段',
  '',
  '| 分数段 | 人数 | 占比 |',
  '|:--|--:|:-:|',
  '| 90+ | 8 | 19% |',
  '| 80-89 | 15 | 36% |',
  '',
  '### 建议',
  '',
  '- 加强**阅读**训练',
  '  - 每周两篇',
  '- 作文批改 <要> & “引号”',
  '',
  '3. 第三步',
  '4. 第四步',
  '',
  '> 注意：成绩仅供参考。',
  '',
  '```python',
  'print("你好")',
  '```',
  '',
  '---',
  '结束。',
].join('\n');

const TABLE = {
  columns: [
    { key: 'name', label: '姓名' },
    { key: 'score', label: '分数', kind: 'number' as const },
    { key: 'id', label: '学号' },
  ],
  rows: [
    { name: '王晨', score: 92, id: '007' },
    { name: '李雷', score: '85.5', id: '012' },
    { name: 'Lucy', score: null, id: null },
  ],
};

/** 包里所有 XML 部件都标签平衡。 */
function assertXml(parts: Map<string, Buffer>): void {
  for (const [name, data] of parts) {
    if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
    const problem = xmlWellFormed(data.toString('utf8'));
    assert.equal(problem, undefined, `${name}: ${problem}`);
  }
}

/** 每个关系的目标部件都在包里。 */
function assertRels(parts: Map<string, Buffer>): void {
  for (const [name, data] of parts) {
    if (!name.endsWith('.rels')) continue;
    const base = name.replace(/(^|\/)_rels\/[^/]*\.rels$/, '$1');
    for (const m of data.toString('utf8').matchAll(/<Relationship [^>]*Target="([^"]+)"([^>]*)>/g)) {
      if (/TargetMode="External"/.test(m[2]!)) continue;
      const parts2 = `${base}${m[1]!}`.split('/');
      const out: string[] = [];
      for (const p of parts2) {
        if (p === '..') out.pop();
        else if (p !== '' && p !== '.') out.push(p);
      }
      assert.ok(parts.has(out.join('/')), `${name} points to missing ${out.join('/')}`);
    }
  }
}

/** 每个部件（.rels 与 [Content_Types].xml 除外）都有内容类型。 */
function assertContentTypes(parts: Map<string, Buffer>): void {
  const types = parts.get('[Content_Types].xml')!.toString('utf8');
  for (const name of parts.keys()) {
    if (name === '[Content_Types].xml' || name.endsWith('.rels')) continue;
    assert.ok(types.includes(`PartName="/${name}"`), `no content type override for ${name}`);
  }
}

test('zip: CRC-32, stored and deflated entries, UTF-8 names round-trip', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const big = '成绩'.repeat(10_000);
  const z = zip([
    { name: 'a.txt', data: 'x' },
    { name: '中文/目录.xml', data: big },
    { name: 'empty', data: new Uint8Array(0) },
  ]);
  const back = unzip(z);
  assert.deepEqual([...back.keys()], ['a.txt', '中文/目录.xml', 'empty']);
  assert.equal(back.get('中文/目录.xml')!.toString('utf8'), big);
  assert.ok(z.length < Buffer.byteLength(big) / 10, 'repetitive text is deflated');
  const broken = Buffer.from(z);
  broken[35] = broken[35]! ^ 0xff; // 破坏第一个条目的数据（30 字节头 + 5 字节文件名之后）
  assert.throws(() => unzip(broken), /CRC|size|invalid/i);
});

test('markdown: blocks and inline runs', () => {
  const blocks = parseMarkdown(MD);
  assert.deepEqual(
    blocks.map((b) => b.kind),
    ['heading', 'para', 'heading', 'table', 'heading', 'list', 'list', 'quote', 'code', 'rule', 'para'],
  );
  const table = blocks[3]!;
  assert.ok(table.kind === 'table');
  assert.deepEqual(table.align, ['left', 'right', 'center']);
  assert.deepEqual(table.rows[1], ['80-89', '15', '36%']);
  const list = blocks[5]!;
  assert.ok(list.kind === 'list');
  assert.deepEqual(list.items.map((i) => i.level), [0, 1, 0]);
  const ol = blocks[6]!;
  assert.ok(ol.kind === 'list' && ol.ordered && ol.start === 3);
  const runs = inlineRuns('a **粗 *斜* 体** `x*y` snake_case_name ~~删~~ [链](http://e.com)');
  assert.deepEqual(
    runs.map((r) => [r.text, r.bold === true, r.italic === true, r.code === true, r.strike === true, r.link ?? '']),
    [
      ['a ', false, false, false, false, ''],
      ['粗 ', true, false, false, false, ''],
      ['斜', true, true, false, false, ''],
      [' 体', true, false, false, false, ''],
      [' ', false, false, false, false, ''],
      ['x*y', false, false, true, false, ''],
      [' snake_case_name ', false, false, false, false, ''],
      ['删', false, false, false, true, ''],
      [' ', false, false, false, false, ''],
      ['链', false, false, false, false, 'http://e.com'],
    ],
  );
  // 中文段落的续行不加空格
  const p = parseMarkdown('第一行\n第二行\nand more');
  assert.ok(p[0]!.kind === 'para' && p[0]!.text === '第一行第二行 and more');
});

test('docx: required parts, styles with CJK font hint and zh-CN, headings / lists / table / quote / code, well-formed XML', () => {
  const buf = buildDocx('成绩报告', MD);
  const parts = unzip(buf);
  for (const p of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml', 'word/numbering.xml', 'word/_rels/document.xml.rels', 'docProps/core.xml', 'docProps/app.xml']) {
    assert.ok(parts.has(p), `missing ${p}`);
  }
  assert.equal([...parts.keys()][0], '[Content_Types].xml');
  assertXml(parts);
  assertRels(parts);
  assertContentTypes(parts);
  const doc = parts.get('word/document.xml')!.toString('utf8');
  const styles = parts.get('word/styles.xml')!.toString('utf8');
  assert.match(styles, /w:eastAsia="等线"/);
  assert.match(styles, /<w:lang w:val="en-US" w:eastAsia="zh-CN"/);
  assert.match(doc, /<w:pStyle w:val="Heading1"\/>.*三班期中成绩分析/);
  assert.match(doc, /<w:pStyle w:val="Heading2"\/>/);
  assert.match(doc, /<w:pStyle w:val="Heading3"\/>/);
  assert.match(doc, /<w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">42<\/w:t>/);
  assert.match(doc, /<w:i\/><w:iCs\/>/);
  assert.match(doc, /w:ascii="Consolas"/);
  assert.match(doc, /<w:rFonts w:hint="eastAsia"\/>/);
  assert.match(doc, /<w:tbl>.*<w:tblHeader\/>.*分数段.*<\/w:tbl>/);
  assert.match(doc, /<w:numId w:val="1"\/>/, 'bullets');
  assert.match(doc, /<w:numId w:val="2"\/>/, 'the ordered list has its own numbering instance');
  assert.match(parts.get('word/numbering.xml')!.toString('utf8'), /<w:num w:numId="2"><w:abstractNumId w:val="1"\/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="3"\/>/);
  assert.match(doc, /<w:pStyle w:val="Quote"\/>/);
  assert.match(doc, /<w:pStyle w:val="CodeBlock"\/>/);
  assert.match(doc, /&lt;要&gt; &amp; “引号”/);
  assert.match(doc, /<w:hyperlink r:id="rIdL1"/);
  assert.match(parts.get('word/_rels/document.xml.rels')!.toString('utf8'), /Target="https:\/\/example.com\/a\?b=1&amp;c=2" TargetMode="External"/);
  assert.ok(!doc.includes('w:val="Title"'), 'markdown starting with # does not get an extra title');
  // 不以一级标题开头时，标题放在最前面；控制字符被去掉
  const plain = unzip(buildDocx('周报', '正文\u0007内容')).get('word/document.xml')!.toString('utf8');
  assert.match(plain, /<w:pStyle w:val="Title"\/>.*周报/);
  assert.ok(!plain.includes('\u0007'));
});

test('xlsx: workbook, sheets, styles, shared strings; numbers as numbers, bold frozen header, column widths, filter', () => {
  const buf = buildXlsx('成绩表', [
    { name: '三班', table: TABLE },
    { name: '三班', table: TABLE },
  ]);
  const parts = unzip(buf);
  for (const p of ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/styles.xml', 'xl/sharedStrings.xml']) {
    assert.ok(parts.has(p), `missing ${p}`);
  }
  assertXml(parts);
  assertRels(parts);
  assertContentTypes(parts);
  const wb = parts.get('xl/workbook.xml')!.toString('utf8');
  assert.match(wb, /<sheet name="三班" sheetId="1" r:id="rId1"\/><sheet name="三班 \(2\)" sheetId="2"/);
  const sheet = parts.get('xl/worksheets/sheet1.xml')!.toString('utf8');
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<c r="A1" s="1" t="s">/, 'header uses the bold style');
  assert.match(sheet, /<c r="B2" s="2"><v>92<\/v><\/c>/, 'a number');
  assert.match(sheet, /<c r="B3" s="2"><v>85.5<\/v><\/c>/, 'a numeric string in a number column becomes a number');
  assert.match(sheet, /<c r="C2" s="2" t="s">/, 'a text column keeps leading zeros as text');
  assert.match(sheet, /<c r="B4" s="2"\/>/, 'null is an empty cell');
  assert.match(sheet, /<autoFilter ref="A1:C4"\/>/);
  assert.match(sheet, /<col min="1" max="1" width="8" customWidth="1"\/>/);
  const styles = parts.get('xl/styles.xml')!.toString('utf8');
  assert.match(styles, /<font><b\/><sz val="11"\/><name val="等线"\/>/);
  const sst = parts.get('xl/sharedStrings.xml')!.toString('utf8');
  assert.match(sst, /<t xml:space="preserve">007<\/t>/);
  assert.equal(colName(0), 'A');
  assert.equal(colName(25), 'Z');
  assert.equal(colName(26), 'AA');
  assert.equal(colName(701), 'ZZ');
  assert.deepEqual(sheetNames(['a/b', '', 'x'.repeat(40), 'X'.repeat(40)]), ['a_b', 'Sheet2', 'x'.repeat(31), `${'X'.repeat(27)} (2)`]);
});

test('pptx: 16:9 deck with a title slide, one slide per entry, notes, table, CJK theme font; all parts referenced', () => {
  const buf = buildPptx(
    '期中汇报',
    [
      { title: '总体情况', bullets: ['平均分 **78.5**', '  及格率 95%', '最高分 98'], notes: '先讲总体\n再讲细节' },
      { title: '名单', table: TABLE },
      { title: '混合', bullets: ['一', '二'], table: TABLE },
    ],
    { when: new Date(2026, 0, 2) },
  );
  const parts = unzip(buf);
  for (const p of [
    '[Content_Types].xml',
    '_rels/.rels',
    'ppt/presentation.xml',
    'ppt/_rels/presentation.xml.rels',
    'ppt/slideMasters/slideMaster1.xml',
    'ppt/slideLayouts/slideLayout1.xml',
    'ppt/theme/theme1.xml',
    'ppt/slides/slide1.xml',
    'ppt/slides/slide4.xml',
    'ppt/notesSlides/notesSlide2.xml',
    'ppt/notesMasters/notesMaster1.xml',
  ]) {
    assert.ok(parts.has(p), `missing ${p}`);
  }
  assert.ok(!parts.has('ppt/slides/slide5.xml'));
  assertXml(parts);
  assertRels(parts);
  assertContentTypes(parts);
  const pres = parts.get('ppt/presentation.xml')!.toString('utf8');
  assert.match(pres, /<p:sldSz cx="12192000" cy="6858000"\/>/);
  assert.equal([...pres.matchAll(/<p:sldId /g)].length, 4);
  assert.match(pres, /<p:notesMasterIdLst>/);
  assert.match(parts.get('ppt/theme/theme1.xml')!.toString('utf8'), /<a:ea typeface="微软雅黑"\/>/);
  const s1 = parts.get('ppt/slides/slide1.xml')!.toString('utf8');
  assert.match(s1, /期中汇报/);
  assert.match(s1, /2026年1月2日/);
  const s2 = parts.get('ppt/slides/slide2.xml')!.toString('utf8');
  assert.match(s2, /<p:ph type="title"\/>.*总体情况/);
  assert.match(s2, /lang="zh-CN"/);
  assert.match(s2, /b="1"[^>]*>.*<a:t>78.5<\/a:t>/);
  assert.match(s2, /<a:pPr lvl="1"\/>.*及格率/);
  assert.match(parts.get('ppt/notesSlides/notesSlide2.xml')!.toString('utf8'), /先讲总体.*再讲细节/);
  assert.match(parts.get('ppt/slides/_rels/slide2.xml.rels')!.toString('utf8'), /notesSlide2.xml/);
  assert.ok(!parts.get('ppt/slides/_rels/slide3.xml.rels')!.toString('utf8').includes('notesSlide'));
  const s3 = parts.get('ppt/slides/slide3.xml')!.toString('utf8');
  assert.match(s3, /<a:tbl>.*姓名.*王晨.*<\/a:tbl>/);
  // 没有备注时没有备注母版
  const bare = unzip(buildPptx('x', [{ title: 'y' }]));
  assert.ok(!bare.has('ppt/notesMasters/notesMaster1.xml'));
  assert.ok(!bare.get('ppt/presentation.xml')!.toString('utf8').includes('notesMasterIdLst'));
  assertRels(bare);
});

test('office inputs: helpful errors for the model; MIME by extension', () => {
  assert.throws(() => officeSource('docx', 't', {}), /content \(the document as Markdown/);
  assert.throws(() => officeSource('docx', 't', { table: TABLE }), /a docx artifact takes content, not table/);
  assert.throws(() => validateSheets({}, 't'), /needs table/);
  assert.throws(() => validateSheets({ table: TABLE, sheets: [] }, 't'), /not both/);
  assert.throws(() => validateSheets({ sheets: [{ name: 'a', table: { columns: [] } }] }, 't'), /sheets\[0\] \(“a”\): table.columns must be a non-empty/);
  assert.deepEqual(validateSheets({ table: TABLE }, '成绩表').map((s) => s.name), ['成绩表']);
  assert.throws(() => validateSlides([]), /non-empty array/);
  assert.throws(() => validateSlides([{ bullets: ['a'] }]), /slides\[0\].title is required/);
  assert.throws(() => validateSlides([{ title: 'a', bullets: Array.from({ length: 16 }, () => 'x') }]), /16 bullets; at most 15/);
  assert.throws(() => validateSlides([{ title: 'a', table: { columns: TABLE.columns, rows: Array.from({ length: 21 }, () => ({ name: 'x' })) } }]), /21 rows; at most 20 on a slide/);
  // update 不给内容：沿用上一版的来源
  const prev = officeSource('docx', 't', { content: '# a' });
  assert.equal(officeSource('docx', 't', {}, prev), prev);
  const r = renderOffice('成绩/报告', prev);
  assert.equal(r.payload.file?.name, '成绩_报告.docx');
  assert.equal(r.payload.file?.mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(r.payload.file?.size, r.data.length);
  assert.deepEqual(
    ['a.docx', 'b.XLSX', 'c.pptx', 'd.pdf', 'e.html', 'f.htm', 'g.md', 'h.csv', 'i.txt', 'j.png', 'k.jpg', 'l.jpeg', 'm.gif', 'n.svg', 'o.json', 'p.bin', 'noext'].map(mimeOf),
    [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/pdf',
      'text/html',
      'text/html',
      'text/markdown',
      'text/csv',
      'text/plain',
      'image/png',
      'image/jpeg',
      'image/jpeg',
      'image/gif',
      'image/svg+xml',
      'application/json',
      'application/octet-stream',
      'application/octet-stream',
    ],
  );
});

const soffice = ['soffice', 'libreoffice'].find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);

test('libreoffice converts every sample to PDF', { skip: soffice === undefined ? 'libreoffice / soffice not installed' : false }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-office-'));
  const samples = {
    'sample.docx': buildDocx('成绩报告', MD),
    'sample.xlsx': buildXlsx('成绩表', [{ name: '三班', table: TABLE }]),
    'sample.pptx': buildPptx('期中汇报', [{ title: '总体', bullets: ['平均分 78.5'], notes: '备注' }, { title: '名单', table: TABLE }]),
  };
  for (const [name, data] of Object.entries(samples)) {
    writeFileSync(join(dir, name), data);
    execFileSync(soffice!, ['--headless', `-env:UserInstallation=file://${join(dir, 'profile')}`, '--convert-to', 'pdf', '--outdir', dir, join(dir, name)], { stdio: 'ignore', timeout: 120_000 });
    assert.ok(existsSync(join(dir, name.replace(/\.\w+$/, '.pdf'))), `${name} converted`);
  }
});
