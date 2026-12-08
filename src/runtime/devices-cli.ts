// `pi-always-on devices pair [--owner] [--yes-code CODE] [--auto [--json]] | pair --exec NAME | list | revoke <id>`（T1、T3、T5，gateway.md §9.4–§9.5）：
// 无界面的值守机器上，第一台主设备从这里配对：打印配对链接（目前写 aodesk://pair?…，见 vendor/always-on/relay-protocol/src/naming.ts），等设备扫码，显示确认码，终端里 y/N 确认。
// --auto：免确认的配对码（托管开通用），打印后立即退出。
// 走本机 hub socket（pi 级调用方）；依赖全部经参数注入，便于单元测试。

export interface DevicesCliDeps {
  /** 调用 hub 方法（本机 hub socket 上的 pi 级连接）。 */
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  out(line: string): void;
  /** 终端提问，返回用户输入的一行；没有终端时返回 undefined。 */
  ask(question: string): Promise<string | undefined>;
  now?: () => number;
}

interface DeviceRow {
  id: string;
  kind?: string;
  name: string;
  platform: string;
  role: string;
  pairedAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

interface PairingRequest {
  slot: string;
  device: string;
  name: string;
  platform: string;
  code: string;
  role: string;
  kind?: string;
}

const fmt = (ms: number | null): string => (ms === null ? '-' : new Date(ms).toISOString().replace('T', ' ').slice(0, 16));

/** 去掉空白与连字符后比较确认码（用户可能照着屏幕敲“123 456”）。 */
export function sameCode(a: string, b: string): boolean {
  const n = (s: string): string => s.replace(/[\s-]/g, '').toLowerCase();
  return n(a).length > 0 && n(a) === n(b);
}

export async function devicesCommand(sub: string | undefined, args: string[], flags: Record<string, string>, deps: DevicesCliDeps): Promise<number> {
  const { call, out } = deps;
  const now = deps.now ?? Date.now;
  switch (sub) {
    case 'list': {
      const r = await call<{ relay: { url: string | null; connected: boolean; hub: string | null }; devices: DeviceRow[] }>('setup.devices.list');
      out(`relay: ${r.relay.url ?? '(not configured)'} · ${r.relay.connected ? 'connected' : 'not connected'}${r.relay.hub === null ? '' : ` · hub ${r.relay.hub}`}`);
      if (r.devices.length === 0) {
        out('no paired devices');
        return 0;
      }
      for (const d of r.devices) {
        out(`${d.id.slice(0, 12)}  ${d.kind === 'exec' ? 'exec  ' : d.role.padEnd(6)}  ${d.revokedAt === null ? 'active ' : 'revoked'}  ${d.platform.padEnd(8)}  paired ${fmt(d.pairedAt)}  seen ${fmt(d.lastSeenAt)}  ${d.name}`);
      }
      return 0;
    }
    case 'revoke': {
      const raw = args[0];
      if (raw === undefined || raw.length === 0) {
        out('usage: devices revoke <id or unique prefix>');
        return 2;
      }
      const id = await resolveDevice(call, raw);
      if (id === undefined) {
        out(`no unique device matches ${raw}`);
        return 1;
      }
      const r = await call<{ device: DeviceRow }>('setup.devices.revoke', { id });
      out(`revoked ${r.device.name} (${r.device.id.slice(0, 12)})`);
      return 0;
    }
    case 'role': {
      const [raw, role] = args;
      if (raw === undefined || (role !== 'owner' && role !== 'member')) {
        out('usage: devices role <id or unique prefix> owner|member');
        return 2;
      }
      const id = await resolveDevice(call, raw);
      if (id === undefined) {
        out(`no unique device matches ${raw}`);
        return 1;
      }
      const r = await call<{ device: DeviceRow }>('setup.devices.update', { id, role });
      out(`${r.device.name} (${r.device.id.slice(0, 12)}) is now ${r.device.role}`);
      return 0;
    }
    case 'pair': {
      // --exec NAME（T3）：配对的是用户电脑上的执行节点，电脑上运行 exec join
      const execFlag = flags['exec'];
      if (execFlag !== undefined && flags['owner'] === 'true') {
        out('--exec and --owner cannot be combined: an exec node is not a client');
        return 2;
      }
      const role = flags['owner'] === 'true' ? 'owner' : 'member';
      const auto = flags['auto'] === 'true';
      if (flags['json'] === 'true' && !auto) {
        out('--json needs --auto (an interactive pairing prints its progress as text)');
        return 2;
      }
      const params: Record<string, unknown> =
        execFlag === undefined ? { role } : { kind: 'exec', ...(execFlag === 'true' ? {} : { name: execFlag }), ...(flags['default'] === 'true' ? { makeDefault: true } : {}) };
      if (auto) params['autoAccept'] = true;
      const p = await call<{ uri: string; slot: string; expiresAt: number; relay: string }>('setup.devices.pair', params);
      if (auto) {
        // 免确认：只打印配对码就退出，第一个用它的设备由 hub 直接接受（托管开通：docker exec 拿到后经 HTTPS 交给账号本人）
        if (flags['json'] === 'true') out(JSON.stringify(p));
        else {
          out(`auto-accept pairing code (valid until ${new Date(p.expiresAt).toLocaleTimeString()}); whoever uses it first is paired without a confirmation code:`);
          out(p.uri);
        }
        return 0;
      }
      if (execFlag !== undefined) {
        out(`pairing an exec node via ${p.relay}; this code is valid until ${new Date(p.expiresAt).toLocaleTimeString()}`);
        out('on the computer run:');
        out('');
        out(`  pi-always-on exec join '${p.uri}'${execFlag === 'true' ? ' --name <name>' : ''}`);
        out('');
        out('waiting for the computer…');
      } else {
        out(`pairing a${role === 'owner' ? 'n owner' : ' member'} device via ${p.relay}; this code is valid until ${new Date(p.expiresAt).toLocaleTimeString()}`);
        out('open the client app on the device and scan or paste this pairing link:');
        out('');
        out(p.uri);
        out('');
        out('waiting for the device…');
      }
      let request: PairingRequest | undefined;
      while (request === undefined) {
        const left = p.expiresAt - now();
        if (left <= 0) {
          out('the pairing code expired; run the command again');
          return 1;
        }
        const w = await call<{ pending: PairingRequest | null; expired: boolean }>('setup.devices.wait', { slot: p.slot, timeoutMs: Math.min(60_000, left) }, Math.min(60_000, left) + 15_000);
        if (w.pending !== null) request = w.pending;
        else if (w.expired) {
          out('the pairing code expired; run the command again');
          return 1;
        }
      }
      out(request.kind === 'exec' ? `pairing request from exec node "${request.name}" (${request.platform}), device ${request.device.slice(0, 12)}` : `pairing request from "${request.name}" (${request.platform}), device ${request.device.slice(0, 12)}, role ${request.role}`);
      out(`confirmation code: ${request.code}`);
      let accept: boolean;
      const expected = flags['yes-code'];
      if (expected !== undefined && expected !== 'true') {
        accept = sameCode(expected, request.code);
        if (!accept) out(`--yes-code ${expected} does not match the code above; rejecting`);
      } else {
        const answer = await deps.ask('does the device show the same code? [y/N] ');
        if (answer === undefined) {
          out('no terminal to confirm on; pass --yes-code <code> instead. rejecting');
          accept = false;
        } else accept = /^y(es)?$/i.test(answer.trim());
      }
      const r = await call<{ accepted: boolean; device?: DeviceRow }>('setup.devices.confirm', { slot: p.slot, accept });
      if (r.accepted && r.device !== undefined) {
        out(r.device.kind === 'exec' ? `paired: exec node ${r.device.name} (${r.device.id.slice(0, 12)})` : `paired: ${r.device.name} (${r.device.id.slice(0, 12)}) as ${r.device.role}`);
        return 0;
      }
      out('pairing rejected');
      return 1;
    }
    default:
      out(
        [
          'usage: pi-always-on devices <command>',
          '  pair [--owner] [--yes-code CODE]   pair a device through the relay (--owner: full rights; first owner of a headless hub)',
          '  pair --exec NAME [--default]       pair a computer as exec node NAME (it runs `exec join <code>`); --default makes it the default exec',
          '  pair ... --auto [--json]           print a code that is accepted without confirmation and exit (hosted provisioning)',
          '  list                               show paired devices and their roles',
          '  revoke <id>                        revoke a device (id or unique prefix)',
          '  role <id> owner|member             change a device role',
        ].join('\n'),
      );
      return sub === undefined || sub === 'help' ? 0 : 2;
  }
}

async function resolveDevice(call: DevicesCliDeps['call'], raw: string): Promise<string | undefined> {
  const r = await call<{ devices: DeviceRow[] }>('setup.devices.list');
  const exact = r.devices.find((d) => d.id === raw);
  if (exact !== undefined) return exact.id;
  const hits = r.devices.filter((d) => d.id.startsWith(raw) && d.revokedAt === null);
  return hits.length === 1 ? hits[0]?.id : undefined;
}
