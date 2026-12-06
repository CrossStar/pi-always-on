import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendLedger, readProjectFile, resolveInProject } from '../src/packs/research/exec/files.ts';
import { linkForTest } from './fixtures/tools.ts';

test('reads inside the project only', () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-files-'));
  writeFileSync(join(root, 'a.txt'), 'hello');
  assert.equal(readProjectFile(root, 'a.txt').text, 'hello');
  assert.throws(() => resolveInProject(root, '../etc/passwd'), /outside/);
  assert.throws(() => readProjectFile(root, '/etc/hostname'), /outside/);
  const outside = mkdtempSync(join(tmpdir(), 'ao-out-'));
  writeFileSync(join(outside, 'secret'), 'x');
  // Windows 上没有建符号链接的权限时跳过这一条
  if (linkForTest(join(outside, 'secret'), join(root, 'link'))) assert.throws(() => readProjectFile(root, 'link'), /outside/);
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(1000));
  const r = readProjectFile(root, 'big.txt', 10);
  assert.equal(r.text.length, 10);
  assert.equal(r.truncated, true);
});

test('ledger is append-only to whitelisted files with a model marker', () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-ledger-'));
  writeFileSync(join(root, 'EXPERIMENTS.md'), '# 实验记录\n');
  appendLedger(root, 'seed 2 KL 突增，证据 records.jsonl:1800', 'anthropic/x', undefined, new Date('2026-12-06T02:14:00Z'));
  const text = readFileSync(join(root, 'EXPERIMENTS.md'), 'utf8');
  assert.ok(text.startsWith('# 实验记录\n'));
  assert.match(text, /<!-- ao-agent 2026-12-06T02:14:00.000Z model=anthropic\/x -->/);
  assert.match(text, /seed 2 KL 突增/);
  assert.throws(() => appendLedger(root, 'x', 'm', 'src/core/train.py'), /not allowed/);
  mkdirSync(join(root, 'reports'));
  appendLedger(root, 'report', 'm', 'reports/repro.md');
});
