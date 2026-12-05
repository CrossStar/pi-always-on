// 运行时文件定位：开发时（tsx）与打包后（dist/runtime）都能找到 ao-exec 与日志库。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let cachedRoot: string | undefined;

/** 包根目录：从当前文件向上找 name 为 pi-always-on 的 package.json。 */
export function packageRoot(): string {
  if (cachedRoot !== undefined) return cachedRoot;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        if ((JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name === 'pi-always-on') {
          cachedRoot = dir;
          return dir;
        }
      } catch {
        // 继续向上
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('cannot locate the pi-always-on package root');
}

export interface RuntimePaths {
  aoExec: string;
  cli: string;
  logLibDir: string;
}

/** 打包产物路径。exec 角色运行在 bundle 内时，这些文件就在同一目录下。 */
export function runtimePaths(): RuntimePaths {
  const here = dirname(fileURLToPath(import.meta.url));
  // 打包后 cli.mjs 与 ao-exec.mjs 同在 dist/runtime/，lib 在 dist/lib/
  if (existsSync(join(here, 'ao-exec.mjs'))) {
    return { aoExec: join(here, 'ao-exec.mjs'), cli: join(here, 'cli.mjs'), logLibDir: join(here, '..', 'lib') };
  }
  const root = packageRoot();
  return {
    aoExec: join(root, 'dist', 'runtime', 'ao-exec.mjs'),
    cli: join(root, 'dist', 'runtime', 'cli.mjs'),
    logLibDir: join(root, 'lib'),
  };
}
