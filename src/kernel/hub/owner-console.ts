// 飞书上的 ao 命令（主人专用）：在单聊、任务话题或任务群里发“ao …”，或点控制台卡片上的按钮，做 pi 里 /ao 的常用操作。
//   ao / ao console [任务]    控制台卡片：在场、通知、静音、作业（日志 / 停止）、定时器（取消）、待审批、关闭任务
//   ao list [all|任务] · ao show <作业> · ao logs <作业> [源] · ao stop <作业>
//   ao timers [all|任务] · ao timers cancel <定时器>
//   ao approvals [任务] · ao approve <审批> · ao deny <审批>
//   ao away [任务] · ao back [任务] · ao notify [critical|important|all] [--present on|off] · ao idle <分钟>
//   ao task [list [all] | close [任务]] · ao sessions · ao help
// 停止作业、关闭任务先回一张确认卡（列出影响），点【确认】（等于带 --yes 再发一次）才执行。
// 在有别人的群里（共享项目群、没绑定任务的普通群）：只有只涉及这个群的任务的结果贴在群里；涉及别的任务或全部任务的
// （总览、ao list all、ao task list、ao task close <别的任务>、通知设置……）私信给你，群里只回一句“已私信给你”（#concerns）。
// 只有主人能用：成员（包括“完全”权限）发 ao 会被拒绝（service.ts #onMemberMessage），卡片按钮由渠道只认主人（channel.ts）。
// 渲染与解析都在这里；service.ts 只提供 OwnerConsoleHub 里的几项能力。

import { resolveId } from '../common/ids.ts';
import type { Severity } from '../domain/event.ts';
import type { ControlRow, NotifyLevel, Presence } from './interfaces.ts';
import type { Task } from './store.ts';
import type { TimerRow } from './timers.ts';

/** 控制台用到的作业字段（exec.jobs 的子集）。 */
export interface ConsoleJob {
  id: string;
  name: string;
  state: string;
  exec: string;
  owner: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  failure?: string;
  category?: string;
}

/** 回复一张卡（service 负责发到原处：任务话题 / 群 / 单聊）。 */
export type ConsoleSend = (m: { severity?: Severity; title: string; body: string; controls?: ControlRow[]; details?: { title: string; text: string } }) => void;

/** 在群里执行时的去向：shared = 群里有别人；sendPrivate = 私信给你。 */
export interface ConsoleWhere {
  shared?: boolean;
  sendPrivate?: ConsoleSend;
  /** 命令来自哪个渠道（渠道名）：审批的回答来源、在场切换的原因。 */
  via?: string;
}

/** service.ts 提供的能力。 */
export interface OwnerConsoleHub {
  activeTasks(): Task[];
  task(id: string): Task | undefined;
  label(owner: string): string;
  /** 任务主驾驶的在场状态。 */
  presenceOf(task: string): Presence | 'offline';
  settings(): { notifyLevel: NotifyLevel; notifyWhenPresent: boolean; idleAwayMinutes: number };
  /** 修改并保存通知设置；hub 没接上保存功能时为 undefined（只能在 pi 里改）。 */
  applySettings: ((patch: { notifyLevel?: NotifyLevel; notifyWhenPresent?: boolean; idleAwayMinutes?: number }) => void) | undefined;
  mutedUntil(): number | undefined;
  /** 所有机器上的作业（task 给出时只要这个任务的）。 */
  jobs(task?: string): Promise<ConsoleJob[]>;
  /** 作业 ID（可写前缀）→ 完整 ID 与所在机器。 */
  locateJob(id: string): Promise<{ exec: string; id: string }>;
  jobDetail(exec: string, id: string): Promise<ConsoleJob & { summary?: string; verdict?: string; exitCode?: number; runDir?: string }>;
  readLog(exec: string, id: string, source?: string): Promise<{ source: string; text: string }>;
  /** 以主人身份停止（不再请审批：这就是主人本人点的）。 */
  stopJob(exec: string, id: string): Promise<void>;
  timers(task?: string): TimerRow[];
  cancelTimer(id: string): void;
  pendingApprovals(task?: string): { id: string; title: string; owner: string; kind: string }[];
  /** 文字审批（approve / deny <审批 ID>），结果用 send 回复。 */
  answerApproval(verb: 'approve' | 'deny', id: string, send: ConsoleSend, via?: string): Promise<void>;
  /** 把这个任务（省略时：你所有的 pi 会话）设为在场 / 离开；返回改了几个会话。 */
  setPresence(task: string | undefined, presence: Presence, via?: string): number;
  closeTask(id: string): void;
  sessions(): { label: string; online: boolean; presence: Presence; task?: string; observer: boolean }[];
}

const STATE: Record<string, string> = { running: '▶ 运行中', admitting: '… 提交中', queued: '… 排队', completed: '✓ 完成', failed: '✗ 失败', lost: '? 失联', killed: '■ 已停止' };
const LEVELS: NotifyLevel[] = ['critical', 'important', 'all'];
const LEVEL_TEXT: Record<NotifyLevel, string> = { critical: '只推审批和失败', important: '默认', all: '全部' };
const RUNNING = new Set(['running', 'admitting', 'queued', 'pending']);

/** “ao”后面能跟的第一个词（不在这里的“ao …”是普通消息，例如“AO 的设计怎么样”）。mute / unmute / report / status 由 service 转成不带 ao 的写法。 */
export const CONSOLE_SUBCOMMANDS: ReadonlySet<string> = new Set(['console', 'panel', 'list', 'show', 'logs', 'stop', 'timers', 'approvals', 'approve', 'deny', 'away', 'back', 'notify', 'idle', 'task', 'sessions', 'help', 'mute', 'unmute', 'report', 'status']);

/** 这条消息是不是 ao 命令：只有“ao”，或“ao <认识的子命令> …”。返回 ao 之后的参数文字。 */
export function aoCommandArgs(text: string): string | undefined {
  const m = /^ao(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (m === null) return undefined;
  const args = (m[1] ?? '').trim();
  const first = args.split(/\s+/)[0]!.toLowerCase();
  return args === '' || CONSOLE_SUBCOMMANDS.has(first) ? args : undefined;
}

export const CONSOLE_HELP = [
  '在飞书里发 ao 加参数，和 pi 里的 /ao 一样（只有你能用）：',
  'ao：控制台卡片（作业、定时器、审批、在场、通知，点按钮操作）',
  'ao list [all|任务] · ao show <作业> · ao logs <作业> [stdout|stderr] · ao stop <作业>',
  'ao timers [all|任务] · ao timers cancel <定时器>',
  'ao approvals [任务] · ao approve <审批> · ao deny <审批>',
  'ao away [任务] · ao back [任务] · ao notify [critical|important|all] [--present on|off] · ao idle <分钟>',
  'ao task · ao task list [all] · ao task close [任务]',
  'ao sessions · ao mute 2h · ao unmute · ao report',
  'ID 写开头一段就行。在任务话题或任务群里发，默认就是这个任务；停止作业、关闭任务会先让你确认。',
  '在有别人的群里发：只涉及这个群的任务的结果贴在群里，其他（总览、全部作业、别的任务）私信给你。',
].join('\n');

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 60 ? `${m} 分钟` : m < 2_880 ? `${Math.floor(m / 60)} 小时` : `${Math.floor(m / 1_440)} 天`;
}

function hm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 日志文字 → 最后 n 行（去掉颜色码，进度条只留最后一帧）。 */
export function logTail(text: string, n = 30): string[] {
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split('\n')
    .map((l) => l.split('\r').filter((x) => x.length > 0).at(-1) ?? '')
    .filter((l) => l.trim().length > 0)
    .slice(-n);
}

function jobLine(j: ConsoleJob, now: number, withOwner: boolean, label: (o: string) => string): string {
  const when = RUNNING.has(j.state) ? `已运行 ${ago(now - (j.startedAt ?? j.createdAt))}` : j.endedAt === undefined ? '' : `${ago(now - j.endedAt)}前`;
  return [`${STATE[j.state] ?? j.state} **${j.name}**`, [j.exec, when, withOwner ? label(j.owner) : undefined].filter((x) => x !== undefined && x !== '').join(' · ')].join('\n');
}

type Button = NonNullable<ControlRow['buttons']>[number];

function jobButtons(j: ConsoleJob): Button[] {
  return [{ label: '日志', ao: `logs ${j.id}` }, ...(RUNNING.has(j.state) ? [{ label: '停止', ao: `stop ${j.id}`, danger: true }] : [])];
}

/** 作业排序：运行中的在前，其余按结束时间倒序。 */
function sortJobs(jobs: ConsoleJob[]): ConsoleJob[] {
  return [...jobs].sort((a, b) => Number(RUNNING.has(b.state)) - Number(RUNNING.has(a.state)) || (b.endedAt ?? b.startedAt ?? b.createdAt) - (a.endedAt ?? a.startedAt ?? a.createdAt));
}

export class OwnerConsole {
  readonly #hub: OwnerConsoleHub;
  readonly #now: () => number;

  constructor(hub: OwnerConsoleHub, now: () => number = Date.now) {
    this.#hub = hub;
    this.#now = now;
  }

  /** 执行“ao”之后的参数文字。task：消息所在的任务（任务话题 / 任务群），没有时是单聊或总群。 */
  async run(args: string, task: string | undefined, sendHere: ConsoleSend, where: ConsoleWhere = {}): Promise<void> {
    const words = args.trim().split(/\s+/).filter((w) => w.length > 0);
    const yes = words.includes('--yes');
    const plain = words.filter((w) => w !== '--yes');
    const [sub = '', ...rest] = plain;
    // 群里有别人：结果只涉及这个群的任务（或是帮助）才贴在群里，否则私信给你
    let send = sendHere;
    if (where.shared === true) {
      let about: string;
      try {
        about = await this.#concerns(sub.toLowerCase(), rest, task);
      } catch {
        about = 'all';
      }
      if (about !== 'public' && (task === undefined || about !== task)) {
        if (where.sendPrivate === undefined) {
          sendHere({ title: '请在单聊里发', body: '这个命令涉及别的任务或全部任务，不在有别人的群里显示。请在和机器人的单聊里发。' });
          return;
        }
        send = where.sendPrivate;
        sendHere({ title: '已私信给你', body: `“ao ${plain.join(' ')}”涉及${task === undefined ? '你的任务' : '别的任务或全部任务'}，结果发在和机器人的单聊里，不贴在这个群。` });
      }
    }
    const fail = (title: string, body: string): void => send({ severity: 'warn', title, body });
    try {
      switch (sub.toLowerCase()) {
        case '':
        case 'console':
        case 'panel':
          return await this.console(rest.length > 0 ? this.#task(rest.join(' ')) : task, send);
        case 'list':
          return await this.#list(rest[0] === 'all' ? undefined : rest.length > 0 ? this.#task(rest.join(' ')) : task, send);
        case 'show':
          return await this.#show(this.#need(rest[0], 'ao show <作业>'), send);
        case 'logs':
          return await this.#logs(this.#need(rest[0], 'ao logs <作业> [stdout|stderr]'), rest[1], send);
        case 'stop':
          return await this.#stop(this.#need(rest[0], 'ao stop <作业>'), yes, send);
        case 'timers':
          if (rest[0] === 'cancel') return this.#cancelTimer(this.#need(rest[1], 'ao timers cancel <定时器>'), send);
          return this.#timers(rest[0] === 'all' ? undefined : rest.length > 0 ? this.#task(rest.join(' ')) : task, send);
        case 'approvals':
          return this.#approvals(rest.length > 0 ? this.#task(rest.join(' ')) : task, send);
        case 'approve':
        case 'deny':
          return await this.#hub.answerApproval(sub.toLowerCase() as 'approve' | 'deny', this.#need(rest[0], `ao ${sub} <审批>`), send, where.via);
        case 'away':
        case 'back':
          return this.#presence(rest.length > 0 ? this.#task(rest.join(' ')) : task, sub.toLowerCase() === 'away' ? 'away' : 'present', send, where.via);
        case 'notify':
          return this.#notify(rest, send);
        case 'idle':
          return this.#idle(rest[0], send);
        case 'task':
          return await this.#taskCmd(rest, task, yes, send);
        case 'sessions':
          return this.#sessions(send);
        case 'help':
          return send({ title: 'ao 命令', body: CONSOLE_HELP });
        default:
          return send({ title: `不认识“ao ${sub}”`, body: CONSOLE_HELP });
      }
    } catch (error) {
      fail('没能执行', error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * 这条命令的结果涉及哪个任务：任务 ID；'all' = 全部或别的（总览、设置、会话）；'public' = 不含任何任务的内容（帮助）。
   * 在有别人的群里，只有等于这个群的任务的才贴在群里。解析失败（找不到、不唯一）时抛错，调用方按 'all' 处理（错误信息里可能列出别的任务）。
   */
  async #concerns(sub: string, rest: string[], task: string | undefined): Promise<string> {
    const taskArg = (fallback: string | undefined): string => (rest.length > 0 ? this.#task(rest.join(' ')) : (fallback ?? 'all'));
    switch (sub) {
      case '':
      case 'console':
      case 'panel':
      case 'away':
      case 'back':
      case 'approvals':
        return taskArg(task);
      case 'list':
        return rest[0] === 'all' ? 'all' : taskArg(task);
      case 'timers': {
        if (rest[0] === 'all') return 'all';
        if (rest[0] !== 'cancel') return taskArg(task);
        const all = this.#hub.timers();
        const id = rest[1] === undefined ? undefined : resolveId(rest[1], all.map((x) => x.id));
        return all.find((x) => x.id === id)?.owner ?? 'all';
      }
      case 'show':
      case 'logs':
      case 'stop': {
        if (rest[0] === undefined) return 'public';
        const { exec, id } = await this.#hub.locateJob(rest[0]);
        return (await this.#hub.jobDetail(exec, id)).owner;
      }
      case 'approve':
      case 'deny': {
        const arg = rest[0] ?? '';
        const hit = /^\d+$/.test(arg) || arg === '' ? [] : this.#hub.pendingApprovals().filter((a) => a.id.startsWith(arg));
        return hit.length === 1 ? hit[0]!.owner : 'all';
      }
      case 'task': {
        const [op = '', ...args] = rest;
        if (op === '') return task ?? 'public';
        if (op === 'close') return args.length > 0 ? this.#task(args.join(' ')) : (task ?? 'all');
        return 'all';
      }
      case 'help':
        return 'public';
      default:
        return CONSOLE_SUBCOMMANDS.has(sub) ? 'all' : 'public';
    }
  }

  /** 控制台：一个任务（task 给出时）或总览。 */
  async console(task: string | undefined, send: ConsoleSend): Promise<void> {
    const now = this.#now();
    const st = this.#hub.settings();
    const muted = this.#hub.mutedUntil();
    const controls: ControlRow[] = [];
    const t = task === undefined ? undefined : this.#hub.task(task);
    const head: string[] = [];
    if (t !== undefined) {
      const p = this.#hub.presenceOf(t.id);
      head.push(`**${t.title}**${t.project === undefined ? '' : ` · ${t.project}`}`);
      head.push(`pi 会话：${p === 'offline' ? '离线' : p === 'present' ? '在场' : '离开'}`);
    } else {
      const tasks = this.#hub.activeTasks();
      head.push(`进行中的任务 ${tasks.length} 个`);
    }
    head.push(`通知：${st.notifyLevel}（${LEVEL_TEXT[st.notifyLevel]}）${st.notifyWhenPresent ? '' : ' · 在场时不推'}${muted === undefined ? '' : ` · 静音到 ${hm(muted)}`}`);
    const presenceTarget = t === undefined ? undefined : this.#hub.presenceOf(t.id);
    controls.push({
      buttons: [
        presenceTarget === 'present' || (t === undefined && this.#hub.sessions().some((s) => s.online && s.presence === 'present')) ? { label: '设为离开', ao: t === undefined ? 'away' : `away ${t.id}` } : { label: '设为在场', ao: t === undefined ? 'back' : `back ${t.id}` },
        muted === undefined ? { label: '静音 2 小时', ao: 'mute 2h' } : { label: '取消静音', ao: 'unmute' },
        ...LEVELS.filter((l) => l !== st.notifyLevel).map((l) => ({ label: `通知 ${l}`, ao: `notify ${l}` })),
      ],
    });
    // 作业
    const jobs = sortJobs(await this.#hub.jobs(t?.id));
    const running = jobs.filter((j) => RUNNING.has(j.state));
    const shown = [...running, ...jobs.filter((j) => !RUNNING.has(j.state))].slice(0, t === undefined ? 6 : 8);
    controls.push({ text: `**作业**（运行中 ${running.length}）${shown.length === 0 ? '\n没有作业' : ''}` });
    for (const j of shown) controls.push({ text: jobLine(j, now, t === undefined, (o) => this.#hub.label(o)), buttons: jobButtons(j) });
    // 定时器（不含内置的早报 / 周报）
    const timers = this.#hub.timers(t?.id).filter((x) => x.kind !== 'report' && x.status === 'active').slice(0, 5);
    if (timers.length > 0) {
      controls.push({ text: '**定时器**' });
      for (const x of timers) controls.push({ text: `${hm(x.dueAt)}${x.cron === undefined ? '' : `（${x.cron}）`} ${x.text.slice(0, 60)}${t === undefined ? ` · ${this.#hub.label(x.owner)}` : ''}`, buttons: [{ label: '取消', ao: `timers cancel ${x.id}` }] });
    }
    // 待审批
    const approvals = this.#hub.pendingApprovals(t?.id);
    if (approvals.length > 0) controls.push({ text: `**待审批 ${approvals.length} 项**\n${approvals.slice(0, 3).map((a) => `· ${a.title}`).join('\n')}`, buttons: [{ label: '查看', ao: t === undefined ? 'approvals' : `approvals ${t.id}` }] });
    // 总览：每个任务一行，点开看它的控制台
    if (t === undefined) {
      const tasks = this.#hub.activeTasks().slice(0, 8);
      if (tasks.length > 0) controls.push({ text: '**任务**' });
      for (const x of tasks) {
        const p = this.#hub.presenceOf(x.id);
        controls.push({ text: `${x.title} · ${p === 'offline' ? '离线' : p === 'present' ? '在场' : '离开'}`, buttons: [{ label: '控制台', ao: `console ${x.id}` }] });
      }
    }
    controls.push({ buttons: [{ label: '刷新', ao: t === undefined ? 'console' : `console ${t.id}`, primary: true }, { label: t === undefined ? '全部作业' : '这个任务的作业', ao: t === undefined ? 'list all' : `list ${t.id}` }, ...(t === undefined ? [] : [{ label: '关闭任务', ao: `task close ${t.id}`, danger: true }])] });
    send({ title: t === undefined ? 'ao 控制台' : `ao 控制台 · ${t.title}`, body: head.join('\n'), controls });
  }

  #task(raw: string): string {
    const tasks = this.#hub.activeTasks();
    const id = resolveId(raw, tasks.map((t) => t.id)) ?? tasks.find((t) => t.title === raw)?.id;
    if (id !== undefined) return id;
    const fuzzy = tasks.filter((t) => t.title.toLowerCase().includes(raw.toLowerCase()));
    if (fuzzy.length === 1) return fuzzy[0]!.id;
    throw new Error(fuzzy.length > 1 ? `“${raw}”对应好几个任务：${fuzzy.map((t) => t.title).join('、')}；写得更具体些` : `没有进行中的任务“${raw}”`);
  }

  #need(v: string | undefined, usage: string): string {
    if (v === undefined || v.length === 0) throw new Error(`用法：${usage}`);
    return v;
  }

  async #list(task: string | undefined, send: ConsoleSend): Promise<void> {
    const now = this.#now();
    const jobs = sortJobs(await this.#hub.jobs(task)).slice(0, 15);
    send({
      title: task === undefined ? '所有作业' : `作业 · ${this.#hub.label(task)}`,
      body: jobs.length === 0 ? '没有作业。' : `最近 ${jobs.length} 个，运行中的在前。`,
      controls: jobs.map((j) => ({ text: jobLine(j, now, task === undefined, (o) => this.#hub.label(o)), buttons: [{ label: '详情', ao: `show ${j.id}` }, ...jobButtons(j)] })),
    });
  }

  async #show(raw: string, send: ConsoleSend): Promise<void> {
    const { exec, id } = await this.#hub.locateJob(raw);
    const j = await this.#hub.jobDetail(exec, id);
    const now = this.#now();
    const lines = [
      `${STATE[j.state] ?? j.state} · ${j.category ?? ''} · ${exec}`,
      `所属：${this.#hub.label(j.owner)}`,
      RUNNING.has(j.state) ? `已运行 ${ago(now - (j.startedAt ?? j.createdAt))}` : j.endedAt === undefined ? '' : `${ago(now - j.endedAt)}前结束，用时 ${ago(j.endedAt - (j.startedAt ?? j.createdAt))}`,
      j.verdict === undefined ? '' : `结论 ${j.verdict}${j.exitCode === undefined ? '' : ` · 退出码 ${j.exitCode}`}`,
      j.failure === undefined ? '' : `失败原因 ${j.failure}`,
      j.summary === undefined ? '' : `摘要 ${j.summary}`,
      j.runDir === undefined ? '' : `运行目录 ${j.runDir}`,
      `ID ${id}`,
    ].filter((l) => l.length > 0);
    send({ title: `作业 ${j.name}`, body: lines.join('\n'), controls: [{ buttons: jobButtons({ ...j, id }) }] });
  }

  async #logs(raw: string, source: string | undefined, send: ConsoleSend): Promise<void> {
    const { exec, id } = await this.#hub.locateJob(raw);
    const r = await this.#hub.readLog(exec, id, source);
    const lines = logTail(r.text, 40);
    const other = r.source === 'stderr' ? 'stdout' : 'stderr';
    send({
      title: `日志 · ${id.slice(0, 12)}（${r.source}）`,
      body: lines.length === 0 ? '日志是空的。' : `最后 ${lines.length} 行，展开查看。`,
      ...(lines.length === 0 ? {} : { details: { title: `${r.source} 末尾`, text: lines.join('\n') } }),
      controls: [{ buttons: [{ label: '刷新', ao: `logs ${id} ${r.source}`, primary: true }, { label: `看 ${other}`, ao: `logs ${id} ${other}` }, { label: '详情', ao: `show ${id}` }] }],
    });
  }

  async #stop(raw: string, yes: boolean, send: ConsoleSend): Promise<void> {
    const { exec, id } = await this.#hub.locateJob(raw);
    const j = await this.#hub.jobDetail(exec, id);
    if (!RUNNING.has(j.state)) {
      send({ title: '作业已经结束', body: `${j.name}：${STATE[j.state] ?? j.state}` });
      return;
    }
    if (!yes) {
      send({
        severity: 'warn',
        title: `停止作业 ${j.name}？`,
        body: `${exec} 上已运行 ${ago(this.#now() - (j.startedAt ?? j.createdAt))}，所属：${this.#hub.label(j.owner)}。\n停止后没保存的进度会丢掉，不能撤销。`,
        controls: [{ buttons: [{ label: '确认停止', ao: `stop ${id} --yes`, danger: true }] }],
      });
      return;
    }
    await this.#hub.stopJob(exec, id);
    send({ title: '已请求停止', body: `${j.name}（${exec}）：停下来后会收到结束通知。` });
  }

  #timers(task: string | undefined, send: ConsoleSend): void {
    const list = this.#hub.timers(task).filter((x) => x.status === 'active').slice(0, 15);
    send({
      title: task === undefined ? '所有定时器' : `定时器 · ${this.#hub.label(task)}`,
      body: list.length === 0 ? '没有定时器。' : `${list.length} 个，按到点时间排序。`,
      controls: list.map((x) => ({ text: `${hm(x.dueAt)}${x.cron === undefined ? '' : `（${x.cron}）`} ${x.kind === 'report' ? `${x.text === 'weekly' ? '周报' : '早报'}` : x.text.slice(0, 80)}${task === undefined ? ` · ${this.#hub.label(x.owner)}` : ''}`, ...(x.kind === 'report' ? {} : { buttons: [{ label: '取消', ao: `timers cancel ${x.id}` }] }) })),
    });
  }

  #cancelTimer(raw: string, send: ConsoleSend): void {
    const all = this.#hub.timers().filter((x) => x.status !== 'done');
    const id = resolveId(raw, all.map((x) => x.id));
    const t = all.find((x) => x.id === id);
    if (t === undefined) throw new Error(`没有定时器 ${raw}（可能已经取消或到点了）`);
    if (t.kind === 'report') throw new Error('早报 / 周报的定时器在配置里改（hub.reports）');
    this.#hub.cancelTimer(t.id);
    send({ title: '已取消定时器', body: `${hm(t.dueAt)} ${t.text.slice(0, 80)}` });
  }

  #approvals(task: string | undefined, send: ConsoleSend): void {
    const list = this.#hub.pendingApprovals(task).slice(0, 10);
    send({
      title: '待审批',
      body: list.length === 0 ? '没有等你处理的审批。' : `${list.length} 项。研究类的也可以在这里批。`,
      controls: list.map((a) => ({ text: `${a.kind === 'research' ? '[研究] ' : ''}${a.title}${task === undefined ? ` · ${this.#hub.label(a.owner)}` : ''}`, buttons: [{ label: '同意', ao: `approve ${a.id}`, primary: true }, { label: '拒绝', ao: `deny ${a.id}`, danger: true }] })),
    });
  }

  #presence(task: string | undefined, presence: Presence, send: ConsoleSend, via?: string): void {
    const n = this.#hub.setPresence(task, presence, via);
    if (n === 0) {
      send({ title: '没有在线的 pi 会话', body: task === undefined ? '现在没有在线的 pi 会话。' : '驱动这个任务的 pi 会话不在线。' });
      return;
    }
    send({
      title: presence === 'away' ? '已设为离开' : '已设为在场',
      body: `${task === undefined ? `你的 ${n} 个 pi 会话` : `「${this.#hub.label(task)}」的 pi 会话`}${presence === 'away' ? '：提交按无人值守处理，重要的事推到这里' : '：通知按在场处理'}。`,
      controls: [{ buttons: [presence === 'away' ? { label: '设为在场', ao: task === undefined ? 'back' : `back ${task}` } : { label: '设为离开', ao: task === undefined ? 'away' : `away ${task}` }] }],
    });
  }

  #notify(rest: string[], send: ConsoleSend): void {
    const patch: { notifyLevel?: NotifyLevel; notifyWhenPresent?: boolean } = {};
    const lv = rest.find((x) => !x.startsWith('--') && x !== 'on' && x !== 'off');
    if (lv !== undefined) {
      if (!LEVELS.includes(lv as NotifyLevel)) throw new Error('用法：ao notify [critical|important|all] [--present on|off]');
      patch.notifyLevel = lv as NotifyLevel;
    }
    const at = rest.indexOf('--present');
    if (at >= 0) {
      const v = rest[at + 1];
      if (v !== 'on' && v !== 'off') throw new Error('用法：ao notify --present on|off');
      patch.notifyWhenPresent = v === 'on';
    }
    if (Object.keys(patch).length > 0) this.#save(patch);
    const st = this.#hub.settings();
    send({
      title: Object.keys(patch).length > 0 ? '已修改通知' : '通知设置',
      body: `层级 ${st.notifyLevel}（${LEVEL_TEXT[st.notifyLevel]}）· 在场时${st.notifyWhenPresent ? '也推' : '不推'} · 闲置 ${st.idleAwayMinutes === 0 ? '不自动离开' : `${st.idleAwayMinutes} 分钟算离开`}`,
      controls: [{ buttons: [...LEVELS.filter((l) => l !== st.notifyLevel).map((l) => ({ label: l, ao: `notify ${l}` })), { label: st.notifyWhenPresent ? '在场时不推' : '在场时也推', ao: `notify --present ${st.notifyWhenPresent ? 'off' : 'on'}` }] }],
    });
  }

  #idle(raw: string | undefined, send: ConsoleSend): void {
    if (raw !== undefined) {
      const m = Number(raw);
      if (!Number.isFinite(m) || m < 0 || m > 24 * 60) throw new Error('用法：ao idle <分钟>（0 = 不自动离开，最多 1440）');
      this.#save({ idleAwayMinutes: m });
    }
    const st = this.#hub.settings();
    send({ title: raw === undefined ? '闲置设置' : '已修改闲置时间', body: st.idleAwayMinutes === 0 ? '不自动切换为离开（只有 ao away 才算离开）。' : `pi 里 ${st.idleAwayMinutes} 分钟没输入算离开。` });
  }

  #save(patch: { notifyLevel?: NotifyLevel; notifyWhenPresent?: boolean; idleAwayMinutes?: number }): void {
    if (this.#hub.applySettings === undefined) throw new Error('这个 hub 不能从飞书改设置，请在 pi 里用 /ao notify、/ao idle');
    this.#hub.applySettings(patch);
  }

  async #taskCmd(rest: string[], task: string | undefined, yes: boolean, send: ConsoleSend): Promise<void> {
    const [op = '', ...args] = rest;
    if (op === 'list') {
      const tasks = this.#hub.activeTasks().slice(0, 15);
      send({
        title: '进行中的任务',
        body: tasks.length === 0 ? '没有进行中的任务。' : `${tasks.length} 个。`,
        controls: tasks.map((x) => ({ text: `**${x.title}**${x.project === undefined ? '' : `\n${x.project}`}`, buttons: [{ label: '控制台', ao: `console ${x.id}` }, { label: '关闭', ao: `task close ${x.id}`, danger: true }] })),
      });
      return;
    }
    if (op === 'close') {
      const id = args.length > 0 ? this.#task(args.join(' ')) : task;
      if (id === undefined) {
        const tasks = this.#hub.activeTasks().slice(0, 15);
        send({ title: '关闭哪个任务？', body: tasks.length === 0 ? '没有进行中的任务。' : '在任务话题或任务群里发 ao task close，或写出任务：ao task close <ID 或标题>。', controls: tasks.map((x) => ({ text: x.title, buttons: [{ label: '关闭', ao: `task close ${x.id}`, danger: true }] })) });
        return;
      }
      const t = this.#hub.task(id);
      if (t === undefined || t.status !== 'active') throw new Error('这个任务已经关闭了');
      if (!yes) {
        const running = (await this.#hub.jobs(id)).filter((j) => RUNNING.has(j.state));
        const timers = this.#hub.timers(id).filter((x) => x.status === 'active' && x.kind !== 'report');
        const lines = [
          `「${t.title}」关闭后不能重新打开：绑定它的 pi 会话都会解除绑定，为它自动建的飞书群会解散（手动绑定的群不动）。`,
          running.length === 0 ? '没有正在运行的作业。' : `⚠ 还有 ${running.length} 个作业在跑（不会被停掉）：${running.slice(0, 3).map((j) => j.name).join('、')}${running.length > 3 ? ' 等' : ''}`,
          timers.length === 0 ? '' : `⚠ 还有 ${timers.length} 个定时器（不会被取消）`,
          '只是暂时放下的话，在 pi 里 /ao task leave 就行。',
        ].filter((l) => l.length > 0);
        send({ severity: 'warn', title: `关闭任务「${t.title}」？`, body: lines.join('\n'), controls: [{ buttons: [{ label: '确认关闭', ao: `task close ${id} --yes`, danger: true }, { label: '先看控制台', ao: `console ${id}` }] }] });
        return;
      }
      this.#hub.closeTask(id);
      send({ title: '任务已关闭', body: `「${t.title}」已关闭。` });
      return;
    }
    if (op !== '') throw new Error('用法：ao task [list [all] | close [任务]]（新建、绑定任务请在 pi 里做）');
    if (task === undefined) {
      send({ title: '这里不属于任何任务', body: '在任务话题或任务群里发 ao task 看当前任务；ao task list 看全部。', controls: [{ buttons: [{ label: '任务列表', ao: 'task list' }] }] });
      return;
    }
    return this.console(task, send);
  }

  #sessions(send: ConsoleSend): void {
    const list = this.#hub.sessions().filter((s) => s.online).slice(0, 15);
    send({
      title: '在线的 pi 会话',
      body: list.length === 0 ? '没有在线的 pi 会话。' : list.map((s) => `${s.presence === 'away' ? '◌' : '●'} ${s.label} · ${s.task === undefined ? '未绑定任务' : `${s.observer ? '观察 ' : ''}${this.#hub.label(s.task)}`}`).join('\n'),
    });
  }
}
