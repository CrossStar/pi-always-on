// 回归测试：Custom Prover 会话里接入 always-on 时暴露的问题（2026-12-06）。
// 1. 远端 bundle 没有 package.json：从任意目录运行 dist/ 必须能以 exec 角色启动并跑完作业；
// 2. attach 前置校验：看不到的 Slurm 作业、没有 Slurm 的 exec、全部缺失的文件都要直接报错；
// 3. unknown exec 的报错列出可用 exec 和添加方法；运行时添加 exec 失败时返回真实原因；
// 4. 已逐条送达的事件不再出现在摘要里。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectLocal, socketAddress, type RpcPeer } from '../src/kernel/rpc/peer.ts';
import { bundleRoot, runtimePaths } from '../src/runtime/paths.ts';
import { ExecService } from '../src/packs/research/exec/service.ts';
import { Slurm } from '../src/packs/research/exec/slurm.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (p: string): string => mkdtempSync(join(tmpdir(), p));

before(() => {
  if (!existsSync(join(ROOT, 'dist', 'BUNDLE_SHA256'))) execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs'), '--quiet'], { stdio: 'inherit' });
});

test('runtimePaths finds the bundle root from runtime/ and from runtime/chunks/', () => {
  const b = tmp('ao-bundle-layout-');
  mkdirSync(join(b, 'runtime', 'chunks'), { recursive: true });
  writeFileSync(join(b, 'runtime', 'ao-exec.mjs'), '');
  assert.equal(bundleRoot(join(b, 'runtime')), b);
  assert.equal(bundleRoot(join(b, 'runtime', 'chunks')), b);
  const p = runtimePaths(join(b, 'runtime', 'chunks', 'chunk-X.mjs'));
  assert.equal(p.aoExec, join(b, 'runtime', 'ao-exec.mjs'));
  assert.equal(p.cli, join(b, 'runtime', 'cli.mjs'));
  assert.equal(p.logLibDir, join(b, 'lib'));
});

test('currentBundleSha: from src (how pi loads the extension) it reads the package dist fingerprint', async () => {
  const { currentBundleSha } = await import('../src/runtime/paths.ts');
  assert.equal(currentBundleSha(join(ROOT, 'src', 'runtime', 'paths.ts')), readFileSync(join(ROOT, 'dist', 'BUNDLE_SHA256'), 'utf8').trim());
});

test('a copied bundle without package.json starts as exec and runs a job (remote deploy layout)', { timeout: 60_000 }, async () => {
  // 与远端相同：<home>/runtime/<sha>/{runtime,lib,BUNDLE_SHA256}，上层目录里没有 pi-always-on 的 package.json
  const dest = join(tmp('ao-remote-'), 'runtime', 'sha');
  cpSync(join(ROOT, 'dist'), dest, { recursive: true });
  const home = tmp('ao-remote-home-');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ origin: 'remote', roles: ['exec'], exec: { tickMs: 100, settleMs: 100 } }));
  const child: ChildProcess = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(dest, 'runtime', 'cli.mjs'), 'daemon', '--home', home], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (d) => (output += String(d)));
  child.stderr?.on('data', (d) => (output += String(d)));
  let peer: RpcPeer | undefined;
  try {
    const deadline = Date.now() + 20_000;
    while (peer === undefined) {
      try {
        peer = await connectLocal(socketAddress(home, 'exec'));
      } catch {
        if (Date.now() > deadline || child.exitCode !== null) assert.fail(`exec did not start:\n${output}`);
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    assert.doesNotMatch(output, /package root/);
    // daemon.info 报告自己所属 bundle 的指纹：bridge 和扩展据此发现“部署了新版本但还在跑旧进程”
    const info = await peer.call<{ bundle?: string }>('daemon.info');
    assert.equal(info.bundle, readFileSync(join(dest, 'BUNDLE_SHA256'), 'utf8').trim());
    const job = await peer.call<{ id: string }>('exec.submit', {
      name: 'hello',
      category: 'check',
      owner: 's1',
      spec: { command: [process.execPath, '-e', 'console.log("hi")'], cwd: home, launcher: 'local' },
    });
    let state = '';
    const until = Date.now() + 30_000;
    while (!['completed', 'failed', 'lost'].includes(state)) {
      if (Date.now() > until) assert.fail(`job stuck in ${state}\n${output}`);
      await new Promise((r) => setTimeout(r, 200));
      state = (await peer.call<{ job: { state: string } }>('exec.job', { id: job.id })).job.state;
    }
    assert.equal(state, 'completed', output);
  } finally {
    peer?.close();
    child.kill();
  }
});

// ---------------------------------------------------------------------------
// attach 前置校验

function execWith(runner: (file: string, args: string[]) => Promise<string>): { service: ExecService; root: string } {
  const root = tmp('ao-attach-');
  const service = new ExecService({
    origin: 'laptop',
    dbPath: join(root, 'exec.db'),
    runsRoot: join(root, 'runs'),
    aoExec: { node: process.execPath, script: join(ROOT, 'dist', 'runtime', 'ao-exec.mjs') },
    logLibDir: join(ROOT, 'lib', 'bash'),
    slurm: new Slurm(async (file, args) => runner(file, args)),
    probeIntervalMs: 0,
  });
  return { service, root };
}

async function callAttach(service: ExecService, watch: Record<string, unknown>): Promise<{ id: string; warnings: string[] }> {
  const h = service.handlers().get('exec.attach')!;
  return (await h({ name: 'w', owner: 's1', watch }, {} as never)) as { id: string; warnings: string[] };
}

test('attach: no Slurm on this exec → error naming the exec, no job created', async () => {
  const { service } = execWith(async () => {
    throw Object.assign(new Error('spawn squeue ENOENT'), { code: 'ENOENT' });
  });
  try {
    await assert.rejects(callAttach(service, { slurm: { jobId: '53336' } }), /exec laptop has no Slurm/);
    assert.equal(service.store.listJobs({ limit: 10 }).length, 0);
  } finally {
    service.close();
  }
});

test('attach: unknown Slurm job → error; visible job with a missing log → warning', async () => {
  const { service, root } = execWith(async (file, args) => {
    const ids = (args[args.indexOf('-j') + 1] ?? '').split(',');
    if (file === 'squeue') return ids.includes('53336') ? '53336|RUNNING|10:00|gpu01|a100\n' : '';
    return '';
  });
  try {
    await assert.rejects(callAttach(service, { slurm: { jobId: '99999' } }), /not visible on exec laptop/);
    const log = join(root, 'train.log');
    writeFileSync(log, 'step 1\n');
    const ok = await callAttach(service, { slurm: { jobId: '53336' }, files: [log, join(root, 'later.log')] });
    assert.equal(ok.warnings.length, 1);
    assert.match(ok.warnings[0]!, /later\.log/);
    // 没有 slurm、文件全都不存在：报错
    await assert.rejects(callAttach(service, { files: ['/mnt/data/nowhere/x.log'] }), /none of the files exist/);
  } finally {
    service.close();
  }
});

// ---------------------------------------------------------------------------
// hub：exec 名称与运行时添加

test('unknown exec lists configured execs and how to add one; addExec reports the real failure', async () => {
  const dir = tmp('ao-hub-peers-');
  const { service: exec } = execWith(async () => '');
  const hub = new HubService({
    dbPath: join(dir, 'hub.db'),
    execs: { laptop: inProcessOpener(exec.handlers(), 'laptop') },
    defaultExec: 'laptop',
    channels: [],
    packs: [],
    reports: { daily: null, weekly: null },
  });
  const { service: exec2 } = execWith(async () => '');
  try {
    await hub.start();
    await assert.rejects(hub.callExec('moon', 'exec.info'), (e: Error) => /configured execs: laptop/.test(e.message) && /\/ao peers add/.test(e.message));
    const bad = await hub.addExec('moon', async () => {
      throw new Error('ssh moon exited (code 1): [cli] cannot locate the pi-always-on package root');
    }, 5_000);
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? '', /package root/);
    assert.equal(hub.links.has('moon'), false);
    const good = await hub.addExec('moon', inProcessOpener(exec2.handlers(), 'moon'), 5_000);
    assert.equal(good.ok, true);
    assert.ok(await hub.callExec('moon', 'exec.info'));
  } finally {
    await hub.close();
    exec.close();
    exec2.close();
  }
});

let hubForDigest: HubService | undefined;
after(async () => {
  await hubForDigest?.close();
});

test('digest skips events that are delivered individually to the session or task', async () => {
  const dir = tmp('ao-hub-digest-');
  const hub = new HubService({ dbPath: join(dir, 'hub.db'), execs: {}, defaultExec: 'none', channels: [], packs: [], reports: { daily: null, weekly: null } });
  hubForDigest = hub;
  const ev = (id: string, state: string) => ({
    type: 'research.job.terminal',
    severity: 'warn' as const,
    dedupeKey: `job:${id}:terminal`,
    subject: { job: id },
    payload: { name: id, state },
    owner: 'sess1',
    user: 'u',
  });
  hub.emit(ev('j1', 'killed')); // sess1 离线 → 进摘要
  const d1 = hub.digest('sess1', 0) as { terminalCounts: Record<string, number> };
  assert.equal(d1.terminalCounts['killed'], 1);
  // 同一个事件若已逐条投递给会话，就不进摘要
  const evt = hub.store.eventsForOwner('sess1', 0, 10)[0]!;
  hub.store.addDelivery(evt.id, 'session:sess1');
  const d2 = hub.digest('sess1', 0) as { terminalCounts: Record<string, number> };
  assert.equal(d2.terminalCounts['killed'], undefined);
});
