// coop 包（骨架，示例）：协调者要用的“会议 / 问题 / 参与者 / 回合”。只演示一个领域包的各个接入点，没有真正的功能：
//   hub 侧 HubPack：建表（init）、网关方法（handlers，方法名以 coop. 开头）、事件（ctx.emit）与事件描述（describeEvent）、
//                   调用执行端（ctx.call）；
//   执行端方法：exec.coop.minutes.write（在工作区所在的机器上写会议纪要）；
//   注册：PackDef（名字、标题、方法、agent 工具、hub / exec 工厂），daemon 按 config.json 的 packs 决定是否加载。
// 怎么从这里长成一个真正的包，见 ao-desk 仓库 docs/new-pack.md；测试见 tests/example-pack.test.ts。

import type { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { AoEvent } from '../../../src/kernel/domain/event.ts';
import { newId } from '../../../src/kernel/common/ids.ts';
import type { CallerInfo, EventLine, HubPack, PackContext, PackHandler } from '../../../src/kernel/hub/interfaces.ts';
import { RpcError, RpcErrorCode, type Handler } from '../../../src/kernel/rpc/peer.ts';
import type { PackDef } from '../../../src/packs/registry.ts';
import { COOP_METHODS, CoopEvents } from './schema.ts';

export interface Participant {
  name: string;
  contact?: string;
}

export interface Meeting {
  id: string;
  title: string;
  owner: string;
  participants: Participant[];
  round: number;
  createdAt: number;
}

export interface Question {
  id: string;
  meeting: string;
  text: string;
  createdAt: number;
}

// 包自己的表：表名以包名为前缀，建在 hub 数据库里（init 时执行，可重复执行）
const MIGRATION = `
CREATE TABLE IF NOT EXISTS coop_meetings(id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL, user TEXT NOT NULL,
  participants TEXT NOT NULL DEFAULT '[]', round INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS coop_questions(id TEXT PRIMARY KEY, meeting TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
`;

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || v.trim() === '') throw bad(`${what} is required`);
  if (v.length > max) throw bad(`${what} must be at most ${max} characters`);
  return v.trim();
}

type Row = Record<string, string | number | null>;

export class CoopHubPack implements HubPack {
  readonly name = 'coop';
  #db: DatabaseSync | undefined;

  init(ctx: PackContext): void {
    this.#db = ctx.store.db;
    this.#db.exec(MIGRATION);
  }

  get #store(): DatabaseSync {
    if (this.#db === undefined) throw new Error('coop pack is not initialised');
    return this.#db;
  }

  meeting(id: string): Meeting {
    const r = this.#store.prepare('SELECT * FROM coop_meetings WHERE id = ?').get(id) as Row | undefined;
    if (r === undefined) throw bad(`unknown meeting ${id}`);
    return { id: String(r['id']), title: String(r['title']), owner: String(r['owner']), participants: JSON.parse(String(r['participants'])) as Participant[], round: Number(r['round']), createdAt: Number(r['created_at']) };
  }

  questions(meeting: string): Question[] {
    const rows = this.#store.prepare('SELECT * FROM coop_questions WHERE meeting = ? ORDER BY created_at, id').all(meeting) as Row[];
    return rows.map((r) => ({ id: String(r['id']), meeting: String(r['meeting']), text: String(r['text']), createdAt: Number(r['created_at']) }));
  }

  createMeeting(p: Record<string, unknown>, caller: CallerInfo): Meeting {
    const title = text(p['title'], 'title', 120);
    const raw = p['participants'] ?? [];
    if (!Array.isArray(raw) || raw.length > 50) throw bad('participants must be a list (at most 50)');
    const participants: Participant[] = raw.map((x, i) => {
      const q = (x ?? {}) as Record<string, unknown>;
      const one: Participant = { name: text(q['name'], `participants[${i}].name`, 60) };
      if (typeof q['contact'] === 'string' && q['contact'] !== '') one.contact = q['contact'].slice(0, 200);
      return one;
    });
    const id = newId('mtg');
    this.#store.prepare('INSERT INTO coop_meetings(id, title, owner, user, participants, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, title, caller.owner, caller.user, JSON.stringify(participants), Date.now());
    return this.meeting(id);
  }

  addQuestion(p: Record<string, unknown>): Question {
    const meeting = this.meeting(text(p['meeting'], 'meeting', 80)).id;
    const id = newId('q');
    this.#store.prepare('INSERT INTO coop_questions(id, meeting, text, created_at) VALUES (?, ?, ?, ?)').run(id, meeting, text(p['text'], 'text', 2_000), Date.now());
    return this.questions(meeting).find((q) => q.id === id)!;
  }

  /** 开始下一轮：轮次加一，发一条 coop.round.opened 事件（进时间线、离开摘要；渠道按通知层级决定是否推送）。 */
  openRound(p: Record<string, unknown>, caller: CallerInfo, ctx: PackContext): { meeting: string; round: number; openedAt: number; questions: number } {
    const m = this.meeting(text(p['meeting'], 'meeting', 80));
    const round = m.round + 1;
    const openedAt = Date.now();
    this.#store.prepare('UPDATE coop_meetings SET round = ? WHERE id = ?').run(round, m.id);
    const questions = this.questions(m.id).length;
    ctx.emit({
      type: CoopEvents.roundOpened,
      severity: 'info',
      dedupeKey: `coop:${m.id}:round:${round}`,
      subject: {},
      payload: { meeting: m.id, title: m.title, round, questions },
      owner: m.owner,
      user: caller.user,
    });
    return { meeting: m.id, round, openedAt, questions };
  }

  /** 会议纪要写到工作区所在的机器上：hub 不碰文件，经 ctx.call 调执行端方法。 */
  async writeMinutes(p: Record<string, unknown>, ctx: PackContext): Promise<{ path: string; bytes: number }> {
    const m = this.meeting(text(p['meeting'], 'meeting', 80));
    const lines = [`# ${m.title}`, '', `参与者：${m.participants.map((x) => x.name).join('、') || '（无）'}`, `轮次：${m.round}`, '', '## 问题', ...this.questions(m.id).map((q, i) => `${i + 1}. ${q.text}`), ''];
    return ctx.call<{ path: string; bytes: number }>(ctx.defaultExec, 'exec.coop.minutes.write', { dir: text(p['dir'], 'dir', 1_000), name: `${m.id}.md`, text: lines.join('\n') });
  }

  /** 事件的中文描述（时间线、离开摘要）；不认识的返回 undefined 交给内核。 */
  describeEvent(event: AoEvent): EventLine | null | undefined {
    if (event.type !== CoopEvents.roundOpened) return undefined;
    const p = event.payload;
    return { icon: 'wait', text: `「${String(p['title'])}」开始第 ${String(p['round'])} 轮（${String(p['questions'])} 个问题）`, ref: { type: 'meeting', id: String(p['meeting']) } };
  }

  handlers(ctx: PackContext): Map<string, PackHandler> {
    const h = new Map<string, PackHandler>();
    const q = (p: unknown): Record<string, unknown> => (p ?? {}) as Record<string, unknown>;
    h.set('coop.meetings.create', (p, caller) => this.createMeeting(q(p), caller));
    h.set('coop.meetings.list', () => (this.#store.prepare('SELECT id FROM coop_meetings ORDER BY created_at, id').all() as Row[]).map((r) => this.meeting(String(r['id']))));
    h.set('coop.meetings.get', (p) => {
      const m = this.meeting(text(q(p)['id'], 'id', 80));
      return { meeting: m, questions: this.questions(m.id) };
    });
    h.set('coop.questions.add', (p) => this.addQuestion(q(p)));
    h.set('coop.rounds.open', (p, caller) => this.openRound(q(p), caller, ctx));
    h.set('coop.minutes.write', (p) => this.writeMinutes(q(p), ctx));
    return h;
  }
}

/** 执行端方法：在给定的已存在的绝对目录里写一个 .md 文件（文件名不能带路径）。 */
export function coopExecHandlers(): Map<string, Handler> {
  return new Map<string, Handler>([
    [
      'exec.coop.minutes.write',
      (p) => {
        const q = (p ?? {}) as { dir?: unknown; name?: unknown; text?: unknown };
        if (typeof q.dir !== 'string' || !isAbsolute(q.dir) || !existsSync(q.dir) || !statSync(q.dir).isDirectory()) throw bad('dir must be an existing absolute folder');
        if (typeof q.name !== 'string' || !/^[\w.-]{1,80}\.md$/.test(q.name)) throw bad('name must be a plain .md file name');
        const content = typeof q.text === 'string' ? q.text : '';
        const path = join(q.dir, q.name);
        writeFileSync(path, content, { mode: 0o644 });
        return { path, bytes: Buffer.byteLength(content) };
      },
    ],
  ]);
}

/** 注册表条目：daemon 经 startDaemon(home, log, { extraPacks: [COOP_PACK] }) 认识它，config.json 写 "packs": [..., "coop"] 才加载。 */
export const COOP_PACK: PackDef = {
  name: 'coop',
  title: '协作',
  description: '会议、问题、参与者、回合（骨架）',
  methods: Object.keys(COOP_METHODS),
  // 骨架还没有 agent 工具；有了以后（agent-host 里的 ws_coop）写在这里，包没加载时工作区 agent 就拿不到它
  agentTools: [],
  hub: () => new CoopHubPack(),
  exec: () => coopExecHandlers(),
};
