// `pi-always-on agent install --hub <ssh>`（design.md §16.4 模式 B）：写入 agent 角色配置，并注册开机自启的用户服务
// （Linux systemd --user + linger、macOS launchd LaunchAgent、Windows 计划任务）。单元文本由纯函数生成，便于测试；
// 只有 apply 为 true 时才真正执行 systemctl / launchctl / schtasks。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, win32 } from 'node:path';

export const SERVICE_NAME = 'pi-always-on-agent';
export const LAUNCHD_LABEL = 'dev.pi.always-on.agent';

export interface ServiceSpec {
  /** node 可执行文件的绝对路径。 */
  node: string;
  /** cli.mjs 的绝对路径。 */
  cli: string;
  /** service root。 */
  home: string;
  /** 额外环境变量（例如代理）。 */
  env?: Record<string, string>;
}

function systemdQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function xml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function systemdUnit(spec: ServiceSpec): string {
  const exec = [spec.node, '--disable-warning=ExperimentalWarning', spec.cli, 'daemon', '--home', spec.home].map(systemdQuote).join(' ');
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`);
  return [
    '[Unit]',
    'Description=pi-always-on background agent host',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${exec}`,
    ...env,
    'Restart=on-failure',
    'RestartSec=10',
    // daemon 自己的作业（如 ao-exec）在独立进程组里；停服务时只停 daemon
    'KillMode=process',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function launchdPlist(spec: ServiceSpec): string {
  const args = [spec.node, '--disable-warning=ExperimentalWarning', spec.cli, 'daemon', '--home', spec.home].map((a) => `    <string>${xml(a)}</string>`);
  const env = Object.entries(spec.env ?? {});
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args,
    '  </array>',
    ...(env.length === 0 ? [] : ['  <key>EnvironmentVariables</key>', '  <dict>', ...env.map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`), '  </dict>']),
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
    `  <key>StandardOutPath</key><string>${xml(join(spec.home, 'logs', 'daemon.log'))}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(join(spec.home, 'logs', 'daemon.log'))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

function winQuote(s: string): string {
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

/**
 * schtasks 参数：登录时启动（不需要管理员权限）。
 * 给出 script 时 /TR 指向该 .cmd 启动脚本（见 windowsStartScript）：/TR 有 261 字符上限，而且直接跑 node 会留下
 * 一个可见的控制台窗口、stdout 日志也会丢失。
 */
export function schtasksArgs(spec: ServiceSpec, script?: string): string[] {
  const command =
    script !== undefined ? winQuote(script) : [spec.node, '--disable-warning=ExperimentalWarning', spec.cli, 'daemon', '--home', spec.home].map(winQuote).join(' ');
  return ['/Create', '/F', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TN', SERVICE_NAME, '/TR', command];
}

function cmdArg(s: string): string {
  if (/["\r\n]/.test(s)) throw new Error(`cannot place ${JSON.stringify(s)} in a .cmd script`);
  return `"${s.replace(/%/g, '%%')}"`;
}

/**
 * Windows 登录启动脚本：用 `cli start` 拉起分离且隐藏窗口的 daemon（日志写 <home>/logs/daemon.log），
 * 脚本自身随即退出，只在登录时短暂闪现一个控制台窗口。
 */
export function windowsStartScript(spec: ServiceSpec): string {
  const env = Object.entries(spec.env ?? {}).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`invalid environment variable name ${JSON.stringify(k)}`);
    return `set ${cmdArg(`${k}=${v}`)}`;
  });
  const log = win32.join(spec.home, 'logs', 'agent-start.log');
  const run = [spec.node, '--disable-warning=ExperimentalWarning', spec.cli, 'start', '--home', spec.home].map(cmdArg).join(' ');
  return ['@echo off', 'rem pi-always-on agent: started at logon by Task Scheduler', 'setlocal', ...env, `${run} >> ${cmdArg(log)} 2>&1`, ''].join('\r\n');
}

/** 合并写入 agent 角色配置：roles=['agent']，client.hub.ssh=<hub>；保留其他字段。 */
export function agentRoleConfig(existing: Record<string, unknown>, hub: string, extra: { name?: string; storageDir?: string } = {}): Record<string, unknown> {
  const client = (existing['client'] as Record<string, unknown> | undefined) ?? {};
  const oldHub = (client['hub'] as Record<string, unknown> | undefined) ?? {};
  const agent = { ...((existing['agent'] as Record<string, unknown> | undefined) ?? {}), ...(extra.name === undefined ? {} : { name: extra.name }), ...(extra.storageDir === undefined ? {} : { storageDir: extra.storageDir }) };
  const out: Record<string, unknown> = { ...existing, roles: ['agent'], client: { ...client, hub: { ...oldHub, ssh: hub } } };
  if (Object.keys(agent).length > 0) out['agent'] = agent;
  return out;
}

export interface InstallOptions {
  home: string;
  hub: string;
  node: string;
  cli: string;
  platform?: NodeJS.Platform;
  name?: string;
  storageDir?: string;
  env?: Record<string, string>;
  /** 真正注册并启动服务；false 时只写文件（测试与 --no-enable）。 */
  apply: boolean;
  /** 用户目录（unit 文件位置），默认 os.homedir()。 */
  userHome?: string;
  run?: (cmd: string, args: string[]) => { status: number | null; stderr: string };
  log?: (line: string) => void;
}

export interface InstallResult {
  configPath: string;
  servicePath?: string;
  commands: string[][];
  applied: boolean;
  errors: string[];
}

const defaultRun = (cmd: string, args: string[]): { status: number | null; stderr: string } => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true });
  return { status: r.status, stderr: `${r.stderr ?? ''}${r.error === undefined ? '' : r.error.message}` };
};

export function installAgent(o: InstallOptions): InstallResult {
  const log = o.log ?? (() => {});
  const platform = o.platform ?? process.platform;
  const userHome = o.userHome ?? homedir();
  mkdirSync(join(o.home, 'logs'), { recursive: true, mode: 0o700 });
  const configPath = join(o.home, 'config.json');
  const existing = existsSync(configPath) ? (JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>) : {};
  const extra: { name?: string; storageDir?: string } = {};
  if (o.name !== undefined) extra.name = o.name;
  if (o.storageDir !== undefined) extra.storageDir = o.storageDir;
  writeFileSync(configPath, `${JSON.stringify(agentRoleConfig(existing, o.hub, extra), null, 2)}\n`, { mode: 0o600 });
  log(`config ${configPath}: roles=agent hub=${o.hub}`);
  const spec: ServiceSpec = { node: o.node, cli: o.cli, home: o.home, ...(o.env === undefined ? {} : { env: o.env }) };
  const result: InstallResult = { configPath, commands: [], applied: false, errors: [] };
  if (platform === 'linux') {
    const path = join(userHome, '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, systemdUnit(spec));
    result.servicePath = path;
    result.commands = [
      ['systemctl', '--user', 'daemon-reload'],
      ['systemctl', '--user', 'enable', '--now', `${SERVICE_NAME}.service`],
      ['loginctl', 'enable-linger', userInfo().username],
    ];
  } else if (platform === 'darwin') {
    const path = join(userHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, launchdPlist(spec));
    result.servicePath = path;
    result.commands = [
      ['launchctl', 'unload', path],
      ['launchctl', 'load', '-w', path],
    ];
  } else if (platform === 'win32') {
    const script = join(o.home, 'agent-start.cmd');
    writeFileSync(script, windowsStartScript(spec));
    result.servicePath = script;
    result.commands = [['schtasks', ...schtasksArgs(spec, script)], ['schtasks', '/Run', '/TN', SERVICE_NAME]];
  } else {
    result.errors.push(`unsupported platform ${platform}; start "pi-always-on daemon --home ${o.home}" yourself`);
  }
  if (result.servicePath !== undefined) log(`service ${result.servicePath}`);
  if (!o.apply) return result;
  const run = o.run ?? defaultRun;
  for (const [cmd, ...args] of result.commands) {
    if (cmd === undefined) continue;
    const r = run(cmd, args);
    const ok = r.status === 0 || (cmd === 'launchctl' && args[0] === 'unload');
    log(`${[cmd, ...args].join(' ')} → ${ok ? 'ok' : `exit ${String(r.status)} ${r.stderr.trim().slice(0, 200)}`}`);
    if (!ok) result.errors.push(`${[cmd, ...args].join(' ')}: exit ${String(r.status)} ${r.stderr.trim().slice(0, 200)}`);
  }
  result.applied = result.errors.length === 0;
  return result;
}
