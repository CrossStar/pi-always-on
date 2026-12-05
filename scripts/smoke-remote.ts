// 远端冒烟：本机临时 hub → ssh 部署 bundle → 远端 exec（登录节点）→ 提交一个几秒的本地命令 → 终态事件回传。
// 不提交任何 Slurm 作业。用法：npx tsx scripts/smoke-remote.ts <ssh 目标> [远端 home，默认 ~/.pi/always-on]
// 退出码：0 成功；1 失败。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startDaemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress } from '../src/kernel/rpc/peer.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';

const host = process.argv[2] ?? 'moon';
const remoteHome = process.argv[3] ?? '~/.pi/always-on';
const t0 = Date.now();
const ts = (): string => new Date().toTimeString().slice(0, 8);
const log = (phase: string, msg: string): void => console.log(`${ts()} [${phase}] ${msg}`);
const elapsed = (): string => `${((Date.now() - t0) / 1000).toFixed(1)}s`;

async function main(): Promise<number> {
  const home = mkdtempSync(join(tmpdir(), 'ao-smoke-'));
  console.log(`=== smoke-remote start ${new Date().toISOString()} | host=${host} remoteHome=${remoteHome} localHome=${home} ===`);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'local', roles: ['hub', 'exec'], hub: { peers: { [host]: { ssh: host, home: remoteHome } }, channels: { console: false } } }));
  const daemon = await startDaemon(home, (line) => console.log(line));
  let code = 1;
  try {
    const client = await connectLocal(socketAddress(home, 'hub'));
    await client.call('session.hello', { sessionId: 'smoke', user: 'smoke', cwd: home });
    log('peer', `waiting for ${host} to connect`);
    const deadline = Date.now() + 120_000;
    let connected = false;
    while (Date.now() < deadline && !connected) {
      const peers = (await client.call('peers.list')) as { name: string; connected: boolean; lastError?: string }[];
      const p = peers.find((x) => x.name === host);
      connected = p?.connected === true;
      if (!connected) await new Promise((r) => setTimeout(r, 1_000));
    }
    if (!connected) throw new Error(`${host} did not connect within 120s`);
    log('peer', `${host} connected (${elapsed()})`);
    const info = await daemon.hub!.callExec(host, 'exec.info');
    log('peer', `exec.info ${JSON.stringify(info)}`);
    const remoteCwd = ((info as { runsRoot: string }).runsRoot ?? '/tmp').replace(/\/runs$/, '');
    const sub = (await client.call('run.submit', { exec: host, name: 'smoke-echo', category: 'analysis', spec: { command: ['bash', '-c', 'hostname; echo hello-from-$(hostname); sleep 2; exit 0'], cwd: remoteCwd, launcher: 'local' } })) as { job: { id: string } };
    log('submit', `job ${sub.job.id} on ${host}`);
    const end = Date.now() + 90_000;
    let terminal: AoEvent | undefined;
    while (Date.now() < end && terminal === undefined) {
      const c = (await client.call('events.claim', { limit: 50 })) as { events: AoEvent[] };
      await client.call('events.ack', { ids: c.events.map((e) => e.id) });
      for (const e of c.events) log('event', `${e.type} ${String(e.payload['state'] ?? '')} ${e.subject.job ?? ''}`);
      terminal = c.events.find((e) => e.type === 'research.job.terminal' && e.subject.job === sub.job.id);
      if (terminal === undefined) await new Promise((r) => setTimeout(r, 1_000));
    }
    if (terminal === undefined) throw new Error('no terminal event within 90s');
    const out = (await client.call('logs.read', { id: sub.job.id, source: 'stdout' })) as { text: string };
    log('logs', out.text.trim().replace(/\n/g, ' | '));
    const ok = terminal.payload['state'] === 'completed' && out.text.includes('hello-from-');
    log('result', `state=${String(terminal.payload['state'])} verdict=${String(terminal.payload['verdict'])} → ${ok ? 'OK' : 'MISMATCH'}`);
    client.close();
    code = ok ? 0 : 1;
  } catch (error) {
    log('error', error instanceof Error ? error.message : String(error));
  } finally {
    await daemon.shutdown('smoke done');
    // 停掉远端 exec（冒烟结束不留常驻进程）
    const stop = spawnSync('ssh', ['-o', 'BatchMode=yes', host, `bash -lc 'for d in ${remoteHome}/runtime/*/; do :; done; node "$(ls -dt ${remoteHome}/runtime/*/ | head -1)runtime/cli.mjs" stop --home ${remoteHome}'`], { encoding: 'utf8' });
    log('cleanup', `remote stop: ${(stop.stdout + stop.stderr).trim().slice(0, 200)}`);
  }
  console.log(`=== smoke-remote ${code === 0 ? 'SUCCEEDED' : 'FAILED'} | total ${elapsed()} ===`);
  return code;
}

main().then((c) => process.exit(c));
