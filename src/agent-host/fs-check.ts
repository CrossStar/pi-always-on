// 宿主存储目录的文件系统检查（design.md §12.4、D21）：pi-durable 的 SQLite 必须放在本地盘。
// 只依赖 node:fs；按 statfs 的 f_type 魔数识别常见网络 / 并行 / 用户态文件系统。

import { statfs } from 'node:fs/promises';
import { detectFs } from '../kernel/store/db.ts';

/** 已知的非本地文件系统魔数（Linux statfs f_type）。 */
export const NETWORK_FS_MAGIC: Readonly<Record<string, number>> = {
  beegfs: 0x19830326,
  nfs: 0x6969,
  lustre: 0x0bd00bd0,
  cifs: 0xff534d42,
  smb2: 0xfe534d42,
  fuse: 0x65735546,
  /** 非 Linux 平台上由 detectFs（macOS 解析 mount、Windows 识别 UNC）判定为网络盘时使用的内部标记，不是真实魔数。 */
  remote: 0x524d5446,
};

/** 读取目录所在文件系统的类型号；测试可替换。 */
export type FsTypeProbe = (dir: string) => Promise<number | bigint>;

/** Linux 用 statfs f_type；其他平台 f_type 不是这些魔数，改用 detectFs 的判定。 */
export const defaultFsTypeProbe: FsTypeProbe = async (dir) => {
  if (process.platform !== 'linux') return detectFs(dir).kind === 'network' ? NETWORK_FS_MAGIC['remote']! : 0;
  return (await statfs(dir)).type;
};

/** 返回网络文件系统的名字；本地盘或无法识别时返回 undefined。 */
export function networkFsName(type: number | bigint): string | undefined {
  const n = Number(type) >>> 0;
  for (const [name, magic] of Object.entries(NETWORK_FS_MAGIC)) {
    if (magic >>> 0 === n) return name;
  }
  return undefined;
}

/** 目录在网络文件系统上时抛错。 */
export async function assertLocalDisk(dir: string, probe: FsTypeProbe = defaultFsTypeProbe): Promise<void> {
  const type = await probe(dir);
  const name = networkFsName(type);
  if (name !== undefined) {
    throw new Error(
      `agent-host: storageDir ${dir} is on a network filesystem (${name}, f_type=0x${(Number(type) >>> 0).toString(16)}); ` +
        'pi-durable storage must be on a local disk (design.md §12.4)',
    );
  }
}
