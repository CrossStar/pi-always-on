// agent 的提问（rpiv-ask-user-question 的 ask_user_question）：在 hub 记一份，你离开时推到飞书等渠道，
// 在那里回答后经 pi 扩展发回 `rpiv:ask-user:answer`。终端里先回答也可以，先答者胜。
// 表在 hub 数据库中（CREATE IF NOT EXISTS，与 Timers 相同的做法）。

import type { DatabaseSync } from 'node:sqlite';
import { newId } from '../common/ids.ts';
import type { HubStore } from './store.ts';

export interface QuestionOption {
  label: string;
  description: string;
}

export interface QuestionItem {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

/** 与 rpiv `AskUserAnswerEntry` 相同的结构。 */
export interface AnswerEntry {
  questionIndex: number;
  optionIndexes?: number[];
  text?: string;
}

export type QuestionStatus = 'open' | 'answered' | 'terminal' | 'expired';

export interface QuestionRow {
  id: string;
  toolCallId: string;
  session: string;
  owner: string;
  user: string;
  questions: QuestionItem[];
  status: QuestionStatus;
  /** 谁回答的：feishu、relay、terminal…… */
  via: string | undefined;
  answer: AnswerEntry[] | undefined;
  /** 最近一次外部回答被拒绝的原因。 */
  error: string | undefined;
  /** 已发往 pi、等待确认的回答。 */
  pending: { requestId: string; answers: AnswerEntry[]; via: string } | undefined;
  notified: boolean;
  createdAt: number;
  answeredAt: number | undefined;
}

const MIGRATION = `
CREATE TABLE IF NOT EXISTS questions(id TEXT PRIMARY KEY, tool_call_id TEXT NOT NULL, session TEXT NOT NULL, owner TEXT NOT NULL, user TEXT NOT NULL,
  payload TEXT NOT NULL, status TEXT NOT NULL, via TEXT, answer TEXT, error TEXT, pending TEXT, notified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, answered_at INTEGER);
CREATE INDEX IF NOT EXISTS questions_tool ON questions(session, tool_call_id);
CREATE INDEX IF NOT EXISTS questions_status ON questions(status);
`;

type Row = Record<string, string | number | null>;
const json = <T>(v: string | number | null | undefined): T | undefined => (typeof v === 'string' ? (JSON.parse(v) as T) : undefined);
const toRow = (r: Row): QuestionRow => ({
  id: String(r['id']),
  toolCallId: String(r['tool_call_id']),
  session: String(r['session']),
  owner: String(r['owner']),
  user: String(r['user']),
  questions: JSON.parse(String(r['payload'])) as QuestionItem[],
  status: String(r['status']) as QuestionStatus,
  via: r['via'] === null ? undefined : String(r['via']),
  answer: json<AnswerEntry[]>(r['answer']),
  error: r['error'] === null ? undefined : String(r['error']),
  pending: json<QuestionRow['pending']>(r['pending']),
  notified: Number(r['notified']) === 1,
  createdAt: Number(r['created_at']),
  answeredAt: r['answered_at'] === null ? undefined : Number(r['answered_at']),
});

/** 校验并规范化 rpiv 提问事件里的问题（不信任来源：截断长度、限制数量）。 */
export function normalizeQuestions(raw: unknown): QuestionItem[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8) throw new Error('questions must be a non-empty array (at most 8)');
  return raw.map((q, i) => {
    const r = (q ?? {}) as Record<string, unknown>;
    const question = String(r['question'] ?? '').slice(0, 2_000);
    if (question.trim().length === 0) throw new Error(`question ${i} is empty`);
    const options = Array.isArray(r['options']) ? (r['options'] as unknown[]).slice(0, 10) : [];
    return {
      question,
      header: String(r['header'] ?? '').slice(0, 40),
      multiSelect: r['multiSelect'] === true,
      options: options.map((o) => {
        const x = (o ?? {}) as Record<string, unknown>;
        return { label: String(x['label'] ?? '').slice(0, 120), description: String(x['description'] ?? '').slice(0, 400) };
      }),
    };
  });
}

/** 与 rpiv 相同的严格规则：每题都要答；单选恰好一个选项或一段文字；多选至少一个；下标不越界、不重复；文字不能为空白。 */
export function validateAnswers(questions: readonly QuestionItem[], answers: readonly AnswerEntry[]): string | undefined {
  const seen = new Set<number>();
  for (const a of answers) {
    const q = questions[a.questionIndex];
    if (q === undefined) return `第 ${a.questionIndex + 1} 题不存在`;
    if (seen.has(a.questionIndex)) return `第 ${a.questionIndex + 1} 题重复作答`;
    seen.add(a.questionIndex);
    const idx = a.optionIndexes ?? [];
    if (new Set(idx).size !== idx.length) return `第 ${a.questionIndex + 1} 题选项重复`;
    if (idx.some((i) => !Number.isInteger(i) || i < 0 || i >= q.options.length)) return `第 ${a.questionIndex + 1} 题选项超出范围`;
    const text = a.text?.trim() ?? '';
    if (a.text !== undefined && text.length === 0) return `第 ${a.questionIndex + 1} 题的文字回答不能为空`;
    if (q.multiSelect) {
      if (idx.length === 0 && text.length === 0) return `第 ${a.questionIndex + 1} 题还没选`;
    } else if (idx.length + (text.length > 0 ? 1 : 0) !== 1) {
      return `第 ${a.questionIndex + 1} 题只能选一个选项，或者只写一段文字`;
    }
  }
  for (let i = 0; i < questions.length; i += 1) if (!seen.has(i)) return `第 ${i + 1} 题还没回答`;
  return undefined;
}

/**
 * 飞书表单的提交值 → 回答。字段名：q<i> 为选择（单选是一个值，多选是值数组），t<i> 为自由文字。
 * 单选题同时选了选项又写了文字时，以文字为准（与终端里“Type something.”一致）。
 */
export function answersFromForm(questions: readonly QuestionItem[], form: Record<string, unknown>): AnswerEntry[] {
  return questions.map((q, i) => {
    const sel = form[`q${i}`];
    const picked = (Array.isArray(sel) ? sel : sel === undefined || sel === null || sel === '' ? [] : [sel]).map((v) => Number(v)).filter((v) => Number.isInteger(v));
    const text = typeof form[`t${i}`] === 'string' ? String(form[`t${i}`]).trim() : '';
    const a: AnswerEntry = { questionIndex: i };
    if (q.multiSelect) {
      if (picked.length > 0) a.optionIndexes = picked;
      if (text.length > 0) a.text = text;
    } else if (text.length > 0) a.text = text;
    else if (picked.length > 0) a.optionIndexes = [picked[0]!];
    return a;
  });
}

/** 回答的一行文字说明（卡片上显示“你的回答”）。 */
export function summarizeAnswers(questions: readonly QuestionItem[], answers: readonly AnswerEntry[]): string {
  return answers
    .map((a) => {
      const q = questions[a.questionIndex];
      const labels = (a.optionIndexes ?? []).map((i) => q?.options[i]?.label ?? `#${i + 1}`);
      if (a.text !== undefined) labels.push(`“${a.text}”`);
      return `${q?.header || `第 ${a.questionIndex + 1} 题`}：${labels.join('、')}`;
    })
    .join('\n');
}

export class Questions {
  readonly #db: DatabaseSync;

  constructor(store: HubStore) {
    this.#db = store.db;
    this.#db.exec(MIGRATION);
  }

  open(q: { toolCallId: string; session: string; owner: string; user: string; questions: QuestionItem[] }, now = Date.now()): QuestionRow {
    const existing = this.byToolCall(q.session, q.toolCallId);
    if (existing !== undefined) return existing;
    const id = newId('q');
    this.#db
      .prepare("INSERT INTO questions(id, tool_call_id, session, owner, user, payload, status, created_at) VALUES(?,?,?,?,?,?, 'open', ?)")
      .run(id, q.toolCallId, q.session, q.owner, q.user, JSON.stringify(q.questions), now);
    return this.get(id)!;
  }

  get(id: string): QuestionRow | undefined {
    const r = this.#db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  byToolCall(session: string, toolCallId: string): QuestionRow | undefined {
    const r = this.#db.prepare('SELECT * FROM questions WHERE session = ? AND tool_call_id = ? ORDER BY created_at DESC').get(session, toolCallId) as Row | undefined;
    return r === undefined ? undefined : toRow(r);
  }

  listOpen(): QuestionRow[] {
    return (this.#db.prepare("SELECT * FROM questions WHERE status = 'open' ORDER BY created_at").all() as Row[]).map(toRow);
  }

  markNotified(id: string): void {
    this.#db.prepare('UPDATE questions SET notified = 1 WHERE id = ?').run(id);
  }

  setPending(id: string, pending: QuestionRow['pending']): void {
    this.#db.prepare('UPDATE questions SET pending = ?, error = NULL WHERE id = ?').run(pending === undefined ? null : JSON.stringify(pending), id);
  }

  setError(id: string, error: string): void {
    this.#db.prepare('UPDATE questions SET pending = NULL, error = ? WHERE id = ?').run(error, id);
  }

  /** 关闭（只对 open 生效，返回是否改变）。 */
  close(id: string, status: Exclude<QuestionStatus, 'open'>, via: string, answer?: AnswerEntry[], now = Date.now()): boolean {
    const r = this.#db
      .prepare("UPDATE questions SET status = ?, via = ?, answer = ?, pending = NULL, answered_at = ? WHERE id = ? AND status = 'open'")
      .run(status, via, answer === undefined ? null : JSON.stringify(answer), now, id);
    return Number(r.changes) > 0;
  }

  /** 某个会话断开：它的问卷都失效。 */
  expireSession(session: string, now = Date.now()): QuestionRow[] {
    const rows = (this.#db.prepare("SELECT * FROM questions WHERE session = ? AND status = 'open'").all(session) as Row[]).map(toRow);
    for (const r of rows) this.close(r.id, 'expired', 'session-closed', undefined, now);
    return rows;
  }
}
