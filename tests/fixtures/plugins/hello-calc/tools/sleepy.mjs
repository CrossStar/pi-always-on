// 超时测试：起一个孙进程（把 pid 写进 pidFile），然后一直不退出
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const { pidFile } = JSON.parse(raw || '{}');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (pidFile) writeFileSync(pidFile, String(child.pid));
  setInterval(() => {}, 1000);
});
