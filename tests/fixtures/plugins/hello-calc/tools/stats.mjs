// 数列统计：整段 stdout 是 JSON
let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const { values } = JSON.parse(raw);
  const sum = values.reduce((a, b) => a + b, 0);
  process.stderr.write(`stats: ${values.length} values\n`);
  process.stdout.write(JSON.stringify({ count: values.length, sum, mean: values.length === 0 ? null : sum / values.length, settings: JSON.parse(process.env.AO_SETTINGS ?? '{}'), pluginDir: process.env.AO_PLUGIN_DIR, secret: process.env.AO_TEST_SECRET ?? null }));
});
