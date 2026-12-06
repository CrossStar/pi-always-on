// 常设授权（W2；ao-desk design/workspace.md §3、competition.md §6）：用户事先同意“这类事以后不用问我”，
// 带范围、条件、次数与期限。hub 在发起审批或执行自动策略前先找匹配的有效授权：找到就用掉一次、直接执行并记一条
// kernel.grant.used 事件（时间线据此写“依据授权 g_3 自动重跑（剩 2 次）”）。
// 放宽（新建、加次数、延期）只有本人（pi 会话与本机图形客户端）能做；任何设备都能收紧与撤销（topology.md §2）。
// 表在 hub 数据库中（迁移见 store.ts）。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';

/** 授权的动作类别。包可以经 HubPack.grantActions 增加。 */
export interface GrantActionDef {
  id: string;
  /** 中文说明（界面与时间线用）。 */
  label: string;
}

/** 内核定义的类别（唯一来源）。 */
export const GRANT_ACTIONS: readonly GrantActionDef[] = [
  { id: 'retry.infra', label: '基础设施失败后原样重跑' },
  { id: 'retry.format', label: '输出格式不符时重做' },
  { id: 'resume.checkpoint', label: '从 checkpoint 续跑' },
  { id: 'stop', label: '停止作业' },
  { id: 'submit.formal', label: '无人值守提交正式作业' },
  { id: 'docs.redo', label: '重做失败的条目' },
  { id: 'timer.create', label: '无人值守时设定时' },
  { id: 'external.send', label: '对外发送' },
  { id: 'plugin.write', label: '插件工具改写工作区文件' },
  { id: 'dataset.write', label: '改写数据集（新建、入库、删除行）' },
  { id: 'shell.risky', label: '用户不在时运行有风险的命令（删除、推送、安装、对外连接等）' },
];

export type GrantScope = { task: string } | { matrix: string } | { project: string };
export type GrantStatus = 'active' | 'exhausted' | 'expired' | 'revoked';

export interface Grant {
  id: string;
  /** 所属工作区：任务 ID（或未绑定任务时的会话 ID）。 */
  owner: string;
  action: string;
  scope: GrantScope;
  /** 附加条件：每个键都要与事实相等（值为数组时为其中之一），例如 { failure: 'infra' }。 */
  condition: Record<string, unknown> | undefined;
  /** 最多用几次；省略为不限次数。 */
  maxUses: number | undefined;
  used: number;
  expiresAt: number | undefined;
  /** pi | local-ui | 设备 ID。 */
  createdBy: string;
  createdAt: number;
  revokedAt: number | undefined;
  note: string | undefined;
  endedNotified: boolean;
}

/** 一次匹配请求：动作类别（可多个，按顺序优先）与对象的事实。 */
export interface GrantQuery {
  action: string | readonly string[];
  /** 事件或审批的 owner（任务 ID 或会话 ID）。 */
  owner: string;
  /** 由 owner 推出；也可以显式给出。 */
  task?: string;
  project?: string;
  matrix?: string;
  facts?: Record<string, unknown>;
}

type Row = Record<string, string | number | null>;

function toGrant(r: Row): Grant {
  return {
    id: String(r['id']),
    owner: String(r['owner']),
    action: String(r['action']),
    scope: JSON.parse(String(r['scope'])) as GrantScope,
    condition: r['condition'] === null || r['condition'] === undefined ? undefined : (JSON.parse(String(r['condition'])) as Record<string, unknown>),
    maxUses: r['max_uses'] === null || r['max_uses'] === undefined ? undefined : Number(r['max_uses']),
    used: Number(r['used'] ?? 0),
    expiresAt: r['expires_at'] === null || r['expires_at'] === undefined ? undefined : Number(r['expires_at']),
    createdBy: String(r['created_by']),
    createdAt: Number(r['created_at']),
    revokedAt: r['revoked_at'] === null || r['revoked_at'] === undefined ? undefined : Number(r['revoked_at']),
    note: r['note'] === null || r['note'] === undefined ? undefined : String(r['note']),
    endedNotified: Number(r['ended_notified'] ?? 0) === 1,
  };
}

export function grantStatus(g: Grant, now = Date.now()): GrantStatus {
  if (g.revokedAt !== undefined) return 'revoked';
  if (g.expiresAt !== undefined && g.expiresAt <= now) return 'expired';
  if (g.maxUses !== undefined && g.used >= g.maxUses) return 'exhausted';
  return 'active';
}

/** 剩余次数；不限次数时为 undefined。 */
export function grantRemaining(g: Grant): number | undefined {
  return g.maxUses === undefined ? undefined : Math.max(0, g.maxUses - g.used);
}

export function parseScope(raw: unknown): GrantScope {
  if (typeof raw !== 'object' || raw === null) throw new Error('scope must be { task } | { matrix } | { project }');
  const keys = Object.keys(raw).filter((k) => (raw as Record<string, unknown>)[k] !== undefined);
  const k = keys[0];
  const v = k === undefined ? undefined : (raw as Record<string, unknown>)[k];
  if (keys.length !== 1 || (k !== 'task' && k !== 'matrix' && k !== 'project') || typeof v !== 'string' || v.length === 0) {
    throw new Error('scope must be exactly one of { task }, { matrix }, { project } with a non-empty string');
  }
  return { [k]: v } as GrantScope;
}

function scopeRank(s: GrantScope): number {
  return 'matrix' in s ? 0 : 'task' in s ? 1 : 2;
}

function conditionHolds(condition: Record<string, unknown> | undefined, facts: Record<string, unknown> | undefined): boolean {
  if (condition === undefined) return true;
  for (const [k, want] of Object.entries(condition)) {
    const have = facts?.[k];
    if (Array.isArray(want) ? !want.includes(have) : want !== have) return false;
  }
  return true;
}

export class Grants {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  create(g: { owner: string; action: string; scope: GrantScope; condition?: Record<string, unknown>; maxUses?: number; expiresAt?: number; createdBy: string; note?: string }, now = Date.now()): Grant {
    const id = newId('g');
    this.#db
      .prepare('INSERT INTO grants(id, owner, action, scope, condition, max_uses, used, expires_at, created_by, created_at, note) VALUES(?,?,?,?,?,?,0,?,?,?,?)')
      .run(id, g.owner, g.action, JSON.stringify(g.scope), g.condition === undefined ? null : JSON.stringify(g.condition), g.maxUses ?? null, g.expiresAt ?? null, g.createdBy, now, g.note ?? null);
    return this.get(id)!;
  }

  get(id: string): Grant | undefined {
    const r = this.#db.prepare('SELECT * FROM grants WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toGrant(r);
  }

  /** 全部授权（新的在前）；给出 task 时只列出属于它或范围是它的。 */
  list(filter: { task?: string } = {}): Grant[] {
    const rows =
      filter.task === undefined
        ? this.#db.prepare('SELECT * FROM grants ORDER BY created_at DESC LIMIT 500').all()
        : this.#db.prepare("SELECT * FROM grants WHERE owner = ? OR json_extract(scope, '$.task') = ? ORDER BY created_at DESC LIMIT 500").all(filter.task, filter.task);
    return (rows as Row[]).map(toGrant);
  }

  update(id: string, patch: { maxUses?: number; expiresAt?: number }): Grant {
    const g = this.get(id);
    if (g === undefined) throw new Error(`unknown grant ${id}`);
    this.#db
      .prepare('UPDATE grants SET max_uses = ?, expires_at = ?, ended_notified = 0 WHERE id = ?')
      .run(patch.maxUses ?? g.maxUses ?? null, patch.expiresAt ?? g.expiresAt ?? null, id);
    return this.get(id)!;
  }

  revoke(id: string, now = Date.now()): Grant {
    const g = this.get(id);
    if (g === undefined) throw new Error(`unknown grant ${id}`);
    this.#db.prepare('UPDATE grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(now, id);
    return this.get(id)!;
  }

  /** 有效且适用于这次请求的授权：动作按给出的顺序优先，其次范围越具体越优先，再次先到期的优先。 */
  match(q: GrantQuery, now = Date.now()): Grant | undefined {
    const actions = typeof q.action === 'string' ? [q.action] : [...q.action];
    if (actions.length === 0) return undefined;
    const marks = actions.map(() => '?').join(',');
    const rows = this.#db
      .prepare(
        `SELECT * FROM grants WHERE action IN (${marks}) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           AND (max_uses IS NULL OR used < max_uses)`,
      )
      .all(...actions, now) as Row[];
    const fits = rows.map(toGrant).filter((g) => {
      const s = g.scope;
      const inScope = 'task' in s ? s.task === q.task : 'matrix' in s ? s.matrix === q.matrix : s.project === q.project;
      return inScope && conditionHolds(g.condition, q.facts);
    });
    fits.sort(
      (a, b) =>
        actions.indexOf(a.action) - actions.indexOf(b.action) ||
        scopeRank(a.scope) - scopeRank(b.scope) ||
        (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER) ||
        a.createdAt - b.createdAt,
    );
    return fits[0];
  }

  /** 原子地用掉一次；授权已失效时返回 undefined。 */
  consume(id: string, now = Date.now()): Grant | undefined {
    const r = this.#db
      .prepare('UPDATE grants SET used = used + 1 WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (max_uses IS NULL OR used < max_uses)')
      .run(id, now);
    return Number(r.changes) === 1 ? this.get(id) : undefined;
  }

  /** 用过、已到期、还没通知过的授权（“使用中到期”只通知一次）。 */
  expiredInUse(now: number): Grant[] {
    return (
      this.#db.prepare('SELECT * FROM grants WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ? AND used > 0 AND ended_notified = 0').all(now) as Row[]
    ).map(toGrant);
  }

  markEndedNotified(id: string): boolean {
    return Number(this.#db.prepare('UPDATE grants SET ended_notified = 1 WHERE id = ? AND ended_notified = 0').run(id).changes) === 1;
  }

  /** 某个任务（及其项目）当前有效的授权。 */
  activeFor(task: string, project: string | undefined, now = Date.now()): Grant[] {
    return this.list()
      .filter((g) => grantStatus(g, now) === 'active')
      .filter((g) => g.owner === task || ('task' in g.scope && g.scope.task === task) || (project !== undefined && 'project' in g.scope && g.scope.project === project));
  }
}
