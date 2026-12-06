// 写备注：写进 <工作区>/输出/备注.txt
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const { text } = JSON.parse(raw);
  const dir = join(process.env.AO_WORKSPACE, '输出');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '备注.txt'), text);
  console.log(JSON.stringify({ path: '输出/备注.txt', chars: text.length }));
});
