// 群成员“开发”权限的沙箱（docs/feishu.md §6.6）：命令只在 hub 所在的电脑上、经 bubblewrap（bwrap）运行。
//   · 只看得见：/usr、/etc（只读）、/bin /sbin /lib /lib64（与本机相同的符号链接或只读目录）、成员的工作树（读写，同一个绝对路径）、
//     额外的只读目录（git 仓库的公共目录、hub.sandbox.readOnlyPaths 里的工具链）；/tmp 是私有 tmpfs，HOME 是 <工作树>/.sandbox-home。
//     主人的 HOME、~/.ssh、~/.pi、其他项目都看不见。
//   · --unshare-all：没有网络、独立的进程号空间；--die-with-parent、--new-session。
//   · bwrap 不在、或本机不允许非特权用户命名空间（moon 就是这样）时拒绝，绝不退回到不加沙箱的 shell；Windows / macOS 一律拒绝。
// 成员的工作树：git -C <项目> worktree add -b member/<slug> <项目>-member-<slug>；从不碰主人的工作目录。
// 成员的改动由 hub 在每次回答后提交到 member/<slug>（在沙箱外，用主人仓库里的 git 目录，不读工作树里成员能改的 .git 文件，关掉钩子）。

import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export type SandboxProbeResult = { ok: true; bwrap: string } | { ok: false; reason: string };
/** 探测沙箱能不能用（构造时可注入）；可以是异步的。 */
export type SandboxProbe = () => SandboxProbeResult | Promise<SandboxProbeResult>;

/** 沙箱里的 PATH（只有系统目录）。 */
export const SANDBOX_PATH = '/usr/local/bin:/usr/bin:/bin';
/** 沙箱里的 HOME：工作树下的这个目录（提交时排除）。 */
export const SANDBOX_HOME_DIR = '.sandbox-home';

const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'];

/** 默认的探测：只在 Linux 上；找到 bwrap，并真的建一次命名空间（没有 userns 时这里失败）。异步，不阻塞 hub 的事件循环。 */
export function defaultSandboxProbe(): Promise<SandboxProbeResult> {
  if (process.platform !== 'linux') return Promise.resolve({ ok: false, reason: `开发权限的沙箱只支持 Linux（这台电脑是 ${process.platform}）` });
  const bwrap = BWRAP_CANDIDATES.find((p) => existsSync(p));
  if (bwrap === undefined) return Promise.resolve({ ok: false, reason: '这台电脑没有安装 bubblewrap（bwrap），开发权限的命令不能在沙箱里运行；请安装 bubblewrap（例如 sudo apt install bubblewrap）' });
  return new Promise((resolveP) => {
    execFile(bwrap, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'true'], { env: { PATH: SANDBOX_PATH }, encoding: 'utf8', timeout: 10_000 }, (error, _stdout, stderr) => {
      if (error === null) {
        resolveP({ ok: true, bwrap });
        return;
      }
      const code = (error as { code?: unknown }).code;
      if (typeof code !== 'number') {
        resolveP({ ok: false, reason: `bwrap 无法运行：${error.message}` });
        return;
      }
      resolveP({ ok: false, reason: `bwrap 无法建立沙箱（这台电脑可能不允许非特权用户命名空间）：${String(stderr ?? '').trim().slice(0, 300) || `退出码 ${String(code)}`}` });
    });
  });
}

/** 沙箱的根目录必须是一个具体的项目目录：不能是 /、HOME 或 HOME 的上级。 */
export function checkSandboxRoot(root: string): string | undefined {
  if (!isAbsolute(root)) return 'sandbox root must be an absolute path';
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    return `sandbox root ${root} does not exist`;
  }
  if (!statSync(real).isDirectory()) return `sandbox root ${root} is not a directory`;
  if (real !== resolve(root)) return `sandbox root ${root} must not contain symbolic links`;
  const home = realpathSync(homedir());
  const parents = (p: string): string[] => {
    const out = [p];
    for (let d = dirname(p); d !== out.at(-1); d = dirname(d)) out.push(d);
    return out;
  };
  if (parents(home).includes(real) || real === '/') return `sandbox root ${root} is too broad (it contains the home folder or the whole disk)`;
  return undefined;
}

/** bwrap 的参数（不含 bwrap 本身与要运行的程序）。 */
export function bwrapArgs(o: { root: string; cwd: string; home: string; readOnlyPaths?: string[]; binds?: [string, string][] }): string[] {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr'];
  // /bin /sbin /lib /lib64 与本机一样：合并 /usr 的系统上是符号链接，否则只读挂进来
  for (const d of ['/bin', '/sbin', '/lib', '/lib64', '/lib32', '/libx32']) {
    let st;
    try {
      st = lstatSync(d);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) args.push('--symlink', readlinkSync(d), d);
    else if (st.isDirectory()) args.push('--ro-bind', d, d);
  }
  args.push('--ro-bind', '/etc', '/etc', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
  for (const p of o.readOnlyPaths ?? []) {
    if (!isAbsolute(p) || !existsSync(p)) continue;
    // 与工作树重叠的只读目录不挂（会盖住工作树的可写挂载）
    if (p === o.root || p.startsWith(o.root + sep) || o.root.startsWith(p + sep)) continue;
    args.push('--ro-bind', p, p);
  }
  // 只读挂到指定位置的文件（包镜像出口：node、转发脚本、代理的 unix socket；见 egress-proxy.ts）
  for (const [src, dest] of o.binds ?? []) args.push('--ro-bind', src, dest);
  args.push('--bind', o.root, o.root, '--setenv', 'HOME', o.home, '--chdir', o.cwd);
  return args;
}

/** 沙箱里命令的环境变量（不继承 daemon 的环境）。 */
export function sandboxEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...extra,
    PATH: SANDBOX_PATH,
    HOME: home,
    LANG: process.env['LANG'] ?? 'C.UTF-8',
    TERM: 'dumb',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/** 沙箱里用的 shell（固定为系统的 bash / sh，不用 AO_SHELL 指向的程序）。 */
export function sandboxShell(): string {
  return existsSync('/bin/bash') || existsSync('/usr/bin/bash') ? '/bin/bash' : '/bin/sh';
}

// ---------------------------------------------------------------------------------------------
// 成员的 git 工作树

export class SandboxError extends Error {}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** 运行 git（异步，不阻塞 hub 进程的事件循环）。退出码非 0 时照常返回；git 本身无法运行（或超时）时抛 SandboxError。 */
export function git(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<{ status: number; out: string; err: string }> {
  return new Promise((resolveP, reject) => {
    execFile(
      'git',
      args,
      {
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...opts.env },
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error !== null && typeof (error as { code?: unknown }).code !== 'number') {
          reject(new SandboxError(`git 无法运行：${error.message}`));
          return;
        }
        const status = error === null ? 0 : Number((error as { code?: unknown }).code);
        resolveP({ status, out: String(stdout ?? '').trim(), err: String(stderr ?? '').trim() });
      },
    );
  });
}

export interface MemberWorktree {
  folder: string;
  branch: string;
  /** git 仓库的公共目录（<项目>/.git）：沙箱里只读挂进来，git log / diff / status 可用。 */
  gitDir: string;
  created: boolean;
  /** 主人项目此刻检出的分支（建工作树时记为主线，之后每次请求前把它合并进成员分支）；分离的 HEAD 时没有。 */
  base?: string;
}

/** 建（或复用）成员的工作树 <项目>-member-<slug>，分支 member/<slug>。项目必须是 git 仓库的根目录。 */
export async function prepareMemberWorktree(p: { project?: unknown; slug?: unknown }): Promise<MemberWorktree> {
  if (typeof p.project !== 'string' || !isAbsolute(p.project)) throw new SandboxError('project must be an absolute path');
  if (typeof p.slug !== 'string' || !SLUG_RE.test(p.slug)) throw new SandboxError('slug must be lowercase letters, digits and -');
  let project: string;
  try {
    project = realpathSync(p.project);
  } catch {
    throw new SandboxError(`项目文件夹 ${p.project} 不存在`);
  }
  const top = await git(['-C', project, 'rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new SandboxError(`项目文件夹 ${project} 不是 git 仓库；开发权限需要项目是 git 仓库（成员在单独的分支上工作）`);
  if (realpathSync(top.out) !== project) throw new SandboxError(`项目文件夹 ${project} 不是 git 仓库的根目录（根目录是 ${top.out}）`);
  const common = await git(['-C', project, 'rev-parse', '--git-common-dir']);
  if (common.status !== 0) throw new SandboxError(`读不到 git 目录：${common.err}`);
  const gitDir = realpathSync(resolve(project, common.out));
  const folder = `${project}-member-${p.slug}`;
  const branch = `member/${p.slug}`;
  const cur = await git(['-C', project, 'symbolic-ref', '-q', '--short', 'HEAD']);
  const base = cur.status === 0 && cur.out !== '' && !cur.out.startsWith('member/') ? { base: cur.out } : {};
  if (existsSync(folder)) {
    const wt = worktreeGitDir(gitDir, folder);
    if (wt === undefined) throw new SandboxError(`${folder} 已经存在，但不是这个仓库的工作树；请主人处理后再试`);
    const head = await git(['symbolic-ref', '-q', 'HEAD'], { env: { GIT_DIR: wt, GIT_WORK_TREE: folder } });
    if (head.out !== `refs/heads/${branch}`) throw new SandboxError(`${folder} 现在不在分支 ${branch} 上（${head.out || '分离的 HEAD'}）；请主人处理后再试`);
    return { folder, branch, gitDir, created: false, ...base };
  }
  const has = (await git(['-C', project, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).status === 0;
  const add = await git(['-C', project, 'worktree', 'add', ...(has ? [folder, branch] : ['-b', branch, folder])]);
  if (add.status !== 0) throw new SandboxError(`建工作树失败：${add.err.slice(0, 500)}`);
  mkdirSync(join(folder, SANDBOX_HOME_DIR), { recursive: true });
  excludeSandboxHome(gitDir);
  return { folder, branch, gitDir, created: true, ...base };
}

/** 把 .sandbox-home/ 加进仓库的 info/exclude（git status 里不显示；主人的工作目录里没有这个目录，不受影响）。 */
function excludeSandboxHome(gitDir: string): void {
  const file = join(gitDir, 'info', 'exclude');
  const line = `/${SANDBOX_HOME_DIR}/`;
  try {
    const cur = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (cur.split('\n').includes(line)) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${cur === '' || cur.endsWith('\n') ? '' : '\n'}${line}\n`);
  } catch {
    // 尽力而为：提交时另有排除
  }
}

/** 工作树在公共目录里的私有 git 目录（<公共目录>/worktrees/<名字>，按其中的 gitdir 文件找；不读工作树里的 .git 文件）。 */
export function worktreeGitDir(gitDir: string, folder: string): string | undefined {
  const dir = join(gitDir, 'worktrees');
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const n of names) {
    try {
      const target = readFileSync(join(dir, n, 'gitdir'), 'utf8').trim();
      if (resolve(target) === join(folder, '.git')) return join(dir, n);
    } catch {
      // 不完整的条目
    }
  }
  return undefined;
}

/**
 * 把成员工作树里的改动提交到 member/<slug>（在沙箱外运行）。GIT_DIR 用公共目录里的私有 git 目录（成员改不到），
 * 关掉钩子与 fsmonitor，不提交 .sandbox-home。没有改动时 committed = false。
 */
export async function commitMemberWorktree(p: { gitDir?: unknown; folder?: unknown; branch?: unknown; message?: unknown; author?: unknown }): Promise<{ committed: boolean; sha?: string; files?: number }> {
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
  };
  const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false'];
  const head = await git([...safe, 'symbolic-ref', '-q', 'HEAD'], { cwd: p.folder, env });
  if (head.out !== `refs/heads/${p.branch}`) throw new SandboxError(`工作树不在分支 ${p.branch} 上（${head.out || '分离的 HEAD'}），没有提交`);
  const add = await git([...safe, 'add', '-A', '--', '.'], { cwd: p.folder, env });
  if (add.status !== 0) throw new SandboxError(`git add 失败：${add.err.slice(0, 300)}`);
  // .sandbox-home 一般已在 info/exclude 里；没写进去时也从暂存区拿掉
  await git([...safe, 'rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', SANDBOX_HOME_DIR], { cwd: p.folder, env });
  const names = await git([...safe, 'diff', '--cached', '--name-only'], { cwd: p.folder, env });
  const files = names.out === '' ? 0 : names.out.split('\n').length;
  if (files === 0) return { committed: false };
  const message = typeof p.message === 'string' && p.message.trim() !== '' ? p.message.slice(0, 2_000) : `${author} 的改动`;
  const c = await git([...safe, 'commit', '--no-verify', '-q', '-m', message], { cwd: p.folder, env });
  if (c.status !== 0) throw new SandboxError(`git commit 失败：${(c.err || c.out).slice(0, 300)}`);
  const sha = (await git([...safe, 'rev-parse', '--short', 'HEAD'], { cwd: p.folder, env })).out;
  return { committed: true, sha, files };
}
