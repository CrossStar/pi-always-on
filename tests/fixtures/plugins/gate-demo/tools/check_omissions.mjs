// 估算漏项检查：artifact.table 的“项目”列（或任一列）里必须出现 送出、储能、征地
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const { artifact } = JSON.parse(raw);
  const rows = artifact?.table?.rows ?? [];
  const text = rows.map((r) => Object.values(r).join(' ')).join('\n');
  const items = ['送出', '储能', '征地'].map((k) => {
    const hit = text.includes(k);
    return { id: k, title: `含${k}费用`, passed: hit, ...(hit ? { evidence: k } : { detail: `估算表里没有“${k}”一项` }) };
  });
  process.stdout.write(JSON.stringify({ passed: items.every((i) => i.passed), items }));
});
