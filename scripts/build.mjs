#!/usr/bin/env node
// 打包运行时：dist/runtime/{cli,ao-exec}.mjs，并复制日志库到 dist/lib/。
// 用法：node scripts/build.mjs [--quiet]
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const quiet = process.argv.includes('--quiet');
const t0 = Date.now();
const log = (msg) => {
  if (!quiet) console.log(`${new Date().toTimeString().slice(0, 8)} [build] ${msg}`);
};

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
log(`=== build start | pi-always-on ${pkg.version} | node ${process.version} ===`);
rmSync(join(root, 'dist'), { recursive: true, force: true });
mkdirSync(join(root, 'dist', 'runtime'), { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  logLevel: 'warning',
  banner: { js: "import { createRequire as __aoCreateRequire } from 'node:module'; const require = __aoCreateRequire(import.meta.url);" },
  define: { 'process.env.PI_AO_VERSION': JSON.stringify(pkg.version) },
};

try {
  await build({ ...common, entryPoints: [join(root, 'src/runtime/ao-exec.ts')], outfile: join(root, 'dist/runtime/ao-exec.mjs') });
  log('ao-exec.mjs');
  await build({
    ...common,
    entryPoints: [join(root, 'src/runtime/cli.ts')],
    outfile: join(root, 'dist/runtime/cli.mjs'),
    banner: { js: `#!/usr/bin/env node\n${common.banner.js}` },
  });
  log('cli.mjs');
  cpSync(join(root, 'lib'), join(root, 'dist', 'lib'), { recursive: true });
  log('lib/ copied');
} catch (error) {
  console.error(`${new Date().toTimeString().slice(0, 8)} [build] FAILED: ${error.message}`);
  console.log('=== build FAILED ===');
  process.exit(1);
}

// bundle 指纹：远端部署按 sha256 区分版本
const hash = createHash('sha256');
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name !== 'BUNDLE_SHA256') {
      hash.update(relative(join(root, 'dist'), p));
      hash.update(readFileSync(p));
    }
  }
};
walk(join(root, 'dist'));
const sha = hash.digest('hex');
writeFileSync(join(root, 'dist', 'BUNDLE_SHA256'), `${sha}\n`);
log(`bundle sha256 ${sha.slice(0, 16)}…`);
log(`=== build SUCCEEDED | total ${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
