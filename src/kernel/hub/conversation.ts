// 任务的 agent 对话记录（W2；ao-desk design/workspace.md §5）：用户的提问与留言、agent 的回答、
// agent 做了事的卡片（审批、依据授权的自动处理、批次开始与结束）和系统行（“你离开了”）。
// 一个工作区（任务）一条对话；表在 hub 数据库中（迁移见 store.ts）。

import type { DatabaseSync } from 'node:sqlite';

export type MessageRole = 'user' | 'agent' | 'system';

/** 消息附件：工作区文件夹里的文件（path 相对文件夹、/ 分隔）。 */
export interface MessageAttachment {
  path: string;
  name: string;
  size?: number;
  mime?: string;
}

export interface AgentMessage {
  id: number;
  task: string;
  role: MessageRole;
  text: string;
  /** 结构化卡片（type 字段区分：approval、grant、batch、presence 等）。 */
  card?: Record<string, unknown>;
  /** 用户消息附带的文件。 */
  attachments?: MessageAttachment[];
  /** agent 回答的思考文字（推理模型）与大致耗时。 */
  thinking?: MessageThinking;
  at: number;
}

/** 思考文字与耗时（毫秒）。 */
export interface MessageThinking {
  text: string;
  ms?: number;
}

type Row = Record<string, string | number | null>;

function toMessage(r: Row): AgentMessage {
  const m: AgentMessage = { id: Number(r['id']), task: String(r['task']), role: String(r['role']) as MessageRole, text: String(r['text']), at: Number(r['at']) };
  if (typeof r['card'] === 'string') m.card = JSON.parse(r['card']) as Record<string, unknown>;
  if (typeof r['attachments'] === 'string') m.attachments = JSON.parse(r['attachments']) as MessageAttachment[];
  if (typeof r['thinking'] === 'string') m.thinking = JSON.parse(r['thinking']) as MessageThinking;
  return m;
}

export class Conversation {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  append(m: { task: string; role: MessageRole; text: string; card?: Record<string, unknown> | undefined; attachments?: MessageAttachment[] | undefined; thinking?: MessageThinking | undefined; at?: number }): AgentMessage {
    const at = m.at ?? Date.now();
    const files = m.attachments !== undefined && m.attachments.length > 0 ? m.attachments : undefined;
    const think = m.thinking !== undefined && m.thinking.text.length > 0 ? m.thinking : undefined;
    const r = this.#db
      .prepare('INSERT INTO agent_messages(task, role, text, card, attachments, thinking, at) VALUES(?,?,?,?,?,?,?)')
      .run(m.task, m.role, m.text, m.card === undefined ? null : JSON.stringify(m.card), files === undefined ? null : JSON.stringify(files), think === undefined ? null : JSON.stringify(think), at);
    return {
      id: Number(r.lastInsertRowid),
      task: m.task,
      role: m.role,
      text: m.text,
      ...(m.card === undefined ? {} : { card: m.card }),
      ...(files === undefined ? {} : { attachments: files }),
      ...(think === undefined ? {} : { thinking: think }),
      at,
    };
  }

  /** 最近的 limit 条（before 为消息 ID 时取它之前的），按时间正序返回；more 表示更早还有。 */
  history(task: string, before?: number, limit = 50): { messages: AgentMessage[]; more: boolean } {
    const n = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = (
      before === undefined
        ? this.#db.prepare('SELECT * FROM agent_messages WHERE task = ? ORDER BY id DESC LIMIT ?').all(task, n + 1)
        : this.#db.prepare('SELECT * FROM agent_messages WHERE task = ? AND id < ? ORDER BY id DESC LIMIT ?').all(task, before, n + 1)
    ) as Row[];
    const more = rows.length > n;
    return { messages: rows.slice(0, n).map(toMessage).reverse(), more };
  }

  /** 一条消息（不存在时 undefined）。 */
  get(id: number): AgentMessage | undefined {
    const r = this.#db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toMessage(r);
  }

  /** id 之后的消息（正序，最多 limit 条，取最新的）。 */
  after(task: string, after: number, limit = 30): AgentMessage[] {
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.#db.prepare('SELECT * FROM agent_messages WHERE task = ? AND id > ? ORDER BY id DESC LIMIT ?').all(task, after, n) as Row[];
    return rows.map(toMessage).reverse();
  }

  /** 用户在这个任务对话里说过的话（最近 limit 条）：判断“用户给过的路径”。 */
  userTexts(task: string, limit = 200): string[] {
    const rows = this.#db.prepare("SELECT text FROM agent_messages WHERE task = ? AND role = 'user' ORDER BY id DESC LIMIT ?").all(task, limit) as Row[];
    return rows.map((r) => String(r['text']));
  }

  /** 最近一次在场状态变化（系统行的 card.type = presence）。 */
  lastPresence(task: string, presence?: 'present' | 'away'): AgentMessage | undefined {
    const rows = this.#db
      .prepare("SELECT * FROM agent_messages WHERE task = ? AND role = 'system' AND json_extract(card, '$.type') = 'presence' ORDER BY id DESC LIMIT 50")
      .all(task) as Row[];
    return rows.map(toMessage).find((m) => presence === undefined || m.card?.['presence'] === presence);
  }
}
