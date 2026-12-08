// 能分享出去的文件（pi 的 ao_share、群成员开发对话的 share_file 共用）：在某个根目录内（解析符号链接后再核对）、
// 不超过 20 MB、不是密钥类文件。错误信息是英文（pi 扩展原样交给模型）。

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

/** 分享文件的大小上限。 */
export const SHAREABLE_MAX = 20 * 1024 * 1024;

/** 看起来像密钥或私有配置的路径（任何一级目录或文件名命中都拒绝）。 */
export const SECRET_PATH_RE = /(^|[\\/])(\.env[^\\/]*|\.ssh|\.git|\.aws|\.gnupg|\.npmrc|\.netrc|\.pypirc|secrets?\.[^\\/]*|credentials?[^\\/]*|id_(rsa|ed25519|ecdsa|dsa)[^\\/]*|[^\\/]*\.(pem|key|p12|pfx))([\\/]|$)/i;

/** root 里能分享的文件：返回解析符号链接后的真实路径；越界、密钥类、不是普通文件、超过 20 MB 时抛错。 */
export function shareablePath(cwd: string, path: string): string {
  const root = realpathSync(cwd);
  let file: string;
  try {
    file = realpathSync(isAbsolute(path) ? path : resolve(cwd, path));
  } catch {
    throw new Error(`no such file: ${path}`);
  }
  const rel = relative(root, file);
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`only files inside the working directory (${root}) can be shared`);
  if (SECRET_PATH_RE.test(rel)) throw new Error(`refusing to share ${rel}: it looks like a secret or private config`);
  const st = statSync(file);
  if (!st.isFile()) throw new Error(`${rel} is not a regular file`);
  if (st.size > SHAREABLE_MAX) throw new Error(`${rel} is ${st.size} bytes; at most 20 MB can be shared`);
  return file;
}
