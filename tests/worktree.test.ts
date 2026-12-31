// /ao task new --worktree 的 worktree（src/adapter/pi/worktree.ts）：空仓库拒绝、重复执行复用、目录被别的东西占了拒绝、分支已存在时用它建。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureWorktree, repoTop } from '../src/adapter/pi/worktree.ts';

const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function repo(commit: boolean): { root: string; top: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ao-wt-')));
  const top = join(root, 'proj');
  mkdirSync(top);
  git(top, 'init', '-q', '-b', 'main');
  writeFileSync(join(top, 'a.txt'), 'x\n');
  if (commit) {
    git(top, 'add', '.');
    git(top, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  }
  return { root, top };
}

test('worktree: a repo with no commits is refused before anything is created', () => {
  const { root, top } = repo(false);
  assert.throws(() => ensureWorktree(top, 'task/x', join(root, 'proj-x')), /还没有任何提交/);
  assert.equal(git(top, 'worktree', 'list').split('\n').length, 1, 'no worktree added');
});

test('worktree: created once, then reused when the same task is created again', () => {
  const { root, top } = repo(true);
  assert.equal(repoTop(top), top);
  const folder = join(root, 'proj-x');
  const a = ensureWorktree(top, 'task/x', folder);
  assert.deepEqual({ reused: a.reused, branch: a.branch }, { reused: false, branch: 'task/x' });
  assert.equal(git(folder, 'rev-parse', '--abbrev-ref', 'HEAD'), 'task/x');
  const b = ensureWorktree(top, 'task/x', folder);
  assert.equal(b.reused, true);
});

test('worktree: a folder that is not this branch\'s worktree is refused; an existing branch without a folder is reused', () => {
  const { root, top } = repo(true);
  const taken = join(root, 'proj-y');
  mkdirSync(taken);
  assert.throws(() => ensureWorktree(top, 'task/y', taken), /已经存在，但不是这个仓库在分支 task\/y 上的 worktree/);
  ensureWorktree(top, 'task/z', join(root, 'proj-z'));
  assert.throws(() => ensureWorktree(top, 'task/other', join(root, 'proj-z')), /不是这个仓库在分支 task\/other 上/);
  // 分支在、目录被删了：用已有分支重建
  git(top, 'worktree', 'remove', join(root, 'proj-z'));
  const again = ensureWorktree(top, 'task/z', join(root, 'proj-z'));
  assert.equal(again.reused, false);
  assert.equal(git(join(root, 'proj-z'), 'rev-parse', '--abbrev-ref', 'HEAD'), 'task/z');
  assert.throws(() => repoTop(root), /不是 git 仓库/);
});
