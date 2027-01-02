// 群成员协作：汇总、审阅与合并、分工（docs/feishu.md §6.6“汇总、审阅与分工”）。
//   · 成员动态：每个开发成员处理了哪些请求、分支、新提交、待合并的改动、分工进度；主人版另有“待你处理”。
//     每天发早报时发一次（主人私下一份、绑定群一份），群里“@机器人 digest”、pi 里 /ao members digest 随时看。
//   · 完成通知：开发成员的一次请求做完（回答 + 提交）后，给主人的 pi 一条不叫醒的事件。
//   · 审阅：成员“提交审阅”或主人“审阅 @某人” → 主人私下收到审阅卡（提交、diff --stat、完整 diff 文档）和【合并】【退回】；
//     合并在主人的项目里做（exec.member.merge，沙箱外、关掉钩子）；有冲突时放弃合并，叫醒主人的 pi 去合并并解决冲突；
//     退回的意见作为下一条指令交给这个成员的沙箱 agent。只有主人能按这两个按钮。
//   · 分工：主人（或“完全”权限的人）“分工 @某人 <内容>”，“分工”列出，“完成 <编号>”；pi 里 /ao members assign / done。
// 服务（service.ts）只在几个地方调用这里：群消息、成员请求做完、卡片按钮、早报、发件箱生成卡片；RPC 方法由 daemon 挂上。

import type { AoEvent } from '../domain/event.ts';
import { EventTypes } from '../domain/event.ts';
import { RpcError, RpcErrorCode, type Handler, type RpcPeer } from '../rpc/peer.ts';
import { Assignments, assignmentLine, memberAssignmentsPrompt, type Assignment } from './assignments.ts';
import type { MessageRole } from './conversation.ts';
import type { Card, Channel, MemberRole, NoticeExtra, NoticeTier } from './interfaces.ts';
import { buildMemberDigest, MemberRequests, requestSummary, type MemberBranchStatus, type MemberDigestInput } from './member-digest.ts';
import { MemberReviews, reviewStatusLine, type MemberReview } from './member-review.ts';
import type { MemberWorkspace, MemberWorkspaces } from './member-workspaces.ts';
import { isTaskId, type HubStore } from './store.ts';
import type { Severity } from '../domain/event.ts';

export type CollabNotice = { severity: Severity; title: string; body: string; dedupeKey: string; owner: string; tier?: NoticeTier; force?: boolean; only?: string } & NoticeExtra;

export interface MemberCollabDeps {
  store: HubStore;
  workspaces: MemberWorkspaces;
  channels: () => readonly Channel[];
  notify: (m: CollabNotice) => void;
  emit: (e: Omit<AoEvent, 'seq' | 'id' | 'origin' | 'createdAt'>) => unknown;
  say: (task: string, role: MessageRole, text: string, card?: Record<string, unknown>) => unknown;
  label: (owner: string) => string;
  callExec: <T>(exec: string, method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
  /** 按 dedupeKey 重新生成已发出的卡片并原地更新。 */
  refreshCards: (dedupeKey: string) => Promise<void>;
  /** 以成员的身份把一条指令交给他的开发 agent（走与成员消息相同的路径）。 */
  instructMember: (task: string, member: string, name: string, text: string) => Promise<void>;
  /** 后台 agent 是否启用（开发成员的沙箱 agent 依赖它）。 */
  agentEnabled: () => boolean;
  log: (line: string) => void;
  /** 自动合并的默认模式（hub.members.autoMerge）；任务没有单独设置时用。 */
  autoMergeDefault?: () => AutoMergeMode | undefined;
  /** 驱动这个任务的 pi 会话是否在线（pi 模式：不在线时改发审阅卡）。 */
  driverOnline?: (task: string) => boolean;
  /** 成员状态有变化（审阅、自动审阅、请求完成）：hub 更新群里的成员状态板；renew 为重新发一张并置顶。 */
  changed?: (task: string, renew?: boolean) => void;
}

/** 成员改动的自动合并：off 不自动；review 每次做完自动发审阅卡；docs 只改了文档类文件时直接合并（否则发审阅卡）；all 没有冲突就直接合并。 */
/** 自动合并模式的说明（“权限”列表用）。 */
export function autoMergeLabel(mode: AutoMergeMode): string {
  return AUTO_MERGE_LABEL[mode];
}

export type AutoMergeMode = 'off' | 'review' | 'docs' | 'all' | 'pi';
const AUTO_MERGE_LABEL: Record<AutoMergeMode, string> = {
  off: '关',
  review: '每次做完自动发审阅卡',
  docs: '只改文档时自动合并，改到代码发审阅卡',
  all: '没有冲突就自动合并',
  pi: '每次做完交给驱动任务的 pi：它合并，并在主线上直接把问题修好（不打回给成员；pi 不在线时改发审阅卡给你）',
};
const AUTO_MERGE_WORDS: Record<string, AutoMergeMode> = { off: 'off', review: 'review', docs: 'docs', all: 'all', pi: 'pi' };
/** 文档类文件（docs 模式下可以不经审阅直接合并）。 */
const DOC_PATH_RE = /(^|\/)(design|docs?)\/|\.(md|markdown|txt|rst|png|jpe?g|gif|webp|svg|pdf)$/i;
const AUTO_MERGE_CMD = /^automerge(?:\s+([\s\S]+))?$/i;
const BOARD_CMD = /^board$/i;

/** 群消息的上下文（由 service.ts 传入）。 */
export interface CollabMessage {
  task: string;
  /** 发送人在渠道里的 ID。 */
  user: string;
  /** 发送人是任务主人。 */
  owner: boolean;
  role?: MemberRole;
  name: string;
  text: string;
  mentions: { id: string; name: string }[];
}

/** 退回意见的预设（卡片上的下拉框）。 */
export const RETURN_PRESETS = ['需要补测试或验证结果', '改动范围太大，请拆小一点', '和现有实现冲突，请先和任务主人讨论', '请补充说明（为什么这样改）'];
/** 审阅文档里 diff 的上限。 */
const REVIEW_DIFF_MAX = 200_000;
const DIGEST_KV = 'member-digest';
const RANK: Record<MemberRole, number> = { viewer: 0, collaborator: 1, qa: 2, dev: 3, full: 4 };
const ROLE_LABEL: Record<MemberRole, string> = { viewer: '查看', collaborator: '协作', qa: '问答', dev: '开发', full: '完全' };

const DIGEST_CMD = /^digest$/i;
const SUBMIT_CMD = /^submit$/i;
const REVIEW_CMD = /^review(?:\s+(.+))?$/i;
const ASSIGN_CMD = /^assign(?:\s+([\s\S]+))?$/i;
const DONE_CMD = /^done\s*#?(\d+)$/i;

interface BranchDiff extends MemberBranchStatus {
  diff: string;
  truncated: boolean;
}

type MergeResult =
  | { ok: true; sha: string; ownerBranch: string; files: number }
  | { ok: false; reason: 'dirty' | 'busy' | 'detached' | 'nothing' | 'conflict' | 'failed'; message: string; files?: string[]; ownerBranch?: string };

export class MemberCollab {
  readonly assignments: Assignments;
  readonly reviews: MemberReviews;
  readonly requests: MemberRequests;
  readonly #d: MemberCollabDeps;
  /** 每个成员工作区最近一次提交（#commitMemberWork 记下，请求做完时取走）。 */
  readonly #lastCommit = new Map<string, { sha: string; files: number }>();

  constructor(deps: MemberCollabDeps) {
    this.#d = deps;
    this.assignments = Assignments.for(deps.store.db);
    this.reviews = new MemberReviews(deps.store.db);
    this.requests = new MemberRequests(deps.store.db);
  }

  // -------------------------------------------------------------------------
  // 开发成员的请求

  /** 提交成员改动之后调用（committed = false 时什么都不记）。 */
  noteCommit(mw: MemberWorkspace, c: { committed: boolean; sha?: string; files?: number }): void {
    if (c.committed && c.sha !== undefined) this.#lastCommit.set(mw.id, { sha: c.sha, files: c.files ?? 0 });
  }

  /** 一次请求做完（回答已发出、改动已提交）：记进请求表，给主人的 pi 一条不叫醒的事件（A3）。 */
  requestDone(mw: MemberWorkspace, text: string): void {
    const c = this.#lastCommit.get(mw.id);
    this.#lastCommit.delete(mw.id);
    const summary = requestSummary(text);
    try {
      this.requests.add({ task: mw.task, member: mw.member, name: mw.name, text: summary, ...(c === undefined ? {} : { sha: c.sha, files: c.files }) });
    } catch (error) {
      this.#d.log(`[collab] record request failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const msg =
      c === undefined
        ? `${mw.name}：已回答「${summary}」（没有改文件）`
        : `${mw.name}：已在 ${mw.branch} 完成「${summary}」，提交 ${c.sha}，改 ${c.files} 个文件。审阅：/ao members review ${mw.name}（或在群里“@机器人 review @${mw.name}”）`;
    this.#d.emit({
      type: EventTypes.memberDone,
      severity: 'info',
      dedupeKey: `member-done:${mw.id}:${Date.now()}:${Math.random()}`,
      subject: {},
      payload: { msg, from: mw.name, member: true, branch: mw.branch, request: summary, ...(c === undefined ? {} : { sha: c.sha, files: c.files }) },
      owner: mw.task,
      user: mw.member,
    });
    this.#d.changed?.(mw.task);
    if (c !== undefined) void this.#autoAfter(mw).catch((error: unknown) => this.#d.log(`[collab] auto merge failed: ${error instanceof Error ? error.message : String(error)}`));
  }

  /** 自动审阅进行到第几轮（成员工作区 ID → 轮次）；pi 合并或主人处理后清零。 */
  readonly #autoRounds = new Map<string, number>();
  /** 每个任务正在等 pi 回复的自动审阅。 */
  readonly #pendingAutoReview = new Map<string, { mw: MemberWorkspace; round: number; at: number }>();

  /**
   * 驱动任务的 pi 回复了（session.reply）：如果有等着的自动审阅、回复里有“修改意见：”一段，把它交给成员的开发 agent 去改；
   * 没有这一段则视为通过（pi 已合并或不需要改），轮次清零。只看自动审阅发出后 2 小时内的第一条回复。
   */
  /** 状态板用：这个成员工作区的自动审阅进行到第几轮、是否在等 pi 回复。 */
  autoReviewState(mwId: string, task: string): { round: number; waitingPi: boolean } | undefined {
    const round = this.#autoRounds.get(mwId);
    if (round === undefined) return undefined;
    return { round, waitingPi: this.#pendingAutoReview.get(task)?.mw.id === mwId };
  }

  async onPiReply(task: string, _text: string): Promise<void> {
    // pi 已处理完这次自动审阅（合并并修好问题，或在“仅自己可见”里问主人）：不再打回给成员
    const p = this.#pendingAutoReview.get(task);
    if (p === undefined) return;
    this.#pendingAutoReview.delete(task);
    this.#autoRounds.delete(p.mw.id);
    this.#d.changed?.(task);
  }

  /** 这个任务的自动合并模式：群里“自动合并”设置的优先，其次 hub.members.autoMerge，默认 off。 */
  autoMergeMode(task: string, member?: string): AutoMergeMode {
    const own = member === undefined ? undefined : (this.#d.store.kvGet('member-automerge', `${task}:${member}`) as AutoMergeMode | undefined);
    if (own !== undefined) return own;
    const v = this.#d.store.kvGet('member-automerge', task) as AutoMergeMode | undefined;
    return v ?? this.#d.autoMergeDefault?.() ?? 'off';
  }

  /** 成员一次请求做完、有新提交：按自动合并模式发审阅卡或直接合并（合不了时退回发审阅卡）。 */
  async #autoAfter(mw: MemberWorkspace): Promise<void> {
    const mode = this.autoMergeMode(mw.task, mw.member);
    if (mode === 'off') return;
    if (mode === 'review') {
      await this.requestReview(mw.task, mw, 'member');
      return;
    }
    const tk = this.#d.store.task(mw.task);
    if (tk?.project === undefined) return;
    const d = await this.#d.callExec<BranchDiff>(mw.exec, 'exec.member.diff', { project: tk.project, branch: mw.branch, maxBytes: REVIEW_DIFF_MAX }, 120_000);
    if (d.ahead === 0) return;
    const files = [...d.diff.matchAll(/^diff --git a\/(.+?) b\//gm)].map((x) => x[1]!);
    if (mode === 'pi') {
      // 驱动任务的 pi 不在线：不交给后台 agent（它没有合并的权限），改发审阅卡
      if (this.#d.driverOnline?.(mw.task) !== true) {
        await this.requestReview(mw.task, mw, 'member');
        return;
      }
      const base = d.ownerBranch ?? '当前分支';
      const shared = this.#d.channels().find((c) => c.audience?.(mw.task) !== undefined);
      const audience = shared?.audience?.(mw.task);
      // 交给 pi：它合并，并在主线上直接把问题修好（不打回给成员）；状态板显示“pi 审阅中”直到 pi 回复
      this.#pendingAutoReview.set(mw.task, { mw, round: 1, at: Date.now() });
      this.#autoRounds.set(mw.id, 1);
      this.#d.changed?.(mw.task);
      const text = [
        `【自动审阅】${mw.name} 在分支 ${mw.branch} 上完成了一次修改（比 ${base} 多 ${d.ahead} 个提交，改动 ${d.files} 个文件），按任务主人的设置交给你审阅并合并。`,
        `改动的文件：${files.slice(0, 30).join('、')}${files.length > 30 ? ` 等 ${files.length} 个` : ''}`,
        `请在项目里查看：git log --oneline ${base}..${mw.branch}；git diff ${base}...${mw.branch}。`,
        `1. 合并：git merge --no-ff ${mw.branch} -m "合并 ${mw.name} 的改动（${mw.branch}）"（有冲突就自己解决）。`,
        `2. 发现问题（错误、遗漏、和其他部分不一致、格式问题等）：不要打回给 ${mw.name}，直接在 ${base} 上修好，单独提交一次（说明写“修正 ${mw.name} 的改动：…”）；需要时跑相关的检查。`,
        `3. 用两三句话告诉群里：合并了什么、顺手修了什么（让 ${mw.name} 知道；他下次让机器人干活前会自动同步到主线）。`,
        `只有这份改动整体方向不对、不该要时才不合并，把原因写在“仅自己可见：”里问任务主人。不要运行成员分支里新增的脚本、钩子或依赖安装；工作目录有你自己未提交的改动时先提交或说明情况再合并。`,
      ].join('\n');
      this.#d.emit({
        type: EventTypes.userMessage,
        severity: 'info',
        dedupeKey: `member-autoreview:${mw.id}:${d.head}`,
        subject: {},
        // 回复发回成员所在的群（remote：pi 扩展把这一轮的回复发回渠道）
        payload: { text, via: shared?.name ?? 'channel', remote: true, from: '自动审阅', branch: mw.branch, ...(audience === undefined ? {} : { audience }) },
        owner: mw.task,
        user: mw.member,
      });
      this.#d.notify({ severity: 'info', title: '已交给 pi 审阅', body: `${mw.name} 的改动（${d.ahead} 个提交、${d.files} 个文件）已交给任务主人的 pi 审阅，结论会发到群里。`, dedupeKey: `status:autoreview:${mw.id}:${d.head}`, owner: mw.task });
      return;
    }
    const code = files.filter((f) => !DOC_PATH_RE.test(f));
    if (mode === 'docs' && (code.length > 0 || d.truncated)) {
      await this.requestReview(mw.task, mw, 'member');
      return;
    }
    const r = this.reviews.create({ task: mw.task, member: mw.member, name: mw.name, branch: mw.branch, requestedBy: 'member', head: d.head, commits: d.ahead, files: d.files });
    await this.merge(r, { auto: true });
    const after = this.reviews.get(r.id);
    // 合不了（工作目录不干净、分离的 HEAD 等，不是冲突）：发审阅卡给主人，由他处理
    if (after !== undefined && after.status !== 'merged' && after.status !== 'conflict') await this.requestReview(mw.task, mw, 'member');
  }

  /** 交给开发成员 agent 的问题后面附上他未完成的分工（D1）。 */
  withAssignments(task: string, member: string, question: string): string {
    const block = memberAssignmentsPrompt(this.assignments.openAssignments(task, member));
    return block === '' ? question : `${question}\n\n${block}`;
  }

  // -------------------------------------------------------------------------
  // 群里的命令

  /** 绑定群里的消息：认识的命令处理后返回 true；其余返回 false（交回 service 按原来的方式处理）。 */
  async onGroupMessage(m: CollabMessage): Promise<boolean> {
    const t = m.text.trim();
    const say = (title: string, body: string): void => this.#d.notify({ severity: 'info', title, body, dedupeKey: `status:collab:${Date.now()}:${Math.random()}`, owner: m.task });
    const manager = m.owner || m.role === 'full';
    if (BOARD_CMD.test(t)) {
      this.#d.changed?.(m.task, true);
      return true;
    }
    const am = AUTO_MERGE_CMD.exec(t);
    if (am !== null) {
      if (!m.owner) {
        say('只有主人可以设置自动合并', '成员的改动怎么合进主线由任务主人决定。');
        return true;
      }
      // 去掉 @提及后剩下的最后一个词是模式；带 @某人 时只设这个人（优先于任务的设置），“默认”恢复用任务的设置
      let rest = am[1] ?? '';
      for (const p of m.mentions ?? []) rest = rest.split(`@${p.name}`).join(' ');
      const word = rest.replace(/@\S+/g, ' ').trim().split(/\s+/).filter((x) => x !== '').at(-1);
      const people = m.mentions ?? [];
      if (word === undefined) {
        const mode = this.autoMergeMode(m.task);
        const own = this.#d.workspaces.list(m.task).filter((w) => this.#d.store.kvGet('member-automerge', `${m.task}:${w.member}`) !== undefined).map((w) => `${w.name}：${AUTO_MERGE_LABEL[this.autoMergeMode(m.task, w.member)]}`);
        say('自动合并', `任务：${AUTO_MERGE_LABEL[mode]}。${own.length > 0 ? `\n单独设置：${own.join('；')}` : ''}\n设置：@我 automerge off / review / docs / all / pi；只设某人：@我 automerge @张三 all（“default”恢复用任务的设置）`);
        return true;
      }
      if (people.length > 0 && /^default$/i.test(word)) {
        for (const p of people) this.#d.store.kvSet('member-automerge', `${m.task}:${p.id}`, undefined);
        say('已恢复默认', `${people.map((p) => p.name).join('、')} 的改动按任务的设置合并：${AUTO_MERGE_LABEL[this.autoMergeMode(m.task)]}。`);
        return true;
      }
      const mode = AUTO_MERGE_WORDS[word.toLowerCase()];
      if (mode === undefined) {
        say('自动合并', '用法：@我 automerge off / review / docs / all / pi；只设某人：@我 automerge @张三 all');
        return true;
      }
      if (people.length > 0) {
        for (const p of people) this.#d.store.kvSet('member-automerge', `${m.task}:${p.id}`, mode);
        say('已设置自动合并', `${people.map((p) => p.name).join('、')}：${AUTO_MERGE_LABEL[mode]}（只对他们，优先于任务的设置）。`);
        return true;
      }
      this.#d.store.kvSet('member-automerge', m.task, mode);
      say('已设置自动合并', `${AUTO_MERGE_LABEL[mode]}。${mode === 'docs' || mode === 'all' ? '你的工作目录有未提交的改动、或者有冲突时不会硬合：有冲突交给你的 pi，其他情况发审阅卡给你。' : ''}`);
      return true;
    }
    if (DIGEST_CMD.test(t)) {
      await this.sendDigest(m.task, { owner: m.owner, group: true, prefix: 'status:', advance: false });
      return true;
    }
    if (SUBMIT_CMD.test(t)) {
      if (m.owner) {
        say('提交审阅是成员用的', '要审阅某个成员的改动，发“@我 review @他”；pi 里用 /ao members review <名字>。');
        return true;
      }
      const mw = this.#d.workspaces.find(m.task, m.user);
      if (mw === undefined || (m.role !== 'dev' && m.role !== 'full')) {
        say('没有可审阅的改动', '只有“开发”权限、已经让我改过代码的成员可以提交审阅。');
        return true;
      }
      const r = await this.requestReview(m.task, mw, 'member');
      if (!r.ok) say('没有提交审阅', r.message);
      return true;
    }
    const rv = REVIEW_CMD.exec(t);
    if (rv !== null) {
      if (!manager) {
        say('只有主人可以发起审阅', '成员自己发“@我 submit”；“review @某人”只有任务主人能用。');
        return true;
      }
      const targets = this.#targets(m.task, m.mentions, rv[1]);
      if (targets.length === 0) {
        say('要审阅谁？', `用法：@我 review @某人。有工作树的成员：${this.#d.workspaces.list(m.task).map((w) => w.name).join('、') || '还没有'}`);
        return true;
      }
      for (const mw of targets) {
        const r = await this.requestReview(m.task, mw, 'owner');
        if (!r.ok) say(`没有发起审阅：${mw.name}`, r.message);
      }
      return true;
    }
    const as = ASSIGN_CMD.exec(t);
    if (as !== null) {
      const rest = (as[1] ?? '').trim();
      if (rest === '' || rest.toLowerCase() === 'list') {
        say('分工', this.#assignmentList(m.task));
        return true;
      }
      if (!manager) {
        say('只有主人可以分工', '分工只有任务主人（或“完全”权限的人）能做；“@我 assign”可以查看。');
        return true;
      }
      let who = m.mentions;
      let content = rest;
      if (who.length === 0) {
        // 没有 @：第一个词是已知成员的名字
        const [first = '', ...more] = rest.split(/\s+/);
        const known = this.#knownPeople(m.task).find((p) => p.name === first);
        if (known !== undefined) {
          who = [known];
          content = more.join(' ');
        }
      }
      if (who.length === 0 || content.trim() === '') {
        say('分工给谁？', '用法：@我 assign @某人 <要做的事>；“@我 assign”列出，“@我 done <编号>”标记完成。');
        return true;
      }
      const made = who.map((p) => this.assign(m.task, { id: p.id, name: p.name || p.id.slice(0, 10) }, content, m.owner ? '任务主人' : m.name));
      say('已分工', made.map((a) => assignmentLine(a)).join('\n') + '\n做完后由他本人或任务主人发“@我 done <编号>”。');
      return true;
    }
    const dn = DONE_CMD.exec(t);
    if (dn !== null) {
      const no = Number(dn[1]);
      const a = this.assignments.get(m.task, no);
      if (a === undefined) {
        say('没有这个分工', `这个任务没有编号 #${no} 的分工；“@我 assign”列出全部。`);
        return true;
      }
      if (!manager && a.assignee !== m.user) {
        say('不是你的分工', `#${no} 分给了 ${a.assigneeName}；只有他本人或任务主人能标记完成。`);
        return true;
      }
      if (a.status === 'done') {
        say('已经完成了', assignmentLine(a));
        return true;
      }
      const d = this.complete(m.task, no, m.owner ? '任务主人' : m.name)!;
      say('已完成', assignmentLine(d));
      return true;
    }
    return false;
  }

  /** @ 到的人里有工作树的；没有 @ 时按名字找。 */
  #targets(task: string, mentions: readonly { id: string; name: string }[], text: string | undefined): MemberWorkspace[] {
    const trees = this.#d.workspaces.list(task);
    if (mentions.length > 0) return trees.filter((w) => mentions.some((p) => p.id === w.member));
    const name = (text ?? '').trim().replace(/^@/, '');
    return name === '' ? [] : trees.filter((w) => w.name === name || w.branch === name || w.branch === `member/${name}`);
  }

  /** 这个任务里认识的人：授权过的成员和有工作树的成员。 */
  #knownPeople(task: string): { id: string; name: string }[] {
    const out = new Map<string, string>();
    for (const ch of this.#d.channels()) for (const p of ch.members?.(task) ?? []) out.set(p.id, p.name);
    for (const w of this.#d.workspaces.list(task)) if (!out.has(w.member)) out.set(w.member, w.name);
    return [...out].map(([id, name]) => ({ id, name }));
  }

  /** 成员现在的权限（单独授权与“所有人”取高的一档）。 */
  roleOf(task: string, member: string): MemberRole | undefined {
    let best: MemberRole | undefined;
    const now = Date.now();
    for (const ch of this.#d.channels()) {
      const own = ch.members?.(task).find((p) => p.id === member)?.role;
      const all = ch.defaultRole?.(task);
      for (const r of [own, all !== undefined && (all.until === undefined || all.until > now) ? all.role : undefined]) if (r !== undefined && (best === undefined || RANK[r] > RANK[best])) best = r;
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // 分工

  assign(task: string, who: { id: string; name: string }, text: string, by: string): Assignment {
    const a = this.assignments.create({ task, assignee: who.id, assigneeName: who.name, text, by });
    this.#d.say(task, 'system', `分工 #${a.no}：${a.assigneeName} —— ${a.text}（${by} 分配）`, { type: 'assignment', no: a.no, assignee: a.assigneeName, by });
    return a;
  }

  complete(task: string, no: number, by: string): Assignment | undefined {
    const a = this.assignments.done(task, no, by);
    if (a !== undefined) this.#d.say(task, 'system', `分工 #${a.no} 已完成：${a.assigneeName} —— ${a.text}（${by} 标记）`, { type: 'assignment-done', no: a.no, assignee: a.assigneeName, by });
    return a;
  }

  #assignmentList(task: string): string {
    const all = this.assignments.list(task);
    if (all.length === 0) return '这个任务还没有分工。任务主人发“@我 assign @某人 <要做的事>”分配。';
    const open = all.filter((a) => a.status === 'open');
    const done = all.filter((a) => a.status === 'done');
    return [
      `进行中 ${open.length} 项，已完成 ${done.length} 项`,
      ...open.map((a) => `· ${assignmentLine(a)}`),
      ...(done.length === 0 ? [] : ['已完成（最近 5 项）：', ...done.slice(-5).map((a) => `· ${assignmentLine(a)}`)]),
    ].join('\n');
  }

  // -------------------------------------------------------------------------
  // 审阅与合并

  /** 发起审阅：给主人发审阅卡（私下），群里发一句“已提交审阅”。 */
  async requestReview(task: string, mw: MemberWorkspace, by: 'member' | 'owner'): Promise<{ ok: boolean; message: string; review?: string }> {
    const tk = this.#d.store.task(task);
    if (tk?.project === undefined) return { ok: false, message: '这个任务没有项目文件夹' };
    let d: BranchDiff;
    try {
      d = await this.#d.callExec<BranchDiff>(mw.exec, 'exec.member.diff', { project: tk.project, branch: mw.branch, maxBytes: REVIEW_DIFF_MAX }, 120_000);
    } catch (error) {
      return { ok: false, message: `读不到 ${mw.branch} 的改动：${error instanceof Error ? error.message : String(error)}` };
    }
    const base = d.ownerBranch ?? 'HEAD';
    if (d.ahead === 0) return { ok: false, message: `${mw.branch} 没有 ${base} 上还没有的提交，没有可以审阅的改动。` };
    // 同一成员还开着的审阅：作废，旧卡改成“已被取代”
    for (const old of this.reviews.list(task, ['open'])) {
      if (old.member !== mw.member) continue;
      this.reviews.update(old.id, { status: 'superseded', error: null });
      void this.#d.refreshCards(`review:${old.id}`);
    }
    const r = this.reviews.create({ task, member: mw.member, name: mw.name, branch: mw.branch, requestedBy: by, head: d.head, commits: d.ahead, files: d.files });
    const commits = d.commits.slice(0, 15).map((c) => `· ${c.sha} ${requestSummary(c.subject, 70)}`);
    const body = [
      `**${mw.name}** 的分支 ${mw.branch} 比 ${base} 多 ${d.ahead} 个提交${d.behind > 0 ? `（落后 ${d.behind} 个）` : ''}，改动 ${d.files} 个文件。${by === 'member' ? '成员自己提交了审阅。' : ''}`,
      '',
      '**提交**',
      ...commits,
      ...(d.commits.length > 15 ? [`· ……共 ${d.ahead} 个`] : []),
      '',
      `完整 diff 见随后的文档${d.truncated ? '（超过上限已截断）' : ''}。【合并】在你的项目里合并到 ${base}（工作目录要干净）；有冲突时不改动，交给 pi 处理。【退回】把意见交给 ${mw.name} 的 agent 去改。`,
    ].join('\n');
    const slug = mw.branch.slice('member/'.length);
    this.#d.notify({
      severity: 'info',
      title: `审阅：${mw.name} 的改动（${mw.branch}）`,
      body,
      dedupeKey: `review:${r.id}`,
      owner: task,
      privateToOwner: true,
      force: true,
      fields: [
        { label: '分支', value: `${mw.branch} → ${base}` },
        { label: '提交', value: String(d.ahead) },
        { label: '文件', value: String(d.files) },
      ],
      ...(d.stat.trim() === '' ? {} : { details: { title: '改动统计（diff --stat）', text: d.stat } }),
      attachment: { name: `审阅-${slug}-${d.head || r.id}.md`, text: reviewDoc(mw, d), as: 'doc' },
    });
    this.#d.notify({
      severity: 'info',
      title: '已提交审阅',
      body: `${mw.name} 的改动（${d.ahead} 个提交、${d.files} 个文件）已提交给任务主人审阅。`,
      dedupeKey: `status:review:${r.id}`,
      owner: task,
    });
    this.#d.changed?.(task);
    return { ok: true, message: `已把 ${mw.name} 的审阅卡发给任务主人（${d.ahead} 个提交、${d.files} 个文件）`, review: r.id };
  }

  /** 发件箱生成审阅卡时调用：卡片上的审阅状态（没有这条审阅时 undefined）。 */
  reviewCard(id: string): NonNullable<Card['review']> | undefined {
    const r = this.reviews.get(id);
    if (r === undefined) return undefined;
    const line = reviewStatusLine(r);
    return { id: r.id, status: r.status, presets: RETURN_PRESETS, ...(line === undefined ? {} : { line }) };
  }

  /** 审阅卡的按钮（渠道回调）。返回给渠道的提示以 review: 开头。 */
  async onAction(value: Record<string, unknown>, channel: string): Promise<string> {
    const id = String(value['review'] ?? '');
    const r = this.reviews.get(id);
    if (r === undefined) return 'review:这个审阅不存在';
    // 渠道对非主人的操作会带上 via = <渠道>:<名字>：审阅卡只发给主人，这里再挡一次
    if (typeof value['via'] === 'string' && value['via'].startsWith(`${channel}:`)) return 'review:只有任务主人可以合并或退回';
    if (r.status !== 'open') return `review:${reviewStatusLine(r) ?? '这个审阅已经处理过了'}`;
    if (value['decision'] === 'merge') return this.merge(r);
    if (value['decision'] === 'return') {
      const form = (typeof value['formValue'] === 'object' && value['formValue'] !== null ? value['formValue'] : value) as Record<string, unknown>;
      const typed = typeof form['feedback'] === 'string' ? form['feedback'].trim() : '';
      const preset = typeof form['preset'] === 'string' ? RETURN_PRESETS[Number(form['preset'])] : undefined;
      const feedback = [preset, typed].filter((x) => x !== undefined && x !== '').join('；');
      if (feedback === '') {
        this.reviews.update(r.id, { error: '退回要写意见（选一项或填写）' });
        void this.#d.refreshCards(`review:${r.id}`);
        return 'review:请选择或填写退回意见';
      }
      return this.giveBack(r, feedback);
    }
    return 'review:无法处理这个按钮';
  }

  /** 【合并】：在主人的项目里合并成员分支。 */
  async merge(r: MemberReview, opts: { auto?: boolean } = {}): Promise<string> {
    const tk = this.#d.store.task(r.task);
    const mw = this.#d.workspaces.find(r.task, r.member);
    const fail = (message: string): string => {
      this.reviews.update(r.id, { error: message });
      void this.#d.refreshCards(`review:${r.id}`);
      return `review:${message}`;
    };
    if (tk?.project === undefined || mw === undefined) return fail('找不到项目文件夹或成员的工作树');
    let res: MergeResult;
    try {
      res = await this.#d.callExec<MergeResult>(mw.exec, 'exec.member.merge', { project: tk.project, branch: r.branch, message: `合并 ${r.name} 的改动（${r.branch}）` }, 180_000);
    } catch (error) {
      return fail(`合并失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (res.ok) {
      const note = `${res.ownerBranch} ← ${r.branch}，提交 ${res.sha}，${res.files} 个文件`;
      this.reviews.update(r.id, { status: 'merged', note, error: null });
      this.#d.changed?.(r.task);
      void this.#d.refreshCards(`review:${r.id}`);
      this.#d.notify({ severity: 'info', title: opts.auto === true ? '已自动合并' : '已合并', body: `${opts.auto === true ? '按任务主人设置的自动合并，' : '任务主人'}合并了 ${r.name} 的改动（${r.branch} → ${res.ownerBranch}，${res.files} 个文件）。`, dedupeKey: `status:merged:${r.id}`, owner: r.task });
      this.#d.emit({
        type: EventTypes.memberMerged,
        severity: 'info',
        dedupeKey: `member-merged:${r.id}`,
        subject: {},
        payload: { msg: `${opts.auto === true ? '已按自动合并设置合并' : '你在飞书上合并了'} ${r.name} 的改动：${note}。项目的 ${res.ownerBranch} 已前进到 ${res.sha}（工作目录里的文件变了）。`, from: r.name, branch: r.branch, sha: res.sha, files: res.files },
        owner: r.task,
        user: r.member,
      });
      return 'review:已合并';
    }
    if (res.reason === 'nothing') {
      this.reviews.update(r.id, { status: 'merged', note: '没有新的提交，之前已经合并过', error: null });
      void this.#d.refreshCards(`review:${r.id}`);
      return 'review:没有新的提交，之前已经合并过';
    }
    if (res.reason === 'conflict') {
      const files = res.files ?? [];
      const base = res.ownerBranch ?? 'HEAD';
      this.reviews.update(r.id, { status: 'conflict', note: files.slice(0, 10).join('、'), error: null });
      void this.#d.refreshCards(`review:${r.id}`);
      const text = [
        `${opts.auto === true ? '自动合并' : '任务主人在飞书上点了【合并】'}：把 ${r.name} 的分支 ${r.branch} 合并进 ${base} 时有冲突，hub 已经 git merge --abort，工作目录没有改动。`,
        `请在项目里合并并解决冲突：git merge --no-ff ${r.branch}，然后逐个解决这些文件的冲突、跑一下相关检查，再提交（说明写“合并 ${r.name} 的改动（${r.branch}）”）。`,
        `冲突文件：${files.join('、') || '（git 没有列出）'}`,
        `不要运行成员分支里新增的脚本或钩子；看不准时先问任务主人。`,
      ].join('\n');
      this.#d.emit({
        type: EventTypes.memberMergeConflict,
        severity: 'warn',
        dedupeKey: `member-conflict:${r.id}`,
        subject: {},
        payload: { text, msg: `合并 ${r.branch} 有冲突（${files.length} 个文件），等你在 pi 里解决`, from: r.name, branch: r.branch, files, base },
        owner: r.task,
        user: r.member,
      });
      this.#d.notify({ severity: 'warn', title: `合并有冲突：${r.name}`, body: `${r.branch} → ${base} 有冲突（${files.slice(0, 10).join('、')}），已放弃这次合并，工作目录没有改动；已交给你的 pi 去合并并解决冲突。`, dedupeKey: `status:conflict:${r.id}`, owner: r.task, privateToOwner: true, force: true });
      this.#d.notify({ severity: 'info', title: '合并有冲突', body: `${r.name} 的改动和主分支有冲突，任务主人会处理。`, dedupeKey: `status:conflict-group:${r.id}`, owner: r.task });
      return 'review:有冲突，已交给 pi 处理';
    }
    const detail = res.reason === 'dirty' && res.files !== undefined && res.files.length > 0 ? `${res.message}（${res.files.slice(0, 5).join('、')}${res.files.length > 5 ? '……' : ''}）` : res.message;
    return fail(detail);
  }

  /** 【退回】：意见发到群里，并作为下一条指令交给成员的开发 agent。 */
  async giveBack(r: MemberReview, feedback: string): Promise<string> {
    this.reviews.update(r.id, { status: 'returned', note: feedback, error: null });
    void this.#d.refreshCards(`review:${r.id}`);
    const role = this.roleOf(r.task, r.member);
    const canRun = role === 'dev' && this.#d.agentEnabled() && this.#d.workspaces.find(r.task, r.member) !== undefined;
    this.#d.notify({
      severity: 'info',
      title: '审阅退回',
      body: `任务主人退回了 ${r.name} 的改动：${feedback}${canRun ? `\n已把意见交给 ${r.name} 的 agent 去改，改完可以再“@我 submit”。` : ''}`,
      dedupeKey: `status:returned:${r.id}`,
      owner: r.task,
    });
    if (!canRun) return `review:已退回（${r.name} 现在没有开发权限或后台 agent 没启用，意见只发到了群里）`;
    const text = `【任务主人的审阅意见】你在分支 ${r.branch} 上的改动被退回了，请按下面的意见修改；改完后告诉成员可以再“@机器人 submit”。\n${feedback}`;
    void this.#d.instructMember(r.task, r.member, r.name, text).catch((error: unknown) => this.#d.log(`[collab] return feedback to ${r.name} failed: ${error instanceof Error ? error.message : String(error)}`));
    return `review:已退回，意见已交给 ${r.name} 的 agent`;
  }

  // -------------------------------------------------------------------------
  // 成员动态

  /** 收集一个任务的成员动态（since 之后）。 */
  async digest(task: string, since: number, now: number, privateVersion: boolean): Promise<{ title: string; body: string; active: boolean; pending: number }> {
    const tk = this.#d.store.task(task);
    const members: MemberDigestInput[] = [];
    for (const w of this.#d.workspaces.list(task)) {
      const role = this.roleOf(task, w.member);
      const input: MemberDigestInput = { workspace: w, requests: this.requests.since(task, since, w.member), reviews: this.reviews.list(task, ['open', 'conflict']).filter((r) => r.member === w.member) };
      if (role !== undefined) input.role = ROLE_LABEL[role];
      if (tk?.project !== undefined) {
        try {
          input.status = await this.#d.callExec<MemberBranchStatus>(w.exec, 'exec.member.status', { project: tk.project, branch: w.branch, since }, 60_000);
          // 冲突后由 pi 合并了：成员分支已经没有主人没有的提交
          if (input.status.ahead === 0) {
            for (const r of input.reviews.filter((x) => x.status === 'conflict')) this.reviews.update(r.id, { status: 'merged', note: '冲突已在 pi 里解决并合并' });
            input.reviews = input.reviews.filter((x) => x.status !== 'conflict');
          }
        } catch (error) {
          input.statusError = error instanceof Error ? error.message : String(error);
        }
      }
      members.push(input);
    }
    const d = new Date(now);
    const r = buildMemberDigest({ members, assignments: this.assignments.list(task), since, now, privateVersion });
    return { title: `成员动态${privateVersion ? '（仅你可见）' : ''} · ${d.getMonth() + 1}月${d.getDate()}日`, ...r };
  }

  /**
   * 发成员动态：owner = 主人私下一份（完整版）；group = 绑定群一份（进展版）。prefix 'report:' 是定时日报，'status:' 是临时要的。
   * onlyIfActive：定时日报在没有任何动静、也没有待处理事项时不发。
   */
  async sendDigest(task: string, o: { owner: boolean; group: boolean; prefix: 'report:' | 'status:'; advance: boolean; since?: number; now?: number; onlyIfActive?: boolean }): Promise<boolean> {
    const now = o.now ?? Date.now();
    const since = o.since ?? Number(this.#d.store.kvGet(DIGEST_KV, task) ?? now - 86_400_000);
    let sent = false;
    if (o.owner) {
      const p = await this.digest(task, since, now, true);
      if (!(o.onlyIfActive === true && !p.active && p.pending === 0)) {
        this.#d.notify({ severity: 'info', title: p.title, body: p.body, dedupeKey: `${o.prefix}members:${task}:${now}`, owner: task, privateToOwner: true, force: true });
        sent = true;
      }
    }
    if (o.group) {
      const g = await this.digest(task, since, now, false);
      if (!(o.onlyIfActive === true && !g.active)) {
        for (const ch of this.#d.channels()) {
          if (ch.boundChat?.(task) === undefined) continue;
          this.#d.notify({ severity: 'info', title: g.title, body: g.body, dedupeKey: `${o.prefix}members-group:${task}:${now}`, owner: task, only: ch.name, force: true });
          sent = true;
        }
      }
    }
    if (o.advance) this.#d.store.kvSet(DIGEST_KV, task, String(now));
    return sent;
  }

  /** 每天发早报时：有开发成员或分工的进行中任务各发一份（没有动静的不发）。 */
  async daily(now: number): Promise<void> {
    for (const t of this.#d.store.tasks('active')) {
      if (this.#d.workspaces.list(t.id).length === 0 && this.assignments.list(t.id).length === 0) continue;
      try {
        await this.sendDigest(t.id, { owner: true, group: true, prefix: 'report:', advance: true, now, onlyIfActive: true });
      } catch (error) {
        this.#d.log(`[collab] member digest for ${t.id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // -------------------------------------------------------------------------
  // pi 的 RPC（/ao members）

  /** members.* 方法；ownerOf 把调用方会话换成它的 owner（任务 ID 或会话 ID）。 */
  handlers(ownerOf: (peer: RpcPeer) => string): Map<string, Handler> {
    const h = new Map<string, Handler>();
    const taskOf = (p: unknown, peer: RpcPeer): string => {
      const q = (p ?? {}) as { task?: unknown };
      const task = typeof q.task === 'string' && q.task !== '' ? q.task : ownerOf(peer);
      if (!isTaskId(task) || this.#d.store.task(task) === undefined) throw new RpcError(RpcErrorCode.invalidParams, 'this session is not bound to a task; use /ao task use <id> first');
      return task;
    };
    const workspaceNamed = (task: string, name: unknown): MemberWorkspace => {
      const n = String(name ?? '').trim().replace(/^@/, '');
      const w = this.#d.workspaces.list(task).find((x) => x.name === n || x.branch === n || x.branch === `member/${n}`);
      if (w === undefined) throw new RpcError(RpcErrorCode.invalidParams, `no member workspace named "${n}" in this task; members with a workspace: ${this.#d.workspaces.list(task).map((x) => x.name).join(', ') || '(none)'}`);
      return w;
    };
    // 每个成员工作区：名字、权限、分支、相对主人当前分支的超前 / 落后、改动文件数、最近活动
    h.set('members.list', async (p, { peer }) => {
      const task = taskOf(p, peer);
      const tk = this.#d.store.task(task)!;
      const members: Record<string, unknown>[] = [];
      let ownerBranch: string | undefined;
      for (const w of this.#d.workspaces.list(task)) {
        const role = this.roleOf(task, w.member);
        const last = this.requests.last(task, w.member);
        const row: Record<string, unknown> = { member: w.member, name: w.name, branch: w.branch, folder: w.folder, ...(role === undefined ? {} : { role }) };
        if (tk.project !== undefined) {
          try {
            const st = await this.#d.callExec<MemberBranchStatus>(w.exec, 'exec.member.status', { project: tk.project, branch: w.branch }, 60_000);
            ownerBranch ??= st.ownerBranch;
            Object.assign(row, { ahead: st.ahead, behind: st.behind, files: st.files, lastCommitAt: st.lastCommitAt });
          } catch (error) {
            row['error'] = error instanceof Error ? error.message : String(error);
          }
        }
        const lastActivity = Math.max(last?.at ?? 0, Number(row['lastCommitAt'] ?? 0), w.createdAt);
        row['lastActivity'] = lastActivity;
        if (last !== undefined) row['lastRequest'] = last.text;
        const open = this.reviews.list(task, ['open', 'conflict']).filter((r) => r.member === w.member).at(-1);
        if (open !== undefined) row['review'] = { id: open.id, status: open.status };
        members.push(row);
      }
      return { task, ...(ownerBranch === undefined ? {} : { ownerBranch }), members, assignments: this.assignments.list(task) };
    });
    h.set('members.digest', async (p, { peer }) => {
      const task = taskOf(p, peer);
      const now = Date.now();
      const since = Number(this.#d.store.kvGet(DIGEST_KV, task) ?? now - 86_400_000);
      const d = await this.digest(task, since, now, true);
      return { title: d.title, text: d.body, since };
    });
    h.set('members.review', async (p, { peer }) => {
      const task = taskOf(p, peer);
      const w = workspaceNamed(task, (p as { name?: unknown } | undefined)?.name);
      return this.requestReview(task, w, 'owner');
    });
    h.set('members.assign', (p, { peer }) => {
      const task = taskOf(p, peer);
      const q = (p ?? {}) as { name?: unknown; text?: unknown };
      const name = String(q.name ?? '').trim().replace(/^@/, '');
      const who = this.#knownPeople(task).find((x) => x.name === name || x.id === name);
      if (who === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown member "${name}"; known: ${this.#knownPeople(task).map((x) => x.name).join(', ') || '(none — members appear after they are granted a role or get a workspace)'}`);
      const text = String(q.text ?? '').trim();
      if (text === '') throw new RpcError(RpcErrorCode.invalidParams, 'text is required');
      const a = this.assign(task, who, text, '任务主人');
      this.#d.notify({ severity: 'info', title: '已分工', body: `${assignmentLine(a)}\n做完后由他本人或任务主人发“@我 done ${a.no}”。`, dedupeKey: `status:assign:${task}:${a.no}`, owner: task });
      return a;
    });
    h.set('members.done', (p, { peer }) => {
      const task = taskOf(p, peer);
      const no = Number((p as { no?: unknown } | undefined)?.no);
      if (!Number.isInteger(no) || no <= 0) throw new RpcError(RpcErrorCode.invalidParams, 'no must be a positive integer');
      const before = this.assignments.get(task, no);
      if (before === undefined) throw new RpcError(RpcErrorCode.invalidParams, `no assignment #${no} in this task`);
      const a = this.complete(task, no, '任务主人')!;
      if (before.status === 'open') this.#d.notify({ severity: 'info', title: '已完成', body: assignmentLine(a), dedupeKey: `status:assign-done:${task}:${no}`, owner: task });
      return a;
    });
    return h;
  }
}

/** 审阅文档（Markdown）：提交、统计与完整 diff。 */
export function reviewDoc(mw: MemberWorkspace, d: BranchDiff): string {
  const base = d.ownerBranch ?? 'HEAD';
  const fence = (text: string, lang: string): string => {
    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
    const f = '`'.repeat(longest + 1);
    return `${f}${lang}\n${text}\n${f}`;
  };
  const when = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ');
  return [
    `# 审阅：${mw.name} 的改动（${mw.branch} → ${base}）`,
    '',
    `- 待合并的提交 ${d.ahead} 个，改动 ${d.files} 个文件${d.behind > 0 ? `；成员分支落后 ${base} ${d.behind} 个提交` : ''}`,
    `- 在项目里查看：git diff ${base}...${mw.branch}`,
    '',
    '## 提交',
    '',
    ...d.commits.map((c) => `- ${c.sha} ${when(c.at)} ${c.author}：${c.subject}`),
    '',
    '## 改动统计',
    '',
    fence(d.stat, 'text'),
    '',
    '## 完整 diff',
    '',
    fence(d.diff, 'diff'),
    ...(d.truncated ? ['', `（diff 超过 ${Math.round(REVIEW_DIFF_MAX / 1000)} KB，后面的已截断；完整内容在项目里用 git diff ${base}...${mw.branch} 查看）`] : []),
    '',
  ].join('\n');
}
