// `ao setup feishu` 命令行：把 setup.ts 接到终端（二维码、提问、Ctrl+C 取消）和真实依赖（飞书 SDK、HTTP、daemon、lark-cli）。

import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../../kernel/common/config.ts';
import { fetchVia } from '../../kernel/net/proxy.ts';
import { ensureDaemon, stopDaemon, tryConnect } from '../daemon-control.ts';
import { httpFeishuAdmin } from './feishu-admin.ts';
import { encodeQr, renderQr } from './qr.ts';
import { runSetup, type Check, type DaemonControl, type LarkCli, type RegisterAppFn, type SetupOptions, type SetupResult, type SetupUi } from './setup.ts';

const hhmmss = (d = new Date()): string => d.toTimeString().slice(0, 8);

export const SETUP_USAGE = [
  'usage: ao setup feishu [--check | --add-scopes] [options]',
  '  (无参数)      扫一次码接好飞书：建应用（或复用 lark-cli 的应用）、写凭据和配置、建私有话题群、重启 daemon、验证收发',
  '  --check       只检查，不改任何东西（凭据、权限、话题群、daemon、长连接）',
  '  --add-scopes  扫一次码，只补缺的权限',
  '  --yes         不提问，全部按默认（复用 lark-cli 的应用、不申请读群消息）',
  '  --lark-cli use|skip   复用 / 不复用 lark-cli 已配置的应用',
  '  --group-msg | --no-group-msg   申请 / 不申请“读群里所有消息”（敏感权限）',
  '  --topics group|chat|thread|off  消息方式（默认 group：建私有话题群；chat：每个任务自动建一个普通群）',
  '  --no-menu     不设机器人菜单      --no-wait   不等你在飞书里回复',
  '  --qr-invert   浅色背景的终端用（二维码反色）',
].join('\n');

/** lark-cli（官方飞书 CLI）：只用它公开的命令，不读它的钥匙串。 */
export function larkCliRunner(bin = 'lark-cli'): LarkCli & { qrcode(url: string): Promise<string | undefined> } {
  const run = (args: string[]): Promise<string | undefined> =>
    new Promise((resolve) => {
      execFile(bin, args, { timeout: 10_000, maxBuffer: 1 << 20 }, (error, stdout) => resolve(error === null ? stdout : undefined));
    });
  return {
    async show() {
      const out = await run(['config', 'show']);
      if (out === undefined) return undefined;
      try {
        const j = JSON.parse(out) as { appId?: unknown; brand?: unknown };
        return typeof j.appId === 'string' && j.appId.startsWith('cli_') ? { appId: j.appId, ...(typeof j.brand === 'string' ? { brand: j.brand } : {}) } : undefined;
      } catch {
        return undefined;
      }
    },
    qrcode: (url) => run(['auth', 'qrcode', '--ascii', url]),
  };
}

/** 懒加载官方 SDK 的 registerApp（可选依赖）。 */
export const sdkRegisterApp: RegisterAppFn = async (opts) => {
  const name = '@larksuiteoapi/node-sdk';
  let mod: { registerApp?: RegisterAppFn; default?: { registerApp?: RegisterAppFn } };
  try {
    mod = (await import(name)) as typeof mod;
  } catch (error) {
    throw new Error(`需要可选依赖 ${name}（npm i ${name}）：${error instanceof Error ? error.message : String(error)}`);
  }
  const fn = mod.registerApp ?? mod.default?.registerApp;
  if (fn === undefined) throw new Error(`${name} 版本太旧，没有 registerApp（需要 ≥ 1.60）`);
  return fn(opts);
};

export function localDaemon(home: string): DaemonControl {
  const role = (): string => {
    try {
      return loadConfig(home).roles[0] ?? 'hub';
    } catch {
      return 'hub';
    }
  };
  return {
    async running() {
      const peer = await tryConnect(home, role());
      peer?.close();
      return peer !== undefined;
    },
    async restart() {
      const r = await stopDaemon(home, role());
      if (r !== undefined && !r.stopped) throw new Error(`旧的 daemon（pid ${r.pid}）30 秒内没有退出`);
      const peer = await ensureDaemon(home, role());
      peer.close();
    },
  };
}

/** 二维码的终端文字（放不下时返回 undefined）。 */
export function qrLines(url: string, maxWidth: number, invert = false): string[] | undefined {
  try {
    const lines = renderQr(encodeQr(url, { ecc: 'L' }), { quiet: 2, invert });
    return lines[0]!.length <= maxWidth ? lines : undefined;
  } catch {
    return undefined;
  }
}

export function summaryLines(result: SetupResult, mode: string, elapsedMs: number): string[] {
  const mark = (c: Check): string => (c.status === 'ok' ? '✓' : c.status === 'fail' ? '✗' : c.status === 'warn' ? '!' : '-');
  const width = Math.max(4, ...result.checks.map((c) => c.name.length * 2));
  const out = ['', '结果：'];
  for (const c of result.checks) {
    out.push(`  ${mark(c)} ${c.name}${' '.repeat(Math.max(1, width - c.name.length * 2 + 1))}${c.detail}`);
    if (c.fix !== undefined && c.status !== 'ok') out.push(`    ${' '.repeat(width)}修复：${c.fix}`);
  }
  if (result.changed.length > 0) out.push('', `改动的文件：${[...new Set(result.changed)].join('、')}`);
  const n = (s: Check['status']): number => result.checks.filter((c) => c.status === s).length;
  const secs = Math.round(elapsedMs / 1000);
  const dur = secs >= 60 ? `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, '0')}s` : `${secs}s`;
  out.push(`=== ao setup feishu${mode === 'setup' ? '' : ` ${mode}`} ${result.ok ? 'SUCCEEDED' : 'FAILED'} | ✓${n('ok')} ✗${n('fail')} !${n('warn')} | ${dur}${result.reason === undefined ? '' : ` | ${result.reason}`} ===`);
  return out;
}

export function setupOptionsFromFlags(flags: Record<string, string>): SetupOptions | string {
  const mode = flags['check'] === 'true' ? 'check' : flags['add-scopes'] === 'true' ? 'add-scopes' : 'setup';
  const opts: SetupOptions = { mode };
  if (flags['yes'] === 'true' || flags['y'] === 'true') opts.yes = true;
  const lc = flags['lark-cli'];
  if (lc !== undefined) {
    if (lc !== 'use' && lc !== 'skip') return '--lark-cli 只能是 use 或 skip';
    opts.larkCli = lc;
  }
  if (flags['group-msg'] === 'true') opts.groupMsg = true;
  if (flags['no-group-msg'] === 'true') opts.groupMsg = false;
  const t = flags['topics'];
  if (t !== undefined) {
    if (t !== 'group' && t !== 'chat' && t !== 'thread' && t !== 'off') return '--topics 只能是 group、chat、thread 或 off';
    opts.topics = t;
  }
  if (flags['no-menu'] === 'true') opts.menu = false;
  if (flags['no-wait'] === 'true') opts.waitReply = false;
  return opts;
}

/** 可以用 ao setup <渠道> 接好的渠道（渠道本身是可选的，见 kernel/channels/registry.ts）。 */
export const SETUP_CHANNELS: Readonly<Record<string, string>> = { feishu: '扫一次码接好飞书' };

/** `ao setup` 不带渠道或渠道不认识时的提示；undefined 表示可以继续。 */
export function setupChannelError(channel: string | undefined, prefix = 'ao'): string | undefined {
  if (channel !== undefined && SETUP_CHANNELS[channel] !== undefined) return undefined;
  const list = Object.entries(SETUP_CHANNELS).map(([k, v]) => `  ${prefix} setup ${k}   ${v}`).join('\n');
  return `${channel === undefined ? '要接哪个渠道？' : `不认识的渠道“${channel}”。`}渠道都是可选的；现在支持：\n${list}`;
}

/** `ao setup feishu …` 的入口：返回退出码。 */
export async function setupCommand(home: string, flags: Record<string, string>): Promise<number> {
  if (flags['help'] === 'true') {
    process.stdout.write(`${SETUP_USAGE}\n`);
    return 0;
  }
  const opts = setupOptionsFromFlags(flags);
  if (typeof opts === 'string') {
    process.stdout.write(`${opts}\n${SETUP_USAGE}\n`);
    return 2;
  }
  const started = Date.now();
  const out = (line: string): void => void process.stdout.write(`${line}\n`);
  const tz = (() => {
    const m = -new Date().getTimezoneOffset();
    return `${m >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(m) / 60)).padStart(2, '0')}:${String(Math.abs(m) % 60).padStart(2, '0')}`;
  })();
  const now = new Date();
  out(`=== ao setup feishu start ${now.toISOString().slice(0, 10)} ${hhmmss(now)} ${tz} | mode=${opts.mode} | home=${home} ===`);
  const interactive = process.stdin.isTTY === true && opts.yes !== true;
  const larkCli = larkCliRunner();
  const ctl = new AbortController();
  let sigints = 0;
  const onSigint = (): void => {
    sigints += 1;
    if (sigints > 1) process.exit(130);
    out(`${hhmmss()} [setup] 收到 Ctrl+C，正在停下（再按一次立即退出）…`);
    ctl.abort();
  };
  process.on('SIGINT', onSigint);
  const ask = async (q: string): Promise<string | undefined> => {
    if (!interactive) return undefined;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(q);
    } finally {
      rl.close();
    }
  };
  const ui: SetupUi = {
    log: (stage, text) => out(`${hhmmss()} [${stage}] ${text}`),
    showQr: (url) => {
      const width = process.stdout.columns ?? 80;
      const lines = qrLines(url, width, flags['qr-invert'] === 'true');
      if (lines !== undefined) out(['', ...lines, ''].join('\n'));
      else {
        out(`（终端宽 ${width} 列，放不下二维码：把窗口拉宽后重新运行，或直接在浏览器 / 飞书里打开下面的链接）`);
        void larkCli.qrcode(url).then((ascii) => {
          if (ascii !== undefined && ascii.split('\n')[0]!.length <= width) out(ascii);
        });
      }
      out(`链接：${url}`);
    },
    confirm: async (q, def) => {
      const a = await ask(`${q} ${def ? '[Y/n]' : '[y/N]'} `);
      if (a === undefined || a.trim() === '') return def;
      return /^(y|yes|是|好|1)$/i.test(a.trim());
    },
    input: (q) => ask(`${q}\n> `),
  };
  let fetchImpl: typeof fetch = fetch;
  try {
    const proxy = loadConfig(home).proxy;
    fetchImpl = fetchVia(() => proxy);
  } catch {
    // 配置有问题时 setup 自己会报
  }
  let result: SetupResult;
  try {
    result = await runSetup(
      {
        home,
        registerApp: sdkRegisterApp,
        admin: (appId, secret) => httpFeishuAdmin(appId, secret, fetchImpl),
        daemon: localDaemon(home),
        larkCli,
        ui,
        signal: ctl.signal,
        env: process.env,
      },
      interactive || opts.yes === true ? opts : { ...opts, yes: true },
    );
  } finally {
    process.off('SIGINT', onSigint);
  }
  for (const line of summaryLines(result, opts.mode, Date.now() - started)) out(line);
  return result.exitCode;
}
