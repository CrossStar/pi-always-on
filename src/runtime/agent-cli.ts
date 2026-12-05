// `pi-always-on agent doctor | install`（design.md §16.4）。

import { dirname, join } from 'node:path';
import { loadConfig } from '../kernel/common/config.ts';
import { ensureRemoteBundle, remoteBridgeCommand } from '../kernel/common/deploy.ts';
import { sshOpener } from '../kernel/hub/peers.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../kernel/rpc/peer.ts';
import { installAgent } from './agent-install.ts';
import { runtimePaths } from './paths.ts';

function hhmmss(d = new Date()): string {
  return d.toTimeString().slice(0, 8);
}

async function connectHub(home: string, log: (line: string) => void): Promise<{ peer: RpcPeer; target: string } | undefined> {
  const config = loadConfig(home);
  const remote = config.client.hub;
  try {
    if (remote !== undefined) {
      const spec = { host: remote.ssh, home: remote.home ?? '~/.pi/always-on', node: remote.node ?? 'auto' };
      const cli = await ensureRemoteBundle(spec, dirname(dirname(runtimePaths().aoExec)));
      return { peer: await sshOpener({ host: spec.host, remoteCommand: remoteBridgeCommand(spec, cli, 'hub') }, 'hub')(), target: remote.ssh };
    }
    if (config.roles.includes('hub')) return { peer: await connectLocal(socketAddress(home, 'hub')), target: 'local' };
  } catch (error) {
    log(`${hhmmss()} [doctor] hub unreachable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return undefined;
}

export async function agentCommand(sub: string | undefined, flags: Record<string, string>, home: string): Promise<number> {
  const out = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
  if (sub === 'doctor') {
    const { runDoctor, formatDoctorReport } = await import('../agent-host/doctor.ts');
    const config = loadConfig(home);
    const storageDir = (flags['storage'] ?? config.agent?.storageDir ?? config.hub.agent?.storageDir ?? join(home, 'agent')).replace(/^~(?=\/|$)/, process.env['HOME'] ?? '~');
    const models = new Set<string>();
    const local = config.hub.agent?.models;
    if (local !== undefined) {
      models.add(local.default.model);
      for (const r of Object.values(local.roles ?? {})) models.add(r.model);
    }
    let hubTime: number | undefined;
    let hubName: string | undefined;
    const hub = await connectHub(home, out);
    if (hub !== undefined) {
      hubName = hub.target;
      try {
        const t0 = Date.now();
        const info = await hub.peer.call<{ time?: number }>('hub.info', {}, { timeoutMs: 20_000 });
        const t1 = Date.now();
        if (typeof info.time === 'number') hubTime = info.time + Math.round((t1 - t0) / 2);
        const cfg = await hub.peer.call<{ models?: string[] }>('agent.config', {}, { timeoutMs: 20_000 }).catch(() => undefined);
        for (const m of cfg?.models ?? []) models.add(m);
      } catch (error) {
        out(`${hhmmss()} [doctor] hub query failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        hub.peer.close();
      }
    }
    const report = await runDoctor({ storageDir, models: [...models], probe: flags['probe'] === 'true', ...(hubTime === undefined ? {} : { hubTime }) });
    for (const line of formatDoctorReport(report, { storageDir, ...(hubName === undefined ? {} : { hub: hubName }) })) out(line);
    return report.ok ? 0 : 1;
  }
  if (sub === 'install') {
    const hub = flags['hub'];
    if (hub === undefined || hub === 'true') {
      out('usage: pi-always-on agent install --hub <ssh target> [--name NAME] [--storage DIR] [--no-enable]');
      return 2;
    }
    const t0 = Date.now();
    out(`=== agent install start ${new Date().toISOString()} | hub=${hub} home=${home} platform=${process.platform} ===`);
    const opts: Parameters<typeof installAgent>[0] = {
      home,
      hub,
      node: process.execPath,
      cli: runtimePaths().cli,
      apply: flags['no-enable'] !== 'true',
      log: (line) => out(`${hhmmss()} [install] ${line}`),
    };
    if (flags['name'] !== undefined) opts.name = flags['name'];
    if (flags['storage'] !== undefined) opts.storageDir = flags['storage'];
    const r = installAgent(opts);
    for (const e of r.errors) out(`${hhmmss()} [install] ERROR ${e}`);
    const ok = r.errors.length === 0;
    out(`=== agent install ${ok ? 'SUCCEEDED' : 'FAILED'} | service ${r.applied ? 'enabled' : 'not enabled'} | ${Math.round((Date.now() - t0) / 1000)}s ===`);
    if (ok && !r.applied) out('next: enable the service yourself, then run /ao agent move <this host> from pi');
    return ok ? 0 : 1;
  }
  out('usage: pi-always-on agent doctor [--probe] | install --hub <ssh> [--name NAME] [--storage DIR] [--no-enable]');
  return sub === undefined ? 0 : 2;
}
