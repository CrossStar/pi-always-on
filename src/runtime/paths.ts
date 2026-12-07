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
  /** docs 包的批处理工具（framework.md §2）。 */
  aoBatch: string;
  cli: string;
  logLibDir: string;
  /** 内置插件目录（D44）：bundle 里的 plugins/，开发时为仓库的 plugins/。 */
  pluginsDir: string;
}

/**
 * 打包产物路径。
 * 打包后的布局是 <bundle>/runtime/{cli,ao-exec,ao-batch}.mjs、<bundle>/runtime/chunks/*.mjs、<bundle>/lib/、<bundle>/BUNDLE_SHA256。
 * 本函数可能被代码分割进 chunks/，所以从当前文件向上找含 runtime/ao-exec.mjs 的目录。
 * 远端 bundle 不含 package.json，只有找不到 bundle 布局时（tsx 开发模式）才退回 packageRoot()。
 */
export function runtimePaths(from: string = fileURLToPath(import.meta.url)): RuntimePaths {
  const root = bundleRoot(dirname(from));
  if (root !== undefined) {
    return { aoExec: join(root, 'runtime', 'ao-exec.mjs'), aoBatch: join(root, 'runtime', 'ao-batch.mjs'), cli: join(root, 'runtime', 'cli.mjs'), logLibDir: join(root, 'lib'), pluginsDir: join(root, 'plugins') };
  }
  const pkg = packageRoot();
  return {
    aoExec: join(pkg, 'dist', 'runtime', 'ao-exec.mjs'),
    aoBatch: join(pkg, 'dist', 'runtime', 'ao-batch.mjs'),
    cli: join(pkg, 'dist', 'runtime', 'cli.mjs'),
    logLibDir: join(pkg, 'lib'),
    pluginsDir: join(pkg, 'plugins'),
  };
}

/** 当前运行代码所属 bundle 的指纹（dist/BUNDLE_SHA256）；开发模式（tsx）下为 undefined。 */
export function currentBundleSha(from: string = fileURLToPath(import.meta.url)): string | undefined {
  // 打包后的代码在 bundle 里；pi 加载的扩展是 src/ 下的源码，此时看同一个包里构建出的 dist/
  let root = bundleRoot(dirname(from));
  if (root === undefined) {
    try {
      root = join(packageRoot(), 'dist');
    } catch {
      return undefined;
    }
  }
  try {
    return readFileSync(join(root, 'BUNDLE_SHA256'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** 从 start 向上（最多 3 层）找 bundle 根目录：含 runtime/ao-exec.mjs 的目录。 */
export function bundleRoot(start: string): string | undefined {
  let dir = start;
  for (let i = 0; i < 3; i += 1) {
    if (existsSync(join(dir, 'runtime', 'ao-exec.mjs'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
