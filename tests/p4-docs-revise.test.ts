// P4 修改已有文档（ao-desk design/plugins.md §3 C5，D48）：core-docs 的 docx_revise / docx_changes / xlsx_patch / review_parse / review_reply。
// - docx_revise：跨 run 的修改生成标准修订（w:del + w:delText、w:ins，带 w:id / w:author / w:date，ID 不与已有修订冲突），
//   只标真正不同的部分，新文字沿用第一个被改的 run 的格式；表格单元格里的修改；批注（comments.xml、关系、内容类型、
//   commentRangeStart / End + commentReference）；not_found（带提示）/ ambiguous（列出位置）/ occurrence / where；
//   trackChanges=false 直接改；inPlace 留 .bak；
// - docx_changes：读回修订与批注（含别人做的修订）；
// - xlsx_patch：其他公式保留、改动标底纹、“修改记录”表、原值与新值；
// - review_parse：编号文字（章节、小项并入、页码）与意见表；review_reply：同时生成 .xlsx 与 .docx；
// - 工作区 agent（faux 模型）经插件工具在本机 exec 上修订 Word（cite 用户的原话）。
// 需要 uv（没有时跳过）。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';
import { PluginRuntime } from '../src/kernel/plugins/runtime.ts';
import { loadManifest } from '../src/kernel/plugins/manifest.ts';
import { findUv, runPluginTool } from '../src/packs/docs/pytool.ts';
import { readZipEntry } from '../src/packs/docs/extract.ts';
import { createAgentHost } from '../src/agent-host/host.ts';
import { inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import { uvPythonEnv } from '../src/kernel/plugins/runtime.ts';

type Rec = Record<string, unknown>;
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = join(root, 'plugins', 'core-docs');
const UV = findUv(process.env);
const skip = UV === undefined ? 'uv is not installed (https://docs.astral.sh/uv/); core-docs tools need it' : false;
const cleanups: (() => Promise<void> | void)[] = [];
let ws: string;

const tool = (name: string, input: Rec, workspace = ws): Promise<Rec> => runPluginTool({ pluginDir: PLUGIN, tool: name, input, workspace, timeoutMs: 600_000 });
/** 压缩包里一个 XML 部件的文字（数字字符引用 &#35780; 还原成字符：openpyxl 用 lxml 写时会这样转义中文）。 */
const zipText = (file: string, entry: string): string =>
  (readZipEntry(readFileSync(join(ws, file)), entry)?.toString('utf8') ?? '').replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)));

before(() => {
  if (UV === undefined) return;
  ws = mkdtempSync(join(tmpdir(), 'ao-p4-docs-'));
  execFileSync(UV, ['run', '--no-project', '--quiet', '--with', 'python-docx==1.2.0', '--with', 'openpyxl==3.1.5', 'python', join(root, 'tests', 'fixtures', 'p4_docs_fixtures.py'), ws], { env: { ...process.env, ...uvPythonEnv(process.env) }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 600_000 });
});

after(async () => {
  for (const c of cleanups.reverse()) await c();
});

test('manifest: core-docs declares the C5 tools (write risk for the ones that write files) and the review skill', () => {
  const m = loadManifest(PLUGIN);
  const risk = Object.fromEntries((m.tools ?? []).map((t) => [t.name, t.risk]));
  assert.deepEqual([risk['docx_revise'], risk['docx_changes'], risk['xlsx_patch'], risk['review_parse'], risk['review_reply']], ['write', 'read', 'write', 'read', 'write']);
  assert.ok(m.skills?.some((s) => s.file === 'skills/评审意见修改.md' && s.always !== true));
});

test('docx_revise: a run-split edit becomes a standard tracked change (w:del / w:ins with id, author, date), formatting of the first changed run, a comment with its parts; table cell; not_found / ambiguous / occurrence / where', { skip }, async () => {
  const r = await tool('docx_revise', {
    path: '报告.docx',
    author: '技经助手',
    edits: [
      { find: '装机容量 100 MW', replace: '装机容量 120 MW', comment: '评审意见第 1 条：按接入批复' },
      { find: '本项目装机', replace: '本工程装机' },
      { find: '静态投资 5.2 亿元', replace: '静态投资 5.6 亿元' },
      { find: '静态投资 5.2 亿元', replace: '静态投资 5.6 亿元', occurrence: 'all', where: { heading: '投资估算' } },
      { find: '3.1 亿元', replace: '3.4 亿元', where: { paragraph: 't1r1' } },
      { find: '年利用小时数2200', replace: 'x' },
      { find: '不存在的句子', replace: 'x' },
      { find: '动态投资 5.4 亿元', replace: '动态投资 5.4 亿元' },
      { find: '1.2 亿元', replace: '1.3 亿元', where: { heading: '概述' } },
    ],
  });
  const edits = r['edits'] as { index: number; status: string; count: number; location?: { paragraph: string; heading?: string }; locations?: unknown[]; hint?: string }[];
  assert.deepEqual(
    edits.map((e) => [e.status, e.count]),
    [['applied', 1], ['applied', 1], ['ambiguous', 2], ['applied', 2], ['applied', 1], ['not_found', 0], ['not_found', 0], ['unchanged', 0], ['not_found', 0]],
  );
  assert.deepEqual(edits[0]!.location?.paragraph, 'p2');
  assert.equal(edits[0]!.location?.heading, '第一章 概述');
  assert.equal(edits[2]!.locations?.length, 2);
  assert.match(edits[2]!.hint ?? '', /occurrence/);
  assert.equal(edits[4]!.location?.paragraph, 't1r1c2p1');
  assert.match(edits[5]!.hint ?? '', /ignoring spaces/);
  assert.equal(r['applied'], 5);
  assert.equal(r['comments'], 1);
  assert.equal(r['out'], '输出/报告-修订.docx');

  const xml = zipText('输出/报告-修订.docx', 'word/document.xml');
  const changes = [...xml.matchAll(/<w:(ins|del) w:id="(\d+)" w:author="([^"]*)" w:date="(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)">(.*?)<\/w:\1>/g)];
  const mine = changes.filter((m) => m[3] === '技经助手');
  assert.equal(mine.length, 10, 'five edits → five w:del + five w:ins');
  const ids = changes.map((m) => Number(m[2]));
  assert.equal(new Set(ids).size, ids.length, 'w:id values are unique');
  assert.ok(mine.every((m) => Number(m[2]) > 90), 'new ids come after the existing revision (w:id 90)');
  // 只标真正不同的部分：“100”→“120”；删除的文字在 w:delText 里
  assert.ok(mine.some((m) => m[1] === 'del' && /<w:delText xml:space="preserve">100<\/w:delText>/.test(m[5]!)));
  assert.ok(mine.some((m) => m[1] === 'ins' && /<w:t xml:space="preserve">120<\/w:t>/.test(m[5]!)));
  // 第一个被改的 run 加粗（“本项目装机容”被拆开）：插入的“工程”沿用加粗
  const ins工程 = mine.find((m) => m[1] === 'ins' && m[5]!.includes('工程'))!;
  assert.match(ins工程[5]!, /<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">工程<\/w:t>/);
  assert.ok(mine.some((m) => m[1] === 'del' && /<w:rPr><w:b\/><\/w:rPr><w:delText xml:space="preserve">项目<\/w:delText>/.test(m[5]!)));
  // 段落文字（接受修订后）：拆开的 run 合起来读
  const accepted = xml.replace(/<w:del\b.*?<\/w:del>/g, '').replace(/<[^>]+>/g, '');
  assert.match(accepted, /本工程装机容量 120 MW，年利用小时数 2200 h。/);
  assert.match(accepted, /静态投资 5.6 亿元。动态投资 5.4 亿元，静态投资 5.6 亿元。/);
  assert.match(accepted, /3.4 亿元/);
  // 表格单元格里的修订
  assert.match(xml, /<w:tc>(?:(?!<\/w:tc>).)*<w:del [^>]*><w:r><w:delText xml:space="preserve">3.1<\/w:delText><\/w:r><\/w:del><w:ins [^>]*><w:r><w:t xml:space="preserve">3.4<\/w:t><\/w:r><\/w:ins>/);
  // 批注：范围包住 del + ins，引用 run 跟在后面；comments.xml、关系与内容类型都在
  const cid = /<w:commentRangeStart w:id="(\d+)"\/><w:del /.exec(xml)?.[1];
  assert.ok(cid !== undefined, 'commentRangeStart right before the change');
  assert.match(xml, new RegExp(`</w:ins><w:commentRangeEnd w:id="${cid}"/><w:r><w:commentReference w:id="${cid}"/></w:r>`));
  const comments = zipText('输出/报告-修订.docx', 'word/comments.xml');
  assert.match(comments, new RegExp(`<w:comment w:id="${cid}" w:author="技经助手" w:initials="AO" w:date="[^"]+">.*评审意见第 1 条：按接入批复`));
  assert.match(zipText('输出/报告-修订.docx', '[Content_Types].xml'), /PartName="\/word\/comments.xml" ContentType="application\/vnd.openxmlformats-officedocument.wordprocessingml.comments\+xml"/);
  assert.match(zipText('输出/报告-修订.docx', 'word/_rels/document.xml.rels'), /relationships\/comments" Target="comments.xml"/);
  // 原文件不动
  assert.doesNotMatch(zipText('报告.docx', 'word/document.xml'), /技经助手/);

  // doc_read 按接受修订后的文字读（插入的算、删除的不算），锚点不变
  const read = await tool('doc_read', { path: '输出/报告-修订.docx' });
  const blocks = (read['pages'] as { blocks: { id: string; text: string }[] }[])[0]!.blocks;
  assert.deepEqual(blocks.find((b) => b.id === 'p2')?.text, '本工程装机容量 120 MW，年利用小时数 2200 h。');
  assert.deepEqual(blocks.find((b) => b.id === 't1r1')?.text, '设备费 | 3.4 亿元');
  assert.deepEqual(blocks.find((b) => b.id === 'p5')?.text, '送出工程由业主自建。');

  // docx_changes 读回（别人的修订与批注也在）
  const ch = await tool('docx_changes', { path: '输出/报告-修订.docx' });
  const list = ch['changes'] as { type: string; author: string; text: string; paragraph: string }[];
  assert.deepEqual(ch['counts'], { insert: 6, delete: 5, format: 0, comments: 2 });
  assert.deepEqual(ch['authors'], ['技经助手', '评审专家']);
  assert.ok(list.some((c) => c.author === '评审专家' && c.type === 'insert' && c.text === '业主' && c.paragraph === 'p5'));
  assert.ok(list.some((c) => c.type === 'delete' && c.text === '3.1' && c.paragraph === 't1r1c2p1'));
  const cm = ch['comments'] as { author: string; text: string; anchor: string }[];
  assert.deepEqual(cm.map((c) => [c.author, c.anchor]), [['评审专家', '送出工程由'], ['技经助手', '120']]);

  // 继续在修订稿上改（ID 接着往后编）；trackChanges=false 直接改；inPlace 留 .bak
  const again = await tool('docx_revise', { path: '输出/报告-修订.docx', edits: [{ find: '年利用小时数 2200 h', replace: '年利用小时数 2150 h' }], out: '输出/二稿.docx' });
  assert.equal((again['edits'] as { status: string }[])[0]!.status, 'applied');
  const xml2 = zipText('输出/二稿.docx', 'word/document.xml');
  const ids2 = [...xml2.matchAll(/<w:(?:ins|del) w:id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(new Set(ids2).size, ids2.length);
  const plain = await tool('docx_revise', { path: '报告.docx', inPlace: true, trackChanges: false, edits: [{ find: '建安费', replace: '建筑安装工程费' }] });
  assert.equal(plain['backup'], '报告.docx.bak');
  assert.ok(existsSync(join(ws, '报告.docx.bak')));
  const xml3 = zipText('报告.docx', 'word/document.xml');
  assert.match(xml3.replace(/<[^>]+>/g, ''), /建筑安装工程费1.2 亿元/);
  assert.doesNotMatch(xml3, /<w:del /);
  await assert.rejects(tool('docx_revise', { path: '报告.docx', out: '../外面.docx', edits: [{ find: 'a', replace: 'b' }] }), /outside the workspace|输出/);
});

test('xlsx_patch: other formulas are kept, changed cells are highlighted, a 修改记录 sheet lists old / new; old formulas come back with their cached value', { skip }, async () => {
  const r = await tool('xlsx_patch', {
    path: '估算.xlsx',
    changes: [
      { cell: 'B2', value: 340, note: '评审意见 2-1：设备价按最新询价' },
      { cell: '估算!B3', value: '=B2*0.4', note: '建安按设备费比例' },
      { cell: 'B4', value: '=SUM(B2:B3)' },
    ],
  });
  assert.equal(r['out'], '输出/估算-修改.xlsx');
  assert.deepEqual(r['changed'], [
    { sheet: '估算', cell: 'B2', old: 310, new: 340, note: '评审意见 2-1：设备价按最新询价' },
    { sheet: '估算', cell: 'B3', old: 120, new: '=B2*0.4', note: '建安按设备费比例' },
  ]);
  assert.deepEqual(r['skipped'], [{ sheet: '估算', cell: 'B4', reason: 'same value' }]);
  const sheet = zipText('输出/估算-修改.xlsx', 'xl/worksheets/sheet1.xml');
  assert.match(sheet, /<c r="B4"[^>]*><f>SUM\(B2:B3\)<\/f>/, 'the total formula is kept');
  assert.match(sheet, /<c r="B3"[^>]*><f>B2\*0.4<\/f>/);
  assert.match(zipText('输出/估算-修改.xlsx', 'xl/styles.xml'), /<fgColor rgb="00FFF2CC"/);
  assert.match(zipText('输出/估算-修改.xlsx', 'xl/workbook.xml'), /<sheet name="修改记录"/);
  assert.match(zipText('输出/估算-修改.xlsx', 'xl/workbook.xml'), /fullCalcOnLoad="1"/);
  const log = zipText('输出/估算-修改.xlsx', 'xl/worksheets/sheet2.xml');
  for (const s of ['工作表', '原值', '新值', '说明', '评审意见 2-1：设备价按最新询价']) assert.ok(log.includes(s), s);
  assert.match(log, /<is><t>=B2\*0.4<\/t><\/is>/, 'a formula in the log is stored as text');
  // 改过的公式：原值是公式文字，old_value 是缓存值（这份文件刚由 openpyxl 写出，没有缓存值 → null）
  const r2 = await tool('xlsx_patch', { path: '输出/估算-修改.xlsx', changes: [{ cell: 'B4', value: 999, note: '临时' }], highlight: false });
  assert.deepEqual((r2['changed'] as Rec[])[0], { sheet: '估算', cell: 'B4', old: '=SUM(B2:B3)', old_value: null, new: 999, note: '临时' });
  assert.match(zipText(String(r2['out']), 'xl/worksheets/sheet2.xml'), /临时/, 'the log sheet is appended to');
  await assert.rejects(tool('xlsx_patch', { path: '估算.xlsx', changes: [{ cell: '没有!B2', value: 1 }] }), /no sheet named 没有/);
});

test('review_parse: numbered text (sections, sub-items merged, page refs) and a comment table; review_reply writes .xlsx and .docx', { skip }, async () => {
  const t = await tool('review_parse', { path: '意见.txt' });
  const items = t['comments'] as { id: string; text: string; page?: number; section?: string }[];
  assert.deepEqual(items.map((c) => [c.id, c.section, c.page ?? null]), [
    ['1-1', '技术部分', 12],
    ['1-2', '技术部分', null],
    ['2-1', '经济部分', 35],
    ['2-2', '经济部分', null],
  ]);
  assert.equal(items[1]!.text, '年利用小时数偏高，建议按 P75 取值。\n补充：参考周边项目。');
  const tb = await tool('review_parse', { path: '意见表.docx' });
  assert.equal(tb['style'], 'table');
  assert.deepEqual((tb['comments'] as Rec[]).map((c) => [c['id'], c['text'], c['page']]), [['1', '核实装机容量', 12], ['2', '补充储能配置说明', 20]]);

  const rr = await tool('review_reply', {
    path: '意见.txt',
    project: 'XX 100MW 风电',
    out: '输出/评审意见回复表',
    changes: [
      { comment: '1-1', action: '采纳', note: '按接入批复改为 120 MW', location: '报告 第一章（p2）', before: '装机容量 100 MW', after: '装机容量 120 MW' },
      { comment: '2-1', action: '部分采纳', note: '设备按 11 月询价，塔筒维持', location: '估算表 估算!B2', before: '310', after: '340' },
      { comment: 3, action: '采纳', location: '报告 第二章（p4）' },
      { comment: '1-2', action: '不采纳', note: '测风塔实测数据支持 P50 取值' },
    ],
  });
  assert.deepEqual([rr['xlsx'], rr['docx'], rr['rows']], ['输出/评审意见回复表.xlsx', '输出/评审意见回复表.docx', 4]);
  assert.deepEqual(rr['unhandled'], ['2-2']);
  assert.deepEqual(rr['counts'], { 采纳: 1, 部分采纳: 1, 不采纳: 1 });
  const sheet = zipText('输出/评审意见回复表.xlsx', 'xl/worksheets/sheet1.xml') + zipText('输出/评审意见回复表.xlsx', 'xl/sharedStrings.xml');
  for (const s of ['序号', '评审意见', '处理情况', '修改位置', '修改前', '修改后', '不采纳：测风塔实测数据支持 P50 取值', '（待处理）', '1) 部分采纳：设备按 11 月询价，塔筒维持', '2) 采纳']) assert.ok(sheet.includes(s), s);
  const doc = zipText('输出/评审意见回复表.docx', 'word/document.xml');
  for (const s of ['评审意见回复表', '项目：XX 100MW 风电', '<w:tblHeader w:val="true"/>', '按接入批复改为 120 MW', '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>']) assert.ok(doc.includes(s), s);
  await assert.rejects(tool('review_reply', { comments: [{ text: 'a' }], changes: [{ comment: '9', action: '采纳' }] }), /does not match a comment/);
});

test('workspace agent (faux model): revises a Word report through core_docs__docx_revise on the local exec, citing the user', { skip }, async () => {
  const hubHome = mkdtempSync(join(tmpdir(), 'ao-p4-hub-'));
  const execHome = mkdtempSync(join(tmpdir(), 'ao-p4-exec-'));
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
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
  mkdirSync(join(execHome, 'cache'), { recursive: true });
  symlinkSync(execFileSync(UV!, ['cache', 'dir'], { encoding: 'utf8' }).trim(), join(execHome, 'cache', 'uv'), process.platform === 'win32' ? 'junction' : 'dir');
  const runtime = new PluginRuntime({ home: execHome });
  const hub = new HubService({
    dbPath: join(hubHome, 'hub.db'),
    execs: { local: inProcessOpener(new Map([...exec.handlers(), ...runtime.handlers()]), 'local') },
    defaultExec: 'local',
    localExec: 'local',
    agentEnabled: true,
    handoffGraceMs: 0,
    tickMs: 100,
    reports: { daily: null, weekly: null },
    plugins: { builtinDirs: [join(root, 'plugins')], defaultEnabled: ['core-docs'] },
  });
  await hub.start();
  cleanups.push(async () => {
    await new Promise((r) => setTimeout(r, 100));
    await hub.close();
  });
  const faux = fauxProvider({ models: [{ id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const host = createAgentHost({ storageDir: join(hubHome, 'agent'), models: { default: { model: 'faux/chat-1' } } }, inProcessAgentHubApi(hub), { models, storage: 'memory', retry: { maxRetries: 0 } });
  await host.start();
  cleanups.push(() => host.close());
  hub.agent = hub.agentDuty.port();
  const handlers = hub.handlers();
  const peer = (state: Record<string, string>): RpcPeer => ({ state: new Map(Object.entries(state)), notify: () => {}, once: () => undefined, on: () => undefined, isClosed: false }) as unknown as RpcPeer;
  const pi = peer({});
  const ui = peer({ clientClass: 'local-ui' });
  const call = async <T = Rec>(p: RpcPeer, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: p })) as T;
  await call(pi, 'session.hello', { sessionId: 's_p4', user: 'owner', presence: 'away', cwd: ws });
  const task = (await call<{ id: string }>(pi, 'tasks.create', { title: '评审修改', project: ws })).id;

  let afterTool = '';
  const ask = '按评审意见把报告里的装机容量改成 120 MW，留修订痕迹';
  faux.setResponses([
    () => {
      const msg = hub.conversation.history(task, undefined, 20).messages.find((m) => m.role === 'user' && m.text === ask)!;
      return fauxAssistantMessage(
        fauxToolCall('core_docs__docx_revise', {
          path: '报告.docx',
          out: '输出/报告-agent修订.docx',
          edits: [{ find: '装机容量 100 MW', replace: '装机容量 120 MW', comment: '评审意见第 1 条' }],
          _cite: { message: msg.id, quote: '装机容量改成 120 MW' },
        }),
        { stopReason: 'toolUse' },
      );
    },
    (context) => {
      afterTool = JSON.stringify(context);
      return fauxAssistantMessage('已改好：输出/报告-agent修订.docx（1 处修订、1 条批注）。');
    },
  ]);
  await call(ui, 'agent.post', { task, text: ask });
  const end = Date.now() + 120_000;
  while (!hub.conversation.history(task, undefined, 50).messages.some((m) => m.role === 'agent' && m.text.startsWith('已改好'))) {
    if (Date.now() > end) throw new Error('timed out waiting for the agent');
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(afterTool, /\\"status\\": \\"applied\\"/, 'the tool report reaches the model');
  const xml = zipText('输出/报告-agent修订.docx', 'word/document.xml');
  assert.match(xml, /<w:del w:id="\d+" w:author="ao agent" w:date="[^"]+"><w:r><w:delText xml:space="preserve">100<\/w:delText>/);
  assert.match(xml, /<w:commentReference w:id="\d+"\/>/);
  const card = hub.conversation.history(task, undefined, 50).messages.map((m) => m.card).find((c) => c?.['type'] === 'plugin-tool');
  assert.deepEqual([card?.['plugin'], card?.['tool'], card?.['ok']], ['core-docs', 'docx_revise', true]);
  await host.whenSettled();
});
