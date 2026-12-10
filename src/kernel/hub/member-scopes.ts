// 开发成员的路径范围（docs/feishu.md §6.6）：主人用“@机器人 grant @某人 dev scope design/ docs/”或“@机器人 scope @某人 design/ docs/”
// 限定他能改的路径（相对项目根目录；以 / 结尾或是目录名的按目录前缀，否则按单个文件）。没有设置时整个工作树都能改。
//   · hub 的文件工具（write / edit / mkdir）按范围拒绝范围外的写入；读不受限（仍只限他的工作树）；
//   · bash 在沙箱里无法按路径限制，所以提交时再核一次：范围外的改动不提交，并在沙箱外用 git 还原（已跟踪的文件恢复、新文件删除），在回复里列出。
// 表在 hub 数据库中（CREATE IF NOT EXISTS）。

import type { DatabaseSync } from 'node:sqlite';
import type { HubStore } from './store.ts';

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_scopes(task TEXT NOT NULL, member TEXT NOT NULL, paths TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(task, member));
`;

/** 一个范围项的规范写法：相对路径、用 /、去掉开头的 ./ 与 /；不允许 .. 与空。目录项以 / 结尾。 */
export function normalizeScope(raw: string): string | undefined {
  let s = raw.trim().replace(/\\/g, '/').replace(/^["'“”‘’`]+|["'“”‘’`,，、;；]+$/g, '');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  if (s === '' || s === '.' || s.split('/').some((p) => p === '..' || p === '.')) return undefined;
  if (s.includes('\0') || s.length > 300) return undefined;
  return s;
}

/** 相对路径 rel（用 /）在不在范围里。scopes 为 undefined 或空时不限。 */
export function inScopes(rel: string, scopes: readonly string[] | undefined): boolean {
  if (scopes === undefined || scopes.length === 0) return true;
  const r = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return scopes.some((s) => {
    const dir = s.endsWith('/') ? s : `${s}/`;
    return r === s || r === s.replace(/\/$/, '') || r.startsWith(dir);
  });
}

/** “scope …”后面的路径列表；“all”返回 []（清除范围）；没有可识别的路径时 undefined。 */
export function parseScopeArg(text: string): string[] | undefined {
  const m = /(?:^|\s)scope(?=\s|$)/i.exec(text);
  if (m === null) return undefined;
  const rest = text.slice(m.index + m[0].length).trim();
  if (/^all$/i.test(rest)) return [];
  const items = rest
    .split(/[\s,，、;；]+/)
    .map((x) => normalizeScope(x))
    .filter((x): x is string => x !== undefined && !/^(dev|collaborator|qa|viewer|full|\d+(?:\.\d+)?[dhm])$/i.test(x));
  return items.length === 0 ? undefined : [...new Set(items)].slice(0, 50);
}

export class MemberScopes {
  readonly #db: DatabaseSync;

  constructor(store: HubStore) {
    this.#db = store.db;
    this.#db.exec(MIGRATION);
  }

  /** 这个成员能改的路径；undefined 表示不限。 */
  get(task: string, member: string): string[] | undefined {
    const r = this.#db.prepare('SELECT paths FROM member_scopes WHERE task = ? AND member = ?').get(task, member) as { paths: string } | undefined;
    if (r === undefined) return undefined;
    const list = JSON.parse(r.paths) as string[];
    return list.length === 0 ? undefined : list;
  }

  /** 设置范围；空列表清除（不限）。 */
  set(task: string, member: string, paths: readonly string[], now = Date.now()): void {
    const clean = [...new Set(paths.map((p) => normalizeScope(p)).filter((p): p is string => p !== undefined))];
    if (clean.length === 0) {
      this.#db.prepare('DELETE FROM member_scopes WHERE task = ? AND member = ?').run(task, member);
      return;
    }
    this.#db
      .prepare('INSERT INTO member_scopes(task, member, paths, updated_at) VALUES(?,?,?,?) ON CONFLICT(task, member) DO UPDATE SET paths = excluded.paths, updated_at = excluded.updated_at')
      .run(task, member, JSON.stringify(clean), now);
  }
}
