// 凭据文件：<home>/secrets.env（KEY=VALUE 每行一条，# 开头为注释）。
// daemon 常由 pi 扩展在后台拉起，继承不到某个终端里 export 的变量；凭据放在这里最稳。
// 已存在的环境变量优先；文件权限比 600 宽时拒绝读取（不放宽凭据的可见范围）。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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
