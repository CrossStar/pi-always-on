// 利润模型（平台敏感性 / 情景测试用）：profit = volume × (price × (1 − discount) − cost)，margin = 单位利润 / 价格；
// 每次运行在工作区的 .calls 里记一行（测试据此核对缓存：相同输入只算一次）。
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const input = JSON.parse(raw || '{}');
  appendFileSync(join(process.env.AO_WORKSPACE, '.calls'), `${JSON.stringify(input)}\n`);
  const p = input.params ?? {};
  const price = Number(p.price);
  const cost = Number(p.cost);
  const volume = Number(p.volume);
  const discount = input.scenario?.market === 'weak' ? 0.1 : 0;
  if (![price, cost, volume].every(Number.isFinite)) {
    console.log(JSON.stringify({ error: 'params.price / cost / volume are required' }));
    process.exit(1);
  }
  const unit = price * (1 - discount) - cost;
  console.log(JSON.stringify({ indicators: { profit: volume * unit, margin: unit / price }, scenario: input.scenario ?? null }));
});
