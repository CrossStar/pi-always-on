// 群成员的单独授权（按任务、按人，可带有效期）：
//   网络 net   —— 沙盒代理在默认白名单（hub.sandbox.allowHosts / 包镜像）之外额外放行的主机；'*' 为任意主机（仍走代理、只开 80/443、每个请求记审计）
//   数据 data  —— 只读挂进他沙盒的本机目录（数据集、模型等）；密钥类目录、家目录本身、系统目录一律拒绝
// 主人在绑定群里用“网络 / 数据 / 权限”命令设置（member-controls.ts 的 ownerCommand）；hub 组装沙盒命令时读取（agent-tools.ts）。
// 到期的授权在读取时自动作废。

import type { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, resolve, sep } from 'node:path';
import { SECRET_PATH_RE } from '../common/shareable.ts';

export type GrantKind = 'net' | 'data';

export interface MemberGrant {
  task: string;
  member: string;
  kind: GrantKind;
  /** net：主机列表（'*' 为任意）；data：绝对路径列表。 */
  values: string[];
  /** 到期时间；undefined 为一直有效。 */
  expiresAt: number | undefined;
  updatedAt: number;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_grants(task TEXT NOT NULL, member TEXT NOT NULL, kind TEXT NOT NULL, vals TEXT NOT NULL, expires_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(task, member, kind));
`;

type Row = Record<string, string | number | null>;

export class MemberGrants {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
    this.#db.exec(MIGRATION);
  }

  /** 有效的授权；到期的删掉并返回 undefined。 */
  get(task: string, member: string, kind: GrantKind): MemberGrant | undefined {
    const r = this.#db.prepare('SELECT * FROM member_grants WHERE task = ? AND member = ? AND kind = ?').get(task, member, kind) as Row | undefined;
    if (r === undefined) return undefined;
    const g = toGrant(r);
    if (g.expiresAt !== undefined && g.expiresAt <= this.#now()) {
      this.clear(task, member, kind);
      return undefined;
    }
    return g;
  }

  set(task: string, member: string, kind: GrantKind, values: readonly string[], expiresAt: number | undefined): void {
    this.#db
      .prepare('INSERT INTO member_grants(task, member, kind, vals, expires_at, updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(task, member, kind) DO UPDATE SET vals = excluded.vals, expires_at = excluded.expires_at, updated_at = excluded.updated_at')
      .run(task, member, kind, JSON.stringify([...values]), expiresAt ?? null, this.#now());
  }

  clear(task: string, member: string, kind: GrantKind): boolean {
    return Number(this.#db.prepare('DELETE FROM member_grants WHERE task = ? AND member = ? AND kind = ?').run(task, member, kind).changes) > 0;
  }

  /** 任务里所有有效的授权（可只看某人）。 */
  list(task: string, member?: string): MemberGrant[] {
    const rows = (member === undefined
      ? this.#db.prepare('SELECT * FROM member_grants WHERE task = ? ORDER BY member, kind').all(task)
      : this.#db.prepare('SELECT * FROM member_grants WHERE task = ? AND member = ? ORDER BY kind').all(task, member)) as Row[];
    const out: MemberGrant[] = [];
    for (const r of rows) {
      const g = this.get(String(r['task']), String(r['member']), String(r['kind']) as GrantKind);
      if (g !== undefined) out.push(g);
    }
    return out;
  }
}

function toGrant(r: Row): MemberGrant {
  return {
    task: String(r['task']),
    member: String(r['member']),
    kind: String(r['kind']) as GrantKind,
    values: JSON.parse(String(r['vals'])) as string[],
    expiresAt: r['expires_at'] === null || r['expires_at'] === undefined ? undefined : Number(r['expires_at']),
    updatedAt: Number(r['updated_at']),
  };
}

/** 命令里的有效期：“3天”“12小时”“2h”“7d”；没有时 undefined。返回毫秒和去掉有效期后的文字。 */
export function parseDuration(text: string): { ms: number | undefined; rest: string } {
  const m = /(\d+(?:\.\d+)?)\s*(天|日|d|小时|h)(?=\s|$)/i.exec(text);
  if (m === null) return { ms: undefined, rest: text };
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase();
  const ms = Math.round(n * (unit === '天' || unit === '日' || unit === 'd' ? 86_400_000 : 3_600_000));
  return { ms: ms > 0 ? ms : undefined, rest: (text.slice(0, m.index) + text.slice(m.index + m[0].length)).trim() };
}

/**
 * 网络授权的主机：去掉协议、路径、端口；每个域名同时放行它的子域名（github.com → github.com、*.github.com）。
 * “全部 / all / *”为任意主机。不合法的忽略。
 */
export function parseHosts(words: readonly string[]): { hosts: string[]; all: boolean; bad: string[] } {
  const hosts: string[] = [];
  const bad: string[] = [];
  let all = false;
  for (const raw of words) {
    const w = raw.trim();
    if (w === '') continue;
    if (/^(全部|所有|all|\*)$/i.test(w)) {
      all = true;
      continue;
    }
    const h = w.replace(/^[a-z]+:\/\//i, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^\*\./, '').toLowerCase();
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) {
      bad.push(w);
      continue;
    }
    if (!hosts.includes(h)) hosts.push(h, `*.${h}`);
  }
  return { hosts, all, bad };
}

/** 能只读挂进成员沙盒的本机路径：绝对路径、存在、不是根目录 / 家目录 / 家目录的上级 / 系统目录，路径上没有密钥类的部分。返回真实路径或拒绝原因。 */
export function checkDataPath(raw: string, home: string = homedir()): { ok: true; path: string } | { ok: false; reason: string } {
  const p = raw.replace(/^~(?=\/|$)/, home);
  if (!isAbsolute(p)) return { ok: false, reason: `${raw} 不是绝对路径` };
  if (!existsSync(p)) return { ok: false, reason: `${raw} 不存在` };
  let real: string;
  try {
    real = realpathSync(resolve(p));
  } catch {
    return { ok: false, reason: `${raw} 读不到` };
  }
  const h = realpathSync(home);
  if (real === sep || real === h || h.startsWith(`${real}${sep}`)) return { ok: false, reason: `${raw} 范围太大（根目录、家目录或它的上级）` };
  if (/^\/(etc|root|proc|sys|dev|boot|run|var\/run)(\/|$)/.test(real)) return { ok: false, reason: `${raw} 是系统目录` };
  const rel = real.startsWith(`${h}${sep}`) ? real.slice(h.length + 1) : real;
  if (SECRET_PATH_RE.test(rel) || /(^|\/)\.(pi|config|cache|local\/share\/keyrings|docker|kube|azure|gcloud)(\/|$)/.test(rel)) return { ok: false, reason: `${raw} 看起来是密钥或私有配置目录` };
  return { ok: true, path: real };
}
