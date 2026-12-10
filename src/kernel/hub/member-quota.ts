// 群成员的每日额度（docs/feishu.md §6.6）：按任务、成员、天统计后台 agent 的用量（请求数、工具调用数、token 与花费），
// 超过额度时当天不再受理他的请求（群里回复说明）。默认额度来自 hub.members.quota，主人可以用“@机器人 quota @某人 …”单独设置。
// token 来自宿主报告的模型用量（这个成员对话本轮前后 pi.usage 的差，含缓存读写）；旧宿主不报告时只统计请求与工具调用。
// 表在 hub 数据库中（CREATE IF NOT EXISTS）。memberUsage() 给群日报等读取用量。

import type { DatabaseSync } from 'node:sqlite';
import type { HubStore } from './store.ts';

/** 额度配置（hub.members.quota）；0 表示不限。 */
export interface MemberQuotaConfig {
  tokensPerDay?: number;
  requestsPerDay?: number;
}

/** 默认额度：每人每天 80 次请求、500 万 token（含缓存读取）。 */
export const DEFAULT_MEMBER_QUOTA: Required<MemberQuotaConfig> = { tokensPerDay: 5_000_000, requestsPerDay: 80 };

export interface MemberUsage {
  day: string;
  requests: number;
  toolCalls: number;
  tokens: number;
  costUsd: number;
}

/** 宿主报告的一次提问的用量（interfaces.ts AskUsage 的子集）。 */
export interface UsageDelta {
  tokens?: number;
  costUsd?: number;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS member_usage(task TEXT NOT NULL, member TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, PRIMARY KEY(task, member, day));
CREATE TABLE IF NOT EXISTS member_quota(task TEXT NOT NULL, member TEXT NOT NULL, tokens_per_day INTEGER, requests_per_day INTEGER,
  updated_at INTEGER NOT NULL, PRIMARY KEY(task, member));
`;

/** 本地日期 YYYY-MM-DD（额度按 hub 所在电脑的自然日计）。 */
export function usageDay(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

type Row = Record<string, string | number | null>;
type Db = DatabaseSync | { db: DatabaseSync };
const dbOf = (d: Db): DatabaseSync => ('prepare' in d ? d : d.db);

/** 某成员某天在某任务上的用量（没有记录时全为 0）。day 省略为今天。 */
export function memberUsage(store: Db, task: string, member: string, day: string = usageDay()): MemberUsage {
  const db = dbOf(store);
  db.exec(MIGRATION);
  const r = db.prepare('SELECT * FROM member_usage WHERE task = ? AND member = ? AND day = ?').get(task, member, day) as Row | undefined;
  return { day, requests: Number(r?.['requests'] ?? 0), toolCalls: Number(r?.['tool_calls'] ?? 0), tokens: Number(r?.['tokens'] ?? 0), costUsd: Number(r?.['cost'] ?? 0) };
}

/** 某任务某天所有成员的用量（群日报用）。 */
export function membersUsage(store: Db, task: string, day: string = usageDay()): (MemberUsage & { member: string })[] {
  const db = dbOf(store);
  db.exec(MIGRATION);
  const rows = db.prepare('SELECT * FROM member_usage WHERE task = ? AND day = ? ORDER BY tokens DESC').all(task, day) as Row[];
  return rows.map((r) => ({ member: String(r['member']), day, requests: Number(r['requests']), toolCalls: Number(r['tool_calls']), tokens: Number(r['tokens']), costUsd: Number(r['cost']) }));
}

export type QuotaCheck = { ok: true; usage: MemberUsage; limits: Required<MemberQuotaConfig> } | { ok: false; usage: MemberUsage; limits: Required<MemberQuotaConfig>; reason: string };

export class MemberQuota {
  readonly #db: DatabaseSync;
  readonly #config: () => MemberQuotaConfig | undefined;

  /** config：默认额度（读配置的函数，改配置不用重启）。 */
  constructor(store: HubStore, opts: { config?: () => MemberQuotaConfig | undefined } = {}) {
    this.#db = store.db;
    this.#db.exec(MIGRATION);
    this.#config = opts.config ?? (() => undefined);
  }

  usage(task: string, member: string, day?: string): MemberUsage {
    return memberUsage(this.#db, task, member, day);
  }

  #bump(task: string, member: string, now: number, col: 'requests' | 'tool_calls', tokens = 0, cost = 0): void {
    const day = usageDay(now);
    this.#db
      .prepare(
        `INSERT INTO member_usage(task, member, day, requests, tool_calls, tokens, cost) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(task, member, day) DO UPDATE SET requests = requests + excluded.requests, tool_calls = tool_calls + excluded.tool_calls,
           tokens = tokens + excluded.tokens, cost = cost + excluded.cost`,
      )
      .run(task, member, day, col === 'requests' ? 1 : 0, col === 'tool_calls' ? 1 : 0, Math.max(0, Math.round(tokens)), Math.max(0, cost));
  }

  addRequest(task: string, member: string, now = Date.now()): void {
    this.#bump(task, member, now, 'requests');
  }

  addToolCall(task: string, member: string, now = Date.now()): void {
    this.#bump(task, member, now, 'tool_calls');
  }

  addUsage(task: string, member: string, u: UsageDelta, now = Date.now()): void {
    const tokens = Number(u.tokens ?? 0);
    const cost = Number(u.costUsd ?? 0);
    if (!(tokens > 0) && !(cost > 0)) return;
    const day = usageDay(now);
    this.#db
      .prepare(
        `INSERT INTO member_usage(task, member, day, tokens, cost) VALUES(?,?,?,?,?)
         ON CONFLICT(task, member, day) DO UPDATE SET tokens = tokens + excluded.tokens, cost = cost + excluded.cost`,
      )
      .run(task, member, day, Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0, Number.isFinite(cost) ? Math.max(0, cost) : 0);
  }

  /** 这个成员的额度：单独设置的优先，其次 hub.members.quota，再次默认值；0 表示不限。 */
  limits(task: string, member: string): Required<MemberQuotaConfig> {
    const cfg = this.#config() ?? {};
    const pick = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : d);
    const base = { tokensPerDay: pick(cfg.tokensPerDay, DEFAULT_MEMBER_QUOTA.tokensPerDay), requestsPerDay: pick(cfg.requestsPerDay, DEFAULT_MEMBER_QUOTA.requestsPerDay) };
    const o = this.#db.prepare('SELECT * FROM member_quota WHERE task = ? AND member = ?').get(task, member) as Row | undefined;
    if (o === undefined) return base;
    return {
      tokensPerDay: o['tokens_per_day'] === null ? base.tokensPerDay : Number(o['tokens_per_day']),
      requestsPerDay: o['requests_per_day'] === null ? base.requestsPerDay : Number(o['requests_per_day']),
    };
  }

  /** 单独设置额度：undefined 的项不变，null 恢复默认；reset 删除单独设置。 */
  setOverride(task: string, member: string, o: { tokensPerDay?: number | null; requestsPerDay?: number | null } | 'reset', now = Date.now()): void {
    if (o === 'reset') {
      this.#db.prepare('DELETE FROM member_quota WHERE task = ? AND member = ?').run(task, member);
      return;
    }
    const cur = this.#db.prepare('SELECT * FROM member_quota WHERE task = ? AND member = ?').get(task, member) as Row | undefined;
    const tok = o.tokensPerDay === undefined ? (cur?.['tokens_per_day'] ?? null) : o.tokensPerDay === null ? null : Math.max(0, Math.floor(o.tokensPerDay));
    const req = o.requestsPerDay === undefined ? (cur?.['requests_per_day'] ?? null) : o.requestsPerDay === null ? null : Math.max(0, Math.floor(o.requestsPerDay));
    this.#db
      .prepare('INSERT INTO member_quota(task, member, tokens_per_day, requests_per_day, updated_at) VALUES(?,?,?,?,?) ON CONFLICT(task, member) DO UPDATE SET tokens_per_day = excluded.tokens_per_day, requests_per_day = excluded.requests_per_day, updated_at = excluded.updated_at')
      .run(task, member, tok, req, now);
  }

  /** 今天还能不能受理他的请求（在计入这次请求之前调用）。 */
  check(task: string, member: string, now = Date.now()): QuotaCheck {
    const usage = this.usage(task, member, usageDay(now));
    const limits = this.limits(task, member);
    if (limits.requestsPerDay > 0 && usage.requests >= limits.requestsPerDay) return { ok: false, usage, limits, reason: `今天已经用了 ${usage.requests} 次请求（每天 ${limits.requestsPerDay} 次）` };
    if (limits.tokensPerDay > 0 && usage.tokens >= limits.tokensPerDay) return { ok: false, usage, limits, reason: `今天已经用了 ${fmtTokens(usage.tokens)} token（每天 ${fmtTokens(limits.tokensPerDay)}）` };
    return { ok: true, usage, limits };
  }
}

/** token 数的中文写法：12345 → 1.2万，3000000 → 300万。 */
export function fmtTokens(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(n % 1e8 === 0 ? 0 : 1)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(n % 1e4 === 0 ? 0 : 1)}万`;
  return String(n);
}

/**
 * “quota @某人 …”的参数：`30req` → 请求数；`2m`、`500k`、`2000000` → token；`unlimited` → 两项都不限；`default` → 删除单独设置。
 * 没有可识别的值时返回 undefined。
 */
export function parseQuotaArg(text: string): { tokensPerDay?: number | null; requestsPerDay?: number | null } | 'reset' | undefined {
  const t = text.replace(/^quota\b/i, '').trim();
  const words = t.split(/\s+/).filter((w) => w !== '');
  if (words.some((w) => /^default$/i.test(w))) return 'reset';
  if (words.some((w) => /^unlimited$/i.test(w))) return { tokensPerDay: 0, requestsPerDay: 0 };
  const out: { tokensPerDay?: number; requestsPerDay?: number } = {};
  for (const w of words) {
    const req = /^(\d+)req$/i.exec(w);
    if (req !== null) {
      out.requestsPerDay = Number(req[1]);
      continue;
    }
    const tok = /^(\d+(?:\.\d+)?)([km])?$/i.exec(w);
    if (tok !== null) {
      const unit = (tok[2] ?? '').toLowerCase();
      out.tokensPerDay = Math.round(Number(tok[1]) * (unit === 'm' ? 1e6 : unit === 'k' ? 1e3 : 1));
    }
  }
  return out.requestsPerDay === undefined && out.tokensPerDay === undefined ? undefined : out;
}
