import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  readJsonIfComplete,
  writeFileAtomic,
  writeFileAtomicAsync,
} from '../src/kernel/common/atomic-file.ts';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ao-atomic-'));
}

function leftovers(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
}

test('writeFileAtomic writes string and bytes, replaces existing, leaves no temp file', () => {
  const dir = tmpDir();
  const target = path.join(dir, 'a.json');
  writeFileAtomic(target, '{"a":1}');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}');
  writeFileAtomic(target, new TextEncoder().encode('{"a":2}'));
  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":2}');
  assert.deepEqual(leftovers(dir), []);
});

test('writeFileAtomic applies mode on POSIX', { skip: process.platform === 'win32' && 'POSIX permissions' }, () => {
  const dir = tmpDir();
  const target = path.join(dir, 'm');
  writeFileAtomic(target, 'x', { mode: 0o600 });
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  writeFileAtomic(target, 'y', { mode: 0o640 });
  assert.equal(fs.statSync(target).mode & 0o137, 0);
});

test('writeFileAtomic failure removes temp file and keeps old content', () => {
  const dir = tmpDir();
  const target = path.join(dir, 'dir-target');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), '1');
  assert.throws(() => writeFileAtomic(target, 'data'));
  assert.deepEqual(leftovers(dir), []);
  assert.ok(fs.statSync(target).isDirectory());
});

test('writeFileAtomic into missing directory throws', () => {
  const dir = tmpDir();
  assert.throws(() => writeFileAtomic(path.join(dir, 'missing', 'x'), 'data'), /ENOENT/);
});

test('writeFileAtomicAsync writes and cleans up on failure', async () => {
  const dir = tmpDir();
  const target = path.join(dir, 'b.json');
  await writeFileAtomicAsync(target, JSON.stringify({ b: true }));
  assert.deepEqual(readJsonIfComplete(target), { b: true });
  await writeFileAtomicAsync(target, Buffer.from('[1,2]'));
  assert.deepEqual(readJsonIfComplete(target), [1, 2]);
  const dirTarget = path.join(dir, 'sub');
  fs.mkdirSync(dirTarget);
  fs.writeFileSync(path.join(dirTarget, 'keep'), '1');
  await assert.rejects(writeFileAtomicAsync(dirTarget, 'x'));
  assert.deepEqual(leftovers(dir), []);
});

test('concurrent async writes all land as complete documents', async () => {
  const dir = tmpDir();
  const target = path.join(dir, 'c.json');
  await Promise.all(
    Array.from({ length: 20 }, (_, i) => writeFileAtomicAsync(target, JSON.stringify({ i, pad: 'x'.repeat(1000) }))),
  );
  const value = readJsonIfComplete<{ i: number }>(target);
  assert.ok(value !== undefined && value.i >= 0 && value.i < 20);
  assert.deepEqual(leftovers(dir), []);
});

test('readJsonIfComplete handles missing, empty, truncated and valid files', () => {
  const dir = tmpDir();
  const target = path.join(dir, 'r.json');
  assert.equal(readJsonIfComplete(target), undefined);
  assert.equal(readJsonIfComplete(path.join(dir, 'nope', 'r.json')), undefined);
  fs.writeFileSync(target, '');
  assert.equal(readJsonIfComplete(target), undefined);
  fs.writeFileSync(target, '{"exitCode": 0, "sig');
  assert.equal(readJsonIfComplete(target), undefined);
  fs.writeFileSync(target, '{"exitCode": 0}\n');
  assert.deepEqual(readJsonIfComplete<{ exitCode: number }>(target), { exitCode: 0 });
});
