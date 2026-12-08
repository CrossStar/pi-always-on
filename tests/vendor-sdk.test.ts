// vendor/always-on/ 是 always-on SDK 协议层的固定副本：每个文件必须与 VERSION.json 记录的 sha256 一致（没有在引擎里直接改过），
// 目录里没有多余的文件，引擎代码只经 src/sdk/*.ts 使用它。改协议先改 SDK 再同步（vendor/always-on/README.md）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendor = join(root, 'vendor', 'always-on');

interface VersionFile {
  source: string;
  sdkCommit: string;
  packages: Record<string, { dir: string; version: string; dependencies: Record<string, string> }>;
  files: Record<string, string>;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(relative(vendor, p).split(sep).join('/'));
  }
  return out;
}

const version = JSON.parse(readFileSync(join(vendor, 'VERSION.json'), 'utf8')) as VersionFile;

test('vendor/always-on: every file matches VERSION.json (no local edits)', () => {
  assert.match(version.sdkCommit, /^[0-9a-f]{7,40}$/, 'vendored from a dirty SDK tree: commit the SDK and re-sync');
  const listed = Object.keys(version.files);
  assert.ok(listed.length > 0);
  for (const [rel, sha] of Object.entries(version.files)) {
    const body = readFileSync(join(vendor, rel));
    assert.equal(createHash('sha256').update(body).digest('hex'), sha, `${rel} was edited in the engine: edit it in the always-on SDK, then re-sync`);
    assert.ok(body.toString('utf8').startsWith(`// vendored from always-on ${version.sdkCommit} `), `${rel}: missing vendored header`);
  }
  const extra = walk(vendor).filter((rel) => rel !== 'VERSION.json' && rel !== 'README.md' && !listed.includes(rel));
  assert.deepEqual(extra, [], 'files in vendor/always-on that the SDK sync did not write');
  for (const rel of listed) assert.ok(Object.values(version.packages).some((p) => rel.startsWith(`${p.dir}/`)), `${rel} belongs to no package`);
});

test('vendor/always-on: package dependencies are available to the engine', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  for (const p of Object.values(version.packages)) {
    for (const dep of Object.keys(p.dependencies)) {
      // typebox：pi 宿主提供（peer），构建时 esbuild 映射到 npm 别名 ao-typebox（scripts/build.mjs）
      const ok = dep === 'typebox' ? pkg.dependencies['ao-typebox'] !== undefined && pkg.devDependencies['typebox'] !== undefined : pkg.dependencies[dep] !== undefined;
      assert.ok(ok, `vendored ${p.dir} needs ${dep}`);
    }
  }
});

test('engine code reaches vendor/ only through src/sdk/', () => {
  const offenders: string[] = [];
  const scan = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === 'node_modules') continue;
      if (statSync(p).isDirectory()) scan(p);
      else if (p.endsWith('.ts') && /from '[^']*vendor\/always-on\//.test(readFileSync(p, 'utf8'))) offenders.push(relative(root, p));
    }
  };
  for (const dir of ['src', 'tests', 'examples', 'extensions']) scan(join(root, dir));
  assert.deepEqual(offenders.filter((p) => !p.startsWith(`src${sep}sdk${sep}`)), []);
});
