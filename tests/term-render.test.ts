import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainFallback, renderTerminalText } from '../src/adapter/pi/term-render.ts';
import { colorEnvDefaults } from '../src/runtime/ao-exec.ts';

const sample =
  'start\n' +
  [0, 25, 50, 75, 100].map((p) => `\rtrain: ${p}%|${'█'.repeat(p / 5)}${' '.repeat(20 - p / 5)}| ${p}/100`).join('') +
  '\n\u001b[31mERROR\u001b[0m bad \u001b[1;32mok\u001b[0m\n中文行\nline A\nline B\n\u001b[1A\u001b[2Kline B replaced\n';

test('terminal rendering collapses progress bars, applies cursor moves, keeps or strips colours', async () => {
  const plain = await renderTerminalText(sample, { cols: 80, colors: false });
  assert.deepEqual(plain, ['start', 'train: 100%|████████████████████| 100/100', 'ERROR bad ok', '中文行', 'line A', 'line B replaced']);
  const colored = await renderTerminalText(sample, { cols: 80, colors: true });
  assert.match(colored[2]!, /\u001b\[[0-9;]*31m.*ERROR/);
  assert.match(colored[2]!, /\u001b\[[0-9;]*1;32m.*ok/);
  // 长行在终端里软换行，渲染后接回一行
  const long = await renderTerminalText(`${'x'.repeat(150)}\n`, { cols: 60, colors: false });
  assert.deepEqual(long, ['x'.repeat(150)]);
  assert.equal((await renderTerminalText('a\nb\nc\n', { cols: 40, colors: false, maxLines: 2 })).join(','), 'b,c');
});

test('fallback without xterm collapses carriage returns and strips escapes', () => {
  assert.deepEqual(plainFallback('a\rb\rc\n\u001b[31mred\u001b[0m\n\n'), ['c', 'red']);
});

test('jobs get colour-forcing env unless NO_COLOR is set; job env wins', () => {
  assert.equal(colorEnvDefaults({})['FORCE_COLOR'], '1');
  assert.equal(colorEnvDefaults({ TERM: 'dumb' })['TERM'], 'xterm-256color');
  assert.equal(colorEnvDefaults({ TERM: 'screen' })['TERM'], undefined);
  assert.deepEqual(colorEnvDefaults({ NO_COLOR: '1' }), {});
});
