// 测试用：定位平台相关的外部解释器，找不到时由调用方以明确原因跳过测试。

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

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
