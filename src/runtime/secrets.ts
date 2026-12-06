// 凭据文件：<home>/secrets.env（KEY=VALUE 每行一条，# 开头为注释）。
// daemon 常由 pi 扩展在后台拉起，继承不到某个终端里 export 的变量；凭据放在这里最稳。
// 已存在的环境变量优先；文件权限比 600 宽时拒绝读取（不放宽凭据的可见范围）。
// Windows：没有 POSIX 权限位，不检查也不设置；保护靠 home 所在目录的 ACL——桌面应用把 home 放在
// %LOCALAPPDATA%\ao-desk\engine，继承用户配置文件目录的权限（只有本人、SYSTEM 与管理员可读）。home 放在共享目录时要自己收紧 ACL。

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../kernel/common/atomic-file.ts';

export interface SecretsResult {
  path: string;
  loaded: string[];
  skipped?: string;
}

export function loadSecrets(home: string, env: NodeJS.ProcessEnv = process.env): SecretsResult {
  const path = join(home, 'secrets.env');
  if (!existsSync(path)) return { path, loaded: [] };
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    return { path, loaded: [], skipped: `permissions of ${path} are too open; run chmod 600 ${path}` };
  }
  const loaded: string[] = [];
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m === null) continue;
    const key = m[1]!;
    let value = m[2] ?? '';
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    if (env[key] !== undefined) continue;
    env[key] = value;
    loaded.push(key);
  }
  return { path, loaded };
}

/**
 * 写入（或替换）一条凭据：原子写、权限 600，保留其他行与注释。值不能含换行。
 * 用于 docs.models.set（模型 key 只存在本机，framework.md §2）。
 */
export function saveSecret(home: string, key: string, value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid secret name ${key}`);
  if (/[\r\n]/.test(value)) throw new Error('secret values cannot contain line breaks');
  const path = join(home, 'secrets.env');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/) : [];
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const entry = `${key}=${value}`;
  const at = lines.findIndex((l) => re.test(l));
  if (at >= 0) lines[at] = entry;
  else lines.push(entry);
  writeFileAtomic(path, `${lines.join('\n')}\n`, { mode: 0o600 });
}
