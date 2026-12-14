// 群成员 agent 的共享上下文与控制（docs/feishu.md §6.6）：把 member-context / member-quota / member-scopes / member-audit 与
// exec 侧的成员分支操作（exec.sandbox.sync / commit）接到 hub 上。service.ts 只在几个地方调用这里（小钩子），逻辑都在这个文件里：
//   C1 共享上下文：contextFor()；C2 主线同步：syncFromMain()；C4 分享：share()；
//   E1 额度：admit() / addUsage()；E2 路径范围：scopes + commit()；E3 审计：audit + ownerCommand('审计') + log()；
//   E4 沙箱出口的请求经 toolUsed(kind = egress) 进审计。

import { readFileSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { EventTypes } from '../domain/event.ts';
import { docImages, shareablePath } from '../common/shareable.ts';
import type { Attachment, AskUsage, MessageContext, NoticeExtra } from './interfaces.ts';
import type { Severity } from '../domain/event.ts';
import type { HubStore } from './store.ts';
import { AUDIT_KEEP_DAYS, formatAudit, MemberAudit, type AuditEntry } from './member-audit.ts';
import { memberContextBlock, type OpenAssignmentsProvider } from './member-context.ts';
import { fmtTokens, MemberQuota, membersUsage, parseQuotaArg, type MemberQuotaConfig } from './member-quota.ts';
import { MemberScopes, parseScopeArg } from './member-scopes.ts';
import { checkDataPath, MemberGrants, parseDuration, parseHosts, type MemberGrant } from './member-grants.ts';
import type { MemberWorkspace, MemberWorkspaces } from './member-workspaces.ts';

export interface MemberControlsConfig {
  quota?: MemberQuotaConfig;
  auditDays?: number;
  /** 成员改动的自动合并（默认 off；每个任务可用群里的“自动合并”命令单独设置）。 */
  autoMerge?: 'off' | 'review' | 'docs' | 'all' | 'pi';
}

/** hub 提供给这里的能力（HubService 实现）。 */
export interface MemberControlsHub {
  readonly store: HubStore;
  readonly memberWorkspaces: MemberWorkspaces;
  callExec<T = unknown>(exec: string, method: string, params?: unknown): Promise<T>;
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string } & NoticeExtra): void;
  emit(e: { type: string; severity: Severity; dedupeKey: string; subject: Record<string, unknown>; payload: Record<string, unknown>; owner: string; user: string }): unknown;
  /** 任务绑定的群（没有绑定时 undefined）。 */
  boundChatOf(task: string): string | undefined;
}

const DOC_RE = /\.(md|markdown|txt)$/i;
const ROLE_NAME: Record<string, string> = { qa: '问答', dev: '开发' };

type Say = (title: string, body: string) => void;

export class MemberControls {
  readonly audit: MemberAudit;
  readonly quota: MemberQuota;
  readonly scopes: MemberScopes;
  /** 按人的单独授权：网络、只读数据目录（member-grants.ts）。 */
  readonly grants: MemberGrants;
  /** 成员名下未完成的待办（assignments.ts 的 openAssignments 接到这里；没有时上下文里不列待办）。 */
  assignments: OpenAssignmentsProvider | undefined;
  readonly #hub: MemberControlsHub;

  constructor(hub: MemberControlsHub, opts: { config?: () => MemberControlsConfig | undefined; assignments?: OpenAssignmentsProvider } = {}) {
    this.#hub = hub;
    const cfg = opts.config ?? (() => undefined);
    this.audit = new MemberAudit(hub.store, { keepDays: () => cfg()?.auditDays ?? AUDIT_KEEP_DAYS });
    this.quota = new MemberQuota(hub.store, { config: () => cfg()?.quota });
    this.scopes = new MemberScopes(hub.store);
    this.grants = new MemberGrants(hub.store.db);
    this.assignments = opts.assignments;
  }

  // ---------------------------------------------------------------------------------------------
  // E1 额度 + E3 请求审计

  /** 受理一个成员请求之前：额度用完时拒绝（记审计），否则计一次请求并记审计。 */
  admit(task: string, member: string, name: string, role: string, text: string, now = Date.now()): { ok: true } | { ok: false; title: string; message: string } {
    const c = this.quota.check(task, member, now);
    if (!c.ok) {
      this.audit.record({ task, member, name, kind: 'quota', tool: ROLE_NAME[role] ?? role, summary: text, status: 'denied', at: now });
      return { ok: false, title: '今天的额度用完了', message: `${name} ${c.reason}，今天不再受理你的请求，明天自动恢复。需要更多额度请找任务主人（“@我 quota @${name} …”）。` };
    }
    this.quota.addRequest(task, member, now);
    this.audit.record({ task, member, name, kind: 'request', tool: ROLE_NAME[role] ?? role, summary: text, status: 'ok', at: now });
    return { ok: true };
  }

  /** 宿主报告的这次提问的用量。 */
  addUsage(task: string, member: string, u: AskUsage): void {
    this.quota.addUsage(task, member, { tokens: u.tokens, costUsd: u.costUsd });
  }

  /** 成员 agent 的工具调用 / 沙箱出站请求（WorkspaceTools 调用）：记审计，工具调用计入当天用量。 */
  toolUsed(mw: MemberWorkspace, e: { kind: 'tool' | 'egress' | 'scope'; tool: string; summary: string; status: string }): void {
    this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: e.kind, tool: e.tool, summary: e.summary, status: e.status });
    if (e.kind === 'tool' && e.tool !== 'bash-exit') this.quota.addToolCall(mw.task, mw.member);
  }

  // ---------------------------------------------------------------------------------------------
  // C1 共享上下文

  /** 问题前面的共享上下文（任务目标、最近的结论、他的待办、其他成员的分支）。 */
  contextFor(task: string, member: string): string {
    const t = this.#hub.store.task(task);
    if (t === undefined) return '';
    const block = memberContextBlock(
      { db: this.#hub.store.db, task: t, duties: this.#hub.store.duties('active'), workspaces: this.#hub.memberWorkspaces.list(task), assignments: this.assignments },
      member,
    );
    // 单独授权：告诉他的 agent 能多做什么（网络、只读数据目录）
    const extra: string[] = [];
    const net = this.grants.get(task, member, 'net');
    if (net !== undefined) extra.push(net.values.includes('*') ? '网络：可以访问任意网站（经代理，HTTP_PROXY / HTTPS_PROXY 已设好，只开 80/443 端口）。' : `网络：除了包镜像，还可以访问 ${net.values.filter((h) => !h.startsWith('*.')).join('、')}（经代理，HTTP_PROXY / HTTPS_PROXY 已设好）。`);
    const data = this.grants.get(task, member, 'data');
    if (data !== undefined) extra.push(`只读数据目录（在沙箱里用 bash / python 读取，不能写）：${data.values.join('、')}`);
    if (extra.length === 0) return block;
    const note = `[单独授权]\n${extra.join('\n')}\n[/单独授权]`;
    return block === '' ? note : `${block}\n${note}`;
  }

  /** “权限”列表里显示的自动合并设置（member-collab 提供）。 */
  autoMergeOf: ((task: string, member: string) => string) | undefined;

  #nameOf(task: string, member: string): string {
    return this.#hub.memberWorkspaces.find(task, member)?.name ?? this.audit.list(task, { member, limit: 1 })[0]?.name ?? member.slice(0, 10);
  }

  /** 组装沙箱命令时用：这个成员额外放行的主机（'*' 为任意）和只读挂载的目录。 */
  sandboxGrants(mw: MemberWorkspace): { allowHosts?: string[]; readOnlyPaths?: string[] } {
    const net = this.grants.get(mw.task, mw.member, 'net');
    const data = this.grants.get(mw.task, mw.member, 'data');
    // 挂载前再核对一遍（授权之后目录可能被换成了指向别处的链接）
    const paths = (data?.values ?? []).map((p) => checkDataPath(p)).filter((r): r is { ok: true; path: string } => r.ok).map((r) => r.path);
    return { ...(net === undefined ? {} : { allowHosts: net.values }), ...(paths.length === 0 ? {} : { readOnlyPaths: paths }) };
  }

  // ---------------------------------------------------------------------------------------------
  // C2 主线同步

  /**
   * 开发请求前把主人的主线合并进成员分支（在沙箱外，exec.sandbox.sync）。返回给 agent 的说明与给群里的说明（没有要说的时为空）。
   * 冲突时成员的工作树保持原样，并给主人的 pi 记一条不叫醒的提示。
   */
  async syncFromMain(mw: MemberWorkspace): Promise<{ agentNote: string; replyNote: string }> {
    if (mw.gitDir === undefined || mw.base === undefined) return { agentNote: '', replyNote: '' };
    let r: { status: string; base?: string; behind?: number; sha?: string; conflicts?: string[]; message?: string };
    try {
      r = await this.#hub.callExec(mw.exec, 'exec.sandbox.sync', { gitDir: mw.gitDir, folder: mw.folder, branch: mw.branch, base: mw.base, author: mw.name });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'merge', tool: 'merge-main', summary: `${mw.base} → ${mw.branch} ${msg}`, status: 'failed' });
      return { agentNote: '', replyNote: '' };
    }
    if (r.status === 'up-to-date' || r.status === 'no-base') return { agentNote: '', replyNote: '' };
    this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'merge', tool: 'merge-main', summary: `${mw.base} → ${mw.branch}（落后 ${r.behind ?? '?'} 个提交）${r.conflicts !== undefined && r.conflicts.length > 0 ? ` 冲突：${r.conflicts.join('、')}` : ''}`, status: r.status });
    if (r.status === 'fast-forward' || r.status === 'merged') {
      return { agentNote: `[系统] 已把主线 ${mw.base} 的 ${r.behind ?? '?'} 个新提交合并进你的分支 ${mw.branch}（${r.status === 'fast-forward' ? '快进' : '合并提交'} ${r.sha ?? ''}）。`, replyNote: '' };
    }
    if (r.status === 'dirty') return { agentNote: `[系统] ${r.message ?? '工作树里有没提交的改动，这次没有合并主线'}。`, replyNote: '' };
    // 冲突：工作树保持原样；告诉 agent、群里的成员，并给主人记一条不叫醒的提示
    const files = r.conflicts !== undefined && r.conflicts.length > 0 ? `（冲突的文件：${r.conflicts.slice(0, 10).join('、')}${r.conflicts.length > 10 ? ' …' : ''}）` : '';
    const note = `分支 ${mw.branch} 与主线 ${mw.base} 有冲突${files}，没有合并；工作树保持原样，已通知任务主人。`;
    const t = this.#hub.store.task(mw.task);
    this.#hub.emit({
      type: EventTypes.external,
      severity: 'info',
      dedupeKey: `member-sync-conflict:${mw.id}:${r.sha ?? ''}:${Date.now()}`,
      subject: {},
      payload: { title: `${mw.name} 的分支与主线冲突`, summary: `${note}在项目里 git merge ${mw.branch}（或让他基于主线重做）后解决。`, member: mw.name, branch: mw.branch, base: mw.base },
      owner: mw.task,
      user: t?.user ?? 'system',
    });
    return { agentNote: `[系统] 你的${note}不要自己解决冲突或改动 git 状态；先在当前分支上完成请求，并在回答里提醒对方。`, replyNote: `⚠ ${note}` };
  }

  // ---------------------------------------------------------------------------------------------
  // E2 提交（按范围还原范围外的改动）+ E3 审计

  /** 每次回答之后把成员工作树里的改动提交到他的分支；返回给群里的说明（没有改动时为空）。 */
  async commit(mw: MemberWorkspace, message: string, onResult?: (c: { committed: boolean; sha?: string; files?: number }) => void): Promise<string> {
    if (mw.gitDir === undefined) return '';
    const scopes = this.scopes.get(mw.task, mw.member);
    try {
      const c = await this.#hub.callExec<{ committed: boolean; sha?: string; files?: number; reverted?: string[] }>(mw.exec, 'exec.sandbox.commit', {
        gitDir: mw.gitDir,
        folder: mw.folder,
        branch: mw.branch,
        message,
        author: mw.name,
        ...(scopes === undefined ? {} : { scopes }),
      });
      onResult?.(c);
      const out: string[] = [];
      if (c.committed) {
        this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'commit', tool: 'commit', summary: `${mw.branch} ${c.sha ?? '?'}（${c.files ?? 0} 个文件）`, status: 'ok' });
        out.push(`改动已提交到分支 ${mw.branch}（${c.sha ?? '?'}，${c.files ?? 0} 个文件），等任务主人审阅合并。`);
      }
      if (c.reverted !== undefined && c.reverted.length > 0) {
        this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'scope', tool: 'revert', summary: c.reverted.join(' '), status: 'reverted' });
        out.push(`范围（${(scopes ?? []).join('、')}）之外的 ${c.reverted.length} 个文件的改动没有提交，已还原：${c.reverted.slice(0, 10).join('、')}${c.reverted.length > 10 ? ' …' : ''}`);
      }
      return out.join('\n');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'commit', tool: 'commit', summary: msg, status: 'failed' });
      return `（改动没能自动提交：${msg}）`;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // C4 分享

  /** share_file：mw 是成员工作区 ID；只发到任务绑定的群，署名为成员。路径由 hub 按工作区记录核对，文件由 hub 自己读。 */
  async share(mwId: string, p: { path: string; as?: 'file' | 'doc'; caption?: string }): Promise<{ ok: true; name: string; images?: number; warnings?: string[] } | { ok: false; message: string }> {
    const mw = this.#hub.memberWorkspaces.get(mwId);
    if (mw === undefined || this.#hub.store.task(mw.task) === undefined) return { ok: false, message: `unknown member workspace ${mwId}` };
    const fail = (message: string): { ok: false; message: string } => {
      this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'share', tool: 'share_file', summary: `${p.path} ${message}`, status: 'denied' });
      return { ok: false, message };
    };
    if (this.#hub.boundChatOf(mw.task) === undefined) return fail('这个任务没有绑定群，share_file 不可用');
    let file: string;
    try {
      file = shareablePath(mw.folder, p.path);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
    const asDoc = p.as === 'doc';
    if (asDoc && !DOC_RE.test(file)) return fail('as="doc" 只用于 Markdown 或文本文件');
    const bytes = readFileSync(file);
    const name = basename(file);
    // 云文档：和 pi 的 ao_share 一样，把 Markdown 引用的本地图片一起交给渠道嵌进文档（只在他的工作树里找）
    const imgs = asDoc ? await docImages(mw.folder, file, bytes.toString('utf8')) : { images: [], warnings: [] };
    const attachment: Attachment = asDoc
      ? { name, text: bytes.toString('utf8'), as: 'doc', ...(imgs.images.length === 0 ? {} : { images: imgs.images.map((i) => ({ ref: i.ref, name: i.name, data: i.data.toString('base64') })) }) }
      : { name, text: '', data: bytes.toString('base64'), as: 'file' };
    const caption = (p.caption ?? '').trim().slice(0, 2_000);
    this.#hub.notify({ severity: 'info', title: `${mw.name} 分享了${asDoc ? '文档' : '文件'}：${name}`, body: caption, dedupeKey: `answer:member-share:${Date.now()}:${Math.random()}`, owner: mw.task, attachment });
    this.audit.record({ task: mw.task, member: mw.member, name: mw.name, kind: 'share', tool: 'share_file', summary: `${relative(mw.folder, file)}${asDoc ? '（云文档）' : ''}`, status: 'ok' });
    return { ok: true, name, ...(imgs.images.length === 0 ? {} : { images: imgs.images.length }), ...(imgs.warnings.length === 0 ? {} : { warnings: imgs.warnings }) };
  }

  // ---------------------------------------------------------------------------------------------
  // 主人在绑定群里的命令：quota、scope、audit、net、data、perms

  /**
   * 处理主人的“quota / scope / audit / net / data / perms”命令；返回 true 表示已处理。“grant @某人 dev scope …”设置范围后返回 false（授权照常继续）。
   * sayPrivate：只发给主人（审计记录）。
   */
  ownerCommand(task: string, t: string, context: MessageContext, say: Say, sayPrivate: Say): boolean {
    const people = context.mentions ?? [];
    const who = (p: { id: string; name: string }): string => p.name || p.id.slice(0, 10);
    if (/^grant(\s|$)/i.test(t) && /(^|\s)scope(\s|$)/i.test(t)) {
      const paths = parseScopeArg(t);
      if (paths !== undefined && people.length > 0) for (const p of people) this.scopes.set(task, p.id, paths);
      if (paths !== undefined && people.length > 0) say('已设置范围', paths.length === 0 ? `${people.map(who).join('、')} 可以改整个工作树。` : `${people.map(who).join('、')} 只能改：${paths.join('、')}（其他文件可以读；bash 在范围外留下的改动不会提交、会被还原）。`);
      return false;
    }
    if (/^scope(\s|$)/i.test(t)) {
      if (people.length === 0) {
        say('要给谁设范围？', '用法：@我 scope @张三 design/ docs/（只能改这些路径）；@我 scope @张三 all（取消限制）');
        return true;
      }
      const paths = parseScopeArg(t);
      if (paths === undefined) {
        const cur = people.map((p) => `· ${who(p)}：${this.scopes.get(task, p.id)?.join('、') ?? '整个工作树'}`).join('\n');
        say('现在的范围', `${cur}\n设置：@我 scope @张三 design/ docs/；取消：@我 scope @张三 all`);
        return true;
      }
      for (const p of people) this.scopes.set(task, p.id, paths);
      say('已设置范围', paths.length === 0 ? `${people.map(who).join('、')} 可以改整个工作树。` : `${people.map(who).join('、')} 只能改：${paths.join('、')}（其他文件可以读；bash 在范围外留下的改动不会提交、会被还原）。`);
      return true;
    }
    if (/^quota(\s|$)/i.test(t)) {
      if (people.length === 0) {
        const rows = membersUsage(this.#hub.store, task);
        const names = new Map(this.#hub.memberWorkspaces.list(task).map((w) => [w.member, w.name]));
        const lines = rows.map((u) => {
          const lim = this.quota.limits(task, u.member);
          const name = names.get(u.member) ?? this.audit.list(task, { member: u.member, limit: 1 })[0]?.name ?? u.member.slice(0, 10);
          return `· ${name}：${u.requests}${lim.requestsPerDay > 0 ? `/${lim.requestsPerDay}` : ''} 次请求，${u.toolCalls} 次工具调用，${fmtTokens(u.tokens)}${lim.tokensPerDay > 0 ? `/${fmtTokens(lim.tokensPerDay)}` : ''} token`;
        });
        say('今天的用量', `${lines.length === 0 ? '今天还没有成员用过后台 agent。' : lines.join('\n')}\n单独设置：@我 quota @张三 2m（token）或 30req（请求）；unlimited；default`);
        return true;
      }
      const arg = parseQuotaArg(t);
      if (arg === undefined) {
        say('额度怎么设', '用法：@我 quota @张三 2m（每天 token，也可以写 500k）；@我 quota @张三 30req（每天请求数）；unlimited（不限）；default（恢复 hub.members.quota）');
        return true;
      }
      for (const p of people) this.quota.setOverride(task, p.id, arg);
      const lim = this.quota.limits(task, people[0]!.id);
      say('已设置额度', `${people.map(who).join('、')} 每天：${lim.requestsPerDay === 0 ? '请求不限' : `${lim.requestsPerDay} 次请求`}，${lim.tokensPerDay === 0 ? 'token 不限' : `${fmtTokens(lim.tokensPerDay)} token`}。`);
      return true;
    }
    if (/^net(\s|$)/i.test(t)) {
      if (people.length === 0) {
        const lines = this.grants.list(task).filter((g) => g.kind === 'net').map((g) => `· ${this.#nameOf(task, g.member)}：${grantText(g)}`);
        say('网络授权', `${lines.length === 0 ? '没有人单独开网络（都只能访问包镜像）。' : lines.join('\n')}\n设置：@我 net @张三 github.com huggingface.co [3d]；@我 net @张三 all；@我 net @张三 off`);
        return true;
      }
      const { ms, rest } = parseDuration(stripMentions(t.replace(/^net/i, ''), people));
      const words = rest.split(/[\s,，、]+/).filter((w) => w !== '');
      if (words.length === 1 && /^off$/i.test(words[0]!)) {
        for (const p of people) this.grants.clear(task, p.id, 'net');
        say('已关闭网络授权', `${people.map(who).join('、')} 恢复为只能访问包镜像。`);
        return true;
      }
      const parsed = parseHosts(words);
      if (!parsed.all && parsed.hosts.length === 0) {
        say('要放行哪些网站？', `用法：@我 net @${who(people[0]!)} github.com huggingface.co [3d]；all；off${parsed.bad.length > 0 ? `\n看不懂的：${parsed.bad.join('、')}` : ''}`);
        return true;
      }
      const expiresAt = ms === undefined ? undefined : Date.now() + ms;
      for (const p of people) this.grants.set(task, p.id, 'net', parsed.all ? ['*'] : parsed.hosts, expiresAt);
      const what = parsed.all ? '任意网站（仍走代理、只开 80/443 端口，每个请求记审计）' : parsed.hosts.filter((h) => !h.startsWith('*.')).join('、') + '（含子域名）';
      say('已授权网络', `${people.map(who).join('、')} 的沙箱现在可以访问：${what}${expiresAt === undefined ? '' : `，到 ${fmtWhenShort(expiresAt)} 为止`}。${parsed.bad.length > 0 ? `\n没认出来的：${parsed.bad.join('、')}` : ''}`);
      return true;
    }
    if (/^data(\s|$)/i.test(t)) {
      if (people.length === 0) {
        const lines = this.grants.list(task).filter((g) => g.kind === 'data').map((g) => `· ${this.#nameOf(task, g.member)}：${grantText(g)}`);
        say('只读数据目录', `${lines.length === 0 ? '没有人挂了额外的目录。' : lines.join('\n')}\n设置：@我 data @张三 /data/datasets [7d]；@我 data @张三 off`);
        return true;
      }
      const { ms, rest } = parseDuration(stripMentions(t.replace(/^data/i, ''), people));
      const words = rest.split(/\s+/).filter((w) => w !== '');
      if (words.length === 1 && /^off$/i.test(words[0]!)) {
        for (const p of people) this.grants.clear(task, p.id, 'data');
        say('已取消数据目录', `${people.map(who).join('、')} 的沙箱不再挂额外的目录。`);
        return true;
      }
      const ok: string[] = [];
      const bad: string[] = [];
      for (const w of words) {
        const r = checkDataPath(w);
        if (r.ok) ok.push(r.path);
        else bad.push(r.reason);
      }
      if (ok.length === 0) {
        say('没有可以挂的目录', `${bad.join('\n') || '用法：@我 data @张三 /data/datasets [7d]'}`);
        return true;
      }
      const expiresAt = ms === undefined ? undefined : Date.now() + ms;
      for (const p of people) this.grants.set(task, p.id, 'data', ok, expiresAt);
      say('已挂载只读目录', `${people.map(who).join('、')} 的沙箱可以只读访问：${ok.join('、')}${expiresAt === undefined ? '' : `，到 ${fmtWhenShort(expiresAt)} 为止`}。${bad.length > 0 ? `\n没挂上的：${bad.join('；')}` : ''}`);
      return true;
    }
    if (/^perms(\s|$)/i.test(t)) {
      const targets = people.length > 0 ? people.map((p) => p.id) : [...new Set([...this.#hub.memberWorkspaces.list(task).map((w) => w.member), ...this.grants.list(task).map((g) => g.member)])];
      if (targets.length === 0) {
        say('成员的单独设置', '还没有成员的单独设置。可以设：scope、quota、net、data、automerge @某人。');
        return true;
      }
      const lines = targets.map((m) => {
        const lim = this.quota.limits(task, m);
        const parts = [
          `范围：${this.scopes.get(task, m)?.join('、') ?? '整个工作树'}`,
          `额度：${lim.requestsPerDay === 0 && lim.tokensPerDay === 0 ? '不限' : `${lim.requestsPerDay === 0 ? '请求不限' : `${lim.requestsPerDay} 次/天`}，${lim.tokensPerDay === 0 ? 'token 不限' : `${fmtTokens(lim.tokensPerDay)}/天`}`}`,
          `网络：${grantText(this.grants.get(task, m, 'net')) || '只有包镜像'}`,
          `数据：${grantText(this.grants.get(task, m, 'data')) || '无'}`,
          ...(this.autoMergeOf === undefined ? [] : [`自动合并：${this.autoMergeOf(task, m)}`]),
        ];
        return `**${this.#nameOf(task, m)}**\n${parts.map((x) => `· ${x}`).join('\n')}`;
      });
      say('成员的单独设置', lines.join('\n\n'));
      return true;
    }
    if (/^audit(\s|$)/i.test(t)) {
      const target = people[0];
      const raw = t.replace(/^audit/i, '').trim();
      const found = target !== undefined ? { member: target.id, name: who(target) } : raw === '' ? undefined : this.audit.findMember(task, raw);
      const entries = this.audit.list(task, { ...(found === undefined ? {} : { member: found.member }), limit: 80 });
      sayPrivate(`审计：${found?.name ?? (raw === '' ? '所有成员' : raw)}`, entries.length === 0 ? '没有记录（保留 30 天）。' : formatAudit(entries, { maxChars: 6_000 }));
      say('审计记录已私发', '审计记录只发给了任务主人（单聊）。');
      return true;
    }
    return false;
  }

  /** /ao member log 的数据：名字或 ID 前缀；省略时整个任务。 */
  log(task: string, who: string | undefined, limit = 200): { name?: string; member?: string; entries: AuditEntry[]; text: string } {
    const found = who === undefined || who.trim() === '' ? undefined : (this.audit.findMember(task, who) ?? (() => {
      const w = this.#hub.memberWorkspaces.list(task).find((x) => x.name === who || x.member.startsWith(who));
      return w === undefined ? undefined : { member: w.member, name: w.name };
    })());
    if (who !== undefined && who.trim() !== '' && found === undefined) return { entries: [], text: `这个任务里没有名为「${who}」的成员记录。` };
    const entries = this.audit.list(task, { ...(found === undefined ? {} : { member: found.member }), limit });
    return { ...(found === undefined ? {} : { name: found.name, member: found.member }), entries, text: entries.length === 0 ? '没有记录。' : formatAudit(entries, { maxChars: 20_000 }) };
  }
}

/** 去掉命令里的 @提及（@名字），剩下参数。 */
function stripMentions(text: string, people: readonly { id: string; name: string }[]): string {
  let out = text;
  for (const p of people) if (p.name !== '') out = out.split(`@${p.name}`).join(' ');
  return out.replace(/@\S+/g, ' ').trim();
}

/** 授权内容加有效期的一句话。 */
function grantText(g: MemberGrant | undefined): string {
  if (g === undefined) return '';
  const v = g.kind === 'net' ? (g.values.includes('*') ? '任意网站' : g.values.filter((h) => !h.startsWith('*.')).join('、')) : g.values.join('、');
  return `${v}${g.expiresAt === undefined ? '' : `（到 ${fmtWhenShort(g.expiresAt)}）`}`;
}

/** 月-日 时:分。 */
function fmtWhenShort(at: number): string {
  const d = new Date(at);
  return `${d.getMonth() + 1}-${d.getDate()} ${d.toTimeString().slice(0, 5)}`;
}
