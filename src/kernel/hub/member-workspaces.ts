// 群成员“开发”权限的工作区（docs/feishu.md §6.6）：每个任务、每个成员一个 git 工作树（分支 member/<slug>）。
// 宿主的工具带着成员工作区 ID（mw_…）调 hub；hub 只认这张表里的记录：路径只限这个文件夹，命令一律在沙箱里运行。
// 表在 hub 数据库中（CREATE IF NOT EXISTS，与 questions.ts 相同的做法）。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';
import type { HubStore } from './store.ts';

export interface MemberWorkspace {
  id: string;
  task: string;
  /** 成员在渠道里的 ID（飞书 open_id）。 */
  member: string;
  name: string;
  folder: string;
  branch: string;
  exec: string;
  /** git 仓库的公共目录（沙箱里只读挂进来；提交时用它找工作树的私有 git 目录）。 */
  gitDir: string | undefined;
  /** 主线分支：建工作树时主人项目检出的分支；每次开发请求前把它合并进成员分支（member-controls.ts）。 */
  base?: string | undefined;
  createdAt: number;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_workspaces(id TEXT PRIMARY KEY, task TEXT NOT NULL, member TEXT NOT NULL, name TEXT NOT NULL,
  folder TEXT NOT NULL, branch TEXT NOT NULL, exec TEXT NOT NULL, created_at INTEGER NOT NULL, git_dir TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS member_workspaces_task_member ON member_workspaces(task, member);
`;

/** 成员工作区 ID 的前缀（宿主传来的 task 以它开头时按成员工作区处理）。 */
export const MEMBER_WS_PREFIX = 'mw_';

export function isMemberWorkspaceId(id: string): boolean {
  return id.startsWith(MEMBER_WS_PREFIX);
}

type Row = Record<string, string | number | null>;
const toRow = (r: Row): MemberWorkspace => ({
  id: String(r['id']),
  task: String(r['task']),
  member: String(r['member']),
  name: String(r['name']),
  folder: String(r['folder']),
  branch: String(r['branch']),
  exec: String(r['exec']),
  gitDir: r['git_dir'] === null || r['git_dir'] === undefined ? undefined : String(r['git_dir']),
  base: r['base'] === null || r['base'] === undefined ? undefined : String(r['base']),
  createdAt: Number(r['created_at']),
});

/** 分支名与文件夹后缀：成员名里的 ASCII 字母数字；没有（例如中文名）时用渠道 ID 的末尾。 */
export function memberSlug(name: string, id: string): string {
  const clean = (s: string): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24)
      .replace(/-+$/, '');
  const fromName = clean(name);
  if (fromName.length >= 2) return fromName;
  const fromId = clean(id.replace(/^ou_/, '')).replace(/-/g, '');
  return fromId.length === 0 ? 'member' : `m-${fromId.slice(-10)}`;
}

export class MemberWorkspaces {
  readonly #db: DatabaseSync;

  constructor(store: HubStore) {
    this.#db = store.db;
    this.#db.exec(MIGRATION);
    // 旧表没有 base 列（主线分支）：补上
    const cols = (this.#db.prepare('PRAGMA table_info(member_workspaces)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('base')) this.#db.exec('ALTER TABLE member_workspaces ADD COLUMN base TEXT');
  }

  /** 记下主线分支（旧记录没有时补记）。 */
  setBase(id: string, base: string): void {
    this.#db.prepare('UPDATE member_workspaces SET base = ? WHERE id = ?').run(base, id);
  }

  /** 成员改了名字：他所有工作区记录里的名字跟着改（状态板、进度卡、审阅卡、提交作者用它）。返回改了几条。 */
  rename(member: string, name: string): number {
    return Number(this.#db.prepare('UPDATE member_workspaces SET name = ? WHERE member = ? AND name <> ?').run(name, member, name).changes);
  }

  get(id: string): MemberWorkspace | undefined {
    const r = this.#db.prepare('SELECT * FROM member_workspaces WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  find(task: string, member: string): MemberWorkspace | undefined {
    const r = this.#db.prepare('SELECT * FROM member_workspaces WHERE task = ? AND member = ?').get(task, member) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  list(task: string): MemberWorkspace[] {
    return (this.#db.prepare('SELECT * FROM member_workspaces WHERE task = ? ORDER BY created_at').all(task) as Row[]).map(toRow);
  }

  /** 这个任务里已经用过这个 slug 的其他成员（避免两人用同一个分支）。 */
  slugTaken(task: string, member: string, branch: string): boolean {
    return this.list(task).some((w) => w.branch === branch && w.member !== member);
  }

  create(w: Omit<MemberWorkspace, 'id' | 'createdAt'>, now = Date.now()): MemberWorkspace {
    const id = newId('mw');
    this.#db
      .prepare('INSERT INTO member_workspaces(id, task, member, name, folder, branch, exec, created_at, git_dir, base) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, w.task, w.member, w.name, w.folder, w.branch, w.exec, now, w.gitDir ?? null, w.base ?? null);
    return this.get(id)!;
  }
}
