// 工作区 agent 的 pi 工具集（read / write / edit / bash / grep / find / ls / web_search / web_fetch）在 hub 侧的入口
// （design.md §12.11、D46）。agent 宿主经 agent.wsFs / agent.wsShell / agent.wsWeb 调用；策略都在这里判定，宿主绕不过去：
//   路径：只能是工作区文件夹与 hub.agent.extraRoots（本人配置）里的路径；相对路径按工作区文件夹解析；exec 再按真实路径
//         （符号链接、..）核对一次。toolPolicy.writes = 'deny' 时只读。
//   bash：cwd 为工作区文件夹。用户在场 → 按 toolPolicy.bashPresent（默认直接运行）；不在 → 按 toolPolicy.bashAway
//         （默认 ask-risky：分级器判为有风险的命令走运维审批，超时按拒绝；有效授权 shell.risky 时直接运行）。
//         审批通过后宿主带着审批 ID 再来，hub 核对审批属于本工作区、命令逐字相同、只用一次。
//   web：在 hub 上执行，走出站代理；抓取有 SSRF 防护（kernel/net/web.ts）。
// 有副作用的调用（写文件、改文件、运行命令）与对外访问在对话里记一张紧凑的卡片；读、列目录、搜索文件不记。

import { posix, win32 } from 'node:path';
import { insideWith, pathFor } from '../common/exec-path.ts';
import { RpcError, RpcErrorCode } from '../rpc/peer.ts';
import { classifyCommand, type ShellMode } from './shell-policy.ts';
import { checkTarget, webFetch, webSearch, WebError, type WebConfig, type WebDeps } from '../net/web.ts';
import type { ApprovalRequest } from './interfaces.ts';
import type { Grant } from './grants.ts';
import type { Approval, HubStore } from './store.ts';
import type { MessageRole } from './conversation.ts';
import { isMemberWorkspaceId, type MemberWorkspace } from './member-workspaces.ts';
import { inScopes } from './member-scopes.ts';

export type BashMode = 'allow' | 'ask-risky' | 'ask-all' | 'deny';
export const BASH_MODES: readonly BashMode[] = ['allow', 'ask-risky', 'ask-all', 'deny'];

export interface AgentToolPolicy {
  /** 用户在场时的 bash（默认 allow）。 */
  bashPresent?: BashMode;
  /** 用户不在时的 bash（默认 ask-risky）。 */
  bashAway?: BashMode;
  /** 命令默认超时（秒，默认 120）与上限（默认 3600）。 */
  timeoutSec?: number;
  maxTimeoutSec?: number;
  /** 'deny'：write / edit 不可用（只读）。 */
  writes?: 'allow' | 'deny';
}

export interface AgentToolsConfig {
  toolPolicy?: AgentToolPolicy;
  /** 工作区文件夹之外也允许访问的目录（绝对路径，本人在 config.json 里配置）。 */
  extraRoots?: string[];
  web?: WebConfig;
  /** 群成员“开发”权限的沙箱：额外只读挂进去的目录（工具链、venv、uv 缓存……；绝对路径，默认没有）。 */
  sandbox?: { readOnlyPaths?: string[]; packageMirror?: boolean; allowHosts?: string[]; pipIndexUrl?: string };
}

/** 成员工作区不能做的事（提交作业、批处理、交付……）的统一说明。 */
export const MEMBER_WS_DENIED = '群成员的开发对话不能提交作业、运行批处理或交付产出；请找任务主人提交';
/** 任务不在主人电脑上时，开发权限的说明。 */
export const MEMBER_WS_LOCAL_ONLY = '开发权限目前只支持项目在主人电脑上的任务';

export interface ToolsHub {
  readonly store: HubStore;
  workspaceExec(task: string): string;
  callExec<T = unknown>(exec: string, method: string, params?: unknown): Promise<T>;
  userPresent(task: string): boolean;
  requestOps(req: ApprovalRequest): { approval: Approval; grant?: Grant; done?: Promise<unknown> };
  say(task: string, role: MessageRole, text: string, card?: Record<string, unknown>): unknown;
  /** 群成员的开发工作区（member_workspaces 表；ID 以 mw_ 开头）。 */
  memberWorkspace?(id: string): MemberWorkspace | undefined;
  /** exec 名是否指 hub 所在的电脑（成员的沙箱只能在这里运行）。 */
  isLocalExec?(name: string): boolean;
  /** 开发成员能写的路径（相对工作树；undefined 为不限；member-scopes.ts）。 */
  memberWriteScopes?(mw: MemberWorkspace): readonly string[] | undefined;
  /** 这个成员的单独授权：额外放行的主机（'*' 为任意）、只读挂载的目录（member-grants.ts）。 */
  memberSandboxGrants?(mw: MemberWorkspace): { allowHosts?: string[]; readOnlyPaths?: string[] };
  /** 成员 agent 的工具调用与沙箱出站请求：记审计、计入当天用量（member-controls.ts）。 */
  memberToolUsed?(mw: MemberWorkspace, e: { kind: 'tool' | 'egress' | 'scope'; tool: string; summary: string; status: string }): void;
}

export type FsOp = 'stat' | 'read' | 'write' | 'mkdir' | 'list' | 'find' | 'grep';
export const FS_OPS: readonly FsOp[] = ['stat', 'read', 'write', 'mkdir', 'list', 'find', 'grep'];

const DEFAULT_TIMEOUT_SEC = 120;
const DEFAULT_MAX_TIMEOUT_SEC = 3_600;
const SHELL_APPROVAL_KV = 'agent-shell-approval';
/** shell.allow 审批：动作类型（授权 shell.risky 覆盖它）。 */
export const SHELL_ACTION = 'shell.allow';

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** 工作区文件夹的写法决定路径规则（Windows 电脑上的工作区用 win32；见 common/exec-path.ts）。
 *  这里的核对是第一道防线（逐次工具调用，省一次往返），执行端按 roots 与真实路径再核对一次。 */
const pathMod = pathFor;

function inside(p: typeof posix, path: string, root: string): boolean {
  return insideWith(p, path, root);
}

/** 工作区所在机器的 shell（exec.agent.home 报告的；见 kernel/exec/shell.ts）。 */
export interface WorkspaceShell {
  kind: ShellMode;
  label: string;
  /** 没问到 exec、按文件夹写法猜的（只用于分级，不写进给 agent 的说明）。 */
  guessed?: true;
}

/** shell 探测结果的缓存时间（exec 改 AO_SHELL 要重启 daemon，缓存只需避免每条命令多一次往返）。 */
const SHELL_CACHE_MS = 10 * 60_000;

interface ShellSession {
  task: string;
  exec: string;
  command: string;
  via: string;
  risky: boolean;
  startedAt: number;
}

export class WorkspaceTools {
  readonly #hub: ToolsHub;
  readonly #config: () => AgentToolsConfig | undefined;
  readonly #web: WebDeps;
  readonly #sessions = new Map<string, ShellSession>();
  readonly #shells = new Map<string, { shell: WorkspaceShell; at: number }>();

  constructor(hub: ToolsHub, opts: { config: () => AgentToolsConfig | undefined; web: WebDeps }) {
    this.#hub = hub;
    this.#config = opts.config;
    this.#web = opts.web;
  }

  #cfg(): AgentToolsConfig {
    return this.#config() ?? {};
  }

  policy(): Required<AgentToolPolicy> {
    const p = this.#cfg().toolPolicy ?? {};
    const mode = (v: unknown, d: BashMode): BashMode => (BASH_MODES.includes(v as BashMode) ? (v as BashMode) : d);
    const maxT = typeof p.maxTimeoutSec === 'number' && p.maxTimeoutSec > 0 ? p.maxTimeoutSec : DEFAULT_MAX_TIMEOUT_SEC;
    return {
      bashPresent: mode(p.bashPresent, 'allow'),
      bashAway: mode(p.bashAway, 'ask-risky'),
      timeoutSec: Math.min(maxT, typeof p.timeoutSec === 'number' && p.timeoutSec > 0 ? p.timeoutSec : DEFAULT_TIMEOUT_SEC),
      maxTimeoutSec: maxT,
      writes: p.writes === 'deny' ? 'deny' : 'allow',
    };
  }

  /** 成员工作区（task 是 mw_… 时）；不在表里、或所属任务已不在时拒绝。 */
  member(task: string): MemberWorkspace | undefined {
    if (!isMemberWorkspaceId(task)) return undefined;
    const w = this.#hub.memberWorkspace?.(task);
    if (w === undefined || this.#hub.store.task(w.task) === undefined) throw bad(`unknown member workspace ${task}`);
    return w;
  }

  /** 工作区文件与命令所在的 exec（成员工作区记在表里）。 */
  #execOf(task: string): string {
    return this.member(task)?.exec ?? this.#hub.workspaceExec(task);
  }

  /** 工作区文件夹与额外目录（成员工作区只有它的工作树，没有 extraRoots）。 */
  roots(task: string): { folder: string; roots: string[]; p: typeof posix } {
    const mw = this.member(task);
    if (mw !== undefined) {
      const folder = posix.resolve(mw.folder);
      return { folder, roots: [folder], p: posix };
    }
    const t = this.#hub.store.task(task);
    if (t === undefined) throw bad(`unknown task ${task}`);
    if (t.project === undefined) throw bad('this workspace has no folder; set one (tasks.create { project }) so the agent can work with files and commands');
    const p = pathMod(t.project);
    const folder = p.resolve(t.project);
    const extra = (this.#cfg().extraRoots ?? []).filter((r) => typeof r === 'string' && p.isAbsolute(r)).map((r) => p.resolve(r));
    return { folder, roots: [folder, ...extra.filter((r) => r !== folder)], p };
  }

  /** 解析并核对路径；越界时返回 permission_denied（宿主据此报给模型）。 */
  resolve(task: string, raw: string | undefined): { ok: true; path: string; roots: string[]; folder: string } | { ok: false; code: 'permission_denied' | 'invalid'; message: string } {
    const { folder, roots, p } = this.roots(task);
    if (raw === undefined || raw.trim() === '') return { ok: true, path: folder, roots, folder };
    const s = raw.trim();
    if (s.includes('\0')) return { ok: false, code: 'invalid', message: 'invalid path' };
    if (s.startsWith('~')) return { ok: false, code: 'permission_denied', message: `${s}: use a path inside the workspace folder ${folder} (home-relative paths are not allowed)` };
    const abs = p.isAbsolute(s) ? p.resolve(s) : p.resolve(folder, s);
    if (!roots.some((r) => inside(p, abs, r))) {
      const extra = roots.length > 1 ? ` or the extra folders ${roots.slice(1).join(', ')}` : '';
      return { ok: false, code: 'permission_denied', message: `${s} is outside the workspace folder ${folder}${extra}; the agent can only touch files there` };
    }
    return { ok: true, path: abs, roots, folder };
  }

  async #exec<T>(task: string, method: string, params: Record<string, unknown>): Promise<T> {
    const exec = this.#execOf(task);
    try {
      return await this.#hub.callExec<T>(exec, method, params);
    } catch (e) {
      if (e instanceof RpcError && e.code === RpcErrorCode.methodNotFound) throw bad(`the machine ${exec} runs an older pi-always-on without ${method}; update it (the workspace tools need it)`);
      throw e;
    }
  }

  /**
   * 工作区所在机器运行命令用的 shell。问不到时（离线、旧版本 exec）按文件夹的写法猜：Windows 路径按 PowerShell 的规则分级
   * （更严：Windows 自带命令与 PowerShell 的规则都看），其余按 bash。
   */
  async shellOf(task: string): Promise<WorkspaceShell> {
    if (this.member(task) !== undefined) return { kind: 'bash', label: 'bash（沙箱，无网络）' };
    const exec = this.#hub.workspaceExec(task);
    const known = this.#shells.get(exec);
    if (known !== undefined && Date.now() - known.at < SHELL_CACHE_MS) return known.shell;
    try {
      // exec 不在线时别让每次唤醒都卡住：5 秒问不到就按文件夹写法猜
      let timer: NodeJS.Timeout | undefined;
      const h = await Promise.race([
        this.#hub.callExec<{ platform?: unknown; shell?: { kind?: unknown; label?: unknown } }>(exec, 'exec.agent.home', {}),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), 5_000);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      const kind = h.shell?.kind;
      const shell: WorkspaceShell =
        kind === 'powershell' || kind === 'bash' || kind === 'sh'
          ? { kind, label: typeof h.shell?.label === 'string' ? h.shell.label : kind }
          : h.platform === 'win32'
            ? { kind: 'powershell', label: 'Windows PowerShell 5.1' }
            : { kind: 'bash', label: 'bash' };
      this.#shells.set(exec, { shell, at: Date.now() });
      return shell;
    } catch {
      const project = this.#hub.store.task(task)?.project;
      return project !== undefined && pathMod(project) === (win32 as unknown as typeof posix) ? { kind: 'powershell', label: 'PowerShell', guessed: true } : { kind: 'bash', label: 'bash', guessed: true };
    }
  }

  /** 文件操作。写类操作在对话里记卡片（tool = 'write' | 'edit'）。 */
  async fs(task: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = req['op'] as FsOp;
    if (!FS_OPS.includes(op)) throw bad(`op must be one of ${FS_OPS.join(', ')}`);
    const r = this.resolve(task, typeof req['path'] === 'string' ? req['path'] : undefined);
    if (!r.ok) return r;
    const pol = this.policy();
    const mw = this.member(task);
    if (mw !== undefined && !(this.#hub.isLocalExec?.(mw.exec) ?? false)) return { ok: false, code: 'permission_denied', message: MEMBER_WS_LOCAL_ONLY };
    if (mw === undefined && (op === 'write' || op === 'mkdir') && pol.writes === 'deny') return { ok: false, code: 'permission_denied', message: 'writing files is turned off for the workspace agent (hub.agent.toolPolicy.writes = deny)' };
    const params: Record<string, unknown> = { path: r.path, roots: r.roots };
    for (const k of ['offset', 'length', 'data', 'encoding', 'append', 'limit', 'pattern', 'glob', 'ignoreCase', 'literal', 'context'] as const) if (req[k] !== undefined) params[k] = req[k];
    // 成员：写入按路径范围核对；每次调用记审计（stat 与分段读的后续段不记）
    const audit = (status: string): void => {
      if (mw === undefined || op === 'stat' || (op === 'read' && typeof req['offset'] === 'number' && req['offset'] > 0)) return;
      const rel = r.path === r.folder ? '.' : posix.relative(r.folder, r.path);
      const tool = op === 'write' ? (req['tool'] === 'edit' ? 'edit' : 'write') : op;
      const extra = typeof req['pattern'] === 'string' ? ` ${clip(req['pattern'], 80)}` : '';
      this.#hub.memberToolUsed?.(mw, { kind: 'tool', tool, summary: `${rel}${extra}`, status });
    };
    if (mw !== undefined && (op === 'write' || op === 'mkdir')) {
      const scopes = this.#hub.memberWriteScopes?.(mw);
      const rel = posix.relative(r.folder, r.path);
      if (!inScopes(rel, scopes)) {
        audit('denied');
        return { ok: false, code: 'permission_denied', message: `${rel} 不在这位成员能改的范围里（${(scopes ?? []).join('、')}）；只能改这些路径，其他文件可以读` };
      }
    }
    const out = await this.#exec<Record<string, unknown>>(task, `exec.agent.fs.${op}`, params);
    audit(out['ok'] === true ? 'ok' : String(out['code'] ?? 'failed'));
    if (op === 'write' && out['ok'] === true && mw === undefined) {
      const tool = req['tool'] === 'edit' ? 'edit' : 'write';
      // 卡片里的相对路径一律用 /（与其他卡片、产出路径一致；Windows 工作区的 win32.relative 给的是 \）
      const rel = r.path === r.folder ? '.' : inside(pathMod(r.folder), r.path, r.folder) ? pathMod(r.folder).relative(r.folder, r.path).replace(/\\/g, '/') : r.path;
      this.#hub.say(task, 'agent', `${tool === 'edit' ? '修改了' : '写入了'} ${rel}`, { type: 'tool', tool, path: rel, size: out['size'] });
    }
    return out;
  }

  /** 命令：start / poll / kill。 */
  async shell(task: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const op = req['op'];
    if (op === 'poll' || op === 'kill') {
      const id = String(req['id'] ?? '');
      const s = this.#sessions.get(id);
      if (s === undefined || s.task !== task) throw bad(`unknown command ${id} in this workspace`);
      if (op === 'kill') return this.#hub.callExec(s.exec, 'exec.agent.shell.kill', { id });
      const out = await this.#hub.callExec<Record<string, unknown>>(s.exec, 'exec.agent.shell.poll', { id, waitMs: typeof req['waitMs'] === 'number' ? req['waitMs'] : 1_000 });
      const mws = isMemberWorkspaceId(task) ? this.#hub.memberWorkspace?.(task) : undefined;
      if (mws !== undefined && Array.isArray(out['egress'])) {
        for (const e of out['egress'] as { method?: unknown; host?: unknown; port?: unknown; allowed?: unknown; note?: unknown }[]) {
          this.#hub.memberToolUsed?.(mws, { kind: 'egress', tool: String(e.method ?? '?'), summary: `${String(e.host ?? '?')}:${String(e.port ?? '?')}${typeof e.note === 'string' ? ` ${e.note}` : ''}`, status: e.allowed === true ? 'ok' : 'denied' });
        }
        delete out['egress'];
      }
      if (out['done'] === true) {
        this.#sessions.delete(id);
        if (isMemberWorkspaceId(task)) {
          const err = out['error'] as { code?: string } | undefined;
          if (mws !== undefined) this.#hub.memberToolUsed?.(mws, { kind: 'tool', tool: 'bash-exit', summary: clip(s.command.split('\n')[0] ?? '', 120), status: err?.code ?? `exit ${String(out['exitCode'] ?? '?')}` });
          return out;
        }
        const err = out['error'] as { code?: string } | undefined;
        const exitCode = typeof out['exitCode'] === 'number' ? out['exitCode'] : undefined;
        const state = err?.code === 'timeout' ? '超时' : err?.code === 'aborted' ? '已中止' : err !== undefined ? '没能启动' : exitCode === 0 ? '完成' : `退出码 ${exitCode ?? '?'}`;
        this.#hub.say(task, 'agent', `运行了命令（${state}）：${clip(s.command.split('\n')[0] ?? '', 120)}`, {
          type: 'tool',
          tool: 'bash',
          command: clip(s.command, 2_000),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(err?.code === undefined ? {} : { error: err.code }),
          durationMs: Date.now() - s.startedAt,
          via: s.via,
        });
      }
      return out;
    }
    if (op !== 'start') throw bad('op must be start, poll or kill');
    const command = typeof req['command'] === 'string' ? req['command'] : '';
    if (command.trim() === '') throw bad('command is required');
    if (command.length > 20_000) throw bad('command is longer than 20000 characters; put it in a script file and run that');
    const mw = this.member(task);
    if (mw !== undefined) return this.#memberShell(task, mw, command, req);
    const { folder, roots } = this.roots(task);
    const pol = this.policy();
    const timeoutSec = Math.min(pol.maxTimeoutSec, typeof req['timeout'] === 'number' && req['timeout'] > 0 ? req['timeout'] : pol.timeoutSec);
    const present = this.#hub.userPresent(task);
    const mode = present ? pol.bashPresent : pol.bashAway;
    const shell = await this.shellOf(task);
    const verdict = classifyCommand(command, { roots, shell: shell.kind });
    if (mode === 'deny') return { status: 'denied', risky: verdict.risky, reasons: verdict.reasons, text: `运行命令已关闭（hub.agent.toolPolicy.${present ? 'bashPresent' : 'bashAway'} = deny）` };
    const needs = mode === 'ask-all' || (mode === 'ask-risky' && verdict.risky);
    let via = present ? 'present' : verdict.risky ? 'direct' : 'low-risk';
    if (mode === 'allow') via = present ? 'present' : 'policy';
    if (needs) {
      const approval = typeof req['approval'] === 'string' ? req['approval'] : undefined;
      if (approval !== undefined) {
        const a = this.#hub.store.approval(approval);
        if (a === undefined || a.owner !== task || a.action['type'] !== SHELL_ACTION || a.action['command'] !== command) throw bad(`approval ${approval} does not cover this exact command in this workspace`);
        if (a.status !== 'approved') return { status: 'denied', approval, risky: true, reasons: verdict.reasons, text: `审批 ${approval} 的结果是 ${a.status}，命令没有运行` };
        if (this.#hub.store.kvGet(SHELL_APPROVAL_KV, approval) !== undefined) throw bad(`approval ${approval} was already used; each approval runs the command once`);
        this.#hub.store.kvSet(SHELL_APPROVAL_KV, approval, String(Date.now()));
        via = a.answerVia?.startsWith('grant:') === true ? a.answerVia : `approval:${approval}`;
      } else {
        const t = this.#hub.store.task(task)!;
        const reasons = verdict.reasons.length > 0 ? verdict.reasons : ['用户不在时每条命令都要确认（toolPolicy.bashAway = ask-all）'];
        const r = this.#hub.requestOps({
          kind: 'ops',
          risk: 'irreversible',
          title: `运行命令：${clip(command.replace(/\s+/g, ' ').trim(), 100)}`,
          action: { type: SHELL_ACTION, ws: task, command, cwd: folder, reasons },
          evidence: [clip(command, 1_500), ...reasons.map((x) => `风险：${x}`), `目录 ${folder}`],
          what: `后台 agent 要在这个任务的文件夹里运行一条命令（${clip(reasons.map((x) => x.replace(/（[^）]*）/g, '')).join('；'), 120)}）`,
          why: verdict.risky ? '这条命令有风险：可能删掉文件、推送代码、安装软件或连到外面' : '按现在的设置，你不在时每条命令都要你确认',
          ifDenied: '命令不运行，agent 会换别的办法或告诉你',
          requestedBy: 'agent',
          owner: task,
          user: t.user,
        });
        if (r.grant === undefined) {
          return { status: 'approval', approval: r.approval.id, risky: verdict.risky, reasons, text: `命令需要用户确认（审批 ${r.approval.id}）：${reasons.join('；')}` };
        }
        await r.done;
        this.#hub.store.kvSet(SHELL_APPROVAL_KV, r.approval.id, String(Date.now()));
        via = `grant:${r.grant.id}`;
      }
    }
    const exec = this.#hub.workspaceExec(task);
    const out = await this.#exec<Record<string, unknown>>(task, 'exec.agent.shell.start', { cwd: folder, roots, command, timeoutMs: Math.round(timeoutSec * 1000) });
    if (out['ok'] !== true) return { status: 'failed', text: String(out['message'] ?? 'command could not start'), code: out['code'] };
    const id = String(out['id']);
    this.#sessions.set(id, { task, exec, command, via, risky: verdict.risky, startedAt: Date.now() });
    return { status: 'started', id, via, risky: verdict.risky, reasons: verdict.reasons, cwd: folder, timeoutSec, shell: shell.kind };
  }

  /**
   * 成员工作区的命令：只在 hub 所在的电脑上、在 bwrap 沙箱里（只看得见工作树，没有网络）；不走审批（破坏范围限在工作树）。
   * exec 那边 bwrap 不可用时拒绝，不会退回到不加沙箱的 shell。
   */
  async #memberShell(task: string, mw: MemberWorkspace, command: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!(this.#hub.isLocalExec?.(mw.exec) ?? false)) return { status: 'denied', text: MEMBER_WS_LOCAL_ONLY };
    const folder = posix.resolve(mw.folder);
    const pol = this.policy();
    const timeoutSec = Math.min(pol.maxTimeoutSec, typeof req['timeout'] === 'number' && req['timeout'] > 0 ? req['timeout'] : pol.timeoutSec);
    const extra = (this.#cfg().sandbox?.readOnlyPaths ?? []).filter((r) => typeof r === 'string' && posix.isAbsolute(r));
    const grants = this.#hub.memberSandboxGrants?.(mw) ?? {};
    const readOnlyPaths = [...(mw.gitDir === undefined ? [] : [mw.gitDir]), ...extra, ...(grants.readOnlyPaths ?? [])];
    // 包镜像出口（默认开；hub.sandbox.packageMirror = false 关闭）：白名单在 exec 侧的代理里执行；
    // 这个成员单独授权的主机（extraHosts，'*' 为任意）加在白名单之外——包镜像关着时只放行这些
    const sb = this.#cfg().sandbox ?? {};
    const extraHosts = grants.allowHosts ?? [];
    const env = sb.pipIndexUrl === undefined ? {} : { PIP_INDEX_URL: sb.pipIndexUrl, UV_INDEX_URL: sb.pipIndexUrl };
    const egress =
      sb.packageMirror === false
        ? extraHosts.length === 0
          ? undefined
          : { allowHosts: extraHosts, env }
        : { ...(sb.allowHosts === undefined ? {} : { allowHosts: sb.allowHosts }), ...(extraHosts.length === 0 ? {} : { extraHosts }), env };
    const out = await this.#exec<Record<string, unknown>>(task, 'exec.agent.shell.start', { cwd: folder, roots: [folder], command, timeoutMs: Math.round(timeoutSec * 1000), sandbox: { root: folder, readOnlyPaths, ...(egress === undefined ? {} : { egress }) } });
    this.#hub.memberToolUsed?.(mw, { kind: 'tool', tool: 'bash', summary: clip(command.replace(/\s+/g, ' '), 300), status: out['ok'] === true ? 'started' : String(out['code'] ?? 'failed') });
    if (out['ok'] !== true) return { status: 'failed', text: String(out['message'] ?? 'command could not start'), code: out['code'] };
    const id = String(out['id']);
    this.#sessions.set(id, { task, exec: mw.exec, command, via: 'sandbox', risky: false, startedAt: Date.now() });
    return { status: 'started', id, via: 'sandbox', risky: false, reasons: [], cwd: folder, timeoutSec, shell: 'bash' };
  }

  /** web_search / web_fetch（在 hub 上执行）。 */
  async web(task: string, req: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.member(task) !== undefined) return { ok: false, message: '群成员的开发对话不能联网（web_search / web_fetch 不可用）' };
    if (this.#hub.store.task(task) === undefined) throw bad(`unknown task ${task}`);
    const cfg = this.#cfg().web ?? {};
    try {
      if (req['op'] === 'search') {
        const query = String(req['query'] ?? '');
        const r = await webSearch(query, typeof req['count'] === 'number' ? { count: req['count'] } : {}, cfg, this.#web);
        this.#hub.say(task, 'agent', `搜索了网页：${clip(query, 120)}`, { type: 'tool', tool: 'web_search', query: clip(query, 300), results: r.results.length, provider: r.provider });
        return { ok: true, ...r };
      }
      if (req['op'] === 'fetch') {
        const url = String(req['url'] ?? '');
        const r = await webFetch(url, typeof req['maxChars'] === 'number' ? { maxChars: req['maxChars'] } : {}, cfg, this.#web);
        this.#hub.say(task, 'agent', `读取了网页：${clip(r.title || r.url, 120)}`, { type: 'tool', tool: 'web_fetch', url: clip(r.url, 500), status: r.status, ...(r.title === '' ? {} : { title: clip(r.title, 200) }) });
        return { ok: true, ...r };
      }
    } catch (e) {
      if (e instanceof WebError) return { ok: false, message: e.message };
      throw e;
    }
    throw bad('op must be search or fetch');
  }

  /** 测试与诊断：这个 URL 会不会被 SSRF 规则拒绝。 */
  async checkUrl(url: string): Promise<void> {
    await checkTarget(url, this.#cfg().web ?? {}, this.#web);
  }
}
