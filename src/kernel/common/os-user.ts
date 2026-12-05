// 当前登录用户名：POSIX 用 USER / LOGNAME，Windows 用 USERNAME；都没有时退回 os.userInfo()。

import { userInfo } from 'node:os';

export function currentUser(env: NodeJS.ProcessEnv = process.env, fallback = 'user'): string {
  for (const key of ['USER', 'LOGNAME', 'USERNAME']) {
    const value = env[key];
    if (value !== undefined && value.trim() !== '') return value;
  }
  try {
    const name = userInfo().username;
    if (name.length > 0) return name;
  } catch {
    // 某些容器里没有 passwd 条目
  }
  return fallback;
}
