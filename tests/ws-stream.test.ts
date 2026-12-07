// WsStreamer（src/agent-host/stream.ts）：从对话视图拼出一轮的实时片段，节流后只发增量；重试时作废重来。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WsStreamer, toolTitle, type StreamView } from '../src/agent-host/stream.ts';
import type { WsStreamParams } from '../src/agent-host/api.ts';

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

function view(entries: StreamView['entries'], live: Record<string, unknown>): StreamView {
  return { entries, docs: { 'pi.live': live } };
}

test('deltas accumulate per part, a retry resets, the finished entry settles, done ends the turn', async () => {
  const sent: WsStreamParams[] = [];
  let t = 1_000;
  const s = new WsStreamer({ task: 't1', send: async (p) => void sent.push(p), now: () => t, intervalMs: 5 });
  s.feed(view([{ id: 1 }], {}));
  const run = { inputs: [7] };
  s.feed(view([{ id: 1 }], { run, generation: { attempt: 1, message: { content: [{ type: 'thinking', thinking: '想' }] } } }));
  await tick();
  t = 3_000;
  s.feed(view([{ id: 1 }], { run, generation: { attempt: 1, message: { content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '答' }] } } }));
  await tick();
  // 重试：第二次生成从头来
  s.feed(view([{ id: 1 }], { run, generation: { attempt: 2, message: { content: [{ type: 'thinking', thinking: '重想' }] } } }));
  await tick();
  t = 4_000;
  const final = { role: 'assistant', content: [{ type: 'thinking', thinking: '重想好了' }, { type: 'toolCall', name: 'bash', arguments: { command: 'ls -la' } }] };
  s.feed(view([{ id: 1 }, { id: 2, model: [final] }], { run }));
  s.feed(view([{ id: 1 }, { id: 2, model: [final] }], {}));
  await tick();
  assert.ok(sent.length >= 4);
  assert.equal(new Set(sent.map((p) => p.turn)).size, 1);
  assert.deepEqual(sent[0]!.parts, [{ i: 0, kind: 'thinking', delta: '想' }]);
  assert.deepEqual(sent[1]!.parts, [
    { i: 0, kind: 'thinking', delta: '一想' },
    { i: 1, kind: 'text', delta: '答' },
  ]);
  assert.deepEqual(sent[2]!.parts, [{ i: 0, kind: 'thinking', reset: true, delta: '重想' }]);
  const last = sent.at(-1)!;
  assert.equal(last.done, true);
  assert.deepEqual(
    sent.slice(3).flatMap((p) => p.parts),
    [
      { i: 0, kind: 'thinking', delta: '好了' },
      { i: 1, kind: 'tool', title: 'bash · ls -la' },
    ],
  );
  assert.equal(s.thinking()?.text, '重想好了');
  assert.equal(s.thinking()?.ms, 1_000, 'the retried attempt counts from its own start');
  s.close();
});

test('a hub without agent.wsStream turns streaming off after the first failure', async () => {
  let calls = 0;
  const s = new WsStreamer({
    task: 't1',
    send: async () => {
      calls++;
      throw Object.assign(new Error('unknown method'), { code: -32601 });
    },
    intervalMs: 5,
    onError: (e) => (e as { code?: number }).code === -32601,
  });
  s.feed(view([], {}));
  s.feed(view([], { run: { inputs: [1] }, generation: { attempt: 1, message: { content: [{ type: 'text', text: 'a' }] } } }));
  await tick();
  s.feed(view([], { run: { inputs: [1] }, generation: { attempt: 1, message: { content: [{ type: 'text', text: 'ab' }] } } }));
  await tick();
  assert.equal(calls, 1);
  s.close();
});

test('toolTitle picks the most telling argument and shortens it', () => {
  assert.equal(toolTitle('read', { path: 'a/b.txt' }), 'read · a/b.txt');
  assert.equal(toolTitle('ws_files', { op: 'list' }), 'ws_files');
  assert.equal(toolTitle('bash', { command: 'x'.repeat(200) }).length, 'bash · '.length + 80);
});

test('an empty block (e.g. an empty thinking summary) does not keep the finished turn sending forever', async () => {
  const sent: WsStreamParams[] = [];
  // 同步完成的 send（像进程内 agent）：旧实现在 done 之后于微任务里无限循环，事件循环卡死
  const s = new WsStreamer({ task: 't1', send: async (p) => void sent.push(p), intervalMs: 5 });
  s.feed(view([{ id: 1 }], {}));
  const run = { inputs: [3] };
  s.feed(view([{ id: 1 }], { run, generation: { attempt: 1, message: { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '好' }] } } }));
  await tick();
  const final = { role: 'assistant', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '好的' }] };
  s.feed(view([{ id: 1 }, { id: 2, model: [final] }], {}));
  await tick(50);
  const n = sent.length;
  assert.ok(n <= 4, `sent ${n} batches`);
  assert.equal(sent.at(-1)?.done, true);
  assert.deepEqual(sent.flatMap((p) => p.parts), [{ i: 1, kind: 'text', delta: '好' }, { i: 1, kind: 'text', delta: '的' }]);
  await tick(30);
  assert.equal(sent.length, n, 'nothing more after done');
  s.close();
});
