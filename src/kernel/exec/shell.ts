// 工作区 agent 的命令解释器（exec 侧，D46）：POSIX 用 bash（没有时 sh）；Windows 上有 Git Bash 用它，否则用 Windows PowerShell。
// 选择结果经 exec.agent.home 报给 hub：hub 据此用对应的词法给命令分级（shell-policy.ts），agent 的提示里写明是哪种 shell。
// 覆盖：AO_SHELL=bash | powershell | <可执行文件的绝对路径>（旧名 AO_BASH 只接受 bash 路径）。
// 注意：C:\Windows\System32\bash.exe 是 WSL 的启动器（命令会跑进 Linux 子系统），不当作 Git Bash。

import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

export type ShellKind = 'bash' | 'sh' | 'powershell';

export interface ShellProgram {
  kind: ShellKind;
  file: string;
  /** 给 agent 与界面看的名字，例如 “Git Bash”“Windows PowerShell 5.1”。 */
  label: string;
}

type Env = NodeJS.ProcessEnv;

/** Windows 的环境变量名不分大小写；测试里传入的普通对象也按不分大小写查。 */
function envGet(env: Env, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

/** WSL 启动器与应用商店的占位程序：名字像 bash，但不是 Git Bash。 */
function isWslLauncher(file: string): boolean {
  const f = file.toLowerCase().replace(/\//g, '\\');
  return /\\(system32|syswow64|sysnative)\\bash\.exe$/.test(f) || f.includes('\\windowsapps\\');
}

/** Git for Windows 的 bash.exe 候选：PATH 里 git.exe 所在的安装目录，以及常见安装位置。 */
export function gitBashCandidates(env: Env): string[] {
  const out: string[] = [];
  const path = envGet(env, 'PATH') ?? '';
  for (const dir of path.split(';').map((d) => d.trim().replace(/^"|"$/g, '')).filter((d) => d.length > 0)) {
    const lower = dir.toLowerCase().replace(/[\\/]+$/, '');
    // <Git>\cmd\git.exe、<Git>\bin\git.exe、<Git>\mingw64\bin\git.exe → <Git>\bin\bash.exe
    if (lower.endsWith('\\cmd') || lower.endsWith('\\bin')) {
      const root = lower.endsWith('\\mingw64\\bin') ? win32.join(dir, '..', '..') : win32.join(dir, '..');
      if (existsSync(win32.join(dir, 'git.exe'))) out.push(win32.join(root, 'bin', 'bash.exe'));
    }
  }
  for (const base of [envGet(env, 'ProgramFiles'), envGet(env, 'ProgramW6432'), envGet(env, 'ProgramFiles(x86)')]) if (base !== undefined) out.push(win32.join(base, 'Git', 'bin', 'bash.exe'));
  const local = envGet(env, 'LOCALAPPDATA');
  if (local !== undefined) out.push(win32.join(local, 'Programs', 'Git', 'bin', 'bash.exe'));
  out.push('C:\\Program Files\\Git\\bin\\bash.exe');
  return [...new Set(out)];
}

function windowsPowerShell(env: Env): string {
  const root = envGet(env, 'SystemRoot') ?? envGet(env, 'WINDIR') ?? 'C:\\Windows';
  const file = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(file) ? file : 'powershell.exe';
}

function kindOfFile(file: string): ShellKind {
  const b = win32.basename(file.replace(/\//g, '\\')).toLowerCase();
  if (b === 'powershell.exe' || b === 'pwsh.exe' || b === 'powershell' || b === 'pwsh') return 'powershell';
  if (b === 'sh' || b === 'sh.exe' || b === 'dash') return 'sh';
  return 'bash';
}

function label(kind: ShellKind, file: string, platform: NodeJS.Platform): string {
  if (kind === 'powershell') return /pwsh(\.exe)?$/i.test(file) ? 'PowerShell 7 (pwsh)' : 'Windows PowerShell 5.1';
  if (platform === 'win32') return 'Git Bash';
  return kind === 'sh' ? 'sh' : 'bash';
}

/** 这台机器上工作区 agent 用的 shell。 */
export function findShell(env: Env = process.env, platform: NodeJS.Platform = process.platform): ShellProgram {
  const make = (kind: ShellKind, file: string): ShellProgram => ({ kind, file, label: label(kind, file, platform) });
  const override = (envGet(env, 'AO_SHELL') ?? '').trim();
  if (platform !== 'win32') {
    if (override !== '' && override.startsWith('/') && existsSync(override)) return make(kindOfFile(override), override);
    return existsSync('/bin/bash') ? make('bash', '/bin/bash') : make('sh', '/bin/sh');
  }
  if (override.toLowerCase() === 'powershell') return make('powershell', windowsPowerShell(env));
  if (override !== '' && override.toLowerCase() !== 'bash' && win32.isAbsolute(override) && existsSync(override) && !isWslLauncher(override)) return make(kindOfFile(override), override);
  const legacy = envGet(env, 'AO_BASH');
  const bashes = [...(legacy !== undefined && legacy !== '' ? [legacy] : []), ...gitBashCandidates(env)];
  for (const c of bashes) if (!isWslLauncher(c) && existsSync(c)) return make('bash', c);
  return make('powershell', windowsPowerShell(env));
}

/**
 * PowerShell 的开头：输出用 UTF-8（无 BOM；没有控制台时设置会失败，忽略），不显示进度条（重定向时进度会变成 CLIXML 噪音）。
 * 退出码按 PowerShell 的规则：exit N 为 N；否则最后一条命令失败为 1，成功为 0。
 */
export const POWERSHELL_PRELUDE =
  "$ProgressPreference = 'SilentlyContinue'; " +
  'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}; ' +
  '$OutputEncoding = New-Object System.Text.UTF8Encoding $false; ' +
  "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'; ";

/** -EncodedCommand 的上限：Windows 命令行最长 32767 个字符，留出程序路径与其他参数的余量。 */
const ENCODED_MAX = 30_000;

/**
 * 运行一条命令的参数。PowerShell 用 -EncodedCommand（UTF-16LE base64）传整段脚本，避开 Windows 命令行的引号规则；
 * 太长时由调用方先写成 .ps1（UTF-8 带 BOM），这里只 dot-source 它（scriptFile）。
 */
export function shellArgs(shell: ShellProgram, command: string, scriptFile?: string): string[] {
  if (shell.kind !== 'powershell') return ['-c', command];
  const body = scriptFile === undefined ? `${POWERSHELL_PRELUDE}\n${command}` : `${POWERSHELL_PRELUDE}\n. '${scriptFile.replace(/'/g, "''")}'`;
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')];
}

/** 这条 PowerShell 命令编码后是否放得进命令行（放不下时先写成 .ps1）。 */
export function fitsEncoded(command: string): boolean {
  return Math.ceil(((POWERSHELL_PRELUDE.length + 1 + command.length) * 2 * 4) / 3) <= ENCODED_MAX;
}
