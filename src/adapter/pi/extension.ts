// pi 扩展：ao_* 工具、/ao 命令、事件投递、状态栏与小部件（design.md §11.3、§18）。

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Type, type TSchema } from 'typebox';
import { HubClient } from '../../client/hub-client.ts';
import { defaultHome, loadClientConfig } from '../../kernel/common/config.ts';
import { docImages, shareablePath } from '../../kernel/common/shareable.ts';
import { approvalLines, APPROVAL_FIELD_MAX, APPROVAL_TITLE_MAX } from '../../kernel/hub/approval-text.ts';
import { wantsWake, type AoEvent } from '../../kernel/domain/event.ts';
import { eventDetailText, eventOneLiner, renderEventBatch, renderJobDetail, renderJobList, statusLine, statusWidget, toolProgressText, type JobSummary, type Paint } from './format.ts';
import { openPanel } from './panel.ts';
import { renderTerminalText } from './term-render.ts';
import { packageRoot } from '../../runtime/paths.ts';
import { formatAgentStatus, formatMoveResult } from './agent-view.ts';
import { membersCommand, MEMBERS_USAGE } from './members-command.ts';
import { piSetupCommand } from './setup-command.ts';
import { aoCompletions, type DynamicKind, type Lookup } from './completions.ts';
import { localDaemon, setupChannelError } from '../../runtime/setup/cli-setup.ts';
import { ensureWorktree, repoTop } from './worktree.ts';

const MESSAGE_TYPE = 'ao-events';
const DIGEST_TYPE = 'ao-digest';
/** 已在离开期间摘要里提过的待审批（按进程记；见 hello 处理）。 */
const digestedApprovals = new Set<string>();
/** 交给 pi 的一批事件多久没出现在会话里就当作丢了（只在 pi 空闲、没有排队消息时才算：忙时它在队列里等，不是丢了）。 */
const RECEIPT_TIMEOUT_MS = 120_000;
/** 进度上报的最小间隔。 */
const PROGRESS_INTERVAL_MS = 3_000;
/** 一批事件最多附带几张图、每张最大多少字节（常见看图模型单张上限约 5 MB）。 */
const MAX_IMAGES_PER_BATCH = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const VISION_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * 进程里的会话登记表：会话文件 → 会话 ID。pi-subagents 的子 agent 和主 pi 跑在同一个进程里，
 * 子会话文件头部的 parentSession 是主会话文件的路径，据此找到主会话的 ID。
 */
function sessionFiles(): Map<string, string> {
  const g = globalThis as Record<symbol, Map<string, string> | undefined>;
  const key = Symbol.for('pi-always-on:session-files');
  g[key] ??= new Map();
  return g[key]!;
}

/** 会话文件头部（第一行）的会话 ID；读不到时为 undefined。只读前 64 KiB。 */
export function sessionIdOfFile(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const line = buf.subarray(0, n).toString('utf8').split('\n', 1)[0] ?? '';
    const header = JSON.parse(line) as { type?: unknown; id?: unknown };
    return header.type === 'session' && typeof header.id === 'string' ? header.id : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 会话里最近一条 agent 回答的第一句（交接卡的“最近在做”）。 */
function lastAssistantLine(ctx: ExtensionContext): string | undefined {
  const entries = ctx.sessionManager.getEntries() as { type?: string; message?: { role?: string; content?: unknown } }[];
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i]?.message;
    if (entries[i]?.type !== 'message' || m?.role !== 'assistant') continue;
    const text = Array.isArray(m.content) ? (m.content as { type?: string; text?: string }[]).filter((x) => x.type === 'text').map((x) => x.text ?? '').join(' ') : typeof m.content === 'string' ? m.content : '';
    const first = text.replace(/[#*`>]/g, '').split(/\n|。/).map((x) => x.trim()).find((x) => x.length > 0);
    if (first !== undefined) return first.length > 80 ? `${first.slice(0, 79)}…` : first;
  }
  return undefined;
}

/** 飞书上的旁问（像 pi 的 /btw）：btw <问题>。 */
const BTW_RE = /^btw(?:\s+|$)/i;

/** 你（任务主人）从远程渠道（飞书等）发来的消息（不是群成员的留言、不是自动审阅）。 */
function isOwnerFeishuMessage(e: AoEvent): boolean {
  return e.type === 'kernel.user.message' && e.payload['remote'] === true && e.payload['member'] !== true && e.payload['from'] !== '自动审阅';
}

/** 这批事件里你从飞书发来的消息在飞书里的 ID（hub 放在 payload.reply.message）。 */
function replyMessages(events: readonly AoEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type !== 'kernel.user.message' || e.payload['member'] === true) continue;
    const r = e.payload['reply'] as { message?: unknown } | undefined;
    if (typeof r?.message === 'string') out.push(r.message);
  }
  return out;
}

/** 事件里的图片：经 hub 的 media.read 读成 base64（hub 可能在另一台机器上）。读不到的跳过（文字里仍有路径）。 */
async function loadImages(c: HubClient, events: readonly AoEvent[]): Promise<{ type: 'image'; data: string; mimeType: string }[]> {
  const out: { type: 'image'; data: string; mimeType: string }[] = [];
  for (const e of events) {
    if (e.type !== 'kernel.user.message' || !Array.isArray(e.payload['media'])) continue;
    for (const m of e.payload['media'] as { id?: unknown; kind?: unknown; mime?: unknown; size?: unknown }[]) {
      if (out.length >= MAX_IMAGES_PER_BATCH) return out;
      if (m.kind !== 'image' || typeof m.id !== 'string' || !VISION_MIMES.has(String(m.mime)) || Number(m.size) > MAX_IMAGE_BYTES) continue;
      try {
        const r = await c.call<{ data: string; mime: string }>('media.read', { id: m.id });
        out.push({ type: 'image', data: r.data, mimeType: r.mime });
      } catch {
        // 读不到：只留文字里的路径
      }
    }
  }
  return out;
}

const lit = <T extends string>(values: readonly T[]): TSchema => Type.Union(values.map((v) => Type.Literal(v)));

function text(value: string): { content: { type: 'text'; text: string }[]; details: undefined } {
  return { content: [{ type: 'text', text: value }], details: undefined };
}

/** @juicesharp/rpiv-ask-user-question 的公开事件名（rpiv:* 命名空间，名称不会改变）。 */
const ASK_USER_PROMPT_EVENT = 'rpiv:ask-user:prompt';
const ASK_USER_BLOCKED_EVENT = 'rpiv:ask-user:blocked';
const ASK_USER_ANSWER_EVENT = 'rpiv:ask-user:answer';
const ASK_USER_ANSWER_RESULT_EVENT = 'rpiv:ask-user:answer-result';

export default function piAlwaysOn(pi: ExtensionAPI): void {
  const home = defaultHome();
  let client: HubClient | undefined;
  let current: ExtensionContext | undefined;
  let presence: 'present' | 'away' = 'present';
  /** 当前这一轮由你从飞书发来的消息触发：结束后把回复发回飞书。messages：这一轮回答的渠道消息 ID（表情标记、进度卡）。 */
  let feishuReply: { since: number; messages: string[] } | undefined;
  let lastProgressAt = 0;
  let lastAssistantText = '';
  /** 最近一次从飞书收到你的消息的时间；最近一次在终端里输入的时间（“飞书对话状态”的判断用）。 */
  let lastFeishuAt = 0;
  let lastTerminalAt = 0;
  /** 这一轮是你在终端里输入触发的。 */
  let turnFromTerminal = false;
  /** 处于“飞书对话状态”：最近 3 小时内从飞书发过消息、之后没在终端里输入过；或者会话是“离开”。这时事件触发的轮次的回复也发回飞书。 */
  const feishuMode = (): boolean => presence === 'away' || (lastFeishuAt > 0 && lastFeishuAt > lastTerminalAt && Date.now() - lastFeishuAt < 3 * 3_600_000);
  let task: { id: string; title: string; observer: boolean } | undefined;
  let lastAutonomyDraft: Record<string, unknown> | undefined;
  let pumpTimer: NodeJS.Timeout | undefined;
  let statusTimer: NodeJS.Timeout | undefined;
  let pumping = false;
  /** 这个扩展实例跑在助手会话（子 agent）里。 */
  let isHelper = false;
  let myFile: string | undefined;
  /** 这个会话由 /fork、/clone 分出来，已经问过你怎么绑定任务（重连时不再问）。 */
  let forkAsked = false;
  const awaitingReceipt = new Map<string, { ids: string[]; sentAt: number }>();
  /**
   * pi 正忙时领下来、但不交给 pi 的事件（定时器、作业事件等；按事件 ID）：等空闲时一次交给 pi。
   * hub 认领超时后会把它们再给一次，按 ID 去重，所以忙得再久也只投递一次。
   */
  const held = new Map<string, AoEvent>();

  const user = (): string => {
    try {
      return userInfo().username;
    } catch {
      return 'user';
    }
  };

  const need = (): HubClient => {
    if (client === undefined) throw new Error('pi-always-on is not started in this session');
    return client;
  };

  // ---------------------------------------------------------------------------
  // 事件投递：空闲时认领、合并成一条消息、确认会话树中出现后 ack

  const receiptSeen = (ctx: ExtensionContext, batchId: string): boolean => {
    for (const entry of ctx.sessionManager.getEntries()) {
      const e = entry as { type?: string; customType?: string; details?: { batchId?: string } };
      if (e.type === 'custom_message' && e.customType === MESSAGE_TYPE && e.details?.batchId === batchId) return true;
    }
    return false;
  };

  // 并行处理（pi 正忙时你从飞书发来的消息）：用 pi-subagents 在这个会话里起一个后台子 agent，做完把结果发回飞书
  let subagentsReady = false;
  /** 子 agent ID → 这条消息在渠道里的 ID（回复时换“完成”标记、替换进度卡）；btw 的结果不进主会话（认领掉完成通知）。 */
  const parallelReplies = new Map<string, { messages: string[]; btw: boolean }>();
  /**
   * 交给子 agent 处理一条飞书消息。parallel：主 pi 正忙时并行干活（可以改文件）；btw：旁问——只读的子 agent，复制主会话的上下文来回答，
   * 不打断主 pi，结果只发回飞书、不进主会话。
   */
  const spawnParallel = (c: HubClient, batchId: string, e: AoEvent, mode: 'parallel' | 'btw' = 'parallel'): Promise<boolean> =>
    new Promise((resolve) => {
      const events = (pi as { events?: { on(ch: string, h: (d: unknown) => void): () => void; emit(ch: string, d: unknown): void } }).events;
      if (events === undefined) return resolve(false);
      const requestId = `ao-${batchId}-${e.id}`;
      const text = String(e.payload['text'] ?? '').replace(/\s+/g, ' ').trim();
      const question = text.replace(BTW_RE, '').trim();
      const prompt = mode === 'btw' ? [
        `任务主人在飞书上顺便问了一个问题（旁问，像 pi 的 /btw）：${question}`,
        '',
        '你看得到主会话到现在为止的上下文。主 pi 正在继续自己的工作，不要打断它，也不要改任何文件——只读、查看、回答。',
        '你最后一条回答会原样发回飞书：先一句结论，再简短说明依据；手机上看，尽量简短。',
      ].join('\n') : [
        renderEventBatch(`${batchId}-p`, [e]),
        '',
        '你是一个子 agent：任务主人刚从飞书发来上面这条消息，主 pi 这时正忙着别的事，所以由你立刻并行处理。',
        '直接把这件事做完（可以读写项目文件、运行命令）；主 pi 可能同时在改别的文件，动手前先看一眼 git status，避免覆盖它正在改的内容。',
        '你最后一条回答会原样发回飞书（同一个话题或群），按上面 <note> 的要求写：先一句结论，再说明做了什么。',
      ].join('\n');
      let settled = false;
      const off = events.on(`subagents:rpc:spawn:reply:${requestId}`, (reply) => {
        if (settled) return;
        settled = true;
        off();
        const r = (reply ?? {}) as { success?: boolean; data?: { id?: string }; error?: string };
        if (r.success === true && typeof r.data?.id === 'string') {
          parallelReplies.set(r.data.id, { messages: replyMessages([e]), btw: mode === 'btw' });
          resolve(true);
        } else resolve(false);
      });
      events.emit('subagents:rpc:spawn', {
        requestId,
        type: mode === 'btw' ? 'Explore' : 'general-purpose',
        prompt,
        options: mode === 'btw' ? { description: `飞书 btw：${question.slice(0, 40) || '旁问'}`, isBackground: true, bypassQueue: true, inheritContext: true } : { description: `飞书：${text.slice(0, 40) || '新消息'}`, isBackground: true, bypassQueue: true },
      });
      // 没有回应（pi-subagents 没装好）：当作失败，交回主 pi 处理
      setTimeout(() => {
        if (settled) return;
        settled = true;
        off();
        resolve(false);
      }, 5_000).unref?.();
      void c;
    });

  // 飞书上的“model [名字] [effort 级别]”：列出或切换这个会话的模型，结果回复到飞书
  const handleModelCommand = async (ctx: ExtensionContext, c: HubClient, query: string): Promise<void> => {
    const say = (text: string): Promise<unknown> => c.call('session.reply', { text }).catch(() => undefined);
    const cur = ctx.model as { provider?: string; id?: string } | undefined;
    const curName = cur === undefined ? '（未设置）' : `${cur.provider}/${cur.id}`;
    const scoped = (ctx.scopedModels ?? []).map((x) => x.model);
    const available = (scoped.length > 0 ? scoped : ctx.modelRegistry.getAvailable()) as { provider: string; id: string; name?: string; reasoning?: boolean }[];
    const thinkingMatch = /(?:^|\s)effort\s+(off|minimal|low|medium|high|xhigh|max)(?=\s|$)/i.exec(query);
    const q = query.replace(/(?:^|\s)effort(?:\s+\S+)?/i, '').trim().toLowerCase();
    if (q === '' && thinkingMatch === null) {
      const list = available.slice(0, 20).map((m) => `${m.provider}/${m.id}${cur !== undefined && m.provider === cur.provider && m.id === cur.id ? '（当前）' : ''}`);
      await say(`**当前模型**：${curName}，思考 ${pi.getThinkingLevel()}\n\n**可以切换到**：\n${list.map((x) => `· ${x}`).join('\n')}${available.length > 20 ? `\n…共 ${available.length} 个` : ''}\n\n切换：@我 model <名字的一部分> [effort off/low/medium/high/xhigh/max]`);
      return;
    }
    let changed = '';
    if (q !== '') {
      const full = available.filter((m) => `${m.provider}/${m.id}`.toLowerCase() === q);
      const byId = available.filter((m) => m.id.toLowerCase() === q);
      const partial = available.filter((m) => `${m.provider}/${m.id} ${m.name ?? ''}`.toLowerCase().includes(q));
      const hits = full.length > 0 ? full : byId.length > 0 ? byId : partial;
      if (hits.length === 0) {
        await say(`没有找到“${q}”。可以切换到：${available.slice(0, 12).map((m) => `${m.provider}/${m.id}`).join('、')}`);
        return;
      }
      if (hits.length > 1) {
        await say(`“${q}”对应好几个模型，请写得更具体：\n${hits.slice(0, 12).map((m) => `· ${m.provider}/${m.id}`).join('\n')}`);
        return;
      }
      const target = hits[0]!;
      const ok = await pi.setModel(target as Parameters<typeof pi.setModel>[0]);
      if (!ok) {
        await say(`没能切换到 ${target.provider}/${target.id}：这个服务商没有配置密钥。`);
        return;
      }
      changed = `模型 ${curName} → ${target.provider}/${target.id}`;
    }
    if (thinkingMatch !== null) {
      pi.setThinkingLevel(thinkingMatch[1]!.toLowerCase() as Parameters<typeof pi.setThinkingLevel>[0]);
      changed = `${changed}${changed === '' ? '' : '；'}思考 ${pi.getThinkingLevel()}`;
    }
    await say(`已切换：${changed}。只影响这个会话，不改 pi 的默认设置；正在进行的这一轮做完后生效。`);
  };

  // 飞书上请求的 reload：空闲（这一轮做完、没有等着的消息）时执行；扩展命令里才能调用 ctx.reload()，所以经 /ao-reload 命令转一下
  let reloadRequested = false;
  const maybeReload = (ctx: ExtensionContext): void => {
    if (!reloadRequested || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    reloadRequested = false;
    void client?.call('session.reply', { text: '正在重新加载 pi 扩展，稍后自动重新连上。' }).catch(() => undefined);
    pi.sendUserMessage('/ao-reload', { expandPromptTemplates: true });
  };

  const pump = async (): Promise<void> => {
    const ctx = current;
    const c = client;
    if (ctx === undefined || c === undefined || c.state !== 'connected' || pumping) return;
    pumping = true;
    try {
      for (const [batchId, b] of awaitingReceipt) {
        if (receiptSeen(ctx, batchId)) {
          await c.call('events.ack', { ids: b.ids });
          awaitingReceipt.delete(batchId);
        } else if (ctx.isIdle() && !ctx.hasPendingMessages() && Date.now() - b.sentAt > RECEIPT_TIMEOUT_MS) {
          // 空闲、没有排队消息却仍不在会话里：真丢了，hub 会在认领超时后重新投递。
          // 忙时不算超时：followUp 排在队列里，这一轮做完才写进会话（否则每 2 分钟会多排一份副本）
          awaitingReceipt.delete(batchId);
        }
      }
      if (awaitingReceipt.size > 0) return;
      // pi 正忙：没装 pi-subagents 时照旧等它空闲；装了的话先把事件领下来，你从飞书发来的消息交给子 agent 马上并行处理，
      // 其余的（定时器、作业事件……）留在 held，等空闲再交给 pi
      const busy = !ctx.isIdle() || ctx.hasPendingMessages();
      if (busy && !subagentsReady) return;
      const claimed = await c.call<{ batchId: string; events: AoEvent[] }>('events.claim', { limit: 20 });
      const batchId = claimed.batchId;
      const fresh = claimed.events.filter((e) => !held.has(e.id));
      for (const e of claimed.events) if (held.has(e.id)) held.set(e.id, e);
      let events = fresh;
      if (!busy && held.size > 0) {
        events = [...held.values(), ...fresh].sort((a, b) => a.seq - b.seq);
        held.clear();
      }
      if (events.length === 0) return;
      // 飞书上的“模型”：查看或切换这个会话的模型（不交给模型）
      const models = events.filter((e) => e.type === 'kernel.session.model');
      if (models.length > 0) {
        await c.call('events.ack', { ids: models.map((e) => e.id) });
        for (const e of models) if (Date.now() - e.createdAt < 10 * 60_000) await handleModelCommand(ctx, c, String(e.payload['query'] ?? ''));
        events = events.filter((e) => e.type !== 'kernel.session.model');
        if (events.length === 0) return;
      }
      // 飞书上的“reload”：不交给模型；确认收下，等会话空闲时重新加载扩展（10 分钟前的旧请求忽略）
      const reloads = events.filter((e) => e.type === 'kernel.session.reload');
      if (reloads.length > 0) {
        await c.call('events.ack', { ids: reloads.map((e) => e.id) });
        if (reloads.some((e) => Date.now() - e.createdAt < 10 * 60_000)) reloadRequested = true;
        events = events.filter((e) => e.type !== 'kernel.session.reload');
        if (events.length === 0) {
          maybeReload(ctx);
          return;
        }
      }
      // 旁问（btw）：不管主 pi 忙不忙，都交给只读子 agent，不进主会话；pi-subagents 不可用时照常交给主 pi
      if (subagentsReady) {
        const btw = events.filter((e) => isOwnerFeishuMessage(e) && BTW_RE.test(String(e.payload['text'] ?? '').trim()));
        const started: AoEvent[] = [];
        for (const e of btw) if (await spawnParallel(c, batchId, e, 'btw')) started.push(e);
        if (started.length > 0) await c.call('events.ack', { ids: started.map((e) => e.id) });
        events = events.filter((e) => !started.includes(e));
        if (events.length === 0) return;
      }
      if (busy) {
        const mine = events.filter(isOwnerFeishuMessage);
        const started: AoEvent[] = [];
        for (const e of mine) if (await spawnParallel(c, batchId, e)) started.push(e);
        if (started.length > 0) await c.call('events.ack', { ids: started.map((e) => e.id) });
        // 其余的不交给正忙的 pi（排队的消息要等这一轮做完才进会话），先留着
        for (const e of events) if (!started.includes(e)) held.set(e.id, e);
        return;
      }
      const wake = events.some((e) => wantsWake(e));
      // 你从飞书发来的话（不是群成员的留言）：这一轮结束后把 agent 的回复发回飞书
      if (events.some(isOwnerFeishuMessage)) {
        lastFeishuAt = Date.now();
        feishuReply = { since: Date.now(), messages: replyMessages(events) };
        lastAssistantText = '';
      }
      awaitingReceipt.set(batchId, { ids: events.map((e) => e.id), sentAt: Date.now() });
      // 飞书发来的图片：作为图片内容放进这条消息（支持看图的模型能直接看到）；文件只在文字里写路径
      const rendered = renderEventBatch(batchId, events);
      const images = await loadImages(c, events);
      pi.sendMessage(
        { customType: MESSAGE_TYPE, content: images.length === 0 ? rendered : [{ type: 'text', text: rendered }, ...images], display: true, details: { batchId, events } },
        { deliverAs: 'followUp', triggerTurn: wake },
      );
    } catch {
      // 下一次再试
    } finally {
      pumping = false;
      void refreshStatus();
    }
  };

  // ---------------------------------------------------------------------------
  // 状态栏与小部件（有事才显示）

  const refreshStatus = async (): Promise<void> => {
    const ctx = current;
    const c = client;
    if (ctx === undefined || c === undefined || !ctx.hasUI) return;
    const paint: Paint = (color, text) => ctx.ui.theme.fg(color, text);
    const base = { target: c.target, presence, ...(task === undefined ? {} : { task: { title: task.title, observer: task.observer } }) };
    if (c.state !== 'connected') {
      ctx.ui.setStatus('ao', statusLine({ ...base, connected: false, running: 0, failedRecent: 0, approvals: 0 }, paint));
      ctx.ui.setWidget('ao', undefined);
      return;
    }
    try {
      const [groups, approvals, peers] = await Promise.all([
        c.call<{ exec: string; jobs: JobSummary[] }[]>('jobs.list', { limit: 50, scope: 'task' }),
        c.call<{ title: string; id: string }[]>('approvals.list', { status: 'pending', scope: 'task' }),
        c.call<{ name: string; connected: boolean }[]>('peers.list').catch(() => []),
      ]);
      const jobs = groups.flatMap((g) => g.jobs.map((j) => ({ ...j, exec: g.exec })));
      const running = jobs.filter((j) => j.state === 'running' || j.state === 'admitting');
      const hour = Date.now() - 3_600_000;
      const failedRecent = jobs.filter((j) => (j.state === 'failed' || j.state === 'lost') && (j.endedAt ?? 0) > hour).length;
      const offlineExecs = peers.filter((p) => !p.connected).map((p) => p.name);
      ctx.ui.setStatus('ao', statusLine({ ...base, connected: true, running: running.length, failedRecent, approvals: approvals.length, offlineExecs }, paint));
      const formal = running.filter((j) => j.category === 'formal').map((j) => ({ name: j.name, ...(j.startedAt === undefined ? {} : { startedAt: j.startedAt }) }));
      ctx.ui.setWidget('ao', statusWidget({ approvals, formal, now: Date.now() }, paint));
    } catch {
      // 保持上一次显示
    }
  };


  // ---------------------------------------------------------------------------
  // 生命周期

  pi.on('session_start', async (event, ctx) => {
    current = ctx;
    client?.close();
    if (pumpTimer !== undefined) clearInterval(pumpTimer);
    if (statusTimer !== undefined) clearInterval(statusTimer);
    awaitingReceipt.clear();
    held.clear();
    task = undefined;
    forkAsked = false;
    const c = new HubClient(home);
    client = c;
    c.on('events', () => void pump());
    c.on('presence', (p: { presence: 'present' | 'away' }) => {
      presence = p.presence;
      void refreshStatus();
    });
    c.on('hello', (result: { digest?: Record<string, unknown>; task?: { id: string; title: string; observer: boolean; warnings?: string[] }; candidates?: { id: string; title: string; driverLabel?: string; driverOnline: boolean }[]; continuable?: { id: string; title: string }; warnings?: string[] }) => {
      task = result.task === undefined ? undefined : { id: result.task.id, title: result.task.title, observer: result.task.observer };
      for (const w of [...(result.warnings ?? []), ...(result.task?.warnings ?? [])]) ctx.ui.notify(`ao: ${w}`, 'warning');
      // /fork、/clone 分出来的会话：问你接着原任务、新建任务，还是先不绑定（只问一次）
      if (task === undefined && result.continuable !== undefined && !forkAsked) {
        forkAsked = true;
        void chooseForkTask(ctx, c, result.continuable);
      }
      if (task === undefined && (result.candidates?.length ?? 0) > 0) {
        const list = (result.candidates ?? []).map((t) => `  ${t.id}  ${t.title}${t.driverOnline ? `（${t.driverLabel ?? '另一会话'} 正在驱动）` : ''}`).join('\n');
        ctx.ui.notify(`ao: 此目录有进行中的任务，可用 /ao task use <id> 绑定：\n${list}`, 'info');
      }
      const d = result.digest;
      if (d === undefined) return;
      // 同一个 pi 进程里，同一条待审批只在摘要里提一次（daemon 重启、重连时不再重复；之后仍可 /ao approvals 查看）
      const approvals = ((d['pendingApprovals'] as { id?: string; title: string }[] | undefined) ?? []).filter((a) => a.id === undefined || !digestedApprovals.has(a.id));
      for (const a of approvals) if (a.id !== undefined) digestedApprovals.add(a.id);
      const failures = (d['failures'] as { name: string; failure?: string }[] | undefined) ?? [];
      const counts = (d['terminalCounts'] as Record<string, number> | undefined) ?? {};
      if (approvals.length === 0 && failures.length === 0 && Object.keys(counts).length === 0) return;
      const lines = ['<ao-digest>'];
      if (approvals.length > 0) lines.push(`需要你决定：${approvals.map((a) => a.title).join('；')}`);
      if (Object.keys(counts).length > 0) lines.push(`作业结束：${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('，')}`);
      for (const f of failures.slice(0, 5)) lines.push(`失败：${f.name}${f.failure === undefined ? '' : `（${f.failure}）`}`);
      lines.push('</ao-digest>');
      pi.sendMessage({ customType: DIGEST_TYPE, content: lines.join('\n'), display: true, details: d }, { deliverAs: 'nextTurn' });
    });
    c.on('state', () => void refreshStatus());
    c.on('observer', (p: { title: string; by: string }) => {
      if (task !== undefined) task.observer = true;
      ctx.ui.notify(`ao: 任务「${p.title}」已由 ${p.by} 接管；本会话改为只读观察，不再接收该任务的事件`, 'warning');
      void refreshStatus();
    });
    c.on('warning', (p: { message: string }) => ctx.ui.notify(`ao: ${p.message}`, 'warning'));
    // 在飞书等渠道上回答了 agent 的提问：交给 rpiv-ask-user-question（先答者胜，它会关掉终端里的对话框）
    c.on('question-answer', (p: { toolCallId: string; requestId: string; answers: unknown[] }) => {
      (pi as { events?: { emit(channel: string, d: unknown): void } }).events?.emit(ASK_USER_ANSWER_EVENT, { toolCallId: p.toolCallId, requestId: p.requestId, answers: p.answers });
    });
    // 子 agent（会话文件头部有 parentSession，且父会话就在这个进程里）：连 hub 时带上主会话的 ID，
    // hub 把它挂到主会话的任务下（作业、分享、通知都算这个任务的；不抢主驾驶，不领任务的事件）
    const mine = ctx.sessionManager.getSessionId();
    const sm = ctx.sessionManager as { getSessionFile?: () => string | undefined; getHeader?: () => { parentSession?: string } | null | undefined };
    myFile = sm.getSessionFile?.();
    const parentFile = sm.getHeader?.()?.parentSession;
    const parentSession = parentFile === undefined ? undefined : sessionFiles().get(parentFile);
    if (myFile !== undefined) sessionFiles().set(myFile, mine);
    isHelper = parentSession !== undefined && parentSession !== mine;
    // 分出来的会话：这个会话由上一个会话就地换来（/fork、/clone，或其他扩展把会话复制到别的目录后切过去），
    // 会话文件头部的 parentSession 就是刚离开的会话文件。hub 据此告诉我们原会话的任务，由你选怎么绑定（chooseForkTask）。
    const previousFile = (event as { previousSessionFile?: string }).previousSessionFile;
    const continues = !isHelper && parentFile !== undefined && previousFile !== undefined && resolve(previousFile) === resolve(parentFile) ? sessionIdOfFile(parentFile) : undefined;
    void c.connect({ sessionId: mine, user: user(), presence, cwd: ctx.cwd, name: pi.getSessionName() ?? basename(ctx.cwd), host: hostname(), ...(isHelper ? { parentSession } : {}), ...(continues === undefined || continues === mine ? {} : { continues }) });
    pumpTimer = setInterval(() => void pump(), 5_000);
    pumpTimer.unref();
    statusTimer = setInterval(() => void refreshStatus(), 10_000);
    statusTimer.unref();
  });

  /**
   * /fork、/clone 分出来的会话怎么绑定任务（D50 修订）：接着原任务（接管主驾驶；原会话的绑定保留，/resume 回去时再接回）、
   * 新建任务（输入标题）、先不绑定。没有界面时不绑定，只提示。
   */
  async function chooseForkTask(ctx: ExtensionContext, c: HubClient, from: { id: string; title: string }): Promise<void> {
    const later = `ao: 这个会话是从任务「${from.title}」分出来的，还没有绑定任务。接着原任务：/ao task use ${from.id}；另开一个：/ao task new <标题>`;
    if (!ctx.hasUI) {
      ctx.ui.notify(later, 'info');
      return;
    }
    const CONTINUE = `接着原任务「${from.title}」（本会话接管主驾驶）`;
    const NEW = '新建一个任务（输入标题）';
    const NONE = '先不绑定';
    try {
      const picked = await ctx.ui.select(`这个会话是从任务「${from.title}」分出来的（/fork 或 /clone）。它算哪个任务？`, [CONTINUE, NEW, NONE]);
      if (client !== c) return; // 期间又换了会话
      if (picked === CONTINUE) {
        const t = await c.call<{ id: string; title: string; observer: boolean }>('tasks.use', { task: from.id, takeover: true });
        task = { id: t.id, title: t.title, observer: t.observer === true };
        ctx.ui.notify(`ao: 本会话接着任务「${t.title}」，为主驾驶`, 'info');
        void refreshStatus();
        return;
      }
      if (picked === NEW) {
        const title = (await ctx.ui.input('新任务的标题', `从「${from.title}」分出来的…`))?.trim();
        if (client !== c) return;
        if (title !== undefined && title.length > 0) {
          await taskCommand(['new', ...title.split(/\s+/)], ctx, c);
          return;
        }
      }
      ctx.ui.notify(later, 'info');
    } catch (error) {
      ctx.ui.notify(`ao: ${error instanceof Error ? error.message : String(error)}\n${later}`, 'warning');
    }
  }

  // agent 的提问（@juicesharp/rpiv-ask-user-question 的公开事件）：转给 hub，你离开时推到飞书等渠道。
  // 旧版 pi 没有事件总线时跳过
  const bus = (pi as { events?: { on(channel: string, h: (d: unknown) => void): unknown; emit(channel: string, d: unknown): void } }).events;
  bus?.on(ASK_USER_PROMPT_EVENT, (data: unknown) => {
    const d = (data ?? {}) as { toolCallId?: unknown; questions?: unknown };
    if (typeof d.toolCallId !== 'string' || client?.state !== 'connected') return;
    void client.call('questions.open', { toolCallId: d.toolCallId, questions: d.questions }).catch(() => undefined);
  });
  bus?.on(ASK_USER_BLOCKED_EVENT, (data: unknown) => {
    const d = (data ?? {}) as { active?: unknown; toolCallId?: unknown };
    if (d.active !== false || typeof d.toolCallId !== 'string' || client?.state !== 'connected') return;
    void client.call('questions.closed', { toolCallId: d.toolCallId }).catch(() => undefined);
  });
  bus?.on(ASK_USER_ANSWER_RESULT_EVENT, (data: unknown) => {
    const d = (data ?? {}) as { requestId?: unknown; toolCallId?: unknown; ok?: unknown; code?: unknown; reason?: unknown };
    // 只回报 hub 发出的回答（requestId 以 qa_ 开头）
    if (typeof d.requestId !== 'string' || !d.requestId.startsWith('qa_') || client?.state !== 'connected') return;
    void client.call('questions.result', { toolCallId: d.toolCallId, requestId: d.requestId, ok: d.ok === true, code: d.code, reason: d.reason }).catch(() => undefined);
  });

  pi.on('session_shutdown', async () => {
    if (myFile !== undefined) sessionFiles().delete(myFile);
    myFile = undefined;
    if (pumpTimer !== undefined) clearInterval(pumpTimer);
    if (statusTimer !== undefined) clearInterval(statusTimer);
    pumpTimer = undefined;
    statusTimer = undefined;
    client?.close();
    client = undefined;
    current = undefined;
  });

  pi.on('session_info_changed', async () => {
    const name = pi.getSessionName();
    if (name !== undefined && client?.state === 'connected') void client.call('session.update', { name }).catch(() => undefined);
  });

  // 记下这一轮 agent 的最后一段回复文字（发回飞书用）
  pi.on('message_end', async (event) => {
    const m = (event as { message?: { role?: string; content?: unknown } }).message;
    if (m?.role !== 'assistant') return;
    const text = Array.isArray(m.content)
      ? (m.content as { type?: string; text?: string }[])
          .filter((c) => c.type === 'text' && typeof c.text === 'string')
          .map((c) => c.text)
          .join('')
          .trim()
      : typeof m.content === 'string'
        ? m.content.trim()
        : '';
    if (text.length > 0) lastAssistantText = text;
  });

  pi.on('agent_settled', async (event, ctx) => {
    current = ctx;
    // 由飞书消息触发的这一轮结束了：把最后的回复发回飞书（任务话题或绑定的项目群）
    const pending = feishuReply;
    if (pending !== undefined && client?.state === 'connected') {
      feishuReply = undefined;
      const aborted = (event as { aborted?: boolean }).aborted === true;
      const text = aborted ? '这一轮在 pi 里被中断了。' : lastAssistantText || '（agent 没有给出文字回复）';
      void client.call('session.reply', { text, aborted, messages: pending.messages }).catch(() => undefined);
    } else if (!isHelper && !turnFromTerminal && lastAssistantText !== '' && feishuMode() && client?.state === 'connected' && (event as { aborted?: boolean }).aborted !== true) {
      // 事件（作业结束、子 agent 完成等）叫醒的这一轮：你在用飞书时，把补充也发回飞书
      void client.call('session.reply', { text: `**后续进展**\n\n${lastAssistantText}` }).catch(() => undefined);
    }
    lastAssistantText = '';
    turnFromTerminal = false;
    void pump();
    if (current !== undefined) maybeReload(current);
  });

  // 子 agent（pi-subagents 的事件总线）：开始、完成、失败报给 hub，在任务话题或绑定群里显示状态板
  const reportSubagent = (state: 'running' | 'completed' | 'failed') => (data: unknown): void => {
    if (client?.state !== 'connected') return;
    const d = (data ?? {}) as { id?: unknown; type?: unknown; description?: unknown; durationMs?: unknown; toolUses?: unknown; tokens?: unknown; error?: unknown };
    if (typeof d.id !== 'string') return;
    const tokens = typeof d.tokens === 'object' && d.tokens !== null ? (d.tokens as { total?: unknown }).total : d.tokens;
    void client
      .call('session.subagent', {
        id: d.id,
        state,
        ...(typeof d.description === 'string' ? { description: d.description } : {}),
        ...(typeof d.type === 'string' ? { type: d.type } : {}),
        ...(typeof d.durationMs === 'number' ? { durationMs: d.durationMs } : {}),
        ...(typeof d.toolUses === 'number' ? { toolUses: d.toolUses } : {}),
        ...(typeof tokens === 'number' ? { tokens } : {}),
        ...(state === 'failed' && typeof d.error === 'string' ? { error: d.error } : {}),
      })
      .catch(() => undefined); // hub 还不认识 session.subagent（协议未同步）时静默
  };
  // 子 agent 的实时进展（流式）：订阅它自己的 pi 会话（pi-subagents 的注册表给出记录），每一步工具调用都上报——
  // 第几步、正在做什么、工具调用次数；模型消息的用量（subagents:usage）累计成 token。同一个子 agent 至少隔 1 秒上报一次，期间的变化合并。
  interface Live { tokens: number; steps: number; activity?: string; toolUses?: number | undefined; sentAt: number; timer?: NodeJS.Timeout | undefined; unsub?: () => void }
  const live = new Map<string, Live>();
  const sendLive = (id: string): void => {
    const l = live.get(id);
    if (l === undefined || client?.state !== 'connected') return;
    const wait = 1_000 - (Date.now() - l.sentAt);
    if (wait > 0) {
      l.timer ??= setTimeout(() => {
        l.timer = undefined;
        sendLive(id);
      }, wait);
      return;
    }
    l.sentAt = Date.now();
    void client
      .call('session.subagent', {
        id,
        state: 'running',
        tokens: Math.round(l.tokens),
        steps: l.steps,
        ...(l.activity === undefined ? {} : { activity: l.activity }),
        ...(l.toolUses === undefined ? {} : { toolUses: l.toolUses }),
      })
      .catch(() => undefined);
  };
  type SubRecord = { toolUses?: number; session?: { subscribe(fn: (e: unknown) => void): () => void } };
  const registry = (): { getRecord(id: string): SubRecord | undefined } | undefined =>
    (globalThis as Record<symbol, unknown>)[Symbol.for('pi-subagents:manager')] as { getRecord(id: string): SubRecord | undefined } | undefined;
  /** 子 agent 的会话在它开始后不久才建好：最多等 10 秒。 */
  const attachLive = (id: string, tries = 0): void => {
    const l = live.get(id);
    if (l === undefined || l.unsub !== undefined) return;
    const rec = registry()?.getRecord(id);
    if (rec?.session === undefined) {
      if (tries < 40) setTimeout(() => attachLive(id, tries + 1), 250).unref?.();
      return;
    }
    l.unsub = rec.session.subscribe((ev: unknown) => {
      const e = ev as { type?: string; toolName?: string; args?: unknown };
      if (e.type === 'tool_execution_start') {
        l.steps += 1;
        l.activity = toolProgressText(String(e.toolName ?? 'tool'), e.args);
        l.toolUses = registry()?.getRecord(id)?.toolUses ?? l.steps;
        sendLive(id);
      } else if (e.type === 'turn_end') {
        l.toolUses = registry()?.getRecord(id)?.toolUses ?? l.toolUses;
        sendLive(id);
      }
    });
  };
  const reportUsage = (data: unknown): void => {
    const d = (data ?? {}) as { id?: unknown; usage?: { input?: unknown; output?: unknown }; parentAgentId?: unknown; workflowId?: unknown };
    // 只看顶层子 agent（嵌套的和工作流里的由它们的上级汇报）
    if (typeof d.id !== 'string' || d.parentAgentId !== undefined || d.workflowId !== undefined) return;
    const l = live.get(d.id);
    if (l === undefined) return; // 没见过它开始（例如别的会话的），不报
    const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    l.tokens += n(d.usage?.input) + n(d.usage?.output);
    sendLive(d.id);
  };
  bus?.on('subagents:started', (data: unknown) => {
    const d = (data ?? {}) as { id?: unknown };
    if (typeof d.id !== 'string') return;
    live.set(d.id, { tokens: 0, steps: 0, sentAt: Date.now() });
    if (live.size > 200) live.delete(live.keys().next().value as string);
    attachLive(d.id);
  });
  const forget = (data: unknown): void => {
    const id = String((data as { id?: unknown } | undefined)?.id ?? '');
    const l = live.get(id);
    if (l?.timer !== undefined) clearTimeout(l.timer);
    l?.unsub?.();
    live.delete(id);
  };
  bus?.on('subagents:completed', forget);
  bus?.on('subagents:failed', forget);
  bus?.on('subagents:usage', reportUsage);
  // 用上面的事件总线（旧版 pi、测试替身没有时为 undefined，就不报）
  // pi-subagents 在这个会话里可用：并行处理飞书消息时才用它（会话开始时它发 subagents:ready；也主动问一次）
  bus?.on('subagents:ready', () => {
    subagentsReady = true;
  });
  bus?.on('subagents:rpc:ping:reply:ao-ping', (reply: unknown) => {
    if ((reply as { success?: boolean } | undefined)?.success === true) subagentsReady = true;
  });
  bus?.emit('subagents:rpc:ping', { requestId: 'ao-ping' });
  // 并行处理飞书消息的子 agent 结束：结果发回飞书（同一个话题或群，替换“处理中”标记）
  const parallelDone = (failed: boolean) => (data: unknown): void => {
    const d = (data ?? {}) as { id?: unknown; result?: unknown; error?: unknown };
    const p = typeof d.id === 'string' ? parallelReplies.get(d.id) : undefined;
    if (p === undefined || typeof d.id !== 'string') return;
    parallelReplies.delete(d.id);
    // btw：认领完成通知（必须在这个同步回调里），主 pi 不会收到这次旁问
    if (p.btw) bus?.emit('subagents:rpc:consume', { requestId: `ao-consume-${d.id}`, agentId: d.id });
    const text = failed ? `这条消息没能处理完：${String(d.error ?? '子 agent 失败').split('\n')[0]}` : String(d.result ?? '').trim() || '（子 agent 没有给出文字回复）';
    void client?.call('session.reply', { text, messages: p.messages, ...(failed ? { aborted: true } : {}) }).catch(() => undefined);
  };
  bus?.on('subagents:completed', parallelDone(false));
  bus?.on('subagents:failed', parallelDone(true));
  bus?.on('subagents:started', reportSubagent('running'));
  bus?.on('subagents:completed', reportSubagent('completed'));
  bus?.on('subagents:failed', reportSubagent('failed'));

  // 飞书消息触发的这一轮：把正在做的一步报给 hub（至少隔 3 秒），配置了进度卡时显示在飞书里
  pi.on('tool_execution_start', async (event) => {
    const pending = feishuReply;
    if (pending === undefined || pending.messages.length === 0 || client?.state !== 'connected') return;
    const now = Date.now();
    if (now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    lastProgressAt = now;
    const e = event as { toolName?: string; args?: unknown };
    void client.call('session.progress', { text: toolProgressText(String(e.toolName ?? 'tool'), e.args), messages: pending.messages }).catch(() => undefined);
  });

  pi.on('input', async (event) => {
    const e = event as { source?: string };
    if (e.source === 'interactive') {
      lastTerminalAt = Date.now();
      turnFromTerminal = true;
    }
    if (e.source === 'interactive' && client?.state === 'connected') {
      void client.call('session.presence', { input: true }).then((r) => {
        presence = (r as { presence: 'present' | 'away' }).presence;
      }, () => undefined);
    }
    return undefined;
  });

  // ---------------------------------------------------------------------------
  // 渲染

  pi.registerCommand('ao-reload', {
    description: '重新加载扩展（飞书上发“reload”时由 ao 调用；等同 /reload）',
    handler: async (_args, ctx) => {
      await ctx.reload();
      return;
    },
  });

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, options, theme) => {
    const details = message.details as { events?: AoEvent[] } | undefined;
    const events = details?.events ?? [];
    const bad = events.some((e) => e.severity === 'error' || e.severity === 'approval');
    let out = theme.fg(bad ? 'warning' : 'accent', eventOneLiner(events));
    // 展开时给人看整理过的内容；模型收到的仍是 <ao-events> 原文
    if (options.expanded) out += `\n${theme.fg('dim', eventDetailText(events))}`;
    return new Text(out, 0, 0);
  });
  // 离开期间摘要：显示成人看的格式（模型收到的仍是 <ao-digest> 原文）
  pi.registerMessageRenderer(DIGEST_TYPE, (message, _options, theme) => {
    const body = (typeof message.content === 'string' ? message.content : '').replace(/<\/?ao-digest>/g, '').trim();
    return new Text(`${theme.fg('accent', '◆ 离开期间')}  ${theme.fg('text', body.split('\n').join('\n  '))}`, 0, 0);
  });

  // ---------------------------------------------------------------------------
  // 工具

  pi.registerTool({
    name: 'ao_run',
    label: 'ao run',
    description:
      'Submit a long-running job to an always-on exec (local machine or a remote host such as moon). The job runs detached, survives disconnects, and its terminal state is delivered back later as an <ao-events> message; do not poll. Use launcher "sbatch" for Slurm, a registered template (e.g. "rs") for an existing allocation, or "local". Use attach to follow an existing Slurm job.',
    promptSnippet: 'Submit a durable background job (local, sbatch, allocation template) or attach to a Slurm job',
    promptGuidelines: [
      'Use ao_run for training, evaluation, downloads and other long commands instead of waiting in bash; end the turn after submitting and wait for the <ao-events> message.',
      'Give ao_run a category (prep, check, smoke, formal, analysis, explore) when it cannot be inferred from the command.',
    ],
    parameters: Type.Object({
      name: Type.String({ description: 'Short human-readable job name' }),
      command: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: 'argv array, or a shell string (run with bash -c)' })),
      cwd: Type.Optional(Type.String({ description: 'Absolute working directory on the exec host. Omitted: the session cwd for the local exec; for a remote exec, that machine\'s configured default directory (an error if none is configured). Pass the remote path explicitly when it differs' })),
      exec: Type.Optional(Type.String({ description: 'Exec name (a configured machine); "local" is the machine the hub runs on. Omit to use the hub default. cwd must exist on that machine. If the name is unknown the error lists the configured execs; only the user can add a machine (/ao peers add <name> --ssh <host>), so ask them instead of editing config files.' })),
      launcher: Type.Optional(Type.String({ description: 'local (default), sbatch, or a registered template name' })),
      launcherArgs: Type.Optional(Type.Record(Type.String(), Type.String())),
      category: Type.Optional(lit(['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'])),
      sbatch: Type.Optional(
        Type.Object({
          partition: Type.Optional(Type.String()),
          gres: Type.Optional(Type.String()),
          time: Type.Optional(Type.String()),
          cpus: Type.Optional(Type.Number()),
          mem: Type.Optional(Type.String()),
          extra: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      logs: Type.Optional(Type.Array(Type.String(), { description: 'Extra log files or directories (runkit output dirs) to follow' })),
      brief: Type.Optional(Type.String({ description: 'Duty brief id (from ao_brief) this job belongs to' })),
      attach: Type.Optional(Type.Object({ slurmJobId: Type.String(), arrayTaskId: Type.Optional(Type.Number()), files: Type.Optional(Type.Array(Type.String())) })),
      matrix: Type.Optional(
        Type.Object(
          {
            cells: Type.Array(
              Type.Object({
                key: Type.String(),
                command: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
                env: Type.Optional(Type.Record(Type.String(), Type.String())),
              }),
            ),
            concurrency: Type.Optional(Type.Number()),
            queued: Type.Optional(Type.Boolean({ description: 'Register without starting; the night-time autonomy queue (or /ao matrix <id> resume) starts it' })),
          },
          { description: 'Run the command once per cell (env AO_CELL=<key>), refilling slots up to concurrency and the shared scheduler job cap' },
        ),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const p = params as {
        name: string;
        command?: string | string[];
        cwd?: string;
        exec?: string;
        launcher?: string;
        launcherArgs?: Record<string, string>;
        category?: string;
        sbatch?: Record<string, unknown>;
        env?: Record<string, string>;
        logs?: string[];
        brief?: string;
        attach?: { slurmJobId: string; arrayTaskId?: number; files?: string[] };
        matrix?: { cells: { key: string; command?: string | string[]; env?: Record<string, string> }[]; concurrency?: number; queued?: boolean };
      };
      const c = need();
      if (p.matrix !== undefined) {
        if (p.command === undefined && p.matrix.cells.some((x) => x.command === undefined)) throw new Error('matrix needs a base command or a command per cell');
        // cwd 省略时由 hub 决定：本机用会话目录，远端用该机器配置的目录（不拿本机目录去远端）
        const spec: Record<string, unknown> = { command: p.command ?? [], launcher: p.launcher ?? 'local', ...(p.cwd === undefined ? {} : { cwd: p.cwd }) };
        for (const k of ['launcherArgs', 'sbatch', 'env', 'logs'] as const) if (p[k] !== undefined) spec[k] = p[k];
        const m = await c.call<{ id: string; counts: Record<string, number> }>('research.matrix.create', {
          name: p.name,
          exec: p.exec,
          category: p.category ?? 'formal',
          spec,
          cells: p.matrix.cells,
          concurrency: p.matrix.concurrency,
          brief: p.brief,
          queued: p.matrix.queued,
        });
        return text(`Registered matrix ${m.id} with ${m.counts['total'] ?? p.matrix.cells.length} cells; cells are submitted as slots free up. Progress and completion arrive as <ao-events> messages; do not poll.`);
      }
      if (p.attach !== undefined) {
        const watch: Record<string, unknown> = { slurm: { jobId: p.attach.slurmJobId, ...(p.attach.arrayTaskId === undefined ? {} : { arrayTaskId: p.attach.arrayTaskId }) } };
        if (p.attach.files !== undefined) watch['files'] = p.attach.files;
        const r = await c.call<{ job: { id: string; warnings?: string[] }; exec: string }>('run.attach', { name: p.name, watch, exec: p.exec, brief: p.brief });
        const warn = (r.job.warnings ?? []).map((w) => `\nWarning: ${w}`).join('');
        return text(`Attached ${r.job.id} on ${r.exec} to Slurm job ${p.attach.slurmJobId}. The terminal state will arrive as an <ao-events> message.${warn}`);
      }
      if (p.command === undefined) throw new Error('command is required unless attach is given');
      const spec: Record<string, unknown> = { command: p.command, launcher: p.launcher ?? 'local', ...(p.cwd === undefined ? {} : { cwd: p.cwd }) };
      for (const k of ['launcherArgs', 'sbatch', 'env', 'logs'] as const) if (p[k] !== undefined) spec[k] = p[k];
      const req: Record<string, unknown> = { name: p.name, spec, exec: p.exec };
      if (p.category !== undefined) req['category'] = p.category;
      if (p.brief !== undefined) req['brief'] = p.brief;
      const r = await c.call<{ job?: { id: string; runDir?: string; category: string }; exec?: string; pendingApproval?: string; hints?: string[] }>('run.submit', req);
      const hint = (r.hints ?? []).map((h) => `\nNote: ${h}`).join('');
      if (r.pendingApproval !== undefined) return text(`Submission needs the user's approval (${r.pendingApproval}); it will run once approved. Do not resubmit.${hint}`);
      return text(`Submitted ${r.job?.id} (${r.job?.category}) on ${r.exec}; run dir ${r.job?.runDir ?? '?'}. End the turn; the result will arrive as an <ao-events> message.${hint}`);
    },
  });

  pi.registerTool({
    name: 'ao_inspect',
    label: 'ao inspect',
    description: 'Inspect always-on jobs. Without id: list jobs. With id: a compact summary (state, verdict, failure evidence, metrics, pointers). view "logs" returns a bounded slice of one log source.',
    promptSnippet: 'List or inspect always-on jobs and read bounded log slices',
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: 'Job id or short id' })),
      view: Type.Optional(lit(['summary', 'logs'])),
      source: Type.Optional(Type.String({ description: 'Log source name, e.g. stdout, stderr, run.log, slurm' })),
      maxBytes: Type.Optional(Type.Number({ description: 'Max bytes of log text (default 8192, max 65536)' })),
      active: Type.Optional(Type.Boolean()),
      scope: Type.Optional(lit(['task', 'session', 'project', 'all'])),
    }),
    async execute(_id, params) {
      const p = params as { id?: string; view?: string; source?: string; maxBytes?: number; active?: boolean; scope?: string };
      const c = need();
      if (p.id === undefined) {
        const groups = await c.call<{ exec: string; jobs: JobSummary[]; error?: string }[]>('jobs.list', { active: p.active, limit: 30, scope: p.scope ?? 'task' });
        return text(renderJobList(groups));
      }
      if (p.view === 'logs') {
        // 进度条（\r 反复覆盖）会让原始字节膨胀：多读一些，用无头终端折叠成最终屏幕内容后再截取
        const budget = Math.min(p.maxBytes ?? 8_192, 65_536);
        const r = await c.call<{ source: string; text: string; size: number }>('logs.read', { id: p.id, source: p.source, maxBytes: Math.min(budget * 4, 65_536) });
        let rendered = (await renderTerminalText(r.text, { cols: 200, colors: false })).join('\n');
        if (rendered.length > budget) rendered = rendered.slice(rendered.length - budget);
        return text(`[${r.source}] last ${rendered.length} chars (terminal-rendered: progress bars collapsed, colors removed) of ${r.size} bytes\n${rendered}`);
      }
      const d = await c.call<Parameters<typeof renderJobDetail>[0]>('jobs.get', { id: p.id });
      return text(renderJobDetail(d));
    },
  });

  pi.registerTool({
    name: 'ao_stop',
    label: 'ao stop',
    description: "Stop an always-on job. Local jobs and jobs this task (or session) submitted stop immediately; stopping a scheduler job that someone else submitted needs the owner's approval (the request is queued). Watches only stop monitoring.",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, params) {
      const r = await need().call<{ pendingApproval?: string; state?: string }>('job.stop', { id: (params as { id: string }).id });
      return text(r.pendingApproval !== undefined ? `Stopping needs the user's approval (${r.pendingApproval}).` : `Stop requested; state ${r.state ?? 'pending'}.`);
    },
  });

  pi.registerTool({
    name: 'ao_request_approval',
    label: 'ao request approval',
    description:
      'Ask the owner to approve one important decision; the request appears as a Feishu card with 同意/拒绝 buttons (only the owner can answer) and in /ao approvals. The answer arrives later as a kernel.approval.answer event in <ao-events>; end the turn after asking. ' +
      `Write every field in short plain Chinese for a person, never commands, paths, flags or formulas: title (≤ ${APPROVAL_TITLE_MAX} chars), what (要做什么), why (为什么要你批), ifDenied (不批会怎样), optional cost (代价, e.g. "2 张 GPU，约 10 小时"); each ≤ ${APPROVAL_FIELD_MAX} chars. ` +
      'Optional submit: a job like ao_run (name, command, cwd, exec?, launcher?, sbatch?, category?, brief?, env?) that the hub submits as soon as the owner approves — do not submit it yourself. research=true marks a research decision.',
    promptSnippet: 'Ask the owner to approve an important decision (plain-language card; optional job submitted on approval)',
    promptGuidelines: [
      'Use ao_request_approval only for important decisions: starting a new research direction, a clearly expensive new experiment, changing the evaluation protocol, or overturning a plan that was already decided.',
      'Do not use ao_request_approval for fixing errors and resubmitting, adjusting parameters or resources, smoke/check/analysis/prep jobs, resuming or retrying, stopping your own jobs, or anything the owner already asked for — just do those.',
    ],
    parameters: Type.Object({
      title: Type.String({ description: `Short plain-Chinese title, at most ${APPROVAL_TITLE_MAX} characters` }),
      what: Type.String({ description: '要做什么: what will be done, in plain Chinese' }),
      why: Type.String({ description: '为什么要你批: why this needs the owner, in plain Chinese' }),
      ifDenied: Type.String({ description: '不批会怎样: what happens if the owner says no' }),
      cost: Type.Optional(Type.String({ description: '代价: resources, time or money, in plain words' })),
      research: Type.Optional(Type.Boolean({ description: 'A research decision (direction, protocol, conclusions) rather than an operational one' })),
      submit: Type.Optional(
        Type.Object(
          {
            name: Type.String(),
            command: Type.Union([Type.String(), Type.Array(Type.String())]),
            cwd: Type.Optional(Type.String()),
            exec: Type.Optional(Type.String()),
            launcher: Type.Optional(Type.String()),
            launcherArgs: Type.Optional(Type.Record(Type.String(), Type.String())),
            category: Type.Optional(lit(['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'])),
            sbatch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            env: Type.Optional(Type.Record(Type.String(), Type.String())),
            brief: Type.Optional(Type.String()),
          },
          { description: 'Job to submit when approved (same fields as ao_run)' },
        ),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const p = params as {
        title: string;
        what: string;
        why: string;
        ifDenied: string;
        cost?: string;
        research?: boolean;
        submit?: { name: string; command: string | string[]; cwd?: string; exec?: string; launcher?: string; launcherArgs?: Record<string, string>; category?: string; sbatch?: Record<string, unknown>; env?: Record<string, string>; brief?: string };
      };
      const req: Record<string, unknown> = { title: p.title, what: p.what, why: p.why, ifDenied: p.ifDenied };
      if (p.cost !== undefined) req['cost'] = p.cost;
      if (p.research === true) req['research'] = true;
      if (p.submit !== undefined) {
        const j = p.submit;
        const spec: Record<string, unknown> = { command: j.command, launcher: j.launcher ?? 'local', ...(j.cwd === undefined ? {} : { cwd: j.cwd }) };
        for (const k of ['launcherArgs', 'sbatch', 'env'] as const) if (j[k] !== undefined) spec[k] = j[k];
        req['submit'] = { name: j.name, spec, ...(j.exec === undefined ? {} : { exec: j.exec }), ...(j.category === undefined ? {} : { category: j.category }), ...(j.brief === undefined ? {} : { brief: j.brief }) };
      }
      const r = await need().call<{ pendingApproval: string }>('session.requestApproval', req);
      return text(`Asked the owner (${r.pendingApproval}).${p.submit === undefined ? '' : ' The job is submitted by the hub once approved; do not submit it yourself.'} End the turn; the answer arrives as a kernel.approval.answer event.`);
    },
  });

  pi.registerTool({
    name: 'ao_brief',
    label: 'ao brief',
    description:
      'Create, update, get or list duty briefs: what a batch of experiments is for, success criteria, target numbers with tolerance, deviations, failure handling (retryInfra ask|auto), watchPreset (e.g. rl-training), and stages [{name, after?, category?, spec:{command,cwd,launcher,...}, cells?, concurrency?, partialOk?}]. action=start runs the stages as a pipeline. Jobs submitted with brief=<id> are handled by these rules while the user is away.',
    parameters: Type.Object({
      action: lit(['create', 'update', 'get', 'list', 'start']),
      id: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      fields: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: 'goal, success, onFailure, retryInfra, maxRetriesPerCell, targets, deviations, stages, watchPreset, project' })),
      note: Type.Optional(Type.String()),
      status: Type.Optional(lit(['active', 'closed'])),
    }),
    async execute(_id, params) {
      const p = params as { action: string; id?: string; title?: string; fields?: Record<string, unknown>; note?: string; status?: string };
      const c = need();
      switch (p.action) {
        case 'create': {
          const d = await c.call<{ id: string }>('duties.create', { title: p.title ?? 'untitled', fields: p.fields ?? {} });
          return text(`Created brief ${d.id}. Pass brief="${d.id}" to ao_run.`);
        }
        case 'update':
          return text(JSON.stringify(await c.call('duties.update', { id: p.id, title: p.title, fields: p.fields, note: p.note, status: p.status }), null, 2));
        case 'get':
          return text(JSON.stringify(await c.call('duties.get', { id: p.id }), null, 2));
        case 'start': {
          const r = await c.call<{ stages: { name: string; state: string }[] }>('research.pipeline.start', { brief: p.id });
          return text(`Pipeline started: ${r.stages.map((x) => `${x.name}=${x.state}`).join(', ')}. Stages advance automatically; results arrive as <ao-events>.`);
        }
        default: {
          const list = await c.call<{ id: string; title: string; status: string }[]>('duties.list', {});
          return text(list.map((d) => `${d.id} ${d.status} ${d.title}`).join('\n') || 'No briefs.');
        }
      }
    },
  });

  pi.registerTool({
    name: 'ao_autonomy',
    label: 'ao autonomy',
    description:
      'Draft a night-time autonomy grant (D28): level L1 (auto infra retries/resume, queue refill), L2 (+ engine-only params on OOM, scheduling), L3 (+ explore runs within a declared space). Fields: level, window "23:00-08:30", budget {gpuHours, maxConcurrent?}, queue [{matrix}|{brief}|{name,spec,category}], engineParams [{key, initial, min?, pair?, pairInitial?}], explore {project, base spec, space {param: values}, maxRuns, stopOwnIfDiverged?}. This only drafts; the user must confirm with /ao autonomy confirm.',
    parameters: Type.Object({ profile: Type.Record(Type.String(), Type.Unknown()) }),
    async execute(_id, params) {
      const profile = (params as { profile: Record<string, unknown> }).profile;
      const d = await need().call<{ hash: string; errors: string[]; summary: string }>('research.autonomy.draft', { profile });
      if (d.errors.length > 0) return text(`Draft has errors: ${d.errors.join('; ')}`);
      lastAutonomyDraft = profile;
      return text(`Draft ${d.hash}:\n${d.summary}\nAsk the user to run /ao autonomy confirm; nothing is enabled until then.`);
    },
  });

  pi.registerTool({
    name: 'ao_share',
    label: 'ao share',
    description:
      "Send a file from this project to the user's Feishu: the task topic, or the shared project group if the task is bound to one (everyone there sees it). Use it whenever people in Feishu should read a file — they cannot open paths on this computer or private repository links. as=\"doc\" turns a Markdown/text file into a Feishu cloud doc (readable and commentable on phones); local images it references (![](path) or <img src>, relative to the Markdown file, inside the working directory) are embedded (SVG is converted to PNG with rsvg-convert, or a same-name PNG next to it is used); default sends the file itself (png, jpg, gif and webp images up to 10 MB are sent as image messages, shown inline). Only files inside the session's working directory, at most 20 MB; secrets (.env, keys, .ssh, credentials) are refused.",
    promptSnippet: 'Share a project file to Feishu (task topic or the shared project group)',
    parameters: Type.Object({
      path: Type.String({ description: 'File path, relative to the working directory or absolute inside it' }),
      as: Type.Optional(lit(['file', 'doc'])),
      caption: Type.Optional(Type.String({ description: 'One or two sentences shown with the file' })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as { path: string; as?: 'file' | 'doc'; caption?: string };
      const c = need();
      const file = shareablePath(ctx.cwd, p.path);
      if (p.as === 'doc' && !/\.(md|markdown|txt)$/i.test(file)) throw new Error('as="doc" is only for Markdown or text files');
      const bytes = readFileSync(file);
      const data = bytes.toString('base64');
      // 做成云文档时带上 Markdown 引用的本地图片；有问题的图片跳过并在结果里提醒，不影响分享
      const imgs = p.as === 'doc' ? await docImages(ctx.cwd, file, bytes.toString('utf8')) : { images: [], warnings: [] };
      const r = await c.call<{ ok: boolean; place: string }>('session.share', {
        name: basename(file),
        data,
        ...(p.as === undefined ? {} : { as: p.as }),
        ...(p.caption === undefined ? {} : { caption: p.caption }),
        ...(imgs.images.length === 0 ? {} : { images: imgs.images.map((i) => ({ ref: i.ref, name: i.name, data: i.data.toString('base64') })) }),
      });
      const extra = [imgs.images.length > 0 ? `${imgs.images.length} image(s) sent for embedding.` : '', ...imgs.warnings.map((w) => `Warning: ${w}`)].filter((x) => x.length > 0);
      return text([`Shared ${relative(ctx.cwd, file)} to ${r.place}${p.as === 'doc' ? ' as a cloud doc' : ''}.`, ...extra].join('\n'));
    },
  });

  pi.registerTool({
    name: 'ao_timer',
    label: 'ao timer',
    description:
      'Durable timers that survive restarts. Without command: wakes this task (or session) later with an <ao-events> message — in="30m"/"2h"/"1d" for a one-off follow-up, cron="0 9 * * *" for a recurring check. With command (+ absolute cwd, optional exec): runs that shell command at the time instead of waking you (replaces bg_schedule); each run is an ordinary ao job (logs via ao_inspect), a run is skipped while the previous one is still going, success is recorded silently and only failures wake you. action=list shows timers, action=cancel removes one.',
    promptSnippet: 'Schedule a durable follow-up, recurring wake-up, or scheduled shell command for this task',
    parameters: Type.Object({
      action: Type.Optional(lit(['create', 'list', 'cancel'])),
      text: Type.Optional(Type.String({ description: 'What to check when the timer fires; for command timers, a short name for the runs' })),
      in: Type.Optional(Type.String()),
      cron: Type.Optional(Type.String()),
      tz: Type.Optional(Type.String()),
      id: Type.Optional(Type.String()),
      command: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: 'Run this (shell string via bash -c, or argv) when the timer fires instead of waking the agent' })),
      cwd: Type.Optional(Type.String({ description: 'Absolute working directory on the exec host; same default as ao_run cwd' })),
      exec: Type.Optional(Type.String({ description: 'Exec to run the command on; "local" is the hub machine itself; defaults to the hub default' })),
      category: Type.Optional(lit(['prep', 'check', 'analysis'])),
    }),
    async execute(_id, params, _signal, _onUpdate, _ctx) {
      const p = params as { action?: string; text?: string; in?: string; cron?: string; tz?: string; id?: string; command?: string | string[]; cwd?: string; exec?: string; category?: string };
      const c = need();
      if (p.action === 'list') {
        const list = await c.call<{ id: string; kind: string; dueAt: number; cron?: string; text: string; command?: { command: string | string[]; exec?: string } }[]>('timers.list', { scope: 'task' });
        return text(
          list
            .map((t) => `${t.id} ${t.kind} due ${new Date(t.dueAt).toISOString()}${t.cron === undefined ? '' : ` cron "${t.cron}"`} · ${t.text}${t.command === undefined ? '' : ` · runs ${Array.isArray(t.command.command) ? t.command.command.join(' ') : t.command.command}${t.command.exec === undefined ? '' : ` on ${t.command.exec}`}`}`)
            .join('\n') || 'No timers.',
        );
      }
      if (p.action === 'cancel') {
        await c.call('timers.cancel', { id: p.id });
        return text(`Cancelled ${p.id}.`);
      }
      if (p.text === undefined) throw new Error('text is required');
      const req: Record<string, unknown> = { text: p.text, in: p.in, cron: p.cron, tz: p.tz };
      if (p.command !== undefined) {
        const command: Record<string, unknown> = { command: p.command, ...(p.cwd === undefined ? {} : { cwd: p.cwd }) };
        if (p.exec !== undefined) command['exec'] = p.exec;
        if (p.category !== undefined) command['category'] = p.category;
        req['command'] = command;
      }
      const t = await c.call<{ id: string; dueAt: number }>('timers.create', req);
      return text(
        p.command === undefined
          ? `Timer ${t.id} set; first due ${new Date(t.dueAt).toISOString()}. End the turn; it will arrive as an <ao-events> message.`
          : `Scheduled command ${t.id}; first run ${new Date(t.dueAt).toISOString()}. Successful runs are recorded silently; failures arrive as <ao-events>.`,
      );
    },
  });

  // ---------------------------------------------------------------------------
  // 命令

  const commandHelp =
    `/ao [list [all] | show <id> | logs <id> [source] | stop <id> | forget <id> | matrix [<id> [pause|resume]] | timers [all] | agent [status | ask <问题> | move <机器> [--fresh]] | autonomy [status | confirm | off] | approvals | approve <id> [选项] | deny <id> | briefs | away [--autonomy] | back | feishu [附言] | cheatsheet | peers [add <名字> --ssh <主机> [--default]] | notify [critical|important|all] [--present on|off] | idle <分钟> | restart | status | member log [名字]]\n/ao task [new <标题> [--worktree] | use <id> [--takeover] | set [id] [--title …] [--exec …] [--project …] | leave | list [all] | close [id]]\n/ao sessions\n${MEMBERS_USAGE}（群成员：工作树、成员动态、审阅、分工）\n/ao setup feishu [--check | --add-scopes]（扫一次码接好飞书）`;
  async function taskCommand(args: string[], ctx: ExtensionContext, c: HubClient): Promise<void> {
    const [op = '', ...rest] = args;
    const flags = new Set(rest.filter((a) => a.startsWith('--')));
    const words = rest.filter((a) => !a.startsWith('--'));
    const show = (t: { id: string; title: string; observer?: boolean; warnings?: string[]; digest?: Record<string, unknown> }): void => {
      task = { id: t.id, title: t.title, observer: t.observer === true };
      ctx.ui.notify(`ao: 本会话已绑定任务「${t.title}」（${t.id}）${t.observer === true ? '，只读观察' : '，为主驾驶'}`, 'info');
      for (const w of t.warnings ?? []) ctx.ui.notify(`ao: ${w}`, 'warning');
      void refreshStatus();
    };
    switch (op) {
      case 'new': {
        const title = words.join(' ').trim();
        if (title.length === 0) throw new Error('用法：/ao task new <标题> [--worktree]');
        let project = ctx.cwd;
        let branch: string | undefined;
        let reused = false;
        if (flags.has('--worktree')) {
          const top = repoTop(ctx.cwd);
          const slug = title.replace(/[^\w\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
          // 先建好 worktree（或确认可以复用）再建任务：失败时不留下一个指向不存在目录的任务
          const wt = ensureWorktree(top, `task/${slug}`, join(dirname(top), `${basename(top)}-${slug}`));
          branch = wt.branch;
          project = wt.folder;
          reused = wt.reused;
        }
        const t = await c.call<{ id: string; title: string; observer: boolean; warnings?: string[] }>('tasks.create', { title, project, worktree: flags.has('--worktree'), branch });
        show(t);
        if (project !== ctx.cwd) ctx.ui.notify(`ao: ${reused ? '复用已有的' : '已创建'} worktree ${project}（分支 ${branch ?? ''}）。请在该目录打开新的 pi 并执行 /ao task use ${t.id}`, 'info');
        return;
      }
      case 'use': {
        if (words[0] === undefined) throw new Error('用法：/ao task use <id|标题> [--takeover]');
        try {
          show(await c.call('tasks.use', { task: words.join(' '), takeover: flags.has('--takeover') }));
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (/driven by another online session/.test(msg) && ctx.hasUI && (await ctx.ui.confirm('任务正由另一会话驱动', `${msg}\n\n要接管吗？对方会改为只读观察。`))) {
            show(await c.call('tasks.use', { task: words.join(' '), takeover: true }));
          } else throw error;
        }
        return;
      }
      case 'leave':
        await c.call('tasks.leave', {});
        task = undefined;
        ctx.ui.notify('ao: 已解除任务绑定', 'info');
        void refreshStatus();
        return;
      case 'list': {
        const list = await c.call<{ id: string; title: string; project?: string; driverLabel?: string; driverOnline: boolean; pending: number }[]>('tasks.list', { scope: words[0] === 'all' ? 'all' : 'project' });
        ctx.ui.notify(list.map((t) => `${t.id}  ${t.title}  ${t.project ?? ''}${t.driverOnline ? `  ● ${t.driverLabel ?? ''}` : ''}${t.pending > 0 ? `  待处理 ${t.pending}` : ''}`).join('\n') || '没有进行中的任务（/ao task list all 查看全部目录）', 'info');
        return;
      }
      case 'set': {
        // /ao task set [<id>] [--title <标题>] [--exec <机器>] [--project <文件夹>]
        const params: Record<string, string> = {};
        let key: string | undefined;
        const positional: string[] = [];
        for (const tok of rest) {
          if (/^--(title|exec|project)$/.test(tok)) {
            key = tok.slice(2);
            params[key] = '';
          } else if (key !== undefined) params[key] = params[key] === '' ? tok : `${params[key]} ${tok}`;
          else positional.push(tok);
        }
        if (positional[0] !== undefined) params['task'] = positional[0];
        if (params['title'] === undefined && params['exec'] === undefined && params['project'] === undefined) {
          throw new Error('用法：/ao task set [<id>] [--title <标题>] [--exec <机器>] [--project <文件夹绝对路径>]');
        }
        const t = await c.call<{ id: string; title: string; project?: string; exec?: string }>('tasks.update', params);
        if (task?.id === t.id) task.title = t.title;
        ctx.ui.notify(`ao: 任务「${t.title}」（${t.id}）已更新${t.exec === undefined ? '' : `\n机器    ${t.exec}`}${t.project === undefined ? '' : `\n文件夹  ${t.project}`}`, 'info');
        void refreshStatus();
        return;
      }
      case 'chat': {
        // 给当前任务补建专属飞书群（和 topics = chat 下新建任务时一样）
        const r = await c.call<{ title: string; chat: string; created: boolean }>('tasks.chat', words[0] === undefined ? {} : { task: words.join(' ') });
        ctx.ui.notify(r.created ? `ao: 已为任务「${r.title}」建好专属飞书群；之后它的消息都发到那里，任务关闭时群会解散` : `ao: 任务「${r.title}」已经绑定了一个群（${r.chat}），没有再建`, 'info');
        return;
      }
      case 'close':
        await c.call('tasks.close', words[0] === undefined ? {} : { task: words[0] });
        if (words[0] === undefined || words[0] === task?.id) task = undefined;
        ctx.ui.notify('ao: 任务已关闭', 'info');
        void refreshStatus();
        return;
      default: {
        const cur = await c.call<{ id: string; title: string; observer: boolean; project?: string; pending: number } | null>('tasks.current', {});
        ctx.ui.notify(cur === null ? '本会话未绑定任务。/ao task new <标题> 新建，/ao task list 查看本目录的任务' : `当前任务「${cur.title}」（${cur.id}）${cur.observer ? ' · 只读观察' : ' · 主驾驶'} · ${cur.project ?? ''}`, 'info');
      }
    }
  }

  // /ao 参数补全的动态值：每打一个字都会问一次，所以短超时、按种类缓存 5 秒；连不上 hub 时只补静态部分
  const completionCache = new Map<DynamicKind, { at: number; items: readonly (readonly [string, string])[] }>();
  const lookup: Lookup = async (kind) => {
    const hit = completionCache.get(kind);
    if (hit !== undefined && Date.now() - hit.at < 5_000) return hit.items;
    const c = client;
    if (c === undefined || c.state !== 'connected') return [];
    let items: (readonly [string, string])[] = [];
    if (kind === 'job') {
      const groups = await c.call<{ exec: string; jobs: JobSummary[] }[]>('jobs.list', { limit: 30, scope: 'task' }, 1_500);
      items = groups.flatMap((g) => g.jobs.map((j) => [j.id, `${j.name} · ${j.state} · ${g.exec}`] as const));
    } else if (kind === 'approval') {
      const list = await c.call<{ id: string; title: string }[]>('approvals.list', { status: 'pending' }, 1_500);
      items = list.map((a) => [a.id, a.title] as const);
    } else if (kind === 'task') {
      const list = await c.call<{ id: string; title: string }[]>('tasks.list', { scope: 'all' }, 1_500);
      items = list.map((t) => [t.id, t.title] as const);
    } else if (kind === 'matrix') {
      const list = await c.call<{ id: string; name: string; status: string }[]>('research.matrix.list', {}, 1_500);
      items = list.map((m) => [m.id, `${m.name} · ${m.status}`] as const);
    } else {
      const list = await c.call<{ name: string; connected: boolean }[]>('peers.list', {}, 1_500);
      items = list.map((p) => [p.name, p.connected ? '已连接' : '未连接'] as const);
    }
    completionCache.set(kind, { at: Date.now(), items });
    return items;
  };

  pi.registerCommand('ao', {
    description: 'pi-always-on: panel, jobs, approvals, presence',
    getArgumentCompletions: (prefix: string) => aoCompletions(prefix, lookup),
    handler: async (args, ctx) => {
      current = ctx;
      const [sub = '', ...rest] = args.trim().split(/\s+/).filter((x) => x.length > 0);
      try {
        // 接好一个可选渠道（/ao setup feishu）：不需要已连上 hub（第一次配置时 daemon 可能还没跑）
        if (sub === 'setup') {
          const err = setupChannelError(rest[0], '/ao');
          if (err !== undefined) {
            ctx.ui.notify(err, rest[0] === undefined ? 'info' : 'error');
            return;
          }
          await piSetupCommand(ctx, home, rest.slice(1));
          return;
        }
        // 重启 daemon：连不上 hub 时也能用（本机 hub：停掉再拉起，等它回来）
        if (sub === 'restart' && (client === undefined || client.state !== 'connected')) {
          if (loadClientConfig(home).hub !== undefined) throw new Error('这台电脑连的是远程 hub，到那台机器上重启 daemon');
          ctx.ui.notify('ao: 连不上 daemon，正在本机重新拉起…', 'info');
          await localDaemon(home).restart();
          ctx.ui.notify('ao: daemon 已重新启动，几秒内自动重连', 'info');
          return;
        }
        const c = need();
        switch (sub) {
          case '':
            await openPanel(ctx, c);
            return;
          case 'list':
            ctx.ui.notify(renderJobList(await c.call('jobs.list', { limit: 30, scope: rest[0] === 'all' ? 'all' : 'task' })), 'info');
            return;
          case 'task':
            await taskCommand(rest, ctx, c);
            return;
          case 'members':
            ctx.ui.notify(await membersCommand(rest, c), 'info');
            return;
          case 'sessions': {
            const list = await c.call<{ id: string; me: boolean; name?: string; cwd?: string; host?: string; online: boolean; presence: string; task?: { title: string; driver: boolean }; pending: number; lastSeen: number }[]>('sessions.list', {});
            ctx.ui.notify(
              list
                .map((x) => `${x.me ? '→' : ' '} ${x.online ? (x.presence === 'away' ? '◌' : '●') : '○'} ${x.name ?? x.id.slice(0, 8)}  ${x.task === undefined ? '（未绑定任务）' : `${x.task.driver ? '' : '👁 '}${x.task.title}`}  ${x.host ?? ''}:${x.cwd ?? ''}${x.pending > 0 ? `  待处理 ${x.pending}` : ''}`)
                .join('\n') || '没有会话',
              'info',
            );
            return;
          }
          case 'show':
            ctx.ui.notify(renderJobDetail(await c.call('jobs.get', { id: rest[0] })), 'info');
            return;
          case 'logs': {
            const r = await c.call<{ source: string; text: string }>('logs.read', { id: rest[0], source: rest[1], maxBytes: 32_768 });
            const lines = await renderTerminalText(r.text, { cols: 200, colors: true, maxLines: 60 });
            ctx.ui.notify(`[${r.source}]\n${lines.join('\n')}`, 'info');
            return;
          }
          case 'stop': {
            const r = await c.call<{ pendingApproval?: string }>('job.stop', { id: rest[0] });
            ctx.ui.notify(r.pendingApproval !== undefined ? `需要审批：${r.pendingApproval}（/ao approve ${r.pendingApproval}）` : '已请求停止', 'info');
            return;
          }
          case 'forget':
            await c.call('job.forget', { id: rest[0] });
            ctx.ui.notify('已移除', 'info');
            return;
          case 'approvals': {
            const list = await c.call<(Parameters<typeof approvalLines>[0] & { id: string; evidence: string[]; action?: unknown; ownerLabel?: string })[]>('approvals.list', { status: 'pending' });
            // 白话四行（与飞书卡片相同）；证据（命令等）放在最后一行，pi 里可以看
            const detail = (a: (typeof list)[number]): string => [...approvalLines(a), ...(a.evidence.length > 0 ? [`证据：${a.evidence.join(' · ')}`] : [])].join('\n    ');
            const text = list.map((a) => `${a.id} [${a.kind === 'research' ? '研究' : '运维'}] ${a.title}${a.ownerLabel === undefined ? '' : `（${a.ownerLabel}）`}\n    ${detail(a)}`).join('\n');
            // 没有界面（打印模式）或没有待审批：只列出来；/ao approve <id> 或 /ao deny <id> 处理
            if (list.length === 0 || !ctx.hasUI) {
              ctx.ui.notify(list.length === 0 ? '没有待审批事项' : `${text}\n\n处理：/ao approve <id> 或 /ao deny <id>`, 'info');
              return;
            }
            // 有界面：先选一项，再选怎么处理
            const labels = list.map((a) => `[${a.kind === 'research' ? '研究' : '运维'}] ${a.title}${a.ownerLabel === undefined ? '' : `（${a.ownerLabel}）`}`);
            const picked = await ctx.ui.select(`待审批 ${list.length} 项：选一项处理`, [...labels, '取消']);
            const idx = picked === undefined ? -1 : labels.indexOf(picked);
            if (idx < 0) return;
            const a = list[idx]!;
            const act = (typeof a.action === 'string' ? JSON.parse(a.action) : a.action) as { type?: string } | undefined;
            const choices: [string, string][] =
              act?.type === 'retry-or-resume'
                ? [['续跑（从断点继续）', 'approved:resume'], ['重跑（从头开始）', 'approved:restart'], ['拒绝', 'denied']]
                : [['批准', 'approved'], ['拒绝', 'denied']];
            const how = await ctx.ui.select(`${a.title}\n${detail(a).replace(/\n {4}/g, '\n')}`, [...choices.map((x) => x[0]), '先不处理']);
            const decision = choices.find((x) => x[0] === how)?.[1];
            if (decision === undefined) return;
            const r = await c.call<{ status: string }>('approvals.answer', { id: a.id, decision });
            ctx.ui.notify(`${a.title}：${r.status === 'approved' ? '已批准' : r.status === 'denied' ? '已拒绝' : r.status}`, 'info');
            return;
          }
          case 'approve':
          case 'deny': {
            // /ao approve <id> [选项]：审批带选项（如 resume / restart）时用 approved:<选项>
            const decision = sub === 'approve' ? (rest[1] === undefined ? 'approved' : `approved:${rest[1]}`) : 'denied';
            const a = await c.call<{ status: string; title: string; result?: unknown }>('approvals.answer', { id: rest[0], decision });
            ctx.ui.notify(`${a.title}：${a.status}${a.result === undefined ? '' : ` → ${JSON.stringify(a.result).slice(0, 200)}`}`, 'info');
            void refreshStatus();
            return;
          }
          case 'matrix': {
            if (rest[0] === undefined) {
              const list = await c.call<{ id: string; name: string; status: string; counts: Record<string, number> }[]>('research.matrix.list', {});
              ctx.ui.notify(list.map((m) => `${m.id} ${m.status} ${m.name}  ✓${m.counts['completed'] ?? 0} ▶${m.counts['running'] ?? 0} …${m.counts['pending'] ?? 0} ✗${(m.counts['failed'] ?? 0) + (m.counts['lost'] ?? 0)} /${m.counts['total'] ?? 0}`).join('\n') || '没有矩阵', 'info');
              return;
            }
            if (rest[1] === 'pause' || rest[1] === 'resume') {
              await c.call(`research.matrix.${rest[1]}`, { id: rest[0] });
              ctx.ui.notify(`矩阵 ${rest[0]} 已${rest[1] === 'pause' ? '暂停' : '恢复'}`, 'info');
              return;
            }
            const m = await c.call<{ name: string; status: string; pausedReason?: string; cells: { key: string; state: string; attempts: number; jobId?: string }[] }>('research.matrix.get', { id: rest[0] });
            ctx.ui.notify(`${m.name} · ${m.status}${m.pausedReason === undefined ? '' : `（${m.pausedReason}）`}\n${m.cells.map((x) => `  ${x.key.padEnd(16)} ${x.state}${x.attempts > 1 ? ` · 第 ${x.attempts} 次` : ''}${x.jobId === undefined ? '' : ` · ${x.jobId}`}`).join('\n')}`, 'info');
            return;
          }
          case 'member': {
            // /ao member log [名字]：本任务群成员的审计记录（请求、工具调用、分享、提交、合并主线、沙箱出站）
            if (rest[0] !== 'log') throw new Error('用法：/ao member log [名字]');
            const who = rest.slice(1).join(' ').trim();
            let r: { name?: string; text: string };
            try {
              r = await c.call<{ name?: string; text: string }>('members.log', { ...(who === '' ? {} : { member: who }) });
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              if (/not found|unknown method|-32601/i.test(msg)) throw new Error('这个 hub 版本较旧，还没有 members.log（升级 pi-always-on 后可用）；可以先在飞书群里发“@机器人 audit @某人”');
              throw e;
            }
            ctx.ui.notify(`成员审计：${r.name ?? (who === '' ? '所有成员' : who)}\n${r.text}`, 'info');
            return;
          }
          case 'agent': {
            if (rest[0] === 'ask') {
              const q = rest.slice(1).join(' ').trim();
              if (q.length === 0) throw new Error('用法：/ao agent ask <问题>');
              ctx.ui.notify('ao: 已提交给后台 agent，等待回答…', 'info');
              const r = await c.call<{ answer: string }>('agent.ask', { question: q }, 600_000);
              ctx.ui.notify(`后台 agent：\n${r.answer}`, 'info');
              return;
            }
            if (rest[0] === 'move') {
              const to = rest.slice(1).find((x) => !x.startsWith('--'));
              if (to === undefined) throw new Error('用法：/ao agent move <机器> [--fresh]');
              const fresh = rest.includes('--fresh');
              ctx.ui.notify(`ao: 正在把后台 agent 迁移到 ${to}${fresh ? '（新对话）' : ''}：体检 → checkpoint → 快照 → 接任…`, 'info');
              const r = await c.call<Record<string, unknown>>('agent.move', { to, fresh }, 1_800_000);
              ctx.ui.notify(formatMoveResult(r), r['ok'] === true ? 'info' : 'error');
              return;
            }
            ctx.ui.notify(formatAgentStatus(await c.call<Record<string, unknown>>('agent.status')), 'info');
            return;
          }
          case 'autonomy': {
            const op = rest[0] ?? 'status';
            if (op === 'off') {
              await c.call('research.autonomy.off', {});
              ctx.ui.notify('ao: 自主模式已关闭（回到 L0）', 'info');
              return;
            }
            if (op === 'confirm') {
              if (lastAutonomyDraft === undefined) throw new Error('没有待确认的自主配置；先让 agent 用 ao_autonomy 起草');
              const d = await c.call<{ hash: string; errors: string[]; summary: string }>('research.autonomy.draft', { profile: lastAutonomyDraft });
              if (d.errors.length > 0) throw new Error(`配置有误：${d.errors.join('；')}`);
              const ok = ctx.hasUI ? await ctx.ui.confirm('确认自主模式授权', `${d.summary}\n\n确认后在窗口内生效，窗口结束自动回到 L0。`) : false;
              if (!ok) {
                ctx.ui.notify('ao: 未确认', 'info');
                return;
              }
              const r = await c.call<{ hash: string; window: { start: number; end: number } }>('research.autonomy.confirm', { profile: lastAutonomyDraft });
              ctx.ui.notify(`ao: 已授权（${r.hash}），窗口 ${new Date(r.window.start).toLocaleString()} – ${new Date(r.window.end).toLocaleString()}`, 'info');
              return;
            }
            const st = await c.call<{ level: string; armed: boolean; active: boolean; gpuHoursUsed: number; budget?: { gpuHours: number }; log: { at: number; action: string; detail: unknown }[] }>('research.autonomy.status', {});
            ctx.ui.notify(
              `自主模式 ${st.level}${st.active ? '（窗口内）' : st.armed ? '（已布防，等待窗口）' : ''} · 已用 ${st.gpuHoursUsed}/${st.budget?.gpuHours ?? '-'} GPU 小时\n${st.log
                .slice(0, 12)
                .map((l) => `  ${new Date(l.at).toLocaleTimeString()} ${l.action} ${JSON.stringify(l.detail).slice(0, 120)}`)
                .join('\n')}`,
              'info',
            );
            return;
          }
          case 'timers': {
            const list = await c.call<{ id: string; kind: string; dueAt: number; cron?: string; text: string; owner: string; command?: { command: string | string[]; exec?: string } }[]>('timers.list', { scope: rest[0] === 'all' ? 'all' : 'task' });
            const kindLabel: Record<string, string> = { followup: '叫醒', schedule: '周期叫醒', report: '报告', command: '定时命令' };
            ctx.ui.notify(
              list
                .map((t) => `${t.id} ${kindLabel[t.kind] ?? t.kind} ${new Date(t.dueAt).toLocaleString()}${t.cron === undefined ? '' : ` (${t.cron})`} · ${t.text}${t.command === undefined ? '' : ` · ${Array.isArray(t.command.command) ? t.command.command.join(' ') : t.command.command}${t.command.exec === undefined ? '' : ` @${t.command.exec}`}`}`)
                .join('\n') || '没有定时器',
              'info',
            );
            return;
          }
          case 'briefs': {
            const list = await c.call<{ id: string; title: string; status: string }[]>('duties.list', {});
            ctx.ui.notify(list.map((d) => `${d.id} ${d.status} ${d.title}`).join('\n') || '没有委托', 'info');
            return;
          }
          case 'cheatsheet': {
            // 命令速查表：显示位置；绑定了任务时顺便发到飞书（这个任务的话题或项目群）
            const pdf = join(packageRoot(), 'docs', 'cheatsheet', 'cheatsheet.pdf');
            if (!existsSync(pdf)) throw new Error(`找不到 ${pdf}`);
            let sent = '';
            if (task !== undefined) {
              const r = await c.call<{ place: string }>('session.share', { name: 'pi-always-on 命令速查.pdf', data: readFileSync(pdf).toString('base64'), caption: '命令速查表（飞书里随时可以发“@机器人 cheatsheet”要这份 PDF）' }).catch(() => undefined);
              if (r !== undefined) sent = '，已发到飞书';
            }
            ctx.ui.notify(`命令速查表：${pdf}${sent}（飞书里发“@机器人 cheatsheet”也能拿到）`, 'info');
            return;
          }
          case 'feishu': {
            // 交接到飞书：在这个任务的话题（或绑定群）里发一张“从这里继续”的卡；离开电脑后在那里回复，就是对这个 pi 说
            if (task === undefined) throw new Error('这个会话还没有绑定任务：先 /ao task use <id> 或 /ao task new <标题>');
            const note = rest.join(' ').trim();
            const [groups, approvals] = await Promise.all([
              c.call<{ exec: string; jobs: JobSummary[] }[]>('jobs.list', { limit: 50, scope: 'task', active: true }).catch(() => []),
              c.call<{ title: string }[]>('approvals.list', { status: 'pending', scope: 'task' }).catch(() => []),
            ]);
            const running = groups.flatMap((g) => g.jobs).filter((j) => j.state === 'running' || j.state === 'admitting');
            const doing = lastAssistantLine(ctx);
            const lines = [
              ...(note === '' ? [] : [note, '']),
              ...(doing === undefined ? [] : [`**最近在做**：${doing}`]),
              `**作业**：${running.length === 0 ? '没有运行中的' : `${running.length} 个运行中（${running.slice(0, 3).map((j) => j.name).join('、')}${running.length > 3 ? ' 等' : ''}）`}`,
              `**待审批**：${approvals.length === 0 ? '没有' : `${approvals.length} 项（${approvals.slice(0, 2).map((a) => a.title).join('；')}${approvals.length > 2 ? ' 等' : ''}）`}`,
              '',
              '在这个话题里直接回复，就是对这个 pi 说；它的回答也会发回这里。',
            ];
            await c.call('session.reply', { text: lines.join('\n'), handoff: true });
            // 交接后按“离开”处理：之后的通知推到飞书
            presence = 'away';
            await c.call('session.presence', { presence: 'away' }).catch(() => undefined);
            ctx.ui.notify(`已交接到飞书：「${task.title}」的话题里有一张“从这里继续”的卡；你已切换为离开（回来后 /ao back）`, 'info');
            return;
          }
          case 'away':
          case 'back': {
            presence = sub === 'away' ? 'away' : 'present';
            await c.call('session.presence', { presence });
            ctx.ui.notify(presence === 'away' ? '已切换为离开：提交按无人值守处理，紧急事项发到通知渠道' : '已切换为在场', 'info');
            if (sub === 'away' && rest.includes('--autonomy')) {
              // D29：夜间自主改代码只能在独立的 agent/* 分支上进行；基于它的运行只算探索实验
              let branch = '';
              try {
                branch = execFileSync('git', ['-C', ctx.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
              } catch {
                branch = '';
              }
              if (!branch.startsWith('agent/')) {
                const top = repoTop(ctx.cwd);
                const date = new Date().toISOString().slice(0, 10);
                const r = ensureWorktree(top, `agent/${date}-${basename(top)}`, join(dirname(top), `${basename(top)}-agent-${date}`));
                const wt = r.folder;
                const wtBranch = r.branch;
                ctx.ui.notify(`ao: 已为夜间自主改代码${r.reused ? '复用' : '创建'} worktree ${wt}（分支 ${wtBranch}）。请让本会话只在该目录修改代码；基于该分支的运行一律是探索实验，合并由你早上审阅决定。`, 'warning');
              } else {
                ctx.ui.notify(`ao: 当前在 ${branch} 分支，自主改代码只影响该分支；基于它的运行一律是探索实验。`, 'info');
              }
            }
            void refreshStatus();
            return;
          }
          case 'restart': {
            // 让 daemon 退出；客户端会自动重连并用当前安装的版本重新拉起（作业由 ao-exec 托管，不受影响）
            const before = await c.call<{ pid?: number }>('daemon.info', {}).catch(() => ({}) as { pid?: number });
            await c.call('daemon.shutdown', {}).catch(() => undefined);
            ctx.ui.notify(`ao: 正在重启后台 daemon${before.pid === undefined ? '' : `（pid ${before.pid}）`}，几秒后自动重连…`, 'info');
            return;
          }
          case 'notify': {
            // /ao notify [critical|important|all] [--present on|off]
            const levels: Record<string, string> = { critical: 'critical', 紧急: 'critical', important: 'important', 重要: 'important', all: 'all', 全部: 'all', 异动: 'all' };
            const params: Record<string, unknown> = {};
            const lv = rest.find((x) => !x.startsWith('--') && x !== 'on' && x !== 'off');
            if (lv !== undefined) {
              if (levels[lv] === undefined) throw new Error('用法：/ao notify [critical|important|all] [--present on|off]');
              params['notifyLevel'] = levels[lv];
            }
            const presentAt = rest.indexOf('--present');
            if (presentAt >= 0) params['notifyWhenPresent'] = rest[presentAt + 1] === 'on';
            const st = Object.keys(params).length > 0 ? await c.call<Record<string, unknown>>('settings.set', params) : await c.call<Record<string, unknown>>('settings.get', {});
            ctx.ui.notify(formatSettings(st), 'info');
            return;
          }
          case 'idle': {
            const m = rest[0];
            if (m === undefined) {
              ctx.ui.notify(formatSettings(await c.call<Record<string, unknown>>('settings.get', {})), 'info');
              return;
            }
            if (!/^\d+$/.test(m)) throw new Error('用法：/ao idle <分钟>（0 表示不自动离开）');
            ctx.ui.notify(formatSettings(await c.call<Record<string, unknown>>('settings.set', { idleAwayMinutes: Number(m) })), 'info');
            return;
          }
          case 'peers': {
            if (rest[0] === 'add') {
              const name = rest[1];
              const flag = (k: string): string | undefined => {
                const i = rest.indexOf(k);
                return i < 0 ? undefined : rest[i + 1];
              };
              const ssh = flag('--ssh') ?? name;
              if (name === undefined || name.startsWith('--')) throw new Error('用法：/ao peers add <名字> [--ssh <主机或别名>] [--home <远端目录>] [--cwd <远端默认工作目录>] [--default]');
              ctx.ui.notify(`ao: 正在部署并连接 ${name}（ssh ${ssh}），可能需要一分钟…`, 'info');
              const params: Record<string, unknown> = { name, ssh, makeDefault: rest.includes('--default') };
              const h = flag('--home');
              if (h !== undefined) params['home'] = h;
              const wd = flag('--cwd');
              if (wd !== undefined) params['cwd'] = wd;
              const r = await c.call<{ ok: boolean; error?: string; default?: boolean }>('peers.add', params, 180_000);
              ctx.ui.notify(r.ok ? `ao: 已添加 ${name}${r.default === true ? '，并设为默认机器' : ''}；已写入 config.json` : `ao: 添加 ${name} 失败：${r.error ?? '未知原因'}`, r.ok ? 'info' : 'error');
              return;
            }
            const peers = await c.call<{ name: string; connected: boolean; state?: string; lastError?: string }[]>('peers.list');
            const info = await c.call<{ defaultExec?: string }>('hub.info');
            ctx.ui.notify(
              peers.map((p) => `${p.connected ? '●' : '○'} ${p.name}${p.name === info.defaultExec ? '（默认）' : ''}${p.connected ? '' : ` · ${p.lastError ?? p.state ?? '未连接'}`}`).join('\n') +
                '\n添加远端机器：/ao peers add <名字> --ssh <主机> [--default]',
              'info',
            );
            return;
          }
          case 'status':
            ctx.ui.notify(`${c.target} · ${c.state}${c.lastError === undefined ? '' : ` · ${c.lastError}`}\n${JSON.stringify(await c.call('hub.info'), null, 2)}`, 'info');
            return;
          default:
            ctx.ui.notify(commandHelp, 'info');
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        // 扩展比正在运行的 daemon 新：新命令在旧 daemon 上不存在
        ctx.ui.notify(/unknown method/i.test(msg) ? `${msg}\n后台 daemon 还是旧版本。执行 /ao restart 换成当前安装的版本（正在运行的作业不受影响）。` : msg, 'error');
      }
    },
  });

  // 快捷键 shift+down 打开面板；<home>/no-shortcut 存在时不绑定（例如与其他扩展的快捷键冲突时，由用户自己关掉）。
  // 不检测其他扩展是否安装（解耦：不按名称识别其他插件）。
  if (!existsSync(join(home, 'no-shortcut'))) {
    pi.registerShortcut('shift+down', {
      description: 'Open the pi-always-on panel',
      handler: async (ctx) => {
        current = ctx;
        if (client !== undefined) await openPanel(ctx, client);
      },
    });
  }
}

/** /ao notify、/ao idle 的显示。 */
export function formatSettings(st: Record<string, unknown>): string {
  const level = String(st['notifyLevel'] ?? 'important');
  const desc: Record<string, string> = {
    critical: 'critical · 只推审批、失败和需要你处理的提醒',
    important: 'important · 再加正式实验成功、批处理完成、触发器、agent 的消息（默认）',
    all: 'all · 再加所有作业的开始和结束、监控告警（异动）',
  };
  const idle = Number(st['idleAwayMinutes'] ?? 30);
  return [
    `通知层级  ${desc[level] ?? level}`,
    `在场时    ${st['notifyWhenPresent'] === true ? '也推送飞书和手机' : '不推送飞书和手机（离开后才推）'}`,
    `自动离开  ${idle === 0 ? '关闭（只有 /ao away 才算离开）' : `${idle} 分钟没有输入`}`,
    '修改：/ao notify critical|important|all · /ao notify --present on|off · /ao idle <分钟>',
  ].join('\n');
}

/** 云文档里能嵌入的图片：扩展名、单张上限、张数上限、合计上限（连同 Markdown 本身；本机 RPC 一行最多 16 MB，base64 后要放得下）。 */


/** ao_share 能分享的文件：工作目录内（解析符号链接后再核对）、不超过 20 MB、不是密钥类文件（规则在 kernel/common/shareable.ts，群成员的 share_file 共用）。 */
export { docImages, shareablePath };
