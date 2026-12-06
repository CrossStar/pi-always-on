// Windows 本机模式的纯逻辑（在 Linux 上也能跑）：工作区 agent 的 shell 选择与 PowerShell 参数、作业的 cmd 命令行、
// uv 的 Python 固定。真实 Windows 上的端到端检查见 scripts/windows-smoke.mjs。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { findShell, fitsEncoded, gitBashCandidates, POWERSHELL_PRELUDE, shellArgs } from '../src/kernel/exec/shell.ts';
import { windowsUtf8Script } from '../src/runtime/ao-exec.ts';
import { uvPythonEnv, WINDOWS_DEFAULT_PYTHON } from '../src/kernel/plugins/runtime.ts';
import { shellHint } from '../src/agent-host/format.ts';

test('findShell on Windows: no Git Bash → Windows PowerShell; AO_SHELL overrides; the WSL launcher is never used as bash', () => {
  // 环境里的目录都不存在；真实 Windows 上 C:\\Program Files\\Git 装了 Git 时会找到它，那时跳过“没有 Git Bash”的断言
  const env = { SystemRoot: 'C:\\Windows', PATH: 'Z:\\nope\\System32;Z:\\nope\\Git\\cmd', LOCALAPPDATA: 'Z:\\nope\\Local' };
  const gitInstalled = existsSync('C:\\Program Files\\Git\\bin\\bash.exe');
  if (!gitInstalled) {
    const ps = findShell(env, 'win32');
    assert.equal(ps.kind, 'powershell');
    assert.equal(ps.label, 'Windows PowerShell 5.1');
    // System32\bash.exe 是 WSL 启动器：即使写在 AO_BASH / AO_SHELL 里也不用
    assert.equal(findShell({ ...env, AO_BASH: 'C:\\Windows\\System32\\bash.exe' }, 'win32').kind, 'powershell');
    assert.equal(findShell({ ...env, AO_SHELL: 'C:\\Windows\\System32\\bash.exe' }, 'win32').kind, 'powershell');
  }
  assert.equal(findShell({ ...env, AO_SHELL: 'powershell' }, 'win32').kind, 'powershell');
  // Git for Windows 的常见位置都在候选里
  const c = gitBashCandidates({ ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\pc\\AppData\\Local', PATH: '' });
  assert.ok(c.includes('C:\\Program Files\\Git\\bin\\bash.exe'));
  assert.ok(c.includes('C:\\Users\\pc\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'));
  // POSIX：bash
  if (process.platform !== 'win32') assert.equal(findShell({}, 'linux').kind, 'bash');
});

test('PowerShell arguments: the whole script goes through -EncodedCommand (UTF-16LE) with the UTF-8 prelude; long scripts are dot-sourced', () => {
  const ps = { kind: 'powershell' as const, file: 'powershell.exe', label: 'Windows PowerShell 5.1' };
  const cmd = 'Write-Output "你好 \'引号\'"; Get-ChildItem | Select-Object -First 3';
  const args = shellArgs(ps, cmd);
  assert.deepEqual(args.slice(0, 7), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand']);
  const decoded = Buffer.from(args[7]!, 'base64').toString('utf16le');
  assert.ok(decoded.startsWith(POWERSHELL_PRELUDE));
  assert.ok(decoded.endsWith(cmd));
  assert.match(decoded, /UTF8Encoding \$false/);
  const file = shellArgs(ps, 'x', "C:\\Temp\\ao-agent-it's.ps1");
  assert.match(Buffer.from(file[7]!, 'base64').toString('utf16le'), /\. 'C:\\Temp\\ao-agent-it''s\.ps1'$/);
  assert.equal(fitsEncoded('Get-Date'), true);
  assert.equal(fitsEncoded('x'.repeat(20_000)), false);
  assert.deepEqual(shellArgs({ kind: 'bash', file: '/bin/bash', label: 'bash' }, 'ls'), ['-c', 'ls']);
});

test('shell hint for the agent: PowerShell and Git Bash are spelled out; plain bash needs no hint', () => {
  assert.match(shellHint({ kind: 'powershell', label: 'Windows PowerShell 5.1' }) ?? '', /PowerShell 语法/);
  assert.match(shellHint({ kind: 'bash', label: 'Git Bash' }) ?? '', /Git Bash/);
  assert.equal(shellHint({ kind: 'bash', label: 'bash' }), undefined);
  assert.equal(shellHint(undefined), undefined);
});

test('Windows job command line: chcp 65001 then a nested cmd (cmd fixes the output code page per line); odd quotes are not nested', () => {
  assert.equal(windowsUtf8Script('C:\\Windows\\system32\\cmd.exe', 'echo 中文 & exit /b 3'), '"chcp 65001 >nul & C:\\Windows\\system32\\cmd.exe /d /s /c "echo 中文 & exit /b 3""');
  assert.equal(windowsUtf8Script('C:\\My Tools\\cmd.exe', 'echo "a"'), '"chcp 65001 >nul & "C:\\My Tools\\cmd.exe" /d /s /c "echo "a"""');
  assert.equal(windowsUtf8Script('cmd.exe', 'echo "unbalanced'), '"echo "unbalanced"');
});

test('uv on Windows: Python is pinned and uv-managed unless the environment says otherwise; nothing on POSIX', () => {
  assert.deepEqual(uvPythonEnv({}, 'win32'), { UV_PYTHON: WINDOWS_DEFAULT_PYTHON, UV_PYTHON_PREFERENCE: 'managed' });
  assert.deepEqual(uvPythonEnv({ UV_PYTHON: '3.13', UV_PYTHON_PREFERENCE: 'system' }, 'win32'), {});
  assert.deepEqual(uvPythonEnv({}, 'linux'), {});
});
