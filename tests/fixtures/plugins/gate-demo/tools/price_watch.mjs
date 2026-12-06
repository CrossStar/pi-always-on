// 设备价格监测：读 价格库/price.json 的 { 组件: 单价 }，与 previous 比较；变化超过阈值时 changed
import { existsSync, readFileSync } from 'node:fs';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const { previous } = JSON.parse(raw);
  const threshold = Number(JSON.parse(process.env.AO_SETTINGS ?? '{}').threshold ?? 0.05);
  const file = '价格库/price.json';
  const now = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (previous === null || previous === undefined) {
    process.stdout.write(JSON.stringify({ changed: false, summary: '基线', data: now }));
    return;
  }
  const moved = Object.keys(now)
    .filter((k) => typeof previous[k] === 'number' && previous[k] !== 0 && Math.abs(now[k] - previous[k]) / previous[k] > threshold)
    .map((k) => `${k} ${previous[k]} → ${now[k]}（${(((now[k] - previous[k]) / previous[k]) * 100).toFixed(1)}%）`);
  // 没越过阈值时保留旧基线（小幅波动累积起来也能被发现）
  process.stdout.write(JSON.stringify(moved.length === 0 ? { changed: false, summary: '', data: previous } : { changed: true, summary: `设备价格变化超过 ${threshold * 100}%：${moved.join('；')}`, data: now }));
});
