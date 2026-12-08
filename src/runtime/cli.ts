// pi-always-on 命令行：daemon / start / stop / status / bridge（design.md §16）。

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { connect } from 'node:net';
import { defaultHome, expandHome, loadConfig } from '../kernel/common/config.ts';
import { connectLocal, socketAddress, type RpcPeer } from '../kernel/rpc/peer.ts';
import { hhmmss, makeLogger, startDaemon } from './daemon.ts';
import { currentBundleSha, runtimePaths } from './paths.ts';
import { findNode } from './node-path.ts';

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? '';
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (k === undefined) continue;
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] !== undefined && !(argv[i + 1] ?? '').startsWith('--')) flags[k] = argv[++i] ?? '';
      else flags[k] = 'true';
    } else positional.push(a);
  }
  return { positional, flags };
}

async function tryConnect(home: string, role: string): Promise<RpcPeer | undefined> {
  try {
    return await connectLocal(socketAddress(home, role));
  } catch {
    return undefined;
  }
}

/** 确保 daemon 已运行（以分离进程启动），返回到指定角色的连接。 */
export async function ensureDaemon(home: string, role: string, timeoutMs = 15_000): Promise<RpcPeer> {
  const existing = await tryConnect(home, role);
  if (existing !== undefined) return existing;
  mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 });
  const out = openSync(join(home, 'logs', 'daemon.log'), 'a', 0o600);
  const child = spawn(findNode(), ['--disable-warning=ExperimentalWarning', runtimePaths().cli, 'daemon', '--home', home], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  closeSync(out); // 子进程已持有自己的副本
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const peer = await tryConnect(home, role);
    if (peer !== undefined) return peer;
  }
  throw new Error(`daemon did not start within ${timeoutMs}ms; see ${join(home, 'logs', 'daemon.log')}`);
}

async function main(argv: string[]): Promise<number> {
  const { positional, flags } = parseFlags(argv);
  const command = positional[0] ?? 'help';
  const home = flags['home'] !== undefined ? resolve(expandHome(flags['home'])) : defaultHome();
  switch (command) {
    case 'daemon': {
      // --log [FILE]：日志（含 stderr）追加写到文件（默认 <home>/logs/daemon.log），供桌面应用这类直接拉起 daemon、不接管 stdout 的调用方
      if (flags['log'] !== undefined) redirectOutput(flags['log'] === 'true' ? join(home, 'logs', 'daemon.log') : resolve(flags['log']));
      const log = makeLogger();
      let daemon;
      try {
        daemon = await startDaemon(home, log);
      } catch (error) {
        log(`[daemon] FAILED to start: ${error instanceof Error ? error.message : String(error)}`);
        log('=== pi-always-on daemon FAILED ===');
        return 1;
      }
      await new Promise<void>((resolve) => {
        const stop = (sig: string): void => void daemon.shutdown(sig).then(resolve);
        process.once('SIGTERM', () => stop('SIGTERM'));
        process.once('SIGINT', () => stop('SIGINT'));
        process.once('SIGHUP', () => stop('SIGHUP'));
        const orig = daemon.shutdown;
        daemon.shutdown = async (reason) => {
          await orig(reason);
          resolve();
        };
      });
      return 0;
    }
    case 'start': {
      const cfg = loadConfig(home);
      const peer = await ensureDaemon(home, cfg.roles[0] ?? 'hub');
      const info = await peer.call('daemon.info');
      process.stdout.write(`${JSON.stringify(info)}\n`);
      peer.close();
      return 0;
    }
    case 'stop': {
      const cfg = loadConfig(home);
      const peer = await tryConnect(home, cfg.roles[0] ?? 'hub');
      if (peer === undefined) {
        process.stdout.write('daemon not running\n');
        return 0;
      }
      const { pid } = await peer.call<{ pid: number }>('daemon.info');
      await peer.call('daemon.shutdown');
      peer.close();
      // 等进程真正退出（锁随之释放），否则紧接着的 start 会因锁仍被占用而失败
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100));
      if (pidAlive(pid)) {
        process.stdout.write(`daemon (pid ${pid}) still running after 30s; see ${join(home, 'logs', 'daemon.log')}\n`);
        return 1;
      }
      process.stdout.write(`daemon stopped (pid ${pid})\n`);
      return 0;
    }
    case 'status': {
      const cfg = loadConfig(home);
      for (const role of cfg.roles) {
        const peer = await tryConnect(home, role);
        if (peer === undefined) {
          process.stdout.write(`${role}: not running\n`);
          continue;
        }
        const info = await peer.call(role === 'hub' ? 'hub.info' : role === 'agent' ? 'agent.info' : 'exec.info');
        process.stdout.write(`${role}: ${JSON.stringify(info)}\n`);
        if (role === 'hub') process.stdout.write(`peers: ${JSON.stringify(await peer.call('peers.list'))}\n`);
        peer.close();
      }
      return 0;
    }
    case 'notify-test': {
      const peer = await tryConnect(home, 'hub');
      if (peer === undefined) {
        process.stdout.write('hub not running; run `pi-always-on start` first\n');
        return 1;
      }
      const r = await peer.call<{ channels: string[] }>('channels.test', { text: positional.slice(1).join(' ') || 'pi-always-on 渠道测试', topic: flags['topic'] === 'true', sample: flags['sample'] === 'true', question: flags['question'] === 'true' });
      peer.close();
      process.stdout.write(`queued test message for channels: ${r.channels.join(', ') || '(none)'}\n`);
      return 0;
    }
    case 'gateway': {
      // 本机网关（gateway.md）：显示地址与调试页链接；令牌只放在 URL 片段里，不会发给服务器
      const file = join(home, 'gateway.json');
      if (!existsSync(file)) {
        process.stdout.write('gateway not running; set "gateway": { "enabled": true } in config.json and restart the daemon\n');
        return 1;
      }
      const info = JSON.parse(readFileSync(file, 'utf8')) as { url: string; token: string; pid: number; api: number };
      const http = info.url.replace(/^ws:/, 'http:').replace(/\/v\d+$/, '');
      process.stdout.write(`url:  ${info.url} (api ${info.api}, pid ${info.pid})\ndemo: ${http}/demo${flags['token'] === 'true' ? `#token=${info.token}` : '  (add --token to include the token in the link)'}\n`);
      return 0;
    }
    case 'devices': {
      // 设备配对（T1）：经本机 hub socket，pi 级调用方
      const { devicesCommand } = await import('./devices-cli.ts');
      const sub = positional[1];
      if (sub !== 'pair' && sub !== 'list' && sub !== 'revoke' && sub !== 'role') {
        return devicesCommand(sub, [], flags, { call: () => Promise.reject(new Error('no hub')), out: (line) => process.stdout.write(`${line}\n`), ask: async () => undefined });
      }
      const peer = await tryConnect(home, 'hub');
      if (peer === undefined) {
        process.stdout.write('hub not running; run `pi-always-on start` first\n');
        return 1;
      }
      const { createInterface } = await import('node:readline/promises');
      try {
        return await devicesCommand(sub, positional.slice(2), flags, {
          call: (method, params, timeoutMs) => peer.call(method, params, timeoutMs === undefined ? {} : { timeoutMs }),
          out: (line) => process.stdout.write(`${line}\n`),
          ask: async (question) => {
            if (!process.stdin.isTTY) return undefined;
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            try {
              return await rl.question(question);
            } finally {
              rl.close();
            }
          },
        });
      } finally {
        peer.close();
      }
    }
    case 'agent': {
      const { agentCommand } = await import('./agent-cli.ts');
      return agentCommand(positional[1], flags, home);
    }
    case 'exec':
      return execCommand(positional[1], positional.slice(2), flags, home);
    case 'bridge': {
      // stdio ↔ 本机角色 socket；由远端 ssh 调用
      const role = flags['role'] ?? 'exec';
      // 远端第一次被拉起时没有配置：只启用被请求的角色（避免在执行节点上也起一个 hub）
      const configPath = join(home, 'config.json');
      if (!existsSync(configPath)) {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        writeFileSync(configPath, `${JSON.stringify({ roles: [role], origin: hostname().split('.')[0] }, null, 2)}\n`, { mode: 0o600 });
      }
      let peer = await ensureDaemon(home, role);
      // 升级：hub 部署了新 bundle，但远端还跑着旧版本的 daemon。让旧进程退出，换成本 bundle 的 daemon。
      // exec 重启是安全的：作业由独立的 ao-exec 进程托管，状态在数据库里。
      const mine = currentBundleSha();
      const info = await peer.call<{ bundle?: string; pid: number }>('daemon.info').catch(() => undefined);
      if (mine !== undefined && info !== undefined && info.bundle !== mine) {
        process.stderr.write(`${hhmmss()} [bridge] restarting ${role} daemon pid ${info.pid}: bundle ${String(info.bundle ?? 'unknown').slice(0, 12)} -> ${mine.slice(0, 12)}\n`);
        await peer.call('daemon.shutdown').catch(() => undefined);
        peer.close();
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && pidAlive(info.pid)) await new Promise((r) => setTimeout(r, 100));
        peer = await ensureDaemon(home, role);
      }
      peer.close();
      const socket = connect(socketAddress(home, role));
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', reject);
      });
      process.stdin.pipe(socket);
      socket.pipe(process.stdout);
      await new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        process.stdin.once('end', () => socket.end());
      });
      return 0;
    }
    default:
      process.stdout.write(
        [
          'usage: pi-always-on <command> [--home DIR]',
          '  daemon [--log [FILE]]  run roles in the foreground; --log appends output to FILE (default <home>/logs/daemon.log)',
          '  start    start the daemon in the background if needed',
          '  stop     ask the daemon to stop',
          '  status   show role status and peers',
          '  notify-test [TEXT] [--topic | --sample]  test message to every channel; --topic: two into one task topic; --sample: example job cards and a real daily report; --question: two example agent questions to answer',
          '  bridge   --role ROLE: connect stdio to a role (used over ssh)',
          '  gateway [--token]  show the local gateway address and the /demo page link',
          '  devices pair [--owner] [--yes-code CODE] | list | revoke <id> | role <id> owner|member   paired devices (relay)',
          '  agent doctor [--probe]          check this machine can host the background agent',
          '  agent install --hub <ssh>       configure the agent role (mode B) and register a user service',
          '  devices pair [--owner] [--exec NAME [--default]]  (hub) pair a device or, with --exec, a computer as exec node NAME',
          '  devices list | revoke ID | role ID owner|member   (hub) paired devices and exec nodes',
          "  exec join '<alwayson://pair?...>' [--name NAME]  (computer) pair this computer as an exec node and start it",
          '  exec status                              (computer) show the exec node pairing',
          '',
        ].join('\n'),
      );
      return command === 'help' ? 0 : 2;
  }
}

/**
 * node:sqlite 在 Node 22/24 上会打印 ExperimentalWarning，每条命令都带两行噪音。
 * 警告经 process.nextTick 派发，这里（模块求值时、同步）替换监听器即可只过滤这一条。
 */
export function silenceSqliteWarning(): void {
  const listeners = process.listeners('warning');
  process.removeAllListeners('warning');
  process.on('warning', (w) => {
    if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
    if (listeners.length > 0) for (const l of listeners) l(w);
    else process.stderr.write(`${w.name}: ${w.message}\n`);
  });
}

const invokedDirectly = process.argv[1] !== undefined && /cli\.(mjs|ts)$/.test(process.argv[1]);
if (invokedDirectly) silenceSqliteWarning();
// 输出被管道截断（例如 `ao status | head -1`）时安静退出，而不是抛 EPIPE
if (invokedDirectly) process.stdout.on('error', (error: NodeJS.ErrnoException) => process.exit(error.code === 'EPIPE' ? 0 : 1));
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${hhmmss()} [cli] ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}

/** 把 stdout / stderr 改为同步追加写到文件（日志行不丢、不会因为没人读管道而阻塞）。 */
function redirectOutput(file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, 'a', 0o600);
  for (const stream of [process.stdout, process.stderr]) {
    stream.write = ((chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void), cb?: (error?: Error | null) => void): boolean => {
      try {
        writeSync(fd, typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk);
      } catch {
        // 磁盘满等：丢掉这一行，不让日志拖垮 daemon
      }
      const done = typeof encoding === 'function' ? encoding : cb;
      done?.();
      return true;
    }) as typeof stream.write;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// 执行节点（T3）：电脑上的命令

/** 电脑上：`exec join '<uri>' [--name NAME]`、`exec status`。 */
async function execCommand(sub: string | undefined, args: string[], flags: Record<string, string>, home: string): Promise<number> {
  const { execNodePath, joinHub, loadExecNodeState } = await import('../kernel/relay/exec-node.ts');
  if (sub === 'status') {
    const st = loadExecNodeState(home);
    if (st === undefined) {
      process.stdout.write(`not paired (no ${execNodePath(home)}); run \`exec join '<code>'\`\n`);
      return 1;
    }
    const running = await tryConnect(home, 'exec');
    running?.close();
    process.stdout.write(`exec node "${st.name}" → hub ${st.hub.name} (${st.hub.id.slice(0, 12)}) via ${st.relay}; paired ${new Date(st.pairedAt).toLocaleString()}; daemon ${running === undefined ? 'not running' : 'running'}\n`);
    return 0;
  }
  if (sub !== 'join' || args[0] === undefined) {
    process.stdout.write("usage: exec join '<alwayson://pair?...>' [--name NAME] | exec status\n");
    return 2;
  }
  const name = flags['name'] !== undefined && flags['name'] !== 'true' ? flags['name'] : (hostname().split('.')[0] ?? 'pc');
  const { webSocketVia } = await import('../kernel/net/proxy.ts');
  const cfg = loadConfig(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  process.stdout.write('connecting to the relay…\n');
  const state = await joinHub({
    home,
    uri: args[0],
    name,
    createSocket: webSocketVia(() => cfg.relay?.proxy ?? cfg.proxy),
    onCode: (code) => process.stdout.write(`Confirmation code ${code}. Check that the hub shows the same code and confirm there.\n`),
  });
  process.stdout.write(`paired as exec node "${state.name}" of hub ${state.hub.name}; pairing saved in ${execNodePath(home)}\n`);
  // 这台电脑只担任执行节点（配置里没写角色时）：不在电脑上再起一个 hub
  const configPath = join(home, 'config.json');
  const raw = (existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {}) as { roles?: string[]; origin?: string };
  if (raw.roles === undefined || !raw.roles.includes('exec')) {
    raw.roles = raw.roles === undefined ? ['exec'] : [...raw.roles, 'exec'];
    raw.origin ??= state.name;
    writeFileSync(configPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`roles set to ${raw.roles.join(', ')} in ${configPath}\n`);
  }
  // 重启本机 daemon，让它读到新的配对并连上 hub
  const role = loadConfig(home).roles[0] ?? 'exec';
  const running = await tryConnect(home, role);
  if (running !== undefined) {
    const info = await running.call<{ pid: number }>('daemon.info').catch(() => undefined);
    await running.call('daemon.shutdown').catch(() => undefined);
    running.close();
    const deadline = Date.now() + 30_000;
    while (info !== undefined && Date.now() < deadline && pidAlive(info.pid)) await new Promise((r) => setTimeout(r, 100));
  }
  const peer = await ensureDaemon(home, role);
  peer.close();
  process.stdout.write(`exec node started; it reconnects to the hub on its own (log: ${join(home, 'logs', 'daemon.log')})\n`);
  return 0;
}
