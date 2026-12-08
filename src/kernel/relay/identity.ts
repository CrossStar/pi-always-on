// hub 的中继身份（ao-desk design/relay.md §3.1）：ECDSA + ECDH P-256 密钥对，存 <home>/relay/identity.json（600），
// 首次使用时生成。私钥只在本机；hubId = SHA-256(签名公钥 SPKI) 的前 16 字节。

import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '../common/atomic-file.ts';
import { createIdentity, loadIdentity, type Identity, type StoredIdentity } from '../../sdk/relay-protocol.ts';

export const RELAY_DIR = 'relay';
export const IDENTITY_FILE = 'identity.json';

export function identityPath(home: string): string {
  return join(home, RELAY_DIR, IDENTITY_FILE);
}

function isStored(v: unknown): v is StoredIdentity {
  const s = v as Partial<StoredIdentity> | null;
  return typeof s === 'object' && s !== null && typeof s.signPub === 'string' && typeof s.dhPub === 'string' && typeof s.signPriv === 'string' && typeof s.dhPriv === 'string';
}

/** 读取 hub 身份；没有时生成并写入（目录 700、文件 600）。 */
export async function loadOrCreateHubIdentity(home: string): Promise<{ identity: Identity; created: boolean; file: string }> {
  const file = identityPath(home);
  if (existsSync(file)) {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!isStored(raw)) throw new Error(`${file} is not a relay identity (expected signPub, dhPub, signPriv, dhPriv)`);
    if (process.platform !== 'win32') {
      try {
        chmodSync(file, 0o600);
      } catch {
        // 尽力而为
      }
    }
    return { identity: await loadIdentity(raw), created: false, file };
  }
  const dir = join(home, RELAY_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { identity, stored } = await createIdentity();
  writeFileAtomic(file, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600 });
  return { identity, created: true, file };
}
