// M6 单元测试：用户服务单元生成、agent install、agent doctor（注入探针）、SQLite 快照。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { agentRoleConfig, installAgent, launchdPlist, schtasksArgs, systemdUnit, windowsStartScript, SERVICE_NAME } from '../src/runtime/agent-install.ts';
import { formatDoctorReport, PINNED_DURABLE_VERSION, runDoctor, versionAtLeast, type DoctorProbes } from '../src/agent-host/doctor.ts';
import { NETWORK_FS_MAGIC } from '../src/agent-host/fs-check.ts';
import { sha256File, snapshotStorage } from '../src/agent-host/snapshot.ts';
import { loadConfig } from '../src/kernel/common/config.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const spec = { node: '/opt/node 22/bin/node', cli: '/home/u/.pi/always-on/runtime/abc/runtime/cli.mjs', home: '/home/u/.pi/always-on', env: { HTTPS_PROXY: 'http://proxy:3128' } };

test('systemd unit: ExecStart runs the daemon for the home, restarts on failure, quoted paths', () => {
  const unit = systemdUnit(spec);
  assert.match(unit, /^\[Unit\]/);
  assert.match(unit, /^ExecStart="\/opt\/node 22\/bin\/node" --disable-warning=ExperimentalWarning \/home\/u\/\.pi\/always-on\/runtime\/abc\/runtime\/cli\.mjs daemon --home \/home\/u\/\.pi\/always-on$/m);
  assert.match(unit, /^Environment=HTTPS_PROXY=http:\/\/proxy:3128$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test('launchd plist and schtasks arguments', () => {
  const plist = launchdPlist(spec);
  assert.match(plist, /<string>\/opt\/node 22\/bin\/node<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>HTTPS_PROXY<\/key><string>http:\/\/proxy:3128<\/string>/);
  const args = schtasksArgs({ ...spec, node: 'C:\\Program Files\\nodejs\\node.exe' });
  assert.deepEqual(args.slice(0, 7), ['/Create', '/F', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TN']);
  assert.equal(args[7], SERVICE_NAME);
  assert.match(args[9] ?? '', /^"C:\\Program Files\\nodejs\\node\.exe" .* daemon --home /);
});

test('agent install writes the agent-role config and the unit; runs systemctl only when applying', () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-install-'));
  const userHome = mkdtempSync(join(tmpdir(), 'ao-install-user-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ roles: ['hub', 'exec'], origin: 'laptop', client: { hub: { ssh: 'old', node: '/x/node' } } }));
  const calls: string[][] = [];
  const run = (cmd: string, args: string[]): { status: number; stderr: string } => {
    calls.push([cmd, ...args]);
    return { status: 0, stderr: '' };
  };
  const dry = installAgent({ home, hub: 'lab-desktop', node: '/n', cli: '/c.mjs', platform: 'linux', userHome, apply: false, run });
  assert.equal(calls.length, 0, 'nothing executed without apply');
  assert.equal(dry.applied, false);
  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(cfg['roles'], ['agent']);
  assert.deepEqual(cfg['client'], { hub: { ssh: 'lab-desktop', node: '/x/node' } });
  assert.equal(cfg['origin'], 'laptop');
  const loaded = loadConfig(home);
  assert.deepEqual(loaded.roles, ['agent']);
  assert.equal(loaded.client.hub?.ssh, 'lab-desktop');
  assert.equal(dry.servicePath, join(userHome, '.config', 'systemd', 'user', `${SERVICE_NAME}.service`));
  assert.match(readFileSync(dry.servicePath!, 'utf8'), /ExecStart=\/n --disable-warning=ExperimentalWarning \/c\.mjs daemon --home /);

  const real = installAgent({ home, hub: 'lab-desktop', node: '/n', cli: '/c.mjs', platform: 'linux', userHome, apply: true, run, name: 'laptop', storageDir: '/var/tmp/agent' });
  assert.equal(real.applied, true);
  assert.deepEqual(calls[0], ['systemctl', '--user', 'daemon-reload']);
  assert.deepEqual(calls[1], ['systemctl', '--user', 'enable', '--now', `${SERVICE_NAME}.service`]);
  assert.equal(calls[2]?.[0], 'loginctl');
  assert.deepEqual(loadConfig(home).agent, { name: 'laptop', storageDir: '/var/tmp/agent' });

  const failing = installAgent({ home, hub: 'h', node: '/n', cli: '/c', platform: 'darwin', userHome, apply: true, run: () => ({ status: 1, stderr: 'nope' }) });
  assert.equal(failing.applied, false);
  assert.match(failing.errors.join('\n'), /launchctl load -w .*: exit 1 nope/);
  assert.deepEqual(agentRoleConfig({}, 'x'), { roles: ['agent'], client: { hub: { ssh: 'x' } } });
});

function probes(over: Partial<DoctorProbes> = {}): DoctorProbes {
  const faux = fauxProvider({ models: [{ id: 'triage-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return {
    nodeVersion: '22.19.0',
    fsType: async () => 0xef53,
    freeBytes: async () => 50 * 1024 ** 3,
    models,
    probeCall: async () => {},
    durableVersion: async () => PINNED_DURABLE_VERSION,
    now: () => 1_000_000,
    host: 'box',
    ...over,
  };
}

test('agent doctor: all checks pass with healthy probes; report is script-logging style', async () => {
  const storageDir = mkdtempSync(join(tmpdir(), 'ao-doctor-'));
  let probed = 0;
  const r = await runDoctor({ storageDir, models: ['faux/triage-1'], probe: true, hubTime: 1_000_000 - 1_200 }, probes({ probeCall: async () => void probed++ }));
  assert.equal(r.ok, true, JSON.stringify(r.checks));
  assert.equal(probed, 1);
  assert.deepEqual(r.checks.map((c) => c.name).sort(), ['clock', 'models', 'node', 'pi-durable', 'storage']);
  const lines = formatDoctorReport(r, { storageDir, hub: 'lab' });
  assert.match(lines[0]!, /^=== agent doctor start \d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d \| host=box hub=lab storage=/);
  for (const l of lines.slice(1, -1)) assert.match(l, /^\d\d:\d\d:\d\d \[doctor\] \S+\s+(ok  |FAIL|SKIP) /);
  assert.match(lines.at(-1)!, /^=== agent doctor SUCCEEDED \| 5\/5 checks passed \| /);
  assert.match(lines.join('\n'), /clock\s+ok {3}skew \+1200ms/);
});

test('agent doctor: each failing check is reported; probe is skipped unless requested', async () => {
  const storageDir = mkdtempSync(join(tmpdir(), 'ao-doctor-'));
  const r = await runDoctor(
    { storageDir, models: ['faux/triage-1', 'faux/missing', 'bad-spec'], probe: true, hubTime: 1_000_000 - 9_000 },
    probes({
      nodeVersion: '22.18.3',
      fsType: async () => NETWORK_FS_MAGIC['beegfs']!,
      probeCall: async () => {
        throw new Error('401 invalid api key');
      },
      durableVersion: async () => '1.7.0',
    }),
  );
  assert.equal(r.ok, false);
  const by = Object.fromEntries(r.checks.map((c) => [c.name, c]));
  assert.equal(by['node']?.ok, false);
  assert.equal(by['clock']?.ok, false);
  assert.match(by['clock']!.detail, /\+9000ms/);
  assert.equal(by['storage']?.ok, false);
  assert.match(by['storage']!.detail, /beegfs/);
  assert.equal(by['models']?.ok, false);
  assert.match(by['models']!.detail, /faux\/missing not in catalog/);
  assert.match(by['models']!.detail, /faux\/triage-1 call failed: 401/);
  assert.equal(by['pi-durable']?.ok, false);
  assert.match(formatDoctorReport(r).at(-1)!, /FAILED \| 0\/5 checks passed, failed: node, clock, storage, models, pi-durable/);

  let called = 0;
  const noProbe = await runDoctor({ storageDir, models: ['faux/triage-1'] }, probes({ probeCall: async () => void called++ }));
  assert.equal(called, 0);
  assert.equal(noProbe.ok, true);
  assert.equal(noProbe.checks.find((c) => c.name === 'clock')?.skipped, true);
  assert.equal(noProbe.checks.find((c) => c.name === 'storage')?.ok, true);
  const lowDisk = await runDoctor({ storageDir, models: [] }, probes({ freeBytes: async () => 10 * 1024 ** 2 }));
  assert.equal(lowDisk.checks.find((c) => c.name === 'storage')?.ok, false);
});

test('pinned pi-durable version matches package.json and the installed package', async () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { optionalDependencies: Record<string, string> };
  assert.equal(pkg.optionalDependencies['@earendil-works/pi-durable'], PINNED_DURABLE_VERSION);
  const r = await runDoctor({ storageDir: mkdtempSync(join(tmpdir(), 'ao-doctor-')), models: [] }, { nodeVersion: '22.19.0', freeBytes: async () => 1024 ** 4 });
  assert.equal(r.checks.find((c) => c.name === 'pi-durable')?.ok, true, r.checks.find((c) => c.name === 'pi-durable')?.detail);
  assert.equal(versionAtLeast('v22.19.0', '22.19.0'), true);
  assert.equal(versionAtLeast('23.0.0', '22.19.0'), true);
  assert.equal(versionAtLeast('22.9.1', '22.19.0'), false);
});

test('snapshotStorage: VACUUM INTO gives a consistent copy that includes WAL content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ao-snap-'));
  const path = join(dir, 'durable.sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t(x TEXT); INSERT INTO t VALUES (\'a\'), (\'b\');');
  // 写连接保持打开（数据还在 WAL 里）
  const r = snapshotStorage(path, join(dir, 'snap.sqlite'));
  assert.equal(r.sha256, sha256File(join(dir, 'snap.sqlite')));
  assert.ok(r.size > 0);
  const copy = new DatabaseSync(join(dir, 'snap.sqlite'));
  assert.deepEqual(copy.prepare('SELECT x FROM t ORDER BY x').all().map((row) => (row as { x: string }).x), ['a', 'b']);
  copy.close();
  db.close();
  assert.throws(() => snapshotStorage(join(dir, 'missing.sqlite'), join(dir, 'x.sqlite')), /no database/);
});

test('Windows: schtasks runs a .cmd start script (short /TR, hidden detached daemon, CRLF, %% escaped)', () => {
  const win = { node: 'C:\\Program Files\\nodejs\\node.exe', cli: 'C:\\Users\\me\\AppData\\pi\\cli.mjs', home: 'C:\\Users\\me\\.pi\\always-on', env: { HTTPS_PROXY: 'http://p:3128/100%' } };
  const script = windowsStartScript(win);
  assert.ok(script.startsWith('@echo off\r\n'));
  assert.match(script, /^set "HTTPS_PROXY=http:\/\/p:3128\/100%%"\r$/m);
  assert.match(script, /^"C:\\Program Files\\nodejs\\node\.exe" "--disable-warning=ExperimentalWarning" "C:\\Users\\me\\AppData\\pi\\cli\.mjs" "start" "--home" "C:\\Users\\me\\\.pi\\always-on" >> "C:\\Users\\me\\\.pi\\always-on\\logs\\agent-start\.log" 2>&1\r$/m);
  assert.throws(() => windowsStartScript({ ...win, home: 'C:\\a"b' }), /cannot place/);
  const args = schtasksArgs(win, 'C:\\Users\\me\\.pi\\always-on\\agent-start.cmd');
  assert.equal(args[9], 'C:\\Users\\me\\.pi\\always-on\\agent-start.cmd');
  const home = mkdtempSync(join(tmpdir(), 'ao-install-win-'));
  const r = installAgent({ home, hub: 'lab', node: win.node, cli: win.cli, platform: 'win32', apply: false });
  assert.equal(r.servicePath, join(home, 'agent-start.cmd'));
  assert.equal(r.commands[0]?.at(-1), join(home, 'agent-start.cmd'));
  assert.deepEqual(r.commands[1], ['schtasks', '/Run', '/TN', SERVICE_NAME]);
});
