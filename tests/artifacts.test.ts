// V3 产出（kernel/hub/artifacts.ts + 工作区动作 artifact.create / update）：存储与版本、列表不带内容、
// 图表 / 表格核对给模型的错误、输出/ 下的文件副本（更新替换自己的副本、写不成时产出照样保留）、对话卡片与 changed 推送。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import type { Handler, RpcPeer } from '../src/kernel/rpc/peer.ts';
import { DocsHubPack } from '../src/packs/docs/hub-pack.ts';
import { writeOutput } from '../src/packs/docs/exec.ts';
import { artifactPayload, codeFileName, MAX_FILE_BYTES, tableCsv, validateChart, validateTable } from '../src/kernel/hub/artifacts.ts';
import { readProjectFileBase64 } from '../src/packs/research/exec/files.ts';
import { unzip } from '../src/kernel/hub/office/zip.ts';
import { linkForTest } from './fixtures/tools.ts';

type Rec = Record<string, unknown>;

function fakePeer(): { peer: RpcPeer; notes: { method: string; params: Rec }[] } {
  const notes: { method: string; params: Rec }[] = [];
  const peer = {
    state: new Map<string, unknown>(),
    notify: (method: string, params?: unknown) => notes.push({ method, params: (params ?? {}) as Rec }),
    once: () => peer,
    on: () => peer,
    isClosed: false,
  } as unknown as RpcPeer;
  return { peer, notes };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ao-v3-'));
  const h = (fn: (p: Rec) => unknown): Handler => (p) => fn((p ?? {}) as Rec);
  const exec = new Map<string, Handler>([
    ['events.subscribe', h(() => ({}))],
    ['exec.capabilities', h(() => ({}))],
    ['exec.jobs', h(() => [])],
    ['exec.docs.files.write', h((p) => writeOutput(p))],
    ['exec.fileReadBase64', h((p) => readProjectFileBase64(String(p['project']), String(p['path']), p['maxBytes'] as number | undefined))],
  ]);
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { fake: inProcessOpener(exec, 'fake') },
    defaultExec: 'fake',
    packs: [new DocsHubPack({ home: dir, env: {}, saveSecret: () => undefined })],
    reports: { daily: null, weekly: null },
    tickMs: 1_000_000,
  });
  await hub.start();
  const handlers = hub.handlers();
  const call = async <T = Rec>(fp: { peer: RpcPeer }, method: string, params?: unknown): Promise<T> => (await handlers.get(method)!(params, { peer: fp.peer })) as T;
  const pi = fakePeer();
  await call(pi, 'session.hello', { sessionId: 's_pi', user: 'u', presence: 'away', cwd: dir });
  const project = join(dir, 'ws');
  mkdirSync(project);
  const task = (await call<{ id: string }>(pi, 'tasks.create', { title: '工作区', project })).id;
  const cards = (): Rec[] => hub.conversation.history(task, undefined, 200).messages.filter((m) => m.card?.['type'] === 'artifact').map((m) => m.card!);
  return { dir, project, hub, call, pi, task, cards };
}

const CHART = { kind: 'bar', title: '成绩分布', x: { label: '分数段', values: ['<60', '60-79', '80+'] }, series: [{ name: '人数', values: [2, 10, 5] }] };

test('storage: versions are kept, list is newest-first without payload, get returns any version', async () => {
  const s = await setup();
  try {
    const a = s.hub.artifacts.create({ task: s.task, type: 'doc', title: '周报', payload: { content: '# v1' }, note: '初稿' });
    assert.match(a.id, /^art_[0-9a-z]{20}$/);
    const b = s.hub.artifacts.create({ task: s.task, type: 'code', title: '脚本', payload: { content: 'print(1)', language: 'python' } });
    const a2 = s.hub.artifacts.update(a.id, { payload: { content: '# v2' }, note: '补充' });
    assert.equal(a2.version, 2);
    const list = await s.call<Rec[]>(s.pi, 'artifacts.list', { task: s.task });
    assert.deepEqual(list.map((x) => x['id']), [a.id, b.id], 'most recently updated first');
    assert.equal(list[0]!['content'], undefined);
    assert.equal(list[1]!['language'], 'python', 'language is light metadata and stays in the list');
    assert.deepEqual((list[0]!['versions'] as Rec[]).map((v) => [v['version'], v['note']]), [[1, '初稿'], [2, '补充']]);
    assert.equal(list[0]!['createdAt'], (list[0]!['versions'] as Rec[])[0]!['at']);
    assert.equal((await s.call<Rec>(s.pi, 'artifacts.get', { id: a.id }))['content'], '# v2');
    assert.equal((await s.call<Rec>(s.pi, 'artifacts.get', { id: a.id, version: 1 }))['content'], '# v1');
    await assert.rejects(s.call(s.pi, 'artifacts.get', { id: a.id, version: 3 }), /unknown artifact/);
    await assert.rejects(s.call(s.pi, 'artifacts.get', { id: a.id, version: 0 }), /positive integer/);
  } finally {
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('validation: chart / table shapes and size caps give errors the model can act on', () => {
  assert.throws(() => validateChart({ ...CHART, series: [{ name: '人数', values: [1, 2] }] }), /has 2 values but chart\.x\.values has 3/);
  assert.throws(() => validateChart({ ...CHART, kind: 'pie' }), /chart\.kind must be one of line, bar, scatter, heatmap/);
  assert.throws(() => validateChart({ ...CHART, series: [{ name: '人数', values: [1, null, 2] }] }), /values\[1\] must be a finite number/);
  assert.throws(() => validateChart({ ...CHART, kind: 'scatter' }), /scatter chart needs numeric/);
  assert.throws(() => validateChart({ ...CHART, y: { min: 5, max: 1 } }), /min must be less than/);
  assert.deepEqual(validateChart(CHART).series[0]!.values, [2, 10, 5]);
  assert.throws(() => validateTable({ columns: [{ key: 'a', label: 'A' }, { key: 'a', label: 'B' }], rows: [] }), /key “a” twice/);
  assert.throws(() => validateTable({ columns: [{ key: 'name', label: '姓名' }], rows: [{ 姓名: '王' }] }), /not column keys/);
  assert.throws(() => validateTable({ columns: [{ key: 'a', label: 'A' }], rows: Array.from({ length: 5_001 }, () => ({ a: 1 })) }), /at most 5000/);
  const t = validateTable({ columns: [{ key: 'a', label: 'A', kind: 'number' }, { key: 'b', label: 'B' }], rows: [{ a: 1, b: true }, { a: Number.NaN, b: { x: 1 } }] });
  assert.deepEqual(t.rows, [{ a: 1, b: '是' }, { a: null, b: '{"x":1}' }]);
  assert.throws(() => artifactPayload('doc', { chart: CHART }), /a doc artifact takes content, not chart/);
  assert.throws(() => artifactPayload('html', { content: 'just text' }), /must be an HTML document/);
  assert.throws(() => artifactPayload('doc', { content: 'x'.repeat(1_100_000) }), /limited to 1 MB/);
  assert.equal(codeFileName('分析/脚本', 'Python', undefined), '分析_脚本.py');
  assert.equal(codeFileName('x', undefined, 'sub/run.sh'), 'run.sh');
  assert.throws(() => codeFileName('x', undefined, 'evil.exe'), /filename must end with/);
  assert.equal(tableCsv({ columns: [{ key: 'n', label: '姓名' }, { key: 's', label: '评语' }], rows: [{ n: '王', s: '好,"很好"' }] }), '\uFEFF姓名,评语\r\n王,"好,""很好"""\r\n');
});

test('ws_artifact create / update: direct (no approval), file copy under 输出/ (update replaces its own copy), card and changed push; bad input and duplicates are refused', async () => {
  const s = await setup();
  const ui = fakePeer();
  s.hub.feed.subscribe(ui.peer, 'all', undefined);
  try {
    const bad = s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'chart', title: '成绩分布', chart: { ...CHART, series: [{ name: '人数', values: [1] }] } }, undefined);
    await assert.rejects(bad, /has 1 values but chart\.x\.values has 3/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'doc', title: ' ' }, undefined), /title is required/);

    const made = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'chart', title: '成绩分布', chart: CHART, note: '初版' }, undefined);
    assert.equal(made.status, 'done');
    assert.equal(made.via, 'direct');
    assert.equal(s.hub.store.pendingApprovalsFor(s.task).length, 0);
    const r = made.result as { id: string; version: number; path: string };
    assert.equal(r.version, 1);
    assert.equal(r.path, '输出/成绩分布.chart.json');
    assert.deepEqual(JSON.parse(readFileSync(join(s.project, r.path), 'utf8')).series[0].values, [2, 10, 5]);
    assert.deepEqual(s.cards().at(-1), { type: 'artifact', artifact: r.id, version: 1, title: '成绩分布', artifactType: 'chart' });
    assert.ok(ui.notes.some((n) => n.method === 'changed' && n.params['kind'] === 'artifact' && n.params['id'] === r.id));

    // 同名同类型：提示用 update
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'chart', title: '成绩分布', chart: CHART }, undefined), new RegExp(`use update with id=${r.id}`));

    const up = await s.hub.workspace.act(s.task, { kind: 'artifact.update', id: r.id, chart: { ...CHART, series: [{ name: '人数', values: [1, 11, 5] }] }, note: '更正' }, undefined);
    assert.equal(up.status, 'done');
    assert.equal((up.result as { version: number }).version, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(s.project, r.path), 'utf8')).series[0].values, [1, 11, 5], 'the copy is replaced in place');
    assert.deepEqual(readdirSync(join(s.project, '输出')), ['成绩分布.chart.json'], 'no numbered duplicates');
    assert.deepEqual(s.cards().at(-1), { type: 'artifact', artifact: r.id, version: 2, title: '成绩分布', artifactType: 'chart' });
    assert.equal(s.hub.artifacts.get(r.id)?.path, r.path);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.update', id: r.id, content: 'x' }, undefined), /a chart artifact takes chart, not content/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.update', id: 'art_nope' }, undefined), /unknown artifact art_nope/);

    // 其他类型的文件：doc → .md，html → .html，code → 按语言，table → 带 BOM 的 CSV；用户已有同名文件时不覆盖（加序号）
    const doc = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'doc', title: '学情分析', content: '# 学情分析\n' }, undefined);
    assert.equal((doc.result as Rec)['path'], '输出/学情分析.md');
    const html = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'html', title: '小工具', content: '<!doctype html><html><body><script>1</script></body></html>' }, undefined);
    assert.equal((html.result as Rec)['path'], '输出/小工具.html');
    const code = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'code', title: '统计', content: 'print(1)\n', language: 'python' }, undefined);
    assert.equal((code.result as Rec)['path'], '输出/统计.py');
    const tbl = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'table', title: '学情分析', table: { columns: [{ key: 'n', label: '姓名' }, { key: 's', label: '分数', kind: 'number' }], rows: [{ n: '王', s: 90 }] } }, undefined);
    assert.equal((tbl.result as Rec)['path'], '输出/学情分析.csv');
    assert.equal(readFileSync(join(s.project, '输出', '学情分析.csv'), 'utf8'), '\uFEFF姓名,分数\r\n王,90\r\n');
    const doc2 = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'doc', title: '学情分析', content: '另一份' }, undefined).catch((e: Error) => e);
    assert.match(String(doc2), /already has a doc artifact/);

    const list = await s.hub.workspace.artifacts(s.task, undefined, undefined);
    assert.ok('artifacts' in list && list.artifacts.length === 5);
    const one = await s.hub.workspace.artifacts(s.task, r.id, 1);
    assert.ok('artifact' in one && one.artifact.chart?.series[0]?.values[0] === 2);
  } finally {
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('ws_artifact: when the file copy cannot be written the artifact is kept and the error reported', async () => {
  const s = await setup();
  try {
    const t2 = (await s.call<{ id: string }>(s.pi, 'tasks.create', { title: '没有文件夹的工作区', project: join(s.dir, 'missing') })).id;
    const r = await s.hub.workspace.act(t2, { kind: 'artifact.create', type: 'doc', title: '报告', content: '# 报告' }, undefined);
    assert.equal(r.status, 'done');
    const res = r.result as Rec;
    assert.match(String(res['fileError']), /is not a directory/);
    assert.equal(res['path'], undefined);
    assert.equal(s.hub.artifacts.get(String(res['id']))?.content, '# 报告');
    assert.ok(!existsSync(join(s.dir, 'missing')) || !statSync(join(s.dir, 'missing')).isDirectory());
  } finally {
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('file artifacts from the folder: bytes stored per version (update re-reads), list without data, get with data, no copy written; path escapes and the 8 MB cap are refused', async () => {
  const s = await setup();
  const ui = fakePeer();
  s.hub.feed.subscribe(ui.peer, 'all', undefined);
  try {
    mkdirSync(join(s.project, '报告'));
    const pdf = Buffer.from('%PDF-1.4\n\u0000\u00ff binary \n%%EOF\n', 'latin1');
    writeFileSync(join(s.project, '报告', '期中分析.pdf'), pdf);
    const made = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: '报告/期中分析.pdf', note: '脚本生成' }, undefined);
    assert.equal(made.status, 'done', made.text);
    const r = made.result as { id: string; version: number; path: string; type: string; title: string; file: Rec };
    assert.equal(r.type, 'file');
    assert.equal(r.title, '期中分析.pdf', 'title defaults to the file name');
    assert.equal(r.path, '报告/期中分析.pdf', 'path is the given relative path');
    assert.deepEqual(r.file, { name: '期中分析.pdf', mime: 'application/pdf', size: pdf.length });
    assert.ok(!existsSync(join(s.project, '输出')), 'no copy is written for an existing file');
    assert.deepEqual(s.cards().at(-1), { type: 'artifact', artifact: r.id, version: 1, title: '期中分析.pdf', artifactType: 'file', fileName: '期中分析.pdf', mime: 'application/pdf', size: pdf.length });
    assert.match((await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: '报告/期中分析.pdf' }, undefined).catch((e: Error) => e)).toString(), /already has a file artifact/);

    const list = await s.call<Rec[]>(s.pi, 'artifacts.list', { task: s.task });
    assert.deepEqual(list[0]!['file'], { name: '期中分析.pdf', mime: 'application/pdf', size: pdf.length }, 'list has no data');
    assert.equal(list[0]!['path'], '报告/期中分析.pdf');
    const got = await s.call<Rec>(s.pi, 'artifacts.get', { id: r.id });
    assert.deepEqual(Buffer.from(String((got['file'] as Rec)['data']), 'base64'), pdf);

    // 文件变了：update 重新读一次，旧版本的字节保留
    const pdf2 = Buffer.concat([pdf, Buffer.from('more')]);
    writeFileSync(join(s.project, '报告', '期中分析.pdf'), pdf2);
    const up = await s.hub.workspace.act(s.task, { kind: 'artifact.update', id: r.id, note: '重新导出' }, undefined);
    assert.equal(up.status, 'done', up.text);
    assert.equal((up.result as Rec)['version'], 2);
    assert.deepEqual(Buffer.from(String(((await s.call<Rec>(s.pi, 'artifacts.get', { id: r.id }))['file'] as Rec)['data']), 'base64'), pdf2);
    assert.deepEqual(Buffer.from(String(((await s.call<Rec>(s.pi, 'artifacts.get', { id: r.id, version: 1 }))['file'] as Rec)['data']), 'base64'), pdf);
    // 换成另一个文件（网页：客户端在隔离 iframe 里显示）
    writeFileSync(join(s.project, '图表.html'), '<!doctype html><p>hi</p>');
    const swapped = await s.hub.workspace.act(s.task, { kind: 'artifact.update', id: r.id, path: '图表.html' }, undefined);
    assert.deepEqual((swapped.result as Rec)['file'], { name: '图表.html', mime: 'text/html', size: 24 });
    assert.equal(s.hub.artifacts.get(r.id)?.path, '图表.html');
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.update', id: r.id, type: 'docx' }, undefined), /is a file artifact; update keeps the type/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.update', id: r.id, content: 'x' }, undefined), /shows an existing file; update re-reads it .* does not take content/);

    // agent 看到的不带字节
    const seen = await s.hub.workspace.artifacts(s.task, r.id, undefined);
    assert.ok('artifact' in seen && seen.artifact.file !== undefined && seen.artifact.file.data === undefined);

    // 越界与上限
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: '../外面.pdf' }, undefined), /outside the workspace folder/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: '/etc/passwd' }, undefined), /outside the workspace folder/);
    writeFileSync(join(s.dir, 'secret.txt'), 'secret');
    // Windows 上没有建符号链接的权限时跳过这一条
    if (linkForTest(join(s.dir, 'secret.txt'), join(s.project, 'link.txt'))) {
      await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: 'link.txt' }, undefined), /resolves outside the project/);
    }
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: '没有.pdf' }, undefined), /cannot read 没有.pdf/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: '报告' }, undefined), /not a regular file/);
    writeFileSync(join(s.project, 'big.bin'), Buffer.alloc(MAX_FILE_BYTES + 1));
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: 'big.bin' }, undefined), /big.bin is 8.0 MB; at most 8.0 MB.*limited to 8 MB/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'file', path: 'x.pdf', content: 'x' }, undefined), /does not take content/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'doc', title: 'd', content: 'x', path: 'x.pdf' }, undefined), /path is only for type file/);
  } finally {
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});

test('generated Office files: docx / xlsx / pptx stored as file artifacts with a copy in 输出/ (update regenerates and replaces the copy); bad input explained', async () => {
  const s = await setup();
  try {
    const docx = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'docx', title: '期中报告', content: '# 期中报告\n\n平均分 **78**。\n\n| 姓名 | 分数 |\n|---|---|\n| 王晨 | 92 |' }, undefined);
    assert.equal(docx.status, 'done', docx.text);
    const d = docx.result as { id: string; path: string; file: Rec };
    assert.equal(d.path, '输出/期中报告.docx');
    assert.equal(d.file['mime'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    const onDisk = readFileSync(join(s.project, d.path));
    assert.equal(onDisk.length, d.file['size']);
    assert.match(unzip(onDisk).get('word/document.xml')!.toString('utf8'), /王晨/);
    assert.deepEqual(Buffer.from(String((s.hub.artifacts.get(d.id)!.file!.data)), 'base64'), onDisk, 'the stored bytes equal the copy');
    assert.equal(s.cards().at(-1)?.['fileName'], '期中报告.docx');

    // update：只改标题也会重新生成；给新内容替换同一个副本
    const up = await s.hub.workspace.act(s.task, { kind: 'artifact.update', id: d.id, content: '# 期中报告\n\n平均分 **80**。', note: '更正' }, undefined);
    assert.equal(up.status, 'done', up.text);
    assert.equal((up.result as Rec)['path'], '输出/期中报告.docx');
    assert.deepEqual(readdirSync(join(s.project, '输出')), ['期中报告.docx'], 'the copy is replaced, not duplicated');
    assert.match(unzip(readFileSync(join(s.project, d.path))).get('word/document.xml')!.toString('utf8'), /80/);
    // agent get：来源 Markdown 放在 content 里，不带字节
    const seen = await s.hub.workspace.artifacts(s.task, d.id, undefined);
    assert.ok('artifact' in seen && seen.artifact.content?.includes('**80**') === true && seen.artifact.file?.data === undefined);

    const xlsx = await s.hub.workspace.act(
      s.task,
      { kind: 'artifact.create', type: 'xlsx', title: '成绩表', sheets: [{ name: '三班', table: { columns: [{ key: 'n', label: '姓名' }, { key: 's', label: '分数', kind: 'number' }], rows: [{ n: '王晨', s: 92 }] } }] },
      undefined,
    );
    assert.equal(xlsx.status, 'done', xlsx.text);
    const x = xlsx.result as { path: string; id: string };
    assert.equal(x.path, '输出/成绩表.xlsx');
    assert.match(unzip(readFileSync(join(s.project, x.path))).get('xl/worksheets/sheet1.xml')!.toString('utf8'), /<v>92<\/v>/);
    const xup = await s.hub.workspace.act(s.task, { kind: 'artifact.update', id: x.id, table: { columns: [{ key: 'n', label: '姓名' }], rows: [{ n: '李雷' }] } }, undefined);
    assert.equal(xup.status, 'done', xup.text);

    const pptx = await s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'pptx', title: '汇报', slides: [{ title: '总体', bullets: ['平均分 78'], notes: '讲稿' }] }, undefined);
    assert.equal(pptx.status, 'done', pptx.text);
    assert.equal((pptx.result as Rec)['path'], '输出/汇报.pptx');
    assert.ok(unzip(readFileSync(join(s.project, '输出', '汇报.pptx'))).has('ppt/slides/slide2.xml'));

    const list = await s.call<Rec[]>(s.pi, 'artifacts.list', { task: s.task });
    assert.deepEqual(list.map((a) => [a['type'], (a['file'] as Rec)['name'], (a['file'] as Rec)['data']]), [
      ['file', '汇报.pptx', undefined],
      ['file', '成绩表.xlsx', undefined],
      ['file', '期中报告.docx', undefined],
    ]);

    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'docx', title: '空' }, undefined), /content \(the document as Markdown/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'xlsx', title: '空表' }, undefined), /needs table/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'pptx', title: '空', slides: [{ bullets: ['a'] }] }, undefined), /slides\[0\].title is required/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'pptx', title: '错', content: 'x' }, undefined), /a pptx artifact takes slides, not content/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.update', id: x.id, slides: [{ title: 'a' }] }, undefined), /a xlsx artifact takes table or sheets, not slides/);
    await assert.rejects(s.hub.workspace.act(s.task, { kind: 'artifact.create', type: 'docx', title: '期中报告', content: 'x' }, undefined), /already has a file artifact titled “期中报告”/);
  } finally {
    await new Promise((res) => setTimeout(res, 50));
    await s.hub.close();
  }
});
