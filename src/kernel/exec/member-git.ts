// 成员分支的只读查询与合并（docs/feishu.md §6.6“汇总、审阅与分工”）：在主人电脑上、沙箱外运行，由 hub 经 exec 调用。
//   · 查询（状态、差异）只读引用：比较主人项目当前分支与 member/<slug>，不碰任何工作树。
//   · 合并只在主人的项目里做：先确认工作目录干净（没有未提交的已跟踪改动、没有进行中的合并 / 变基），再 git merge --no-ff；
//     冲突时 git merge --abort，让工作目录回到合并前，把冲突文件列出来交给主人的 pi。
//   · 关掉钩子、fsmonitor、签名、rerere；diff 不用外部 diff 与 textconv。绝不运行成员工作树里的任何东西。

import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { RpcError, RpcErrorCode, type Handler } from '../rpc/peer.ts';

/** 成员分支名（与 sandbox.ts 的 slug 规则一致）。 */
export const MEMBER_BRANCH_RE = /^member\/[a-z0-9][a-z0-9-]{0,47}$/;

/** 每条 git 命令都带上的安全设置。 */
const SAFE = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
  '-c', 'merge.verifySignatures=false',
  '-c', 'rerere.enabled=false',
  '-c', 'core.pager=cat',
];

export class MemberGitError extends Error {}

interface GitResult {
  status: number;
  out: string;
  err: string;
}

/** 不继承调用方的 GIT_DIR 之类（否则会操作到别的仓库）。 */
function gitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('GIT_')) env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extra };
}

function git(project: string, args: string[], opts: { readOnly?: boolean; maxBuffer?: number; timeoutMs?: number } = {}): Promise<GitResult> {
  return new Promise((resolveP, reject) => {
    execFile(
      'git',
      ['-C', project, ...SAFE, ...args],
      { env: gitEnv(opts.readOnly === true ? { GIT_OPTIONAL_LOCKS: '0' } : {}), encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null && typeof (error as { code?: unknown }).code !== 'number') {
          reject(new MemberGitError(`git 无法运行：${error.message}`));
          return;
        }
        const code = error === null ? 0 : Number((error as { code?: unknown }).code);
        resolveP({ status: code, out: String(stdout ?? '').replace(/\s+$/, ''), err: String(stderr ?? '').trim() });
      },
    );
  });
}

/** 项目必须是 git 仓库的根目录（主人的工作目录）；分支必须是 member/<slug> 且存在。 */
async function checkInputs(p: { project?: unknown; branch?: unknown }): Promise<{ project: string; branch: string; ref: string }> {
  if (typeof p.project !== 'string' || !isAbsolute(p.project)) throw new MemberGitError('project must be an absolute path');
  if (typeof p.branch !== 'string' || !MEMBER_BRANCH_RE.test(p.branch)) throw new MemberGitError('branch must be member/<slug>');
  let project: string;
  try {
    project = realpathSync(p.project);
  } catch {
    throw new MemberGitError(`项目文件夹 ${p.project} 不存在`);
  }
  const top = await git(project, ['rev-parse', '--show-toplevel'], { readOnly: true });
  if (top.status !== 0) throw new MemberGitError(`项目文件夹 ${project} 不是 git 仓库`);
  if (realpathSync(top.out) !== project) throw new MemberGitError(`项目文件夹 ${project} 不是 git 仓库的根目录`);
  const ref = `refs/heads/${p.branch}`;
  if ((await git(project, ['rev-parse', '--verify', '--quiet', ref], { readOnly: true })).status !== 0) throw new MemberGitError(`分支 ${p.branch} 不存在`);
  return { project, branch: p.branch, ref };
}

/** 主人项目当前所在的分支（分离的 HEAD 时为 undefined）。 */
async function ownerBranch(project: string): Promise<string | undefined> {
  const r = await git(project, ['symbolic-ref', '-q', '--short', 'HEAD'], { readOnly: true });
  return r.status === 0 && r.out !== '' ? r.out : undefined;
}

export interface MemberCommit {
  sha: string;
  at: number;
  author: string;
  subject: string;
}

const LOG_FORMAT = '--format=%h%x09%ct%x09%an%x09%s';

function parseLog(out: string): MemberCommit[] {
  if (out === '') return [];
  return out.split('\n').map((line) => {
    const [sha = '', ct = '0', author = '', ...rest] = line.split('\t');
    return { sha, at: Number(ct) * 1000, author, subject: rest.join('\t') };
  });
}

export interface MemberBranchStatus {
  /** 主人项目当前的分支（分离的 HEAD 时省略，比较对象是 HEAD）。 */
  ownerBranch?: string;
  /** 成员分支有、主人没有的提交数。 */
  ahead: number;
  /** 主人有、成员分支没有的提交数。 */
  behind: number;
  /** 相对两者分叉点改动的文件数。 */
  files: number;
  /** diff --stat（相对分叉点）。 */
  stat: string;
  /** 待合并的提交（最多 50 个，新的在前）。 */
  commits: MemberCommit[];
  /** since 之后成员分支上的新提交（给了 since 时）。 */
  newCommits?: MemberCommit[];
  /** 成员分支最新提交的时间。 */
  lastCommitAt: number;
  head: string;
}

/** 成员分支相对主人当前分支的状态（只读）。 */
export async function memberBranchStatus(p: { project?: unknown; branch?: unknown; since?: unknown }): Promise<MemberBranchStatus> {
  const { project, ref } = await checkInputs(p);
  const owner = await ownerBranch(project);
  const counts = await git(project, ['rev-list', '--left-right', '--count', `HEAD...${ref}`], { readOnly: true });
  const [behind = 0, ahead = 0] = counts.status === 0 ? counts.out.split(/\s+/).map(Number) : [0, 0];
  const log = await git(project, ['log', LOG_FORMAT, '-n', '50', `HEAD..${ref}`], { readOnly: true });
  const stat = await git(project, ['diff', '--no-ext-diff', '--no-textconv', '--stat=100', '--stat-count=40', `HEAD...${ref}`], { readOnly: true });
  const names = await git(project, ['diff', '--no-ext-diff', '--name-only', `HEAD...${ref}`], { readOnly: true });
  const tip = await git(project, ['log', '-1', '--format=%h%x09%ct', ref], { readOnly: true });
  const [head = '', ct = '0'] = tip.out.split('\t');
  const out: MemberBranchStatus = {
    ahead,
    behind,
    files: names.out === '' ? 0 : names.out.split('\n').length,
    stat: stat.out,
    commits: parseLog(log.out),
    lastCommitAt: Number(ct) * 1000,
    head,
  };
  if (owner !== undefined) out.ownerBranch = owner;
  if (typeof p.since === 'number' && Number.isFinite(p.since)) {
    const recent = await git(project, ['log', LOG_FORMAT, '-n', '100', ref], { readOnly: true });
    out.newCommits = parseLog(recent.out).filter((c) => c.at > (p.since as number));
  }
  return out;
}

export interface MemberBranchDiff extends MemberBranchStatus {
  /** 完整 diff（相对分叉点），超过 maxBytes 时截断。 */
  diff: string;
  truncated: boolean;
}

/** 审阅用：状态加完整 diff（只读）。 */
export async function memberBranchDiff(p: { project?: unknown; branch?: unknown; maxBytes?: unknown }): Promise<MemberBranchDiff> {
  const st = await memberBranchStatus({ project: p.project, branch: p.branch });
  const { project, ref } = await checkInputs(p);
  const max = typeof p.maxBytes === 'number' && p.maxBytes > 0 ? Math.min(p.maxBytes, 2_000_000) : 300_000;
  const d = await git(project, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', `HEAD...${ref}`], { readOnly: true, maxBuffer: 64 * 1024 * 1024 });
  const truncated = Buffer.byteLength(d.out) > max;
  const diff = truncated ? Buffer.from(d.out).subarray(0, max).toString('utf8').replace(/\uFFFD+$/, '') : d.out;
  return { ...st, diff, truncated };
}

export type MergeResult =
  | { ok: true; sha: string; ownerBranch: string; files: number }
  | { ok: false; reason: 'dirty' | 'busy' | 'detached' | 'nothing' | 'conflict' | 'failed'; message: string; files?: string[]; ownerBranch?: string };

/**
 * 把 member/<slug> 合并进主人项目当前的分支（--no-ff，提交说明由调用方给）。
 * 规则（安全优先）：工作目录有任何未提交的已跟踪改动（含已暂存）、或正在合并 / 变基 / 拣选时拒绝；未跟踪的文件不算，
 * 但会被合并覆盖时 git 自己会拒绝（什么都不改）。冲突时 merge --abort，工作目录回到合并前。
 */
export async function mergeMemberBranch(p: { project?: unknown; branch?: unknown; message?: unknown }): Promise<MergeResult> {
  const { project, branch, ref } = await checkInputs(p);
  const owner = await ownerBranch(project);
  if (owner === undefined) return { ok: false, reason: 'detached', message: '你的项目现在是分离的 HEAD（不在任何分支上），没有合并' };
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const path = await git(project, ['rev-parse', '--git-path', name], { readOnly: true });
    const abs = path.out.startsWith('/') ? path.out : `${project}/${path.out}`;
    if (path.status === 0 && existsSync(abs)) return { ok: false, reason: 'busy', message: '你的项目里有进行中的合并、变基或拣选，先完成或放弃它再合并', ownerBranch: owner };
  }
  const dirty = await git(project, ['status', '--porcelain=v1', '--untracked-files=no'], { readOnly: true });
  if (dirty.status !== 0) return { ok: false, reason: 'failed', message: `读不到工作目录状态：${dirty.err.slice(0, 300)}`, ownerBranch: owner };
  if (dirty.out !== '') {
    const files = dirty.out.split('\n').map((l) => l.slice(3)).slice(0, 30);
    return { ok: false, reason: 'dirty', message: '你的项目里有未提交的改动；先提交或暂存（git stash）再合并', files, ownerBranch: owner };
  }
  const ahead = await git(project, ['rev-list', '--count', `HEAD..${ref}`], { readOnly: true });
  if (ahead.status === 0 && Number(ahead.out) === 0) return { ok: false, reason: 'nothing', message: `${branch} 没有新的提交（已经合并过了）`, ownerBranch: owner };
  // 没有配置提交身份时用一个固定的（否则 git 拒绝提交）
  const ident: string[] = [];
  if ((await git(project, ['config', 'user.name'], { readOnly: true })).out === '') ident.push('-c', 'user.name=pi-always-on');
  if ((await git(project, ['config', 'user.email'], { readOnly: true })).out === '') ident.push('-c', 'user.email=hub@pi-always-on.invalid');
  const message = typeof p.message === 'string' && p.message.trim() !== '' ? p.message.slice(0, 2_000) : `合并 ${branch}`;
  const m = await git(project, [...ident, 'merge', '--no-ff', '--no-edit', '--no-verify', '-m', message, ref]);
  if (m.status === 0) {
    const sha = (await git(project, ['rev-parse', '--short', 'HEAD'], { readOnly: true })).out;
    const names = await git(project, ['diff', '--name-only', 'HEAD^1', 'HEAD'], { readOnly: true });
    return { ok: true, sha, ownerBranch: owner, files: names.out === '' ? 0 : names.out.split('\n').length };
  }
  const conflicts = await git(project, ['diff', '--name-only', '--diff-filter=U'], { readOnly: true });
  const files = conflicts.out === '' ? [] : conflicts.out.split('\n').slice(0, 50);
  const inMerge = await git(project, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { readOnly: true });
  if (inMerge.status === 0) {
    const abort = await git(project, ['merge', '--abort']);
    if (abort.status !== 0) return { ok: false, reason: 'failed', message: `合并失败，而且 git merge --abort 也失败了，请手动检查项目：${abort.err.slice(0, 300)}`, files, ownerBranch: owner };
  }
  if (files.length > 0) return { ok: false, reason: 'conflict', message: `合并有冲突（${files.length} 个文件），已放弃这次合并，工作目录没有改动`, files, ownerBranch: owner };
  return { ok: false, reason: 'failed', message: `合并失败：${(m.err || m.out).slice(0, 400)}`, ownerBranch: owner };
}

/** exec 端的方法（hub 经 callExec 调用；成员工作区只在 hub 所在的电脑上）。 */
export function memberGitHandlers(): Map<string, Handler> {
  const wrap =
    <T>(fn: (p: Record<string, unknown>) => Promise<T>): Handler =>
    async (p) => {
      try {
        return await fn((p ?? {}) as Record<string, unknown>);
      } catch (e) {
        if (e instanceof MemberGitError) throw new RpcError(RpcErrorCode.invalidParams, e.message);
        throw e;
      }
    };
  return new Map<string, Handler>([
    ['exec.member.status', wrap(memberBranchStatus)],
    ['exec.member.diff', wrap(memberBranchDiff)],
    ['exec.member.merge', wrap(mergeMemberBranch)],
  ]);
}
