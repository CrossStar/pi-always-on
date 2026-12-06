// exec 名 "local" 指 hub 所在机器的 exec；工作目录不在目标机器上时，提交直接报清楚的错（而不是 spawn ENOENT）。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon, type Daemon } from '../src/runtime/daemon.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let daemon: Daemon;
let client: RpcPeer;
let home: string;

before(async () => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
  home = mkdtempSync(join(tmpdir(), 'ao-alias-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'box-1', roles: ['hub', 'exec'], exec: { tickMs: 100, settleMs: 100 }, hub: { channels: { console: false } } }));
  daemon = await startDaemon(home, () => {});
  client = await connectLocal(socketAddress(home, 'hub'));
  await client.call('session.hello', { sessionId: 's1', user: 'me', presence: 'present' });
});

after(async () => {
  client.close();
  await daemon.shutdown('test');
});

test('"local" resolves to the hub machine exec', async () => {
  const info = (await client.call('hub.info')) as { execs: string[]; localExec?: string };
  assert.equal(info.localExec, 'box-1');
  const cwd = mkdtempSync(join(tmpdir(), 'ao-alias-cwd-'));
  const r = (await client.call('run.submit', { exec: 'local', name: 'via-alias', category: 'analysis', spec: { command: ['true'], cwd, launcher: 'local' } })) as { job: { id: string }; exec?: string };
  assert.match(r.job.id, /^j_/);
  const groups = (await client.call('jobs.list', { exec: 'local' })) as { exec: string; jobs: { id: string }[] }[];
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.exec, 'box-1');
  assert.ok(groups[0]?.jobs.some((j) => j.id === r.job.id));
  await assert.rejects(client.call('jobs.list', { exec: 'nope' }).then((g) => {
    const e = (g as { error?: string }[])[0]?.error;
    if (e !== undefined) throw new Error(e);
  }), /"local" = box-1/);
});

test('a cwd that does not exist on the target exec is rejected with a clear message', async () => {
  await assert.rejects(
    client.call('run.submit', { name: 'wrong-machine', category: 'analysis', spec: { command: ['true'], cwd: '/definitely/not/here', launcher: 'local' } }),
    /spec\.cwd does not exist on exec "box-1".*\/definitely\/not\/here.*pass exec/,
  );
});
