import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleWidth } from '@earendil-works/pi-tui';
import { jobNote, panelHeight, renderListView, scrollWindow } from '../src/adapter/pi/panel-view.ts';

const theme = { fg: (_c: string, t: string): string => t, bold: (t: string): string => t };
const now = 10_000_000;
const job = (over: Record<string, unknown>) => ({ id: 'j_01abcdef', name: 'seed1', category: 'formal', state: 'running', attempt: 1, createdAt: now - 60_000, startedAt: now - 60_000, exec: 'moon', ...over }) as never;

test('panel list: title, scope tabs, header row, Chinese states, contextual footer', () => {
  const lines = renderListView(
    { jobs: [job({}), job({ id: 'j_2', name: 'seed3', state: 'failed', failure: 'resource', endedAt: now })], approvals: [{ title: '重跑 seed2' }], selected: 1, scope: 'task', debug: false, message: '', now },
    theme,
    100,
  );
  const text = lines.join('\n');
  assert.match(lines[0]!, /^ao · 后台作业/);
  assert.match(lines[0]!, /● 1 运行中 · ✗ 1 失败 · ⚠ 1 待审批$/);
  assert.match(lines[1]!, /范围 \[本任务\]/);
  assert.match(text, /⚠ 需要你决定 {2}重跑 seed2 {3}a 去处理/);
  assert.match(text, /状态 +作业 +类别 +用时 +机器 +说明/);
  assert.match(text, /› ✗ 失败 +seed3 +正式 .*资源不足/);
  assert.match(lines.at(-1)!, /↑↓ 选择 {2}Enter 日志 {2}d 详情 {2}│ {2}←→ 范围 {2}a 审批\(1\)/);
  for (const l of lines) assert.ok(visibleWidth(l) <= 100, l);
});

test('panel list: empty task scope explains what to do; notes translate verdicts', () => {
  const lines = renderListView({ jobs: [], approvals: [], selected: 0, scope: 'task', debug: false, message: '', now }, theme, 80);
  assert.match(lines.join('\n'), /本任务还没有作业。按 → 查看本项目或全部作业。/);
  assert.doesNotMatch(lines.at(-1)!, /Enter/);
  assert.equal(jobNote({ verdict: 'stopped' } as never), '手动停止');
  assert.equal(jobNote({ verdict: 'consistent' } as never), '');
  assert.equal(jobNote({ failure: 'infra', verdict: 'consistent' } as never), '节点或集群故障');
});

test('job order: running first, then failures, stopped, completed; newest first within a group', async () => {
  const { compareJobs } = await import('../src/adapter/pi/format.ts');
  const js = [
    { id: 'done-old', state: 'completed', createdAt: 1, endedAt: 10 },
    { id: 'failed', state: 'failed', createdAt: 2, endedAt: 20 },
    { id: 'run-old', state: 'running', createdAt: 3, startedAt: 3 },
    { id: 'killed', state: 'killed', createdAt: 4, endedAt: 40 },
    { id: 'done-new', state: 'completed', createdAt: 5, endedAt: 50 },
    { id: 'run-new', state: 'running', createdAt: 6, startedAt: 6 },
    { id: 'queued', state: 'admitting', createdAt: 7 },
  ] as never[];
  assert.deepEqual(
    [...js].sort(compareJobs).map((j: { id: string }) => j.id),
    ['queued', 'run-new', 'run-old', 'failed', 'killed', 'done-new', 'done-old'],
  );
});

test('panelHeight: about half the terminal, at least 12 rows, always leaves 4 rows; scrollWindow clamps and marks the position', () => {
  assert.equal(panelHeight(40), 20);
  assert.equal(panelHeight(60), 30);
  assert.equal(panelHeight(20), 12);
  assert.equal(panelHeight(10), 6);
  const body = Array.from({ length: 30 }, (_, i) => `row ${i}`);
  const fits = scrollWindow(body.slice(0, 5), 10, 7, theme);
  assert.deepEqual(fits, { lines: body.slice(0, 5), scroll: 0 });
  const mid = scrollWindow(body, 10, 4, theme);
  assert.equal(mid.lines.length, 10);
  assert.equal(mid.lines[0], 'row 4');
  assert.match(mid.lines[9] ?? '', /第 5–13 行，共 30 行/);
  const over = scrollWindow(body, 10, 999, theme);
  assert.equal(over.scroll, 21);
  assert.equal(over.lines[8], 'row 29');
});
