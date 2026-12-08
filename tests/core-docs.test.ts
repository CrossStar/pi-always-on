// 内置插件 core-docs（D45；ao-desk design/plugins.md C3、C4）：Python 工具对生成的样例文件（文字层 PDF + 只有图片的“扫描页”、
// 图片、Word、Excel、PPT、模板）读取 / 盘点 / 填写 / 读回；批量处理按 x-source 字段带来源抽取（文字页核对为 true、
// 图片页为 null、对不上为 false），扫描页把图片发给能看图的模型、不能看图的模型直接失败；工作区 agent 经 P1 的插件工具
// 读扫描件时拿到图片字节；产出表格的单元格来源（TableData.sources）。
// 需要 uv（没有时跳过）；第一次运行会下载 PyMuPDF / openpyxl / python-docx / python-pptx / docxtpl（约 300 MB 缓存，有缓存时几秒）。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Value } from 'typebox/value';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { PluginRuntime } from '../src/kernel/plugins/runtime.ts';
import { validateTable } from '../src/kernel/hub/artifacts.ts';
import { TableData } from '../src/sdk/protocol.ts';
import { findUv, runPluginTool } from '../src/packs/docs/pytool.ts';
import { readItem, runBatch, VISION_REQUIRED, type BatchManifest } from '../src/packs/docs/batch.ts';
import { readZipEntry } from '../src/packs/docs/extract.ts';
import { docReadOutput } from '../src/agent-host/host.ts';
import { FakeLlm } from './fixtures/fake-llm.ts';
import { uvPythonEnv } from '../src/kernel/plugins/runtime.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join(root, 'plugins', 'core-docs');
const UV = findUv(process.env);
const skip = UV === undefined ? 'uv is not installed (https://docs.astral.sh/uv/); core-docs tools need it' : false;
const FIXTURE_DEPS = ['pymupdf==2.2', 'openpyxl==3.1.5', 'python-docx==1.2.0', 'python-pptx==1.0.2'];

let ws: string;
const cleanups: (() => Promise<void> | void)[] = [];

const tool = (name: string, input: Rec, workspace = ws): Promise<Rec> => runPluginTool({ pluginDir: PLUGIN, tool: name, input, workspace, timeoutMs: 600_000 });

before(() => {
  if (UV === undefined) return;
  ws = mkdtempSync(join(tmpdir(), 'ao-core-docs-'));
  const t0 = Date.now();
  execFileSync(UV, ['run', '--no-project', '--quiet', ...FIXTURE_DEPS.flatMap((d) => ['--with', d]), 'python', join(root, 'tests', 'fixtures', 'core_docs_fixtures.py'), ws], { env: { ...process.env, ...uvPythonEnv(process.env) }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 900_000 });
  process.stderr.write(`[core-docs] fixtures ready in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

test('doc_read: PDF text layer with block anchors, scanned page rendered to an image under .ao/pages; Word / Excel / PPT / image', { skip }, async () => {
  const pdf = await tool('doc_read', { path: '可研报告.pdf' });
  assert.equal(pdf['kind'], 'pdf');
  assert.equal(pdf['page_count'], 2);
  const pages = pdf['pages'] as { page: number; text: string; blocks: { id: string; text: string; bbox: number[] }[]; image?: { path: string; mime: string; width: number; height: number; bytes: number } }[];
  assert.match(pages[0]!.text, /装机容量 100 MW/);
  assert.equal(pages[0]!.blocks[1]!.id, 'p1b2');
  assert.equal(pages[0]!.blocks[1]!.bbox.length, 4);
  assert.equal(pages[0]!.image, undefined, 'a text page has no image in auto mode');
  const img = pages[1]!.image!;
  assert.equal(pages[1]!.text, '');
  assert.match(img.path, /^\.ao\/pages\/[0-9a-f]{16}-p2\.(png|jpg)$/);
  assert.ok(Math.max(img.width, img.height) <= 1600 && img.bytes <= 1_500_000);
  assert.deepEqual(pdf['image_pages'], [2]);
  const head = readFileSync(join(ws, img.path)).subarray(0, 4).toString('hex');
  assert.ok(head === '89504e47' || head.startsWith('ffd8'), 'PNG or JPEG bytes');
  // always：文字页也渲染；never：扫描页也不给图片
  assert.ok(((await tool('doc_read', { path: '可研报告.pdf', images: 'always', pages: '1' }))['pages'] as Rec[])[0]!['image'] !== undefined);
  assert.equal(((await tool('doc_read', { path: '可研报告.pdf', images: 'never' }))['pages'] as Rec[])[1]!['image'], undefined);

  const word = await tool('doc_read', { path: '说明.docx' });
  const wp = (word['pages'] as { page: null; blocks: { id: string; text: string }[] }[])[0]!;
  assert.equal(wp.page, null);
  assert.deepEqual(wp.blocks.map((b) => b.id), ['p1', 'p2', 't1r1', 't1r2']);
  assert.equal(wp.blocks[3]!.text, '储能 | 10 MW / 20 MWh');
  const xl = await tool('doc_read', { path: '参数.xlsx' });
  const xp = (xl['pages'] as { label: string; blocks: { id: string; text: string }[] }[])[0]!;
  assert.equal(xp.label, '参数');
  assert.deepEqual(xp.blocks.find((b) => b.id === '参数!B2'), { id: '参数!B2', text: '5.23' });
  const pp = await tool('doc_read', { path: '汇报.pptx' });
  assert.match(((pp['pages'] as { text: string }[])[0]!).text, /建设工期 12 个月/);
  const png = await tool('doc_read', { path: '扫描件.png' });
  assert.equal(png['kind'], 'image');
  assert.deepEqual(((png['pages'] as { image: { width: number } }[])[0]!.image.width), 800, 'images are not upscaled');
  await assert.rejects(tool('doc_read', { path: '../outside.pdf' }), /outside the workspace folder/);
  await assert.rejects(tool('doc_read', { path: '可研报告.pdf', pages: '9' }), /out of range/);
});

test('doc_inventory: categories, duplicates (the copy points at the original), version groups with latest', { skip }, async () => {
  const inv = await tool('doc_inventory', {});
  const files = inv['files'] as { path: string; kind: string; pages: number | null; duplicate_of: string | null; version_group: string | null; latest: boolean | null; category: string | null }[];
  const by = (p: string) => files.find((f) => f.path === p)!;
  assert.equal(by('可研报告.pdf').category, '可研');
  assert.equal(by('可研报告.pdf').pages, 2);
  assert.equal(by('估算表模板.xlsx').category, '概算');
  assert.equal(by('说明 (1).docx').duplicate_of, '说明.docx');
  assert.equal(by('说明.docx').duplicate_of, null);
  assert.equal(by('询价单_v1.txt').version_group, '询价单.txt');
  assert.equal(by('询价单_v2.txt').category, '询价');
  assert.deepEqual([by('询价单_v1.txt').latest, by('询价单_v2.txt').latest].filter((x) => x === true).length, 1);
  assert.ok(!files.some((f) => f.path.startsWith('.ao/')), 'the page-image cache is not inventoried');
  assert.deepEqual((inv['counts'] as Rec)['duplicates'], 1);
});

test('xlsx_fill keeps formulas and styles (formula text stays in the sheet XML, formula cells are not overwritten, fullCalcOnLoad); docx_fill renders; xlsx_read reads back', { skip }, async () => {
  const r = await tool('xlsx_fill', {
    template: '估算表模板.xlsx',
    out: '输出/估算表.xlsx',
    values: { 容量: 100, '估算!B3': 523, B4: 1 },
    tables: [{ start: 'A7', rows: [['风机', 30000], ['塔筒', 8000]] }],
    recalc: true,
    read: ['估算!B4'],
  });
  assert.equal(r['out'], '输出/估算表.xlsx');
  assert.deepEqual(r['skipped_formulas'], ['估算!B4']);
  assert.ok(r['recalc'] === 'skipped' || r['recalc'] === 'done');
  const buf = readFileSync(join(ws, '输出', '估算表.xlsx'));
  const sheet = readZipEntry(buf, 'xl/worksheets/sheet1.xml')!.toString('utf8');
  assert.match(sheet, /<f>B2\*B3<\/f>/, 'the template formula is kept');
  assert.match(sheet, /<f>SUM\(B7:B9\)<\/f>/);
  assert.match(readZipEntry(buf, 'xl/workbook.xml')!.toString('utf8'), /fullCalcOnLoad="1"/);
  // 再填一次：不覆盖，加序号；输出只能在 输出/ 下
  assert.equal((await tool('xlsx_fill', { template: '估算表模板.xlsx', out: '输出/估算表.xlsx', values: { B2: 1 } }))['out'], '输出/估算表 (1).xlsx');
  await assert.rejects(tool('xlsx_fill', { template: '估算表模板.xlsx', out: '估算表.xlsx', values: { B2: 1 } }), /输出\/ or outputs\//);
  await assert.rejects(tool('xlsx_fill', { template: '估算表模板.xlsx', out: '输出/x.xlsx', values: { 不存在的名字: 1 } }), /not a cell reference/);
  const back = await tool('xlsx_read', { path: '输出/估算表.xlsx', cells: ['容量', '估算!B3', '估算!A8'] });
  assert.deepEqual(back['cells'], { 容量: 100, '估算!B3': 523, '估算!A8': '塔筒' });
  assert.equal(back['formulas'], 2);
  assert.equal(back['uncached'], 2, 'openpyxl output has no cached results until recalculated');

  const d = await tool('docx_fill', { template: '报告模板.docx', out: '输出/报告.docx', context: { 项目名称: '某风电场', rows: [{ name: '风机', amount: 30000 }, { name: '塔筒', amount: 8000 }] } });
  assert.deepEqual(d['missing'], ['编制单位']);
  const text = ((await tool('doc_read', { path: '输出/报告.docx' }))['pages'] as { text: string }[])[0]!.text;
  assert.match(text, /项目名称：某风电场/);
  assert.match(text, /风机 \| 30000\n塔筒 \| 8000/);
  assert.doesNotMatch(text, /\{%|\{\{/);
});

test('sourced batch over a PDF: x-source fields come back as values + sources; text quotes verified (page corrected), image quotes null, made-up quotes false; images sent to a vision model', { skip }, async () => {
  const llm = await new FakeLlm().start();
  cleanups.push(() => llm.close());
  llm.responder = (req) => {
    if (req.label !== '可研报告') return undefined;
    return JSON.stringify({
      capacity: { value: 100, source: { page: 1, quote: '装机容量 100 MW' } },
      investment: { value: 52300, source: { page: 2, quote: '静态总投资 52,300 万元' } },
      wind: { value: 6.8, source: { page: 2, quote: '70m 高度年平均风速 6.8 m/s' } },
      owner: { value: '某公司', source: { page: 1, quote: '业主为某公司' } },
      storage: { value: null, source: null },
      note: '无',
    });
  };
  const mk = (vision: boolean): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ao-core-docs-batch-'));
    const m: BatchManifest = {
      id: `b_${vision ? 'v' : 't'}`,
      name: '参数抽取',
      files: [{ path: join(ws, '可研报告.pdf') }],
      instruction: '抽取技术经济参数',
      schema: {
        type: 'object',
        required: ['capacity', 'investment', 'wind', 'owner', 'storage', 'note'],
        properties: {
          capacity: { type: ['number', 'null'], 'x-source': true },
          investment: { type: ['number', 'null'], 'x-source': true },
          wind: { type: ['number', 'null'], 'x-source': true },
          owner: { type: ['string', 'null'], 'x-source': true },
          storage: { type: ['string', 'null'], 'x-source': true },
          note: { type: 'string' },
        },
      },
      model: { provider: 'custom', model: 'fake-vision', baseUrl: llm.url, keyEnv: 'AO_TEST_KEY', api: 'chat-completions', vision },
      concurrency: 1,
      maxInputChars: 30_000,
    };
    mkdirSync(join(dir, 'items'), { recursive: true });
    writeFileSync(join(dir, 'batch.json'), JSON.stringify(m));
    return dir;
  };
  const hooks = { env: { ...process.env, AO_TEST_KEY: 'sk-test-1234' }, pluginsDir: join(root, 'plugins'), say: () => {}, emit: () => {} };

  const before = llm.requests.length;
  const textOnly = mk(false);
  const out1 = await runBatch(textOnly, hooks);
  assert.equal(out1.failed, 1);
  const failed = readItem(textOnly, 0)!;
  assert.equal(failed.errorKind, 'vision');
  assert.equal(failed.error, VISION_REQUIRED);
  assert.equal(llm.requests.length, before, 'nothing is sent to a model that cannot see the scanned page');

  const dir = mk(true);
  const out2 = await runBatch(dir, hooks);
  assert.equal(out2.ok, 1, JSON.stringify(readItem(dir, 0)));
  const item = readItem(dir, 0)!;
  assert.deepEqual(item.output, { capacity: 100, investment: 52300, wind: 6.8, owner: '某公司', storage: null, note: '无' });
  assert.equal(item.images, 1);
  const src = item.sources!;
  assert.deepEqual(src['capacity'], { file: '可研报告.pdf', path: join(ws, '可研报告.pdf'), page: 1, quote: '装机容量 100 MW', verified: true });
  assert.deepEqual([src['investment']!.page, src['investment']!.verified], [1, true], 'found on another text page: page corrected');
  assert.deepEqual([src['wind']!.page, src['wind']!.verified], [2, null], 'from the scanned page: not machine-checkable');
  assert.deepEqual([src['owner']!.page, src['owner']!.verified], [1, false], 'a quote that is not in the text');
  assert.equal(src['storage'], undefined);
  // 请求：系统提示要求 { value, source }，用户消息里有页码标记与图片部分
  const req = llm.requests.at(-1)!;
  assert.match(req.messages[0]!.content, /"x-source"|source/);
  assert.match(req.messages[0]!.content, /原文摘录/);
  assert.match(req.messages[1]!.content, /\[第 1 页\][\s\S]*装机容量[\s\S]*\[第 2 页\]/);
  const parts = (req.body['messages'] as { content: unknown }[])[1]!.content as { type: string; image_url?: { url: string } }[];
  assert.ok(Array.isArray(parts));
  const image = parts.find((p) => p.type === 'image_url');
  assert.match(image?.image_url?.url ?? '', /^data:image\/(png|jpeg);base64,/);
});

test('workspace agent: core-docs is a platform capability (always on, hidden from plugins.list, cannot be disabled); doc_read through the plugin runtime attaches the scanned page bytes; docReadOutput gives image content only to a vision model', { skip }, async () => {
  const hubHome = mkdtempSync(join(tmpdir(), 'ao-core-docs-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-core-docs-exec-'));
  const exec = new ExecService({
    origin: 'local',
    dbPath: join(execHome, 'exec.db'),
    runsRoot: join(execHome, 'runs'),
    aoExec: { node: process.execPath, script: join(root, 'dist/runtime/ao-exec.mjs') },
    logLibDir: join(root, 'lib'),
    tickMs: 100,
    settleMs: 50,
  });
  exec.start();
  cleanups.push(() => exec.close());
  // exec.tool.run 的 uv 缓存在 <exec home>/cache/uv：测试里链接到本机已有的缓存，不再下载一遍
  mkdirSync(join(execHome, 'cache'), { recursive: true });
  symlinkSync(execFileSync(UV!, ['cache', 'dir'], { encoding: 'utf8' }).trim(), join(execHome, 'cache', 'uv'), process.platform === 'win32' ? 'junction' : 'dir');
  const runtime = new PluginRuntime({ home: execHome });
  const hub = new HubService({
    dbPath: join(hubHome, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...runtime.handlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
    agentEnabled: false,
    tickMs: 100,
    reports: { daily: null, weekly: null },
    plugins: { builtinDirs: [join(root, 'plugins')] },
  });
  await hub.start();
  cleanups.push(() => hub.close());
  const handlers = hub.handlers();
  const peer = { state: new Map<string, unknown>(), notify: () => {}, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  const call = async <T = Rec>(method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer })) as T;
  await call('session.hello', { sessionId: 's_cd', user: 'owner', presence: 'away', cwd: ws });
  const task = (await call<{ id: string }>('tasks.create', { title: '技经资料', project: ws })).id;
  const info = hub.workspace.info(task) as unknown as { plugins?: { id: string; tools: { name: string }[] }[] };
  assert.ok(info.plugins?.find((p) => p.id === 'core-docs')?.tools.some((t) => t.name === 'core_docs__doc_read'), 'enabled by default');
  const r = await hub.workspace.act(task, { kind: 'plugin.tool', plugin: 'core-docs', tool: 'doc_read', input: { path: '可研报告.pdf' } }, undefined);
  assert.equal(r.status, 'done', r.text);
  const out = (r.result as { output: { pages: { image?: { path: string; data?: string; mime: string } }[] } }).output;
  const data = out.pages[1]!.image!.data!;
  assert.deepEqual(Buffer.from(data, 'base64'), readFileSync(join(ws, out.pages[1]!.image!.path)));
  const seen = docReadOutput(out as never, true).output;
  assert.ok(seen.some((p) => p.type === 'image' && p.data === data));
  const blind = docReadOutput(out as never, false).output;
  assert.ok(!blind.some((p) => p.type === 'image'));
  assert.match(blind.map((p) => (p.type === 'text' ? p.text : '')).join(''), /当前模型不能看图/);
  // 平台能力：不能停用，插件列表默认不列出
  await assert.rejects(call('plugins.disable', { task, id: 'core-docs' }), /平台能力.*不能停用/);
  assert.ok((hub.workspace.info(task) as unknown as { plugins?: { id: string }[] }).plugins?.some((p) => p.id === 'core-docs'));
  assert.ok(!(await call<{ id: string }[]>('plugins.list')).some((p) => p.id === 'core-docs'), 'hidden from plugins.list');
  const all = await call<{ id: string; platform?: boolean; enabledIn: string[] }[]>('plugins.list', { includeHidden: true });
  assert.equal(all.find((p) => p.id === 'core-docs')?.platform, true);
});

test('table sources (TableData.sources): parallel to rows, null rows, verified null for images; validated and schema-checked', () => {
  const t = validateTable({
    columns: [{ key: 'file', label: '文件' }, { key: 'capacity', label: '容量', kind: 'number' }],
    rows: [{ file: '可研报告', capacity: 100 }, { file: '说明', capacity: null }],
    sources: [{ capacity: { file: '可研报告.pdf', path: '/x/可研报告.pdf', page: 2, quote: '100 MW', verified: null }, stray: { file: 'x' } }, null],
  });
  assert.deepEqual(t.sources, [{ capacity: { file: '可研报告.pdf', path: '/x/可研报告.pdf', page: 2, quote: '100 MW', verified: null } }, null]);
  assert.ok(Value.Check(TableData, t), 'matches the protocol schema');
  assert.throws(() => validateTable({ columns: [{ key: 'a', label: 'a' }], rows: [{ a: 1 }], sources: [] }), /parallel to rows/);
  assert.equal(validateTable({ columns: [{ key: 'a', label: 'a' }], rows: [{ a: 1 }], sources: [null] }).sources, undefined, 'all-null sources are dropped');
});
