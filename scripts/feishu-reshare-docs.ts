// 对已经建好的飞书云文档重新应用分享设置（主人可管理、群可阅读、docShare 公开范围），不发任何消息。
// 用法：npx tsx scripts/feishu-reshare-docs.ts [--home ~/.pi/always-on] [--mode chat|tenant|anyone] [--dry-run] [--doc <文档ID>[@<chat_id>]]...
//   没有 --doc 时处理 hub 记下的全部文档（hub.db 的 channel_kv：doc:<ID>，渠道建文档时写入）。
//   --doc 不带 @chat 时用记录里的群；都没有时只给主人授权。
// 凭据：环境变量（config 里的 appIdEnv / appSecretEnv，默认 FEISHU_APP_ID / FEISHU_APP_SECRET），没有时读 <home>/secrets.env。
// 退出码：0 全部成功；1 有失败。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sdkApi } from '../src/kernel/channels/feishu/api.ts';
import { applyDocShare, type DocShareMode } from '../src/kernel/channels/feishu/doc-share.ts';

const ts = (): string => new Date().toTimeString().slice(0, 8);
const log = (phase: string, msg: string): void => console.log(`${ts()} [${phase}] ${msg}`);

function args(): { home: string; mode?: DocShareMode; dryRun: boolean; docs: { id: string; chat?: string }[] } {
  const a = process.argv.slice(2);
  let home = join(homedir(), '.pi', 'always-on');
  let mode: DocShareMode | undefined;
  let dryRun = false;
  const docs: { id: string; chat?: string }[] = [];
  for (let i = 0; i < a.length; i++) {
    const k = a[i]!;
    if (k === '--home') home = a[++i]!.replace(/^~(?=\/|$)/, homedir());
    else if (k === '--mode') {
      const m = a[++i];
      if (m !== 'chat' && m !== 'tenant' && m !== 'anyone') throw new Error('--mode must be chat, tenant or anyone');
      mode = m;
    } else if (k === '--dry-run') dryRun = true;
    else if (k === '--doc') {
      const [id, chat] = a[++i]!.split('@');
      docs.push({ id: id!, ...(chat === undefined || chat.length === 0 ? {} : { chat }) });
    } else throw new Error(`unknown argument ${k}`);
  }
  return { home, ...(mode === undefined ? {} : { mode }), dryRun, docs };
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m !== null) out[m[1]!] = m[2]!.trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}

async function main(): Promise<number> {
  const t0 = Date.now();
  const o = args();
  const config = JSON.parse(readFileSync(join(o.home, 'config.json'), 'utf8')) as { hub?: { channels?: { feishu?: Record<string, unknown> } } };
  const f = config.hub?.channels?.feishu;
  if (f === undefined || typeof f['userOpenId'] !== 'string') throw new Error(`${o.home}/config.json has no hub.channels.feishu.userOpenId`);
  const mode = o.mode ?? ((f['docShare'] as DocShareMode | undefined) ?? 'chat');
  // 记下的文档：doc:<ID> → {title, chat, at}
  const known = new Map<string, { title?: string; chat?: string }>();
  const dbPath = join(o.home, 'hub.db');
  if (existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    for (const r of db.prepare("SELECT key, value FROM channel_kv WHERE key LIKE 'doc:%' AND key <> 'doc:index'").all() as { key: string; value: string }[]) {
      try {
        known.set(r.key.slice(4), JSON.parse(r.value) as { title?: string; chat?: string });
      } catch {
        // 跳过坏记录
      }
    }
    db.close();
  }
  const docs = o.docs.length > 0 ? o.docs.map((d) => ({ id: d.id, chat: d.chat ?? known.get(d.id)?.chat, title: known.get(d.id)?.title })) : [...known].map(([id, v]) => ({ id, chat: v.chat, title: v.title }));
  console.log(`=== feishu-reshare-docs start ${new Date().toISOString()} | home=${o.home} mode=${mode} docs=${docs.length}${o.dryRun ? ' (dry run)' : ''} ===`);
  for (const d of docs) log('plan', `${d.id}${d.title === undefined ? '' : ` "${d.title}"`} chat=${d.chat ?? '-'}`);
  if (o.dryRun || docs.length === 0) {
    console.log(`=== feishu-reshare-docs SUCCEEDED | nothing applied | ${((Date.now() - t0) / 1000).toFixed(1)}s ===`);
    return 0;
  }
  const fileEnv = readEnvFile(join(o.home, 'secrets.env'));
  const idVar = typeof f['appIdEnv'] === 'string' ? f['appIdEnv'] : 'FEISHU_APP_ID';
  const secretVar = typeof f['appSecretEnv'] === 'string' ? f['appSecretEnv'] : 'FEISHU_APP_SECRET';
  const appId = process.env[idVar] ?? fileEnv[idVar];
  const appSecret = process.env[secretVar] ?? fileEnv[secretVar];
  if (appId === undefined || appSecret === undefined) throw new Error(`credentials ${idVar} / ${secretVar} not found in the environment or secrets.env`);
  const api = sdkApi(appId, appSecret, (line) => log('sdk', line));
  const failed: string[] = [];
  for (const [i, d] of docs.entries()) {
    try {
      const r = await applyDocShare(api, d.id, { userOpenId: f['userOpenId'], mode, ...(d.chat === undefined ? {} : { chat: d.chat }) }, (line) => log('share', line));
      const ok = r.chat !== 'failed' && r.public !== 'failed';
      log('share', `${i + 1}/${docs.length} ${d.id} chat=${r.chat} public=${r.public} ${ok ? 'OK' : 'FAILED'}`);
      if (!ok) failed.push(d.id);
    } catch (error) {
      failed.push(d.id);
      log('share', `${i + 1}/${docs.length} ${d.id} FAILED: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await api.close();
  const took = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  if (failed.length > 0) {
    console.log(`=== feishu-reshare-docs FAILED | ${docs.length - failed.length}/${docs.length} ok, failed: ${failed.join(' ')} | ${took} ===`);
    return 1;
  }
  console.log(`=== feishu-reshare-docs SUCCEEDED | ${docs.length}/${docs.length} ok | ${took} ===`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.log(`${ts()} [error] ${error instanceof Error ? error.message : String(error)}`);
    console.log('=== feishu-reshare-docs FAILED ===');
    process.exit(1);
  },
);
