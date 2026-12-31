// /ao task new --worktree 与 /ao away --autonomy 用的 git worktree：建之前先检查，重复执行时复用，而不是让 git 报一句“already exists”。
//   · 仓库还没有任何提交：拒绝。git 会建一个空的孤立分支（未提交的文件不会带过去），这个 worktree 没有用。
//   · 目录已经存在：是这个仓库在同一分支上的 worktree 就复用；否则拒绝并说明。
//   · 分支已经存在（目录不在，例如之前删过目录）：用已有分支建，不再 -b 新建。

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

export interface WorktreeResult {
  folder: string;
  branch: string;
  /** 目录已经是这个分支的 worktree，这次没有新建。 */
  reused: boolean;
}

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  try {
    return { ok: true, out: execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(), err: '' };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string };
    return { ok: false, out: String(e.stdout ?? '').trim(), err: String(e.stderr ?? (error instanceof Error ? error.message : error)).trim() };
  }
}

/** 仓库根目录（不是 git 仓库时抛错）。 */
export function repoTop(cwd: string): string {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!r.ok) throw new Error(`${cwd} 不是 git 仓库，不能用 --worktree`);
  return r.out;
}

/** 在 top 仓库里确保 folder 是分支 branch 的 worktree。 */
export function ensureWorktree(top: string, branch: string, folder: string): WorktreeResult {
  if (!git(top, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok) {
    throw new Error(`${top} 这个仓库还没有任何提交：建出来的 worktree 是空的（没提交的文件不会带过去）。先提交一次再用 --worktree，或者不加 --worktree，直接在当前目录建任务。`);
  }
  if (existsSync(folder)) {
    const real = realpathSync(folder);
    const list = git(top, ['worktree', 'list', '--porcelain']);
    // porcelain：每个 worktree 一段，“worktree <路径>”起头，段里有“branch refs/heads/<分支>”
    const mine = list.out.split('\n\n').some((block) => {
      const lines = block.split('\n');
      const path = lines.find((l) => l.startsWith('worktree '))?.slice('worktree '.length);
      return path !== undefined && existsSync(path) && realpathSync(path) === real && lines.includes(`branch refs/heads/${branch}`);
    });
    if (mine) return { folder, branch, reused: true };
    throw new Error(`${folder} 已经存在，但不是这个仓库在分支 ${branch} 上的 worktree。换一个标题，或先处理掉这个目录（如果是之前留下的 worktree：git -C ${top} worktree remove ${folder}）。`);
  }
  const hasBranch = git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).ok;
  const add = git(top, ['worktree', 'add', ...(hasBranch ? [folder, branch] : ['-b', branch, folder])]);
  if (!add.ok) throw new Error(`建 worktree 失败：${add.err.slice(0, 500)}`);
  return { folder: resolve(folder), branch, reused: false };
}
