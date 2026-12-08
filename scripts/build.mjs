#!/usr/bin/env node
// 打包运行时：dist/runtime/{cli,ao-exec,ao-batch}.mjs，导出网关协议 schema 到 dist/protocol/，并复制日志库到 dist/lib/、内置插件到 dist/plugins/。
// 用法：node scripts/build.mjs [--quiet]
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync, renameSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const quiet = process.argv.includes('--quiet');
const t0 = Date.now();
const log = (msg) => {
  if (!quiet) console.log(`${new Date().toTimeString().slice(0, 8)} [build] ${msg}`);
};

// Windows：目标文件正被其他进程打开（并发构建、正在加载它的 node、杀毒软件）时 rename 会短暂报 EPERM/EBUSY/EACCES
const renameRetry = (from, to) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
    }
  }
};

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
log(`=== build start | pi-always-on ${pkg.version} | node ${process.version} ===`);
// 先输出到临时目录，再逐个文件原子 rename 到位：正在运行的 daemon / ao-exec 不会读到缺失或半写的文件
const dist = join(root, 'dist');

// 并发构建互斥（node --test 并行跑多个测试文件，它们各自调用本脚本）：dist/.build-lock 目录即锁（mkdir 原子）。
// 持有者进程已不存在或锁超过 LOCK_STALE_MS 视为残留，清掉重试；等待超过 LOCK_WAIT_MS 报错退出。
// 等到锁时若别的进程在本次开始之后已完成构建，直接复用其结果。
const LOCK_WAIT_MS = 180_000;
const LOCK_STALE_MS = 10 * 60_000;
const lockDir = join(dist, '.build-lock');
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};
let lockHeld = false;
process.on('exit', () => {
  if (lockHeld) rmSync(lockDir, { recursive: true, force: true });
});
let waited = false;
mkdirSync(dist, { recursive: true });
for (const waitStart = Date.now(); ; ) {
  try {
    mkdirSync(lockDir);
    writeFileSync(join(lockDir, 'owner'), `${process.pid}\n`);
    lockHeld = true;
    break;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  let owner = NaN;
  let age = 0;
  try {
    age = Date.now() - statSync(lockDir).mtimeMs;
    owner = Number.parseInt(readFileSync(join(lockDir, 'owner'), 'utf8'), 10);
  } catch {
    // 锁刚被释放，或持有者还没写 owner
  }
  const ownerGone = Number.isInteger(owner) && !alive(owner);
  if (ownerGone || age > LOCK_STALE_MS) {
    log(`removing stale build lock (owner ${Number.isInteger(owner) ? owner : '?'}${ownerGone ? ' exited' : `, ${Math.round(age / 1000)}s old`})`);
    rmSync(lockDir, { recursive: true, force: true });
    continue;
  }
  if (!waited) log(`waiting for a concurrent build (pid ${Number.isInteger(owner) ? owner : '?'})`);
  waited = true;
  if (Date.now() - waitStart > LOCK_WAIT_MS) {
    console.error(`${new Date().toTimeString().slice(0, 8)} [build] FAILED: build lock ${lockDir} still held after ${LOCK_WAIT_MS / 1000}s`);
    console.log('=== build FAILED ===');
    process.exit(1);
  }
  sleepSync(100);
}
if (waited) {
  let builtAt = 0;
  try {
    builtAt = statSync(join(dist, 'BUNDLE_SHA256')).mtimeMs;
  } catch {
    // 没有完成的构建
  }
  if (builtAt >= t0) {
    log(`a concurrent build finished while waiting; reusing it (bundle sha256 ${readFileSync(join(dist, 'BUNDLE_SHA256'), 'utf8').trim().slice(0, 16)}…)`);
    log(`=== build SUCCEEDED | total ${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
    process.exit(0);
  }
}
const staging = join(dist, `.staging-${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(join(staging, 'runtime'), { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  logLevel: 'warning',
  banner: { js: "import { createRequire as __aoCreateRequire } from 'node:module'; const require = __aoCreateRequire(import.meta.url);" },
  define: { 'process.env.PI_AO_VERSION': JSON.stringify(pkg.version) },
  // typebox 由 pi 宿主提供（peerDependency "*"），pi 安装插件时不会装它；daemon 的 bundle 要自带一份：
  // 用 npm 别名 ao-typebox（同一个包）构建，子路径（typebox/schema）同样映射
  alias: { typebox: 'ao-typebox' },
};

try {
  // 代码分割：agent 宿主（pi-durable）与飞书 SDK 只在需要时加载；它们作为外部依赖从包的 node_modules 解析，
  // 因此部署到执行节点的 bundle 不依赖它们（design.md §12.1、§16.2）。
  await build({
    ...common,
    entryPoints: { cli: join(root, 'src/runtime/cli.ts'), 'ao-exec': join(root, 'src/runtime/ao-exec.ts'), 'ao-batch': join(root, 'src/runtime/ao-batch.ts') },
    outdir: join(staging, 'runtime'),
    splitting: true,
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    external: ['@earendil-works/*', '@larksuiteoapi/*'],
    banner: { js: `#!/usr/bin/env node\n${common.banner.js}` },
  });
  log('cli.mjs, ao-exec.mjs, ao-batch.mjs (+ chunks)');
  // 网关协议 schema（gateway.md §5.2）：把 src/sdk/protocol.ts（vendor/always-on/protocol 的再导出）打成临时模块，导出为一份 JSON 文档供客户端生成类型
  const gen = join(staging, '.protocol-gen.mjs');
  await build({ ...common, entryPoints: [join(root, 'src/sdk/protocol.ts')], outfile: gen });
  const protocol = await import(pathToFileURL(gen).href);
  rmSync(gen, { force: true });
  const doc = protocol.protocolDocument();
  mkdirSync(join(staging, 'protocol'), { recursive: true });
  writeFileSync(join(staging, 'protocol', 'gateway.v1.schema.json'), `${JSON.stringify(doc, null, 2)}\n`);
  log(`protocol/gateway.v1.schema.json (${Object.keys(doc.methods).length} methods, ${Object.keys(doc.notifications).length} notifications, schemaHash ${doc.schemaHash})`);
  cpSync(join(root, 'lib'), join(staging, 'lib'), { recursive: true });
  // 内置插件（D44）：仓库的 plugins/<id>/ 原样复制到 dist/plugins/（跳过缓存与依赖目录）
  if (existsSync(join(root, 'plugins'))) {
    const skip = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.DS_Store']);
    cpSync(join(root, 'plugins'), join(staging, 'plugins'), { recursive: true, filter: (p) => !skip.has(p.split(/[\\/]/).pop()) && !p.endsWith('.pyc') });
    log(`plugins/ (${readdirSync(join(root, 'plugins')).filter((n) => !n.startsWith('.')).join(', ') || 'empty'})`);
  }
  // 逐个文件 rename 到 dist/（同一文件系统内原子）
  const produced = new Set();
  const place = (from, to) => {
    for (const name of readdirSync(from)) {
      const src = join(from, name);
      const dst = join(to, name);
      if (statSync(src).isDirectory()) {
        mkdirSync(dst, { recursive: true });
        place(src, dst);
      } else {
        renameRetry(src, dst);
        produced.add(dst);
      }
    }
  };
  mkdirSync(dist, { recursive: true });
  // 内置插件整体替换（仓库里删掉的插件文件不留在 dist/plugins）
  if (existsSync(join(staging, 'plugins')) || existsSync(join(dist, 'plugins'))) rmSync(join(dist, 'plugins'), { recursive: true, force: true });
  place(staging, dist);
  rmSync(staging, { recursive: true, force: true });
  // 清理本次未产出、且超过一天的旧分块（运行中的进程可能还会懒加载较新的旧分块）
  const chunks = join(dist, 'runtime', 'chunks');
  if (existsSync(chunks)) {
    for (const name of readdirSync(chunks)) {
      const p = join(chunks, name);
      if (!produced.has(p) && Date.now() - statSync(p).mtimeMs > 86_400_000) rmSync(p, { force: true });
    }
  }
  log('placed into dist/ (atomic per file)');
} catch (error) {
  console.error(`${new Date().toTimeString().slice(0, 8)} [build] FAILED: ${error.message}`);
  console.log('=== build FAILED ===');
  process.exit(1);
}

// bundle 指纹：远端部署按 sha256 区分版本
const hash = createHash('sha256');
const walk = (dir) => {
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith('.staging-') || name === '.build-lock') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (!name.startsWith('BUNDLE_SHA256')) {
      hash.update(relative(join(root, 'dist'), p).split(sep).join('/')); // 与平台无关的指纹
      hash.update(readFileSync(p));
    }
  }
};
walk(join(root, 'dist'));
const sha = hash.digest('hex');
writeFileSync(join(dist, `BUNDLE_SHA256.tmp-${process.pid}`), `${sha}\n`);
renameRetry(join(dist, `BUNDLE_SHA256.tmp-${process.pid}`), join(dist, 'BUNDLE_SHA256'));
log(`bundle sha256 ${sha.slice(0, 16)}…`);
log(`=== build SUCCEEDED | total ${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
