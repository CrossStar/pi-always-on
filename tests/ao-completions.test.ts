// /ao 的参数补全（src/adapter/pi/completions.ts）：子命令、下一级子命令、开关、开关的值、动态值（作业、审批、任务…），
// 以及“补全树与 /ao 实际处理的子命令一致”（加了新子命令却忘了补全时这里失败）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AO_SUBCOMMANDS, aoCompletions, type Lookup } from '../src/adapter/pi/completions.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const values = async (text: string, lookup?: Lookup): Promise<string[]> => ((await aoCompletions(text, lookup)) ?? []).map((i) => i.value);

const lookup: Lookup = async (kind) => {
  if (kind === 'job') return [['j_01abc', 'train · running · moon'], ['j_02def', 'eval · failed · local']];
  if (kind === 'task') return [['t_01xyz', 'GRPO 消融']];
  if (kind === 'approval') return [['a_01', '停止 train']];
  if (kind === 'peer') return [['moon', '已连接']];
  return [];
};

test('/ao completion: subcommands by prefix, each with a description and a trailing space', async () => {
  const all = await aoCompletions('');
  assert.ok(all !== null && all.length === AO_SUBCOMMANDS.length);
  assert.ok(all.every((i) => i.value.endsWith(' ') && (i.description ?? '').length > 0));
  assert.deepEqual(await values('ta'), ['task ']);
  assert.deepEqual((await values('s')).sort(), ['sessions ', 'setup ', 'show ', 'status ', 'stop '].sort());
  assert.equal(await aoCompletions('zzz'), null);
});

test('/ao completion: second-level subcommands, flags, flag values', async () => {
  assert.deepEqual(await values('task '), ['task new ', 'task use ', 'task set ', 'task leave ', 'task list ', 'task chat ', 'task close ']);
  assert.deepEqual(await values('task n'), ['task new ']);
  assert.deepEqual(await values('task new --'), ['task new --worktree ']);
  assert.deepEqual(await values('task new 我的标题 '), ['task new 我的标题 --worktree '], 'flags offered after free text');
  assert.deepEqual(await values('notify '), ['notify critical ', 'notify important ', 'notify all ']);
  assert.deepEqual(await values('notify all --present '), ['notify all --present on ', 'notify all --present off ']);
  assert.deepEqual(await values('setup '), ['setup feishu ']);
  assert.deepEqual(await values('setup feishu --'), ['setup feishu --check ', 'setup feishu --add-scopes ']);
  assert.deepEqual(await values('setup feishu --check --'), ['setup feishu --check --add-scopes '], 'used flags are not offered again');
  assert.deepEqual(await values('autonomy c'), ['autonomy confirm ']);
  assert.equal(await aoCompletions('task bogus '), null);
});

test('/ao completion: dynamic values from the hub (jobs, tasks, approvals, machines); matching by id or description', async () => {
  assert.deepEqual(await values('logs ', lookup), ['logs j_01abc ', 'logs j_02def ']);
  assert.deepEqual(await values('logs j_02', lookup), ['logs j_02def ']);
  assert.deepEqual(await values('stop eval', lookup), ['stop j_02def '], 'matches the job name too');
  assert.deepEqual(await values('logs j_01abc ', lookup), ['logs j_01abc stdout ', 'logs j_01abc stderr ']);
  assert.deepEqual(await values('task use ', lookup), ['task use t_01xyz ']);
  assert.deepEqual(await values('approve ', lookup), ['approve a_01 ']);
  assert.deepEqual(await values('agent move ', lookup), ['agent move moon ']);
  assert.deepEqual(await values('task set t_01xyz --exec ', lookup), ['task set t_01xyz --exec moon ']);
  const first = (await aoCompletions('show ', lookup))![0]!;
  assert.equal(first.label, 'j_01abc');
  assert.match(first.description ?? '', /train · running · moon/);
  // 没有 hub（或查询失败）：只补静态部分，不报错
  assert.equal(await aoCompletions('show '), null);
  assert.equal(await aoCompletions('show ', async () => { throw new Error('offline'); }), null);
});

test('/ao completion tree covers every subcommand the /ao handler accepts', () => {
  const src = readFileSync(join(root, 'src/adapter/pi/extension.ts'), 'utf8');
  const start = src.indexOf("pi.registerCommand('ao'");
  const body = src.slice(start, src.indexOf('pi.registerShortcut', start));
  const handled = new Set([...body.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]!));
  for (const m of body.matchAll(/sub === '([a-z-]+)'/g)) handled.add(m[1]!);
  const missing = [...handled].filter((s) => !AO_SUBCOMMANDS.includes(s));
  assert.deepEqual(missing, [], `add these to TREE in src/adapter/pi/completions.ts`);
  const extra = AO_SUBCOMMANDS.filter((s) => !handled.has(s));
  assert.deepEqual(extra, [], 'completion offers subcommands the handler does not know');
});
