// pi-durable 数据库的一致性快照与恢复（design.md §12.4、§16.4 第 4 步）。
// 用 SQLite 的 VACUUM INTO 导出，不直接复制正在写入的文件；恢复前把原库连同 -wal/-shm 移到备份目录。

import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256File } from '../kernel/hub/agent-duty.ts';

export { sha256File };

/** 把 path 处的 SQLite 数据库一致地导出到 dest（覆盖），返回大小与 sha256。 */
export function snapshotStorage(path: string, dest: string): { size: number; sha256: string } {
  if (!existsSync(path)) throw new Error(`no database at ${path}`);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  rmSync(dest, { force: true });
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare('VACUUM INTO ?').run(dest);
  } finally {
    db.close();
  }
  return { size: statSync(dest).size, sha256: sha256File(dest) };
}

/** 把数据库及其 -wal/-shm 移到 backupDir；不存在时什么也不做。返回是否移动了。 */
export function moveDatabaseAside(path: string, backupDir: string): boolean {
  let moved = false;
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const f = `${path}${suffix}`;
    if (!existsSync(f)) continue;
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    renameSync(f, join(backupDir, `${path.split(/[\\/]/).pop() ?? 'db'}${suffix}`));
    moved = true;
  }
  return moved;
}

/** 用已校验的快照文件替换数据库（原库移到 backupDir）。 */
export function installSnapshot(snapshot: string, path: string, backupDir: string): void {
  moveDatabaseAside(path, backupDir);
  renameSync(snapshot, path);
}
