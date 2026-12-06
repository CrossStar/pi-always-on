// 测试用：定位平台相关的外部解释器，找不到时由调用方以明确原因跳过测试。

import { spawnSync } from 'node:child_process';
import { existsSync, statSync, symlinkSync } from 'node:fs';

/** 找一个 bash >= 4.2（lib/bash/ao_log.sh 的要求）。macOS 的 /bin/bash 是 3.2，需要 Homebrew 的 bash。 */
export function findModernBash(): string | undefined {
  if (process.platform === 'win32') return undefined; // Git Bash / WSL bash 不在支持范围内
  const candidates = ['bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash', '/bin/bash', '/usr/bin/bash'];
  for (const c of candidates) {
    if (c.startsWith('/') && !existsSync(c)) continue;
    const r = spawnSync(c, ['-c', 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"'], { encoding: 'utf8', timeout: 10_000 });
    if (r.status !== 0) continue;
    const [major, minor] = r.stdout.trim().split(' ').map(Number);
    if (major === undefined || minor === undefined || Number.isNaN(major) || Number.isNaN(minor)) continue;
    if (major > 4 || (major === 4 && minor >= 2)) {
      if (c.startsWith('/')) return c;
      const which = spawnSync(c, ['-c', 'echo "$BASH"'], { encoding: 'utf8', timeout: 10_000 });
      return which.status === 0 && which.stdout.trim().startsWith('/') ? which.stdout.trim() : c;
    }
  }
  return undefined;
}

/** 找 Python 3 解释器：python3 → python → py -3（Windows 启动器）。返回 argv 前缀。 */
export function findPython(): string[] | undefined {
  const candidates: string[][] = [['python3'], ['python'], ['py', '-3']];
  for (const argv of candidates) {
    const [file, ...pre] = argv;
    if (file === undefined) continue;
    const r = spawnSync(file, [...pre, '-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    if (r.status === 0 && r.stdout.trim() === '3') return argv;
  }
  return undefined;
}

/**
 * 临时把用户目录（os.homedir()）指向 dir：POSIX 看 HOME，Windows 看 USERPROFILE，两个都设；返回恢复函数
 * （原来没有的变量删掉，不留下字符串 "undefined"）。
 */
export function fakeHome(dir: string): () => void {
  const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] };
  process.env['HOME'] = dir;
  process.env['USERPROFILE'] = dir;
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/**
 * 测试里建符号链接：目录在 Windows 上用 junction（不需要管理员或开发者模式）；文件的符号链接在 Windows 上没有权限时
 * 返回 false（调用方跳过依赖它的断言）。
 */
export function linkForTest(target: string, path: string): boolean {
  const dir = statSync(target).isDirectory();
  if (process.platform !== 'win32') {
    symlinkSync(target, path, dir ? 'dir' : 'file');
    return true;
  }
  if (dir) {
    symlinkSync(target, path, 'junction');
    return true;
  }
  try {
    symlinkSync(target, path, 'file');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}
