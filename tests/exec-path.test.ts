// 跨系统路径（Linux hub + Windows 执行端，默认拓扑）：hub 不拿自己的 node:path 解析执行端的路径。
// 这里在 Linux 上用 Windows 写法的工作区文件夹（C:\Users\PC\ws）核对 common/exec-path.ts、scopedPath / outputTarget、
// projectRelativePath，以及 WorkspaceActions 把路径交给执行端解析（exec.agent.fs.resolve）、执行端较旧时的本地回退。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { insideWith, isAbsAny, joinLike, pathFor, relSlash, resolveUnder, type PathMod } from '../src/kernel/common/exec-path.ts';
import { outputTarget, scopedPath, WorkspaceActions, type WorkspaceHub } from '../src/kernel/hub/agent-actions.ts';
import { projectRelativePath } from '../src/agent-host/host.ts';
import { fsResolve } from '../src/kernel/exec/agent-tools.ts';
import { RpcError, RpcErrorCode } from '../src/kernel/rpc/peer.ts';

const WIN = 'C:\\Users\\PC\\ws';
const w32 = win32 as unknown as PathMod;

test('exec-path: path style follows the path, not the hub OS', () => {
  assert.equal(pathFor(WIN), w32);
  assert.equal(pathFor('C:/Users/PC'), w32);
  assert.equal(pathFor('/home/u/ws'), posix);
  assert.ok(isAbsAny(WIN) && isAbsAny('/x') && isAbsAny('C:/x') && !isAbsAny('输出/a.md') && !isAbsAny('C:x'));
  assert.ok(insideWith(w32, 'c:\\users\\pc\\WS\\输出\\a.md', WIN), 'Windows comparison ignores case');
  assert.ok(!insideWith(w32, 'C:\\Users\\PC\\ws2\\a', WIN));
  assert.equal(relSlash(w32, WIN, 'C:\\Users\\PC\\ws\\输出\\r\\a.md'), '输出/r/a.md');
  assert.equal(joinLike(WIN, '输出/摘要.md'), 'C:\\Users\\PC\\ws\\输出\\摘要.md');
  assert.equal(joinLike('C:\\Users\\PC\\ws\\', ['a', 'b.txt']), 'C:\\Users\\PC\\ws\\a\\b.txt');
  assert.equal(joinLike('/home/u/ws', '输出/a.md'), '/home/u/ws/输出/a.md');

  const r = resolveUnder(w32, WIN, ['', '作文/a.docx', 'C:/Users/PC/ws/b.pdf', 'D:\\data\\class3\\c.txt', '../x', '/home/x', '~/a']);
  assert.equal(r.folder, WIN);
  assert.deepEqual(r.items.map((i) => i.error === undefined ? [i.path, i.inside, i.rel] : 'error'), [
    [WIN, true, ''],
    ['C:\\Users\\PC\\ws\\作文\\a.docx', true, '作文/a.docx'],
    ['C:\\Users\\PC\\ws\\b.pdf', true, 'b.pdf'],
    ['D:\\data\\class3\\c.txt', false, undefined],
    'error',
    'error',
    'error',
  ]);
  assert.deepEqual(r.items[3]!.ancestors, ['D:\\data\\class3\\c.txt', 'D:\\data\\class3'], 'drive letter is not a level');
  assert.equal(r.items[3]!.dir, 'D:\\data\\class3');
  assert.equal(r.items[3]!.name, 'c.txt');
  assert.match(r.items[5]!.error!, /not a path on this machine/);
});

test('scopedPath / outputTarget with a Windows workspace folder on a Linux hub', () => {
  assert.equal(scopedPath(undefined, WIN, []), WIN);
  assert.equal(scopedPath('作文\\a.txt', WIN, []), 'C:\\Users\\PC\\ws\\作文\\a.txt');
  assert.equal(scopedPath('C:\\Users\\PC\\ws\\作文\\a.txt', WIN, []), 'C:\\Users\\PC\\ws\\作文\\a.txt');
  assert.throws(() => scopedPath('../x', WIN, []), /must not contain/);
  assert.throws(() => scopedPath('D:\\data\\class3\\a.txt', WIN, []), /outside the workspace folder/);
  assert.equal(scopedPath('D:\\data\\class3\\a.txt', WIN, ['作文在 D:\\data\\class3 里']), 'D:\\data\\class3\\a.txt');
  assert.throws(() => scopedPath('D:\\data\\other', WIN, ['看 D:\\data 下面']), /outside/);
  assert.deepEqual(outputTarget('输出/摘要.md', WIN), { sub: '输出', rel: '摘要.md' });
  assert.deepEqual(outputTarget('C:\\Users\\PC\\ws\\输出\\r\\摘要.md', WIN), { sub: '输出', rel: 'r/摘要.md' });
  assert.deepEqual(outputTarget('c:/users/pc/ws/outputs/a.csv', WIN), { sub: 'outputs', rel: 'a.csv' });
  assert.throws(() => outputTarget('C:\\Users\\PC\\other\\输出\\a.md', WIN), /C:\\Users\\PC\\ws\\输出/);
  // 反过来：Linux 执行端的文件夹在任何 hub 上都按 posix
  assert.deepEqual(outputTarget('/home/u/ws/输出/a.md', '/home/u/ws'), { sub: '输出', rel: 'a.md' });
});

test('projectRelativePath follows the project root style', () => {
  assert.equal(projectRelativePath('C:\\Users\\PC\\ws\\core\\a.py', WIN), 'core/a.py');
  assert.equal(projectRelativePath('c:/users/pc/ws/EXPERIMENTS.md', WIN), 'EXPERIMENTS.md');
  assert.equal(projectRelativePath('core\\a.py', WIN), 'core/a.py');
  assert.throws(() => projectRelativePath('C:\\Users\\PC\\other\\a.py', WIN), /outside/);
  assert.throws(() => projectRelativePath('/home/u/a.py', WIN), /outside/);
  assert.equal(projectRelativePath('/work/grpo/a.py', '/work/grpo'), 'a.py');
});

test('exec.agent.fs.resolve resolves with the exec machine rules and reports existence', () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-xos-'));
  mkdirSync(join(root, '作文'));
  writeFileSync(join(root, '作文', 'a.txt'), 'x');
  const r = fsResolve({ folder: root, paths: ['作文/a.txt', '作文', 'b.txt', '../x'], stat: true });
  assert.equal(r.folder, root);
  assert.deepEqual(r.items.map((i) => i.kind ?? i.error), ['file', 'directory', 'missing', 'path ../x must not contain ".."']);
  assert.equal(r.items[0]!.rel, '作文/a.txt');
  assert.throws(() => fsResolve({ folder: root, paths: 'x' }), /array/);
});

/** 只实现 files() / file.write 用到的 hub 部分；callExec 模拟一台 Windows 电脑（或较旧的引擎）。 */
function fakeHub(opts: { project: string; old?: boolean }): { hub: WorkspaceHub; calls: { method: string; params: Record<string, unknown> }[]; actions: Record<string, unknown>[] } {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const actions: Record<string, unknown>[] = [];
  const task = { id: 't_win', title: 'ws', project: opts.project, user: 'u', status: 'active' };
  const hub = {
    store: { task: (id: string) => (id === task.id ? task : undefined), kvGet: () => undefined, kvSet: () => undefined },
    conversation: { userTexts: () => [], get: () => undefined },
    workspaceExec: () => 'pc',
    execOffline: () => false,
    userPresent: () => true,
    requestWindowMs: () => 600_000,
    activeGrants: () => [],
    executeAction: async (a: Record<string, unknown>) => {
      actions.push(a);
      return { ok: true };
    },
    callExec: async (_exec: string, method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'exec.agent.fs.resolve') {
        if (opts.old) throw new RpcError(RpcErrorCode.methodNotFound, 'unknown method exec.agent.fs.resolve');
        return resolveUnder(w32, params['folder'] as string, params['paths'] as string[]);
      }
      if (method === 'exec.fileRead') return { text: 'hello', size: 5, truncated: false };
      return { entries: [] };
    },
  };
  return { hub: hub as unknown as WorkspaceHub, calls, actions };
}

for (const old of [false, true]) {
  test(`WorkspaceActions sends Windows-native paths to a Windows exec (${old ? 'old engine: local fallback' : 'exec resolves'})`, async () => {
    const { hub, calls, actions } = fakeHub({ project: WIN, old });
    const wa = new WorkspaceActions(hub);
    await wa.files('t_win', 'list', '作文', undefined);
    assert.deepEqual(calls.at(-1), { method: 'exec.docs.files.list', params: { dir: 'C:\\Users\\PC\\ws\\作文' } });
    await wa.files('t_win', 'read', 'notes/a.py', undefined);
    assert.deepEqual(calls.at(-1)!.params, { project: WIN, path: 'notes/a.py', maxBytes: 8_000 });
    await wa.files('t_win', 'read', '计划.docx', undefined);
    assert.deepEqual(calls.at(-1), { method: 'exec.docs.files.read', params: { path: 'C:\\Users\\PC\\ws\\计划.docx', maxChars: 8_000 } });
    if (!old) assert.ok(calls.some((c) => c.method === 'exec.agent.fs.resolve' && c.params['folder'] === WIN));
    await wa.act('t_win', { kind: 'file.write', path: 'C:\\Users\\PC\\ws\\输出\\摘要.md', content: '# 摘要' } as never, undefined);
    const w = actions.find((a) => a['type'] === 'docs.files.write');
    assert.ok(w !== undefined, 'file.write executed');
    assert.equal(w['project'], WIN, 'the folder goes to the exec as-is (not resolved against the hub cwd)');
    assert.equal(w['sub'], '输出');
    assert.equal(w['path'], '摘要.md');
  });
}
