#!/usr/bin/env node
// 生成可随安装包分发的运行时目录：<out>/dist + <out>/node_modules（只含运行需要的依赖）+ package.json。
// 在目标平台上用目标 node 运行（Windows 安装包：用 Windows 的 node.exe，这样 node_modules 里是 win32 的二进制）：
//   node scripts/runtime-pack.mjs --out <目录> [--no-feishu] [--skip-build]
// 步骤：npm run build（--skip-build 时用现有 dist/）→ 复制 dist/、package.json、package-lock.json →
// npm ci --omit=dev --ignore-scripts（锁文件里的版本；不跑 prepare）→ 删掉运行时用不到的部分 → 写 RUNTIME.json，打印大小。
// 删掉的：esbuild（只给 `pi install` 时的 prepare 构建用）、@xterm/headless（只有 pi 终端扩展用）、类型声明与 source map、
// --no-feishu 时还删 @larksuiteoapi（飞书渠道按需加载，没有时只是飞书不可用）。
// 启动：node <out>\dist\runtime\cli.mjs daemon --home <home>（gateway.json 写在 <home>）。

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const t0 = Date.now();
const ts = () => new Date().toTimeString().slice(0, 8);
const log = (stage, msg) => console.log(`${ts()} [${stage}] ${msg}`);
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const dur = (ms) => `${(ms / 1000).toFixed(1)}s`;

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : argv[i + 1];
};
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = flag('out');
const noFeishu = argv.includes('--no-feishu');
const skipBuild = argv.includes('--skip-build');
if (out === undefined) {
  console.error('usage: node scripts/runtime-pack.mjs --out <dir> [--no-feishu] [--skip-build]');
  process.exit(2);
}
const dest = resolve(out);

function size(p) {
  let st;
  try {
    st = statSync(p, { throwIfNoEntry: false });
  } catch {
    return 0;
  }
  if (st === undefined) return 0;
  if (!st.isDirectory()) return st.size;
  let n = 0;
  for (const e of readdirSync(p)) n += size(join(p, e));
  return n;
}
function count(p) {
  const st = statSync(p, { throwIfNoEntry: false });
  if (st === undefined) return 0;
  if (!st.isDirectory()) return 1;
  let n = 0;
  for (const e of readdirSync(p)) n += count(join(p, e));
  return n;
}
/** npm：与当前 node 同一个发行包里的 npm-cli.js（避免 Windows 上 spawn npm.cmd 的限制），找不到时用 PATH 上的 npm。 */
function npm(args, cwd) {
  const cli = [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((p) => existsSync(p));
  const r = cli !== undefined ? spawnSync(process.execPath, [cli, ...args], { cwd, stdio: 'inherit', windowsHide: true }) : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32', windowsHide: true });
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} exited ${r.status ?? r.signal ?? r.error?.message}`);
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
console.log(`=== runtime-pack start ${new Date().toISOString()} | ${pkg.name} ${pkg.version} | node ${process.version} ${process.platform}-${process.arch} ===`);
log('pack', `out=${dest} feishu=${noFeishu ? 'no' : 'yes'} build=${skipBuild ? 'skip' : 'yes'}`);
try {
  let t = Date.now();
  if (!skipBuild) {
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) throw new Error(`build exited ${r.status}`);
    log('build', `ok (${dur(Date.now() - t)})`);
  }
  if (!existsSync(join(root, 'dist', 'runtime', 'cli.mjs'))) throw new Error('dist/runtime/cli.mjs missing; run npm run build');

  t = Date.now();
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(join(root, 'dist'), join(dest, 'dist'), { recursive: true, filter: (src) => !src.endsWith('.build-lock') });
  for (const f of ['package.json', 'package-lock.json']) cpSync(join(root, f), join(dest, f));
  log('copy', `dist ${mb(size(join(dest, 'dist')))} (${dur(Date.now() - t)})`);

  t = Date.now();
  log('npm', 'npm ci --omit=dev --ignore-scripts');
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], dest);
  const nm = join(dest, 'node_modules');
  const before = size(nm);
  log('npm', `node_modules ${mb(before)} (${dur(Date.now() - t)})`);

  t = Date.now();
  const drop = ['esbuild', '@esbuild', '@xterm', '@types', ...(noFeishu ? ['@larksuiteoapi'] : [])];
  for (const d of drop) {
    const p = join(nm, d);
    if (!existsSync(p)) continue;
    const s = size(p);
    rmSync(p, { recursive: true, force: true });
    log('prune', `${d} −${mb(s)}`);
  }
  // 类型声明、source map、README/CHANGELOG：运行时不读
  let filesGone = 0;
  let bytesGone = 0;
  const strip = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) strip(p);
      else if (/\.(d\.ts|d\.mts|d\.cts|map)$/.test(e.name) || /^(README|CHANGELOG|HISTORY)(\.md|\.markdown|\.txt)?$/i.test(e.name)) {
        bytesGone += statSync(p).size;
        rmSync(p, { force: true });
        filesGone++;
      }
    }
  };
  strip(nm);
  log('prune', `types / maps / readmes: ${filesGone.toLocaleString()} files −${mb(bytesGone)} (${dur(Date.now() - t)})`);

  // 必需的运行时依赖都在（typebox 已经由 build.mjs 经别名 ao-typebox 打进 dist，运行时不再需要单独的包）
  const need = ['@earendil-works/pi-durable', '@earendil-works/pi-ai', '@earendil-works/pi-schema', '@earendil-works/chord'];
  const missing = need.filter((n) => !existsSync(join(nm, ...n.split('/'), 'package.json')));
  if (missing.length > 0) throw new Error(`missing runtime packages: ${missing.join(', ')}`);
  const total = size(dest);
  const info = {
    name: pkg.name,
    version: pkg.version,
    bundle: readFileSync(join(dest, 'dist', 'BUNDLE_SHA256'), 'utf8').trim(),
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    feishu: !noFeishu,
    bytes: total,
    files: count(dest),
    createdAt: new Date().toISOString(),
    launch: 'node <runtime>/dist/runtime/cli.mjs daemon --home <home>',
  };
  writeFileSync(join(dest, 'RUNTIME.json'), `${JSON.stringify(info, null, 2)}\n`);
  log('summary', `dist ${mb(size(join(dest, 'dist')))} + node_modules ${mb(size(nm))} (was ${mb(before)}) = ${mb(total)}, ${info.files.toLocaleString()} files`);
  console.log(`=== runtime-pack SUCCEEDED | ${dest} | ${mb(total)} | total ${dur(Date.now() - t0)} ===`);
} catch (error) {
  log('pack', `FAILED: ${error instanceof Error ? error.message : String(error)}`);
  console.log(`=== runtime-pack FAILED | total ${dur(Date.now() - t0)} ===`);
  process.exit(1);
}
