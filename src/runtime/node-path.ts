// 解析真正的 node 可执行文件。pi 可能由 bun 等其他运行时启动，而 daemon 需要 node（依赖 node:sqlite）。

import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export function findNode(): string {
  const override = process.env['PI_AO_NODE'];
  if (override !== undefined && override.length > 0) return override;
  const versions = process.versions as Record<string, string | undefined>;
  if (versions['bun'] === undefined && versions['deno'] === undefined) return process.execPath;
  // 只找 node.exe：spawn 不经 shell 无法启动 .cmd/.bat（Node 自 CVE-2024-27980 起直接报 EINVAL）
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'node';
}
