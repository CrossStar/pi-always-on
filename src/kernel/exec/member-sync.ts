// 成员分支的 git 操作（在沙箱外、hub 所在的电脑上运行；docs/feishu.md §6.6）：
//   · syncMemberWorktree：每次开发请求前，把主人的主线分支（建工作树时主人检出的分支）合并进 member/<slug>：
//     已包含 → 不动；能快进 → 快进；能干净合并 → 合并提交；有冲突 → git merge --abort，成员的工作树保持原样，报告冲突的文件。
//   · commitMemberChanges：提交前按路径范围筛一遍：范围外的改动不提交，并还原（已跟踪的文件恢复成 HEAD，新文件删除），列出被还原的文件。
// 一律用公共目录里的私有 git 目录（GIT_DIR，成员改不到），关掉钩子与 fsmonitor；从不碰主人的工作目录。

import { isAbsolute } from 'node:path';
import { commitMemberWorktree, git, SandboxError, SANDBOX_HOME_DIR, worktreeGitDir } from './sandbox.ts';

const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'merge.verifySignatures=false', '-c', 'rerere.enabled=false'];

export type SyncStatus = 'up-to-date' | 'fast-forward' | 'merged' | 'conflict' | 'dirty' | 'no-base';

export interface SyncResult {
  status: SyncStatus;
  base?: string;
  /** 合并后（或原来）的 HEAD 短哈希。 */
  sha?: string;
  /** 合并前落后主线几个提交。 */
  behind?: number;
  /** 冲突的文件（status = conflict）。 */
  conflicts?: string[];
  message?: string;
}

interface Tree {
  wt: string;
  folder: string;
  branch: string;
  env: Record<string, string>;
}

async function openTree(p: { gitDir?: unknown; folder?: unknown; branch?: unknown; author?: unknown }): Promise<Tree> {
  if (typeof p.gitDir !== 'string' || !isAbsolute(p.gitDir) || typeof p.folder !== 'string' || !isAbsolute(p.folder) || typeof p.branch !== 'string' || !p.branch.startsWith('member/')) {
    throw new SandboxError('gitDir, folder and branch (member/…) are required');
  }
  const wt = worktreeGitDir(p.gitDir, p.folder);
  if (wt === undefined) throw new SandboxError(`${p.folder} 不是这个仓库的工作树`);
  const author = typeof p.author === 'string' && p.author.trim() !== '' ? p.author.trim().slice(0, 80) : 'member';
  const env = {
    GIT_DIR: wt,
    GIT_WORK_TREE: p.folder,
    GIT_AUTHOR_NAME: author,
    GIT_AUTHOR_EMAIL: 'member@pi-always-on.invalid',
    GIT_COMMITTER_NAME: author,
    GIT_COMMITTER_EMAIL: 'member@pi-always-on.invalid',
    GIT_MERGE_AUTOEDIT: 'no',
  };
  const head = await git([...SAFE, 'symbolic-ref', '-q', 'HEAD'], { cwd: p.folder, env });
  if (head.out !== `refs/heads/${p.branch}`) throw new SandboxError(`工作树不在分支 ${p.branch} 上（${head.out || '分离的 HEAD'}）`);
  return { wt, folder: p.folder, branch: p.branch, env };
}

const run = (t: Tree, args: string[]): Promise<{ status: number; out: string; err: string }> => git([...SAFE, ...args], { cwd: t.folder, env: t.env });

/** 工作树里有没有没提交的改动（.sandbox-home 不算）。 */
async function dirtyFiles(t: Tree): Promise<string[]> {
  const s = await run(t, ['status', '--porcelain', '--untracked-files=all', '-z']);
  return s.out
    .split('\0')
    .filter((x) => x.length > 3)
    .map((x) => x.slice(3))
    .filter((f) => f !== SANDBOX_HOME_DIR && !f.startsWith(`${SANDBOX_HOME_DIR}/`));
}

/** 把主线 base 合并进成员分支（见文件头）。 */
export async function syncMemberWorktree(p: { gitDir?: unknown; folder?: unknown; branch?: unknown; base?: unknown; author?: unknown }): Promise<SyncResult> {
  if (typeof p.base !== 'string' || p.base.trim() === '') return { status: 'no-base', message: '没有记录主线分支' };
  const base = p.base.trim();
  const t = await openTree(p);
  if (base.startsWith('-') || (await run(t, ['check-ref-format', '--branch', base])).status !== 0) throw new SandboxError(`主线分支名不对：${base}`);
  const ref = `refs/heads/${base}`;
  const baseSha = await run(t, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (baseSha.status !== 0) return { status: 'no-base', base, message: `主线分支 ${base} 不存在了` };
  const headSha = async (): Promise<string> => (await run(t, ['rev-parse', '--short', 'HEAD'])).out;
  if ((await run(t, ['merge-base', '--is-ancestor', ref, 'HEAD'])).status === 0) return { status: 'up-to-date', base, sha: await headSha(), behind: 0 };
  const behind = Number((await run(t, ['rev-list', '--count', `HEAD..${ref}`])).out) || 0;
  const dirty = await dirtyFiles(t);
  if (dirty.length > 0) return { status: 'dirty', base, behind, sha: await headSha(), message: `工作树里有没提交的改动（${dirty.slice(0, 5).join('、')}${dirty.length > 5 ? ' …' : ''}），这次没有合并主线` };
  const before = (await run(t, ['rev-parse', 'HEAD'])).out;
  if ((await run(t, ['merge-base', '--is-ancestor', 'HEAD', ref])).status === 0) {
    const ff = await run(t, ['merge', '--ff-only', '-q', ref]);
    if (ff.status === 0) return { status: 'fast-forward', base, behind, sha: await headSha() };
    // 快进失败（例如未跟踪的文件挡路）：还原后按冲突处理
    await run(t, ['reset', '-q', '--hard', before]);
    return { status: 'conflict', base, behind, sha: await headSha(), conflicts: [], message: (ff.err || ff.out).slice(0, 300) };
  }
  const m = await run(t, ['merge', '--no-ff', '--no-edit', '-q', '-m', `合并主线 ${base} 到 ${t.branch}`, ref]);
  if (m.status === 0) return { status: 'merged', base, behind, sha: await headSha() };
  const conflicts = (await run(t, ['diff', '--name-only', '--diff-filter=U', '-z'])).out
    .split('\0')
    .filter((x) => x.length > 0);
  const abort = await run(t, ['merge', '--abort']);
  // merge 没开始（例如未跟踪的文件会被覆盖）时 --abort 失败：确认 HEAD 没变即可
  if (abort.status !== 0 && (await run(t, ['rev-parse', 'HEAD'])).out !== before) await run(t, ['reset', '-q', '--hard', before]);
  return { status: 'conflict', base, behind, sha: await headSha(), conflicts: conflicts.slice(0, 50), message: (m.err || m.out).split('\n').slice(0, 5).join('\n').slice(0, 500) };
}

/** 范围检查（与 hub/member-scopes.ts 的 inScopes 相同的规则；exec 侧不依赖 hub 模块）。 */
function inScopes(rel: string, scopes: readonly string[]): boolean {
  return scopes.some((s) => {
    const dir = s.endsWith('/') ? s : `${s}/`;
    return rel === s || rel === s.replace(/\/$/, '') || rel.startsWith(dir);
  });
}

/** 范围外的改动：不提交，还原成 HEAD（新文件删除）。返回被还原的文件。 */
export async function revertOutsideScopes(t: Tree, scopes: readonly string[]): Promise<string[]> {
  const add = await run(t, ['add', '-A', '--', '.']);
  if (add.status !== 0) throw new SandboxError(`git add 失败：${add.err.slice(0, 300)}`);
  const names = (await run(t, ['diff', '--cached', '--name-only', '--no-renames', '-z'])).out.split('\0').filter((x) => x.length > 0);
  const outside = names.filter((f) => f !== SANDBOX_HOME_DIR && !f.startsWith(`${SANDBOX_HOME_DIR}/`) && !inScopes(f, scopes));
  if (outside.length === 0) return [];
  const lit = (f: string): string => `:(literal)${f}`;
  for (let i = 0; i < outside.length; i += 200) {
    const chunk = outside.slice(i, i + 200);
    await run(t, ['reset', '-q', '--', ...chunk.map(lit)]);
    const tracked: string[] = [];
    for (const f of chunk) if ((await run(t, ['cat-file', '-e', `HEAD:${f}`])).status === 0) tracked.push(f);
    const fresh = chunk.filter((f) => !tracked.includes(f));
    if (tracked.length > 0) await run(t, ['checkout', '-q', 'HEAD', '--', ...tracked.map(lit)]);
    if (fresh.length > 0) await run(t, ['clean', '-f', '-q', '--', ...fresh.map(lit)]);
  }
  return outside;
}

/** 提交成员的改动；scopes 给出时先还原范围外的改动（见文件头）。 */
export async function commitMemberChanges(p: { gitDir?: unknown; folder?: unknown; branch?: unknown; message?: unknown; author?: unknown; scopes?: unknown }): Promise<{ committed: boolean; sha?: string; files?: number; reverted?: string[] }> {
  const scopes = Array.isArray(p.scopes) ? p.scopes.filter((s): s is string => typeof s === 'string' && s.length > 0 && !s.split('/').includes('..')) : [];
  let reverted: string[] = [];
  if (scopes.length > 0) reverted = await revertOutsideScopes(await openTree(p), scopes);
  const c = await commitMemberWorktree(p);
  return reverted.length === 0 ? c : { ...c, reverted };
}
