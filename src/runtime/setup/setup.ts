// ao setup feishu：扫一次码把飞书接好（docs/feishu.md 开头）。所有外部依赖都经参数注入（扫码建应用、飞书接口、daemon、lark-cli、界面、时钟），
// 命令行（cli-setup.ts）和 pi 扩展（/ao setup feishu）各自接上真实实现；测试用假实现。
//
// 三种模式：
//   setup       缺什么补什么：凭据（扫码新建应用，或复用 lark-cli 的应用）→ 主人 open_id → 私有话题群 → 写配置 → 重启 daemon
//               → 长连接 → 机器人菜单 → 发欢迎消息并等你回一句。重复运行只修缺的部分。
//   check       只检查、不改任何东西（doctor）。
//   add-scopes  只为缺的权限再扫一次码（registerApp 带 appId，增量开通）。

import { createHash } from 'node:crypto';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../../kernel/common/atomic-file.ts';
import { loadConfig } from '../../kernel/common/config.ts';
import { feishuChannelFromConfig } from '../../kernel/channels/feishu/channel.ts';
import type { FeishuApi } from '../../kernel/channels/feishu/api.ts';
import { saveSecret } from '../secrets.ts';
import { FeishuSetupError, type FeishuAdmin } from './feishu-admin.ts';

// ---------------------------------------------------------------------------
// 要开通的权限、事件、回调（docs/feishu.md 附录 A 的表）

/** 必需：发通知、回复和更新卡片、收单聊消息。 */
export const REQUIRED_SCOPES = ['im:message', 'im:message:send_as_bot', 'im:message.p2p_msg:readonly'] as const;
/** 可选但默认一起申请（一般不需要管理员审批）。 */
export const OPTIONAL_SCOPES = [
  'im:message.group_at_msg:readonly',
  'im:resource',
  'im:message.reactions:write_only',
  'im:chat:create',
  'im:chat:read',
  'im:chat:update',
  'im:chat:delete',
  'im:chat:operate_as_owner',
  'im:chat.members:read',
  'im:message.pins:write_only',
  'docx:document',
  'docx:document.block:convert',
  'docs:permission.member:create',
  'drive:drive.metadata:readonly',
  'docs:document.media:upload',
  'application:bot.menu:write',
  'speech_to_text:speech',
] as const;
/** 被更大的权限覆盖的可选权限（已开通后者就不算缺）。 */
export const SCOPE_COVERED_BY: Readonly<Record<string, readonly string[]>> = { 'im:message.reactions:write_only': ['im:message'] };
/** 敏感权限：读群里所有消息。先问你，默认不申请（多半要管理员审批）。 */
export const GROUP_MSG_SCOPE = 'im:message.group_msg';
/** 需要管理员审批的高级权限：不自动申请，需要时到后台开。 */
export const REVIEW_SCOPES = ['im:message.urgent'] as const;
/**
 * 一键创建的“智能体应用”预设里已经有的权限（open.feishu.cn 文档《一键创建飞书智能体应用》附录）。
 * 新建应用时只追加预设里没有的，让扫码链接（和二维码）短一些。
 */
export const PRESET_SCOPES: readonly string[] = [
  'im:message.p2p_msg:readonly',
  'im:message.group_at_msg:readonly',
  'im:message:send_as_bot',
  'im:resource',
  'im:message.reactions:write_only',
  'im:chat:create',
  'im:chat:read',
  'im:chat:update',
  'im:message.pins:write_only',
  'docx:document.block:convert',
  'drive:drive.metadata:readonly',
  'application:bot.menu:write',
];
export const EVENTS = ['im.message.receive_v1', 'application.bot.menu_v6'] as const;
export const CALLBACKS = ['card.action.trigger'] as const;
/** 机器人菜单（docs/feishu.md §10）：一级菜单最多 5 项。 */
export const MENU_ITEMS = [
  { name: '控制台', eventKey: 'console' },
  { name: '状态', eventKey: 'status' },
  { name: '今天的日报', eventKey: 'report' },
  { name: '静音 2 小时', eventKey: 'mute2h' },
  { name: '帮助', eventKey: 'help' },
] as const;
/** 菜单内容的签名：改了菜单项后再运行 ao setup feishu 会重新设置（旧版本设过的菜单也会更新）。 */
const MENU_SIGNATURE = MENU_ITEMS.map((m) => m.eventKey).join(',');

// ---------------------------------------------------------------------------
// 注入的依赖

/** @larksuiteoapi/node-sdk 的 registerApp（只列用到的字段）。 */
export interface RegisterAppOptions {
  source?: string;
  signal?: AbortSignal;
  onQRCodeReady: (info: { url: string; expireIn: number }) => void;
  onStatusChange?: (info: { status: string; interval?: number }) => void;
  appPreset?: { name?: string; desc?: string };
  addons?: { preset?: boolean; scopes?: { tenant?: string[] }; events?: { items?: { tenant?: string[] } }; callbacks?: { items?: string[] } };
  appId?: string;
  createOnly?: boolean;
}
export interface RegisterAppResult {
  client_id: string;
  client_secret: string;
  user_info?: { open_id?: string; tenant_brand?: 'feishu' | 'lark' };
}
export type RegisterAppFn = (opts: RegisterAppOptions) => Promise<RegisterAppResult>;

export interface LarkCli {
  /** `lark-cli config show` 里的当前应用；没装、没配置时 undefined。密钥 lark-cli 不输出（显示为 ****）。 */
  show(): Promise<{ appId: string; brand?: string } | undefined>;
}

export interface DaemonControl {
  running(): Promise<boolean>;
  /** 停掉（如果在运行）再启动。 */
  restart(): Promise<void>;
}

export interface SetupUi {
  /** 一行进度。stage：准备、凭据、扫码、主人、话题群、配置、daemon、长连接、菜单、验证、权限。 */
  log(stage: string, text: string): void;
  /** 显示扫码链接（二维码怎么画由界面决定）。 */
  showQr(url: string, expireInSec: number): void;
  /** 扫码结束（成功或失败），界面可以收起二维码。 */
  hideQr?(): void;
  /** 是 / 否；不能交互时返回 def。 */
  confirm(question: string, def: boolean): Promise<boolean>;
  /** 输入一行（例如粘贴 App Secret）；不能交互时返回 undefined。 */
  input(question: string): Promise<string | undefined>;
}

export interface SetupDeps {
  home: string;
  registerApp: RegisterAppFn;
  admin: (appId: string, appSecret: string) => FeishuAdmin;
  daemon: DaemonControl;
  larkCli?: LarkCli;
  ui: SetupUi;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  /** 当前进程的环境变量（daemon 里环境变量优先于 secrets.env，不一致时提醒）。 */
  env?: Record<string, string | undefined>;
}

export interface SetupOptions {
  mode: 'setup' | 'check' | 'add-scopes';
  /** 不提问，全部按默认。 */
  yes?: boolean;
  /** 复用 lark-cli 的应用：use / skip / ask（默认 ask；--yes 时 use）。 */
  larkCli?: 'ask' | 'use' | 'skip';
  /** 申请“读群里所有消息”（敏感）。默认问；--yes 时不申请。 */
  groupMsg?: boolean;
  /** 话题方式：默认 group（建私有话题群，失败时退回 thread）。 */
  topics?: 'group' | 'chat' | 'thread' | 'off';
  /** 设机器人菜单，默认 true。 */
  menu?: boolean;
  /** 发欢迎消息后等你回一句，默认 true。 */
  waitReply?: boolean;
  connectTimeoutMs?: number;
  replyTimeoutMs?: number;
}

export type CheckStatus = 'ok' | 'fail' | 'warn' | 'skip';
export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  /** 一行修复办法。 */
  fix?: string;
}
export interface SetupResult {
  ok: boolean;
  exitCode: number;
  checks: Check[];
  /** 改动过的文件（含备份）。 */
  changed: string[];
  /** 失败或取消时的一行原因。 */
  reason?: string;
}

/** 扫码、等待被取消。 */
export class SetupAborted extends Error {
  constructor() {
    super('已取消');
    this.name = 'SetupAborted';
  }
}

// ---------------------------------------------------------------------------
// 链接

export const consoleUrl = {
  app: (appId: string): string => `https://open.feishu.cn/app/${appId}`,
  base: (appId: string): string => `https://open.feishu.cn/app/${appId}/baseinfo`,
  auth: (appId: string, scopes: readonly string[] = []): string => `https://open.feishu.cn/app/${appId}/auth${scopes.length === 0 ? '' : `?q=${encodeURIComponent(scopes.join(','))}&op_from=openapi&token_type=tenant`}`,
  event: (appId: string): string => `https://open.feishu.cn/app/${appId}/event`,
  bot: (appId: string): string => `https://open.feishu.cn/app/${appId}/bot`,
  version: (appId: string): string => `https://open.feishu.cn/app/${appId}/version`,
};

// ---------------------------------------------------------------------------
// 文件

interface RawConfig {
  roles?: unknown;
  client?: { hub?: { ssh?: unknown } };
  hub?: { channels?: Record<string, unknown>; notify?: Record<string, unknown> } & Record<string, unknown>;
  [k: string]: unknown;
}

const PLACEHOLDER_OPEN_ID = 'ou_placeholder';
const isOpenId = (v: unknown): v is string => typeof v === 'string' && /^ou_[A-Za-z0-9_-]{6,}$/.test(v) && v !== PLACEHOLDER_OPEN_ID;

function readSecretsFile(path: string): { values: Record<string, string>; tooOpen: boolean } | undefined {
  if (!existsSync(path)) return undefined;
  const values: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (m === null || raw.trim().startsWith('#')) continue;
    let v = m[2] ?? '';
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    values[m[1]!] = v;
  }
  return { values, tooOpen: process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0 };
}

function stamp(now: number): string {
  const d = new Date(now);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 写之前备份：<file>.bak-<时间>（权限 600）。 */
function backup(file: string, now: number): string | undefined {
  if (!existsSync(file)) return undefined;
  const to = `${file}.bak-${stamp(now)}`;
  copyFileSync(file, to);
  if (process.platform !== 'win32') chmodSync(to, 0o600);
  return to;
}

/** 校验 feishu 配置段（用渠道自己的解析，凭据用占位，不连网）。 */
function validateFeishu(raw: Record<string, unknown>): void {
  const stub = { startWs: async () => undefined, close: async () => undefined } as unknown as FeishuApi;
  feishuChannelFromConfig(raw, { api: stub });
}

/** 读 daemon 日志从 offset 开始的新内容。 */
function readLogFrom(file: string, offset: number): { text: string; end: number } {
  if (!existsSync(file)) return { text: '', end: 0 };
  const size = statSync(file).size;
  const start = offset > size ? 0 : offset; // 日志被截断或轮转：从头读
  if (size === start) return { text: '', end: size };
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    return { text: buf.subarray(0, n).toString('utf8'), end: start + n };
  } finally {
    closeSync(fd);
  }
}

/** 检查时只看日志的最后这么多字节（日志可能很大）。 */
const LOG_TAIL_BYTES = 8 * 1024 * 1024;

function logSize(file: string): number {
  return existsSync(file) ? statSync(file).size : 0;
}

/** 从日志里找飞书权限错误里提到的权限（99991672 / 99991679 的报错会写出缺哪个 scope）。 */
export function scopesFromLog(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split('\n')) {
    if (!/99991672|99991679|99991663|grant\s|scope|权限/i.test(line) || !/\[feishu\]/.test(line)) continue;
    for (const m of line.matchAll(/\b([a-z_]+:[a-z_.]+(?::[a-z_.]+)?)\b/g)) {
      const s = m[1]!;
      if (/^(https?|feishu|open_id|chat_id)/.test(s)) continue;
      if ([...REQUIRED_SCOPES, ...OPTIONAL_SCOPES, GROUP_MSG_SCOPE, ...REVIEW_SCOPES].includes(s as never) || /^(im|docx|docs|drive|speech_to_text|application|contact|cardkit):/.test(s)) out.add(s);
    }
  }
  return [...out];
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** registerApp 的错误 → 一行中文原因。 */
export function registerErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'access_denied') return '你在飞书里点了“拒绝”，没有创建或更新应用。重新运行 ao setup feishu 再扫一次。';
  if (code === 'expired_token') return '二维码过期了（10 分钟内没有完成扫码确认）。重新运行 ao setup feishu。';
  if (code === 'abort') return '已取消扫码。';
  const desc = (error as { description?: unknown } | null)?.description;
  return `扫码建应用失败：${typeof desc === 'string' && desc.length > 0 ? desc : errText(error)}`;
}

// ---------------------------------------------------------------------------
// 主流程

export async function runSetup(deps: SetupDeps, opts: SetupOptions): Promise<SetupResult> {
  const s = new SetupRun(deps, opts);
  try {
    if (opts.mode === 'check') await s.check();
    else if (opts.mode === 'add-scopes') await s.addScopes();
    else await s.setup();
  } catch (error) {
    if (error instanceof SetupAborted || deps.signal?.aborted === true || (error as { code?: unknown } | null)?.code === 'abort') {
      return { ok: false, exitCode: 130, checks: s.checks, changed: s.changed, reason: '已取消（已写入的改动保留，重新运行会接着做）' };
    }
    const reason = error instanceof SetupStop ? error.message : `出错：${errText(error)}`;
    return { ok: false, exitCode: 1, checks: s.checks, changed: s.changed, reason };
  }
  const failed = s.checks.filter((c) => c.status === 'fail');
  return { ok: failed.length === 0, exitCode: failed.length === 0 ? 0 : 1, checks: s.checks, changed: s.changed, ...(failed.length === 0 ? {} : { reason: failed.map((c) => c.name).join('、') + ' 未通过' }) };
}

/** 流程无法继续：message 是给人看的一行原因。 */
class SetupStop extends Error {}

class SetupRun {
  readonly checks: Check[] = [];
  readonly changed: string[] = [];
  readonly #d: SetupDeps;
  readonly #o: SetupOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly configPath: string;
  readonly secretsPath: string;
  readonly logPath: string;
  readonly statePath: string;

  constructor(deps: SetupDeps, opts: SetupOptions) {
    this.#d = deps;
    this.#o = opts;
    this.#now = deps.now ?? Date.now;
    this.#sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.configPath = join(deps.home, 'config.json');
    this.secretsPath = join(deps.home, 'secrets.env');
    this.logPath = join(deps.home, 'logs', 'daemon.log');
    this.statePath = join(deps.home, 'setup-state.json');
  }

  // --- 小工具 ---

  #log(stage: string, text: string): void {
    this.#d.ui.log(stage, text);
  }

  #check(name: string, status: CheckStatus, detail: string, fix?: string): void {
    // 同名检查只留最后一次的结果
    const at = this.checks.findIndex((c) => c.name === name);
    const c: Check = { name, status, detail, ...(fix === undefined ? {} : { fix }) };
    if (at >= 0) this.checks[at] = c;
    else this.checks.push(c);
    const mark = status === 'ok' ? '✓' : status === 'fail' ? '✗' : status === 'warn' ? '!' : '-';
    this.#log(name, `${mark} ${detail}${fix === undefined || status === 'ok' ? '' : ` → ${fix}`}`);
  }

  #aborted(): void {
    if (this.#d.signal?.aborted === true) throw new SetupAborted();
  }

  async #confirm(q: string, def: boolean): Promise<boolean> {
    if (this.#o.yes === true) return def;
    return this.#d.ui.confirm(q, def);
  }

  #readConfig(): RawConfig | undefined {
    if (!existsSync(this.configPath)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8')) as unknown;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('不是 JSON 对象');
      return raw as RawConfig;
    } catch (error) {
      throw new SetupStop(`${this.configPath} 不是合法的 JSON（${errText(error)}）。先修好它再运行 ao setup feishu（不会覆盖你的文件）。`);
    }
  }

  #writeConfig(next: RawConfig, before: string | undefined): boolean {
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (before !== undefined && text === before) return false;
    const feishu = (next.hub?.channels?.['feishu'] ?? undefined) as Record<string, unknown> | undefined;
    if (feishu !== undefined) validateFeishu(feishu);
    mkdirSync(this.#d.home, { recursive: true, mode: 0o700 });
    const bak = backup(this.configPath, this.#now());
    writeFileAtomic(this.configPath, text, { mode: 0o600 });
    try {
      loadConfig(this.#d.home); // 和 daemon 用同一套校验
    } catch (error) {
      if (bak !== undefined) copyFileSync(bak, this.configPath);
      throw new SetupStop(`写入的配置没有通过校验，已恢复原文件：${errText(error)}`);
    }
    this.changed.push(this.configPath, ...(bak === undefined ? [] : [bak]));
    return true;
  }

  #state(): Record<string, unknown> {
    try {
      return JSON.parse(readFileSync(this.statePath, 'utf8')) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  #saveState(patch: Record<string, unknown>): void {
    writeFileAtomic(this.statePath, `${JSON.stringify({ ...this.#state(), ...patch }, null, 2)}\n`, { mode: 0o600 });
  }

  #feishuOf(raw: RawConfig | undefined): Record<string, unknown> {
    const f = raw?.hub?.channels?.['feishu'];
    return typeof f === 'object' && f !== null ? { ...(f as Record<string, unknown>) } : {};
  }

  #envNames(feishu: Record<string, unknown>): { idVar: string; secretVar: string } {
    return {
      idVar: typeof feishu['appIdEnv'] === 'string' ? feishu['appIdEnv'] : 'FEISHU_APP_ID',
      secretVar: typeof feishu['appSecretEnv'] === 'string' ? feishu['appSecretEnv'] : 'FEISHU_APP_SECRET',
    };
  }

  /** 等 daemon 日志里出现某一行（从 offset 之后）。 */
  async #waitLog(offset: number, ok: RegExp, bad: RegExp | undefined, timeoutMs: number): Promise<{ kind: 'ok' | 'bad' | 'timeout'; match?: RegExpMatchArray }> {
    const deadline = this.#now() + timeoutMs;
    let pos = offset;
    let carry = '';
    for (;;) {
      this.#aborted();
      const { text, end } = readLogFrom(this.logPath, pos);
      pos = end;
      const lines = (carry + text).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        const b = bad === undefined ? null : line.match(bad);
        if (b !== null) return { kind: 'bad', match: b };
        const m = line.match(ok);
        if (m !== null) return { kind: 'ok', match: m };
      }
      if (this.#now() >= deadline) return { kind: 'timeout' };
      await this.#sleep(500);
    }
  }

  /** 重启 daemon，等飞书长连接建立。 */
  async #restartAndConnect(): Promise<boolean> {
    const offset = logSize(this.logPath);
    this.#log('daemon', '重启 daemon，让新配置生效…');
    try {
      await this.#d.daemon.restart();
    } catch (error) {
      this.#check('daemon', 'fail', `daemon 没能启动：${errText(error)}`, `看日志 ${this.logPath}`);
      return false;
    }
    const r = await this.#waitLog(offset, /\[feishu\] connected/, /\[hub\] feishu channel disabled: (.*)|\[daemon\] FAILED to start: (.*)/, this.#o.connectTimeoutMs ?? 60_000);
    if (r.kind === 'ok') {
      this.#check('daemon', 'ok', '已重启，飞书长连接已建立（日志：[feishu] connected）');
      return true;
    }
    if (r.kind === 'bad') this.#check('daemon', 'fail', `飞书渠道没有启动：${(r.match?.[1] ?? r.match?.[2] ?? '').trim()}`, `看日志 ${this.logPath}`);
    else this.#check('daemon', 'fail', `${Math.round((this.#o.connectTimeoutMs ?? 60_000) / 1000)} 秒内没有看到 [feishu] connected`, `看日志 ${this.logPath}（网络、代理、凭据）`);
    return false;
  }

  /** 扫码：新建（createOnly）或更新已有应用（appId）。 */
  async #scan(kind: 'create' | 'update', appId: string | undefined, scopes: string[], withEvents: boolean): Promise<RegisterAppResult> {
    this.#aborted();
    const addons: NonNullable<RegisterAppOptions['addons']> = {
      ...(kind === 'update' && scopes.length > 0 && !withEvents ? { preset: false } : {}),
      ...(scopes.length === 0 ? {} : { scopes: { tenant: scopes } }),
      ...(withEvents ? { events: { items: { tenant: [...EVENTS] } }, callbacks: { items: [...CALLBACKS] } } : {}),
    };
    const ctl = new AbortController();
    const onAbort = (): void => ctl.abort();
    this.#d.signal?.addEventListener('abort', onAbort);
    try {
      return await this.#d.registerApp({
        // 链接越短二维码越小：不带描述（中文在链接里每个字 9 字节），80 列的终端放得下
        source: 'pi-always-on',
        signal: ctl.signal,
        ...(kind === 'create' ? { createOnly: true, appPreset: { name: '{user} 的 pi 助手' } } : { appId: appId! }),
        addons,
        onQRCodeReady: ({ url, expireIn }) => {
          this.#log('扫码', kind === 'create' ? '用飞书扫下面的二维码（或打开链接），确认创建应用：' : `用飞书扫下面的二维码（或打开链接），确认给应用 ${appId} 开通权限：`);
          this.#d.ui.showQr(url, expireIn);
          this.#log('扫码', `等你在飞书里确认（${Math.round(expireIn / 60)} 分钟内有效，Ctrl+C 取消）…`);
        },
        onStatusChange: ({ status }) => {
          if (status === 'domain_switched') this.#log('扫码', '检测到 Lark（国际版）账号');
        },
      });
    } catch (error) {
      if (this.#d.signal?.aborted === true || (error as { code?: unknown } | null)?.code === 'abort') throw new SetupAborted();
      throw new SetupStop(registerErrorText(error));
    } finally {
      this.#d.signal?.removeEventListener('abort', onAbort);
      this.#d.ui.hideQr?.();
    }
  }

  // --- setup ---

  async setup(): Promise<void> {
    // 1. 准备：config.json
    let raw = this.#readConfig();
    const before = raw === undefined ? undefined : readFileSync(this.configPath, 'utf8');
    if (raw === undefined) {
      raw = { roles: ['hub', 'exec'] };
      this.#writeConfig(raw, undefined);
      this.#check('配置文件', 'ok', `新建 ${this.configPath}（roles: hub, exec）`);
    } else this.#preflightRoles(raw);
    const daemonRunning = await this.#d.daemon.running();
    this.#log('准备', `daemon ${daemonRunning ? '在运行' : '没有运行'}`);

    // 2. 凭据
    let feishu = this.#feishuOf(raw);
    const { idVar, secretVar } = this.#envNames(feishu);
    const secrets = readSecretsFile(this.secretsPath);
    if (secrets?.tooOpen === true) {
      chmodSync(this.secretsPath, 0o600);
      this.#log('凭据', `${this.secretsPath} 的权限比 600 宽，已改成 600（否则 daemon 拒绝读取）`);
    }
    let appId = secrets?.values[idVar];
    let appSecret = secrets?.values[secretVar];
    let created = false;
    let scannedOpenId: string | undefined;
    let credsChanged = false;
    if (appId !== undefined && appId.length > 0 && appSecret !== undefined && appSecret.length > 0) {
      try {
        await this.#d.admin(appId, appSecret).tenantToken();
        this.#check('凭据', 'ok', `secrets.env 里的应用 ${appId} 可用`);
      } catch (error) {
        this.#log('凭据', `secrets.env 里的应用 ${appId} 不可用：${errText(error)}`);
        if (!(await this.#confirm('现有凭据不能用。重新扫码配置一个应用？', true))) throw new SetupStop(`凭据不可用：${errText(error)}。改好 ${this.secretsPath} 后重新运行。`);
        appId = undefined;
        appSecret = undefined;
      }
    } else appId = appSecret = undefined;

    if (appId === undefined) {
      const reuse = await this.#pickLarkCliApp();
      const groupMsg = this.#o.groupMsg ?? (this.#o.yes === true ? false : await this.#d.ui.confirm('让机器人读到群里的所有消息吗？（敏感权限 im:message.group_msg，多半要管理员审批；不开也能用，只是群里要 @ 它）', false));
      const extra = groupMsg ? [GROUP_MSG_SCOPE] : [];
      const wanted = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES, ...extra];
      const res = reuse !== undefined ? await this.#scan('update', reuse, wanted.filter((x) => !PRESET_SCOPES.includes(x)), true) : await this.#scan('create', undefined, wanted.filter((x) => !PRESET_SCOPES.includes(x)), true);
      if (res.user_info?.tenant_brand === 'lark') throw new SetupStop('这是 Lark（国际版）账号。pi-always-on 目前只接飞书（open.feishu.cn），请用飞书账号扫码。');
      appId = res.client_id;
      appSecret = res.client_secret;
      if (reuse !== undefined && appId !== reuse) this.#log('凭据', `扫码时选的是另一个应用 ${appId}（不是 lark-cli 的 ${reuse}），就用它`);
      if (appSecret === undefined || appSecret.length === 0) {
        const pasted = await this.#d.ui.input(`没拿到 App Secret。打开 ${consoleUrl.base(appId)} 复制 App Secret，粘贴到这里：`);
        if (pasted === undefined || pasted.trim().length === 0) throw new SetupStop(`没有 App Secret。在 ${consoleUrl.base(appId)} 复制后重新运行 ao setup feishu。`);
        appSecret = pasted.trim();
      }
      scannedOpenId = res.user_info?.open_id;
      created = reuse === undefined;
      try {
        await this.#d.admin(appId, appSecret).tenantToken();
      } catch (error) {
        throw new SetupStop(`新凭据取不到 tenant token：${errText(error)}。在 ${consoleUrl.base(appId)} 核对后重新运行。`);
      }
      const bak = backup(this.secretsPath, this.#now());
      saveSecret(this.#d.home, idVar, appId);
      saveSecret(this.#d.home, secretVar, appSecret);
      this.changed.push(this.secretsPath, ...(bak === undefined ? [] : [bak]));
      credsChanged = true;
      this.#check('凭据', 'ok', `${created ? '已新建' : '已复用'}应用 ${appId}，凭据写入 ${this.secretsPath}（权限 600）`);
    }
    const env = this.#d.env ?? {};
    if (env[idVar] !== undefined && env[idVar] !== appId) this.#log('凭据', `注意：当前环境变量 ${idVar}=${env[idVar]} 和 secrets.env 不同；daemon 优先用环境变量。从这个终端启动的 daemon 会用错应用，先 unset ${idVar} ${secretVar}`);
    const admin = this.#d.admin(appId, appSecret!);

    // 3. 机器人能力
    try {
      const bot = await admin.botInfo();
      this.#check('机器人', 'ok', `机器人可用${bot.name === undefined ? '' : `：${bot.name}`}`);
    } catch (error) {
      this.#check('机器人', 'fail', `应用没有可用的机器人：${errText(error)}`, `在 ${consoleUrl.app(appId)} 添加“机器人”能力并发布版本，再运行 ao setup feishu`);
      return;
    }
    // 沿用的应用：顺便看看权限齐不齐（刚扫码的应用在确认页上已经勾好了）
    if (!credsChanged) await this.#scopeCheck(admin, appId);

    // 4. 主人的 open_id
    const existingOpenId = feishu['userOpenId'];
    let ownerOpenId = scannedOpenId ?? (isOpenId(existingOpenId) ? existingOpenId : undefined);
    if (scannedOpenId !== undefined && isOpenId(existingOpenId) && existingOpenId !== scannedOpenId) this.#log('主人', `主人改为扫码的人 ${scannedOpenId}（原来是 ${existingOpenId}）`);
    let configChanged = false;
    if (ownerOpenId === undefined) {
      // 凭据是手工配的、没有 open_id：先用占位值连上，请你给机器人发一句话，从日志里拿到 open_id
      feishu = { ...feishu, userOpenId: PLACEHOLDER_OPEN_ID, topics: feishu['topics'] ?? 'thread' };
      raw = this.#withFeishu(raw, feishu);
      this.#writeConfig(raw, readFileSync(this.configPath, 'utf8'));
      if (!(await this.#restartAndConnect())) return;
      const offset = logSize(this.logPath);
      this.#log('主人', '还不知道你的飞书 open_id。在飞书里搜索机器人、打开和它的单聊，随便发一句话（等 5 分钟）…');
      const r = await this.#waitLog(offset, /non-whitelisted (ou_[A-Za-z0-9_-]+)/, undefined, 300_000);
      if (r.kind !== 'ok') {
        this.#check('主人', 'fail', '5 分钟内没有收到你的消息，拿不到 open_id', `确认事件订阅是长连接、已添加 im.message.receive_v1（${consoleUrl.event(appId)}），再运行 ao setup feishu`);
        return;
      }
      ownerOpenId = r.match![1]!;
    }
    this.#check('主人', 'ok', `主人 open_id ${ownerOpenId}`);

    // 5. 私有话题群（默认）
    const topics = await this.#decideTopics(admin, feishu, ownerOpenId, appId);

    // 6. 写配置
    // 已经选了“每个任务一个群”（topics = chat）：保留，话题群只用来放不属于任务的消息
    // 命令行给了 --topics 就用它；没给时保留已经选的 chat
    const chat = this.#o.topics === 'chat' || (this.#o.topics === undefined && feishu['topics'] === 'chat');
    feishu = { ...feishu, userOpenId: ownerOpenId, topics: chat ? 'chat' : topics.mode };
    if (topics.groupChatId !== undefined) feishu['groupChatId'] = topics.groupChatId;
    raw = this.#withFeishu(raw, feishu);
    const hub = raw.hub!;
    const notify = (typeof hub.notify === 'object' && hub.notify !== null ? { ...hub.notify } : {}) as Record<string, unknown>;
    if (notify['whenPresent'] === undefined) {
      notify['whenPresent'] = true;
      hub.notify = notify;
    }
    const current = existsSync(this.configPath) ? readFileSync(this.configPath, 'utf8') : before;
    configChanged = this.#writeConfig(raw, current);
    this.#check('配置', 'ok', `${configChanged ? '已写入' : '已是最新'} hub.channels.feishu（topics=${String(feishu['topics'])}${topics.groupChatId === undefined ? '' : `，groupChatId=${topics.groupChatId}`}）`);

    // 7. 重启 daemon，等长连接
    const needRestart = configChanged || credsChanged || !(await this.#d.daemon.running()) || !this.#recentlyConnected();
    if (needRestart) {
      if (!(await this.#restartAndConnect())) return;
    } else this.#check('daemon', 'ok', 'daemon 在运行，飞书已连接（配置没变，不重启）');

    // 8. 事件与回调走长连接
    let longConn: 'api' | 'preset' | 'unknown' = 'unknown';
    try {
      await admin.useLongConnection(appId, [...EVENTS], [...CALLBACKS]);
      longConn = 'api';
      this.#check('长连接', 'ok', '事件和回调已设为长连接（im.message.receive_v1、application.bot.menu_v6、card.action.trigger）');
    } catch (error) {
      if (created) {
        longConn = 'preset';
        this.#check('长连接', 'ok', '一键创建的应用默认就用长连接接收事件和回调');
      } else {
        this.#check('长连接', 'warn', `没能用接口切换（${errText(error)}）；下面收到你的回复就说明已经是长连接`, `打开 ${consoleUrl.event(appId)}：事件、回调的订阅方式都选“长连接”，添加 im.message.receive_v1、application.bot.menu_v6 和回调 card.action.trigger`);
      }
    }

    // 9. 机器人菜单（只给你看的菜单）
    if (this.#o.menu !== false) await this.#menu(admin, appId, ownerOpenId);

    // 10. 验证：发欢迎消息，等你回一句
    await this.#verify(admin, appId, ownerOpenId, topics, longConn);
  }

  #preflightRoles(raw: RawConfig): void {
    const roles = Array.isArray(raw.roles) ? (raw.roles as unknown[]) : ['hub', 'exec'];
    if (!roles.includes('hub')) {
      const remote = typeof raw.client?.hub?.ssh === 'string' ? `这台机器连的是远程 hub（${raw.client.hub.ssh}），` : '';
      throw new SetupStop(`${remote}这台机器的 roles 里没有 hub。飞书只在运行 hub 的那台常开机器上配置：去那台机器运行 ao setup feishu。`);
    }
    this.#check('配置文件', 'ok', `${this.configPath}（roles: ${roles.join(', ')}）`);
  }

  #withFeishu(raw: RawConfig, feishu: Record<string, unknown>): RawConfig {
    const hub = typeof raw.hub === 'object' && raw.hub !== null ? { ...raw.hub } : {};
    const channels: Record<string, unknown> = typeof hub.channels === 'object' && hub.channels !== null ? { ...hub.channels } : { console: true };
    channels['feishu'] = feishu;
    hub.channels = channels;
    return { ...raw, hub };
  }

  /** 日志里最后一次 daemon 启动之后有 [feishu] connected。 */
  #recentlyConnected(): boolean {
    const { text } = readLogFrom(this.logPath, Math.max(0, logSize(this.logPath) - LOG_TAIL_BYTES));
    const start = text.lastIndexOf('=== pi-always-on daemon start');
    if (start < 0) return false;
    const tail = text.slice(start);
    return tail.includes('[feishu] connected') && !tail.includes('=== pi-always-on daemon stopped');
  }

  async #pickLarkCliApp(): Promise<string | undefined> {
    if (this.#o.larkCli === 'skip' || this.#d.larkCli === undefined) return undefined;
    let info: { appId: string; brand?: string } | undefined;
    try {
      info = await this.#d.larkCli.show();
    } catch {
      info = undefined;
    }
    if (info === undefined) return undefined;
    if (info.brand === 'lark') {
      this.#log('凭据', `lark-cli 配的是 Lark（国际版）应用 ${info.appId}，不复用`);
      return undefined;
    }
    const use = this.#o.larkCli === 'use' || (await this.#confirm(`发现 lark-cli 已配置的应用 ${info.appId}。复用它吗？（扫一次码给它加上需要的权限和事件；选“否”则新建一个专用应用）`, true));
    if (use) this.#log('凭据', `复用 lark-cli 的应用 ${info.appId}。注意：同一个应用不要再被别的程序用长连接接收消息（飞书会随机投给其中一条连接）`);
    return use ? info.appId : undefined;
  }

  async #decideTopics(admin: FeishuAdmin, feishu: Record<string, unknown>, owner: string, appId: string): Promise<{ mode: 'group' | 'thread' | 'off'; groupChatId?: string }> {
    // chat（每个任务一个群）也建私有话题群：放不属于任务的消息
    const asked = this.#o.topics === 'chat' ? 'group' : this.#o.topics;
    const want = asked ?? (feishu['topics'] === 'off' ? 'off' : 'group');
    if (want !== 'group') {
      this.#check('话题群', 'skip', `按设置使用 topics=${want}，不建话题群`);
      return { mode: want };
    }
    const existing = feishu['groupChatId'];
    if (typeof existing === 'string' && existing.length > 0) {
      try {
        if (await admin.chatAlive(existing)) {
          this.#check('话题群', 'ok', `已有私有话题群 ${existing}`);
          return { mode: 'group', groupChatId: existing };
        }
        this.#log('话题群', `配置里的群 ${existing} 已不可用（解散了或机器人不在群里），重新建一个`);
      } catch (error) {
        this.#check('话题群', 'ok', `沿用配置里的群 ${existing}（暂时查不到群信息：${errText(error)}）`);
        return { mode: 'group', groupChatId: existing };
      }
    }
    try {
      const uuid = createHash('sha256').update(`pi-always-on:${appId}:${owner}`).digest('hex').slice(0, 32);
      const chatId = await admin.createTopicGroup(owner, 'pi 任务', uuid);
      this.#check('话题群', 'ok', `已建私有话题群“pi 任务”（只有你和机器人）：${chatId}`);
      return { mode: 'group', groupChatId: chatId };
    } catch (error) {
      const perm = error instanceof FeishuSetupError && [99991672, 99991679, 99991663].includes(error.code);
      this.#check('话题群', 'warn', `没能建私有话题群（${errText(error)}），先改用单聊里的话题（topics=thread）`, perm ? `开通 im:chat:create（ao setup feishu --add-scopes）后重新运行 ao setup feishu，会自动建群` : '重新运行 ao setup feishu 会再试一次建群');
      return { mode: 'thread' };
    }
  }

  async #menu(admin: FeishuAdmin, appId: string, owner: string): Promise<void> {
    const st = this.#state()['menu'] as { appId?: string; openId?: string; items?: string } | undefined;
    if (st?.appId === appId && st.openId === owner && st.items === MENU_SIGNATURE) {
      this.#check('菜单', 'ok', `机器人菜单已设置（${MENU_ITEMS.map((m) => m.name).join('、')}）`);
      return;
    }
    try {
      await admin.setOwnerMenu(owner, [...MENU_ITEMS]);
      this.#saveState({ menu: { appId, openId: owner, items: MENU_SIGNATURE } });
      this.#check('菜单', 'ok', `已给你设好机器人菜单：${MENU_ITEMS.map((m) => m.name).join('、')}`);
    } catch (error) {
      this.#check('菜单', 'warn', `没能用接口设菜单（${errText(error)}）；不影响其他功能`, `需要菜单时在 ${consoleUrl.bot(appId)} 按 docs/feishu.md §10 手动添加`);
    }
  }

  async #verify(admin: FeishuAdmin, appId: string, owner: string, topics: { mode: string; groupChatId?: string }, longConn: 'api' | 'preset' | 'unknown'): Promise<void> {
    // 从发欢迎消息之前开始看日志：你回得快也不会漏掉
    const offset = logSize(this.logPath);
    try {
      await admin.sendCard('open_id', owner, 'pi-always-on 已接通', '以后作业失败、审批、早报会发到这里。\n回复 **status** 看概况，**help** 看指令。');
      if (topics.groupChatId !== undefined) await admin.sendCard('chat_id', topics.groupChatId, '这是你的任务话题群', '每个任务一个话题：失败、审批、进度都回复在对应的话题里。\n只有你和机器人，在这里说话不用 @ 机器人（需要 im:message.group_msg；没开时请 @ 它）。');
      this.#check('发送', 'ok', `已给你发欢迎消息${topics.groupChatId === undefined ? '' : '（单聊和话题群各一条）'}`);
    } catch (error) {
      this.#check('发送', 'fail', `发不出消息：${errText(error)}`, `确认应用已发布且你在可用范围内（${consoleUrl.version(appId)}），缺权限时运行 ao setup feishu --add-scopes`);
      return;
    }
    if (this.#o.waitReply === false) {
      this.#check('接收', 'skip', '没有等你回复（--no-wait）', '在飞书单聊里发 status，机器人回复就说明接收也通了');
      return;
    }
    const timeout = this.#o.replyTimeoutMs ?? 180_000;
    this.#log('验证', `在飞书里打开和机器人的单聊，回复一句 status（等 ${Math.round(timeout / 60_000)} 分钟，Ctrl+C 跳过）…`);
    let r: { kind: 'ok' | 'bad' | 'timeout'; match?: RegExpMatchArray };
    try {
      r = await this.#waitLog(offset, /\[feishu\] (?:message \w+ in (?:p2p|group)|menu \S+ from owner)/, /non-whitelisted (ou_[A-Za-z0-9_-]+)/, timeout);
    } catch (error) {
      if (error instanceof SetupAborted) {
        // 等回复时按 Ctrl+C：只跳过这一步，前面做好的都保留
        this.#check('接收', 'skip', '没有等到回复就跳过了', '之后在飞书单聊里发 status，机器人回复就说明接收也通了');
        return;
      }
      throw error;
    }
    if (r.kind === 'ok') {
      this.#check('接收', 'ok', '收到你在飞书里发的消息，双向都通了');
      if (longConn === 'unknown') this.#check('长连接', 'ok', '事件已经通过长连接收到');
    } else if (r.kind === 'bad') {
      this.#check('接收', 'fail', `收到的消息来自 ${r.match![1]}，不是配置的主人 ${owner}`, '用扫码的那个飞书账号发消息；要换主人就重新运行 ao setup feishu 并用那个账号扫码');
    } else {
      this.#check('接收', 'warn', `${Math.round(timeout / 60_000)} 分钟内没收到你的消息`, `确认事件订阅方式是“长连接”并添加了 im.message.receive_v1（${consoleUrl.event(appId)}），然后运行 ao setup feishu --check`);
    }
  }

  // --- check（只读） ---

  async check(): Promise<void> {
    const raw = this.#readConfig();
    if (raw === undefined) {
      this.#check('配置文件', 'fail', `没有 ${this.configPath}`, '运行 ao setup feishu');
      return;
    }
    const roles = Array.isArray(raw.roles) ? (raw.roles as unknown[]) : ['hub', 'exec'];
    if (!roles.includes('hub')) {
      this.#check('配置文件', 'fail', `roles 里没有 hub（${roles.join(', ')}）`, '到运行 hub 的机器上检查');
      return;
    }
    this.#check('配置文件', 'ok', `${this.configPath}`);
    const feishu = this.#feishuOf(raw);
    const hasFeishu = raw.hub?.channels?.['feishu'] !== undefined;
    if (!hasFeishu) this.#check('配置', 'fail', '没有 hub.channels.feishu', '运行 ao setup feishu');
    else {
      try {
        validateFeishu(feishu);
        this.#check('配置', 'ok', `hub.channels.feishu 合法（topics=${String(feishu['topics'] ?? 'thread')}）`);
      } catch (error) {
        this.#check('配置', 'fail', errText(error), '运行 ao setup feishu');
      }
    }
    const owner = feishu['userOpenId'];
    if (hasFeishu) {
      if (isOpenId(owner)) this.#check('主人', 'ok', `userOpenId ${owner}`);
      else this.#check('主人', 'fail', `userOpenId 是占位值或格式不对（${String(owner)}）`, '运行 ao setup feishu（会请你给机器人发一句话来拿 open_id）');
    }
    const topics = feishu['topics'];
    const groupChatId = typeof feishu['groupChatId'] === 'string' ? feishu['groupChatId'] : undefined;
    if (hasFeishu && topics !== 'group') this.#check('话题群', 'warn', `topics=${String(topics ?? 'thread')}，没有私有话题群`, topics === 'off' ? '需要时运行 ao setup feishu --topics group' : '运行 ao setup feishu 建私有话题群（默认方式）');
    const notifyRaw = raw.hub?.notify;
    if (typeof notifyRaw !== 'object' || notifyRaw === null || (notifyRaw as Record<string, unknown>)['whenPresent'] === undefined) this.#log('配置', '提示：hub.notify.whenPresent 未设置（ao setup feishu 会设成 true：你在电脑前时也推飞书）');

    // 凭据
    const { idVar, secretVar } = this.#envNames(feishu);
    const secrets = readSecretsFile(this.secretsPath);
    const appId = secrets?.values[idVar];
    const appSecret = secrets?.values[secretVar];
    if (secrets === undefined) this.#check('凭据', 'fail', `没有 ${this.secretsPath}`, '运行 ao setup feishu');
    else if (secrets.tooOpen) this.#check('凭据', 'fail', `${this.secretsPath} 权限比 600 宽，daemon 会拒绝读取`, `chmod 600 ${this.secretsPath}（或运行 ao setup feishu）`);
    let admin: FeishuAdmin | undefined;
    if (secrets !== undefined && (appId === undefined || appSecret === undefined || appId === '' || appSecret === '')) this.#check('凭据', 'fail', `secrets.env 里没有 ${idVar} / ${secretVar}`, '运行 ao setup feishu');
    else if (appId !== undefined && appSecret !== undefined) {
      admin = this.#d.admin(appId, appSecret);
      try {
        await admin.tenantToken();
        if (secrets?.tooOpen !== true) this.#check('凭据', 'ok', `应用 ${appId} 的凭据可用`);
      } catch (error) {
        this.#check('凭据', 'fail', `应用 ${appId} 取不到 tenant token：${errText(error)}`, '运行 ao setup feishu 重新扫码');
        admin = undefined;
      }
    }
    if (admin !== undefined && appId !== undefined) {
      try {
        const bot = await admin.botInfo();
        this.#check('机器人', 'ok', `机器人可用${bot.name === undefined ? '' : `：${bot.name}`}`);
      } catch (error) {
        this.#check('机器人', 'fail', errText(error), `在 ${consoleUrl.app(appId)} 添加机器人能力并发布`);
      }
      await this.#scopeCheck(admin, appId);
      if (topics === 'group' && groupChatId !== undefined) {
        try {
          if (await admin.chatAlive(groupChatId)) this.#check('话题群', 'ok', `私有话题群 ${groupChatId} 可用`);
          else this.#check('话题群', 'fail', `群 ${groupChatId} 不可用（解散了或机器人不在群里）`, '运行 ao setup feishu 重新建群');
        } catch (error) {
          this.#check('话题群', 'warn', `查不到群信息：${errText(error)}`);
        }
      }
    }

    // daemon 与日志
    const running = await this.#d.daemon.running();
    if (!running) this.#check('daemon', 'fail', 'daemon 没有运行', '运行 ao start（或 ao setup feishu）');
    else if (this.#recentlyConnected()) this.#check('daemon', 'ok', 'daemon 在运行，飞书长连接已建立');
    else {
      const { text } = readLogFrom(this.logPath, Math.max(0, logSize(this.logPath) - LOG_TAIL_BYTES));
      const m = /\[hub\] feishu channel disabled: (.*)/.exec(text.slice(Math.max(0, text.lastIndexOf('=== pi-always-on daemon start'))));
      this.#check('daemon', 'fail', m === null ? '这次启动后日志里没有 [feishu] connected' : `飞书渠道没启动：${m[1]}`, `看 ${this.logPath}；改好后 ao stop; ao start`);
    }
    const { text } = readLogFrom(this.logPath, Math.max(0, logSize(this.logPath) - LOG_TAIL_BYTES));
    if (/\[feishu\] (message \w+ in (p2p|group)|menu \S+ from owner)/.test(text)) this.#check('接收', 'ok', '日志里有收到你的消息的记录（长连接事件可用）');
    else this.#check('接收', 'warn', '日志里还没有收到过你的消息', `在飞书单聊里给机器人发 status；没反应就检查事件订阅（${appId === undefined ? '开放平台 → 事件与回调' : consoleUrl.event(appId)}）`);
  }

  async #missingScopes(admin: FeishuAdmin, appId: string): Promise<{ missing: string[]; pending: string[]; source: 'api' | 'log' } | undefined> {
    const wanted = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES] as string[];
    try {
      const st = await admin.scopes(appId);
      const have = new Set(st.granted);
      // 已有更大的权限时不算缺：im:message 包含发表情回复
      const covered = (x: string): boolean => (SCOPE_COVERED_BY[x] ?? []).some((y) => have.has(y));
      return { missing: wanted.filter((s) => !have.has(s) && !covered(s) && !st.pending.includes(s)), pending: st.pending.filter((s) => wanted.includes(s) || s === GROUP_MSG_SCOPE), source: 'api' };
    } catch {
      const { text } = readLogFrom(this.logPath, Math.max(0, logSize(this.logPath) - LOG_TAIL_BYTES));
      const fromLog = scopesFromLog(text);
      return fromLog.length === 0 ? undefined : { missing: fromLog, pending: [], source: 'log' };
    }
  }

  async #scopeCheck(admin: FeishuAdmin, appId: string): Promise<void> {
    const r = await this.#missingScopes(admin, appId);
    if (r === undefined) {
      this.#check('权限', 'skip', '查不到应用已开通的权限，日志里也没有权限错误');
      return;
    }
    const req = r.missing.filter((s) => (REQUIRED_SCOPES as readonly string[]).includes(s));
    const how = r.source === 'log' ? '（从日志里的权限错误推断）' : '';
    const opt = r.missing.filter((s) => !req.includes(s));
    if (req.length > 0) this.#check('权限', 'fail', `缺必需权限${how}：${req.join(', ')}${opt.length === 0 ? '' : `；可选：${opt.join(', ')}`}`, '运行 ao setup feishu --add-scopes（扫一次码补上）');
    else if (r.missing.length > 0) this.#check('权限', 'warn', `缺可选权限${how}：${r.missing.join(', ')}`, '运行 ao setup feishu --add-scopes（扫一次码补上）');
    else this.#check('权限', 'ok', '需要的权限都已开通');
    if (r.pending.length > 0) this.#check('待审批', 'warn', `已申请、等管理员审批：${r.pending.join(', ')}`, `请管理员在飞书管理后台通过，或看 ${consoleUrl.version(appId)}`);
  }

  // --- add-scopes ---

  async addScopes(): Promise<void> {
    const raw = this.#readConfig();
    const feishu = this.#feishuOf(raw);
    const { idVar, secretVar } = this.#envNames(feishu);
    const secrets = readSecretsFile(this.secretsPath);
    const appId = secrets?.values[idVar];
    const appSecret = secrets?.values[secretVar];
    if (appId === undefined || appSecret === undefined || appId === '' || appSecret === '') throw new SetupStop(`${this.secretsPath} 里没有 ${idVar} / ${secretVar}。先运行 ao setup feishu。`);
    const admin = this.#d.admin(appId, appSecret);
    try {
      await admin.tenantToken();
    } catch (error) {
      throw new SetupStop(`应用 ${appId} 的凭据不可用：${errText(error)}。运行 ao setup feishu 重新配置。`);
    }
    const r = await this.#missingScopes(admin, appId);
    let missing = r?.missing ?? [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES];
    if (r === undefined) this.#log('权限', '查不到应用已开通哪些权限，按全部需要的权限申请（确认页只会显示还没有的）');
    if (this.#o.groupMsg === true && !missing.includes(GROUP_MSG_SCOPE)) missing = [...missing, GROUP_MSG_SCOPE];
    if (missing.length === 0) {
      this.#check('权限', 'ok', '需要的权限都已开通，不用扫码');
      await this.#applyTopicsAndRestart(raw ?? {}, false);
      return;
    }
    this.#log('权限', `要补的权限：${missing.join(', ')}`);
    const res = await this.#scan('update', appId, missing, false);
    if (res.client_id !== appId) throw new SetupStop(`扫码时选了另一个应用 ${res.client_id}，没有改动 ${appId}。重新运行，在确认页选 ${appId}。`);
    if (res.client_secret !== undefined && res.client_secret.length > 0 && res.client_secret !== appSecret) {
      const bak = backup(this.secretsPath, this.#now());
      saveSecret(this.#d.home, secretVar, res.client_secret);
      this.changed.push(this.secretsPath, ...(bak === undefined ? [] : [bak]));
      this.#log('权限', 'App Secret 有变化，已更新 secrets.env');
    }
    const after = await this.#missingScopes(this.#d.admin(appId, res.client_secret || appSecret), appId);
    if (after === undefined || after.source === 'log') this.#check('权限', 'ok', `已确认开通：${missing.join(', ')}`, undefined);
    else if (after.missing.length === 0) this.#check('权限', 'ok', `已开通：${missing.join(', ')}`);
    else this.#check('权限', 'warn', `还缺：${after.missing.join(', ')}（可能要等版本发布或管理员审批）`, `看 ${consoleUrl.auth(appId, after.missing)}`);
    await this.#applyTopicsAndRestart(this.#readConfig() ?? {}, true);
  }

  /**
   * --add-scopes 之后：给了 --topics 就写进配置；配置改了或刚开通了权限（daemon 拿到的旧令牌没有新权限）就重启 daemon，等飞书重新连上。
   * chat 需要私有话题群放不属于任务的消息：没有 groupChatId 时提示运行一次 ao setup feishu。
   */
  async #applyTopicsAndRestart(raw: RawConfig, granted: boolean): Promise<void> {
    let changed = false;
    const want = this.#o.topics;
    if (want !== undefined) {
      const feishu = this.#feishuOf(raw);
      if (feishu['topics'] !== want) {
        if (want === 'group' && (typeof feishu['groupChatId'] !== 'string' || feishu['groupChatId'] === '')) {
          this.#check('配置', 'warn', 'topics=group 需要私有话题群，还没有建', '运行 ao setup feishu（不加 --add-scopes）会自动建群');
        } else {
          const before = existsSync(this.configPath) ? readFileSync(this.configPath, 'utf8') : undefined;
          changed = this.#writeConfig(this.#withFeishu(raw, { ...feishu, topics: want }), before);
          this.#check('配置', 'ok', `topics 改成 ${want}${want === 'chat' ? '：之后新建的任务各自自动建一个群，关闭任务时解散' : ''}`);
        }
      } else this.#check('配置', 'ok', `topics 已经是 ${want}`);
    }
    if (!changed && !granted) return;
    if (!(await this.#d.daemon.running())) {
      this.#check('daemon', 'skip', 'daemon 没在运行；下次启动时生效');
      return;
    }
    await this.#restartAndConnect();
  }
}
