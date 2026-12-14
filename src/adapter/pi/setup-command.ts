// `/ao setup`：在 pi 里跑和 `ao setup` 相同的流程。二维码和进度显示在编辑框上方的小部件里，Esc 取消等待。

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { loadClientConfig, loadConfig } from '../../kernel/common/config.ts';
import { fetchVia } from '../../kernel/net/proxy.ts';
import { larkCliRunner, localDaemon, qrLines, sdkRegisterApp, setupOptionsFromFlags, summaryLines, SETUP_USAGE } from '../../runtime/setup/cli-setup.ts';
import { httpFeishuAdmin } from '../../runtime/setup/feishu-admin.ts';
import { runSetup, type SetupUi } from '../../runtime/setup/setup.ts';

/** `--check --topics thread` 这类参数 → flags。 */
export function parseSetupArgs(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=', 2);
    if (k === undefined) continue;
    if (v !== undefined) flags[k] = v;
    else if (args[i + 1] !== undefined && !args[i + 1]!.startsWith('--') && ['topics', 'lark-cli'].includes(k)) flags[k] = args[++i]!;
    else flags[k] = 'true';
  }
  return flags;
}

export async function piSetupCommand(ctx: ExtensionContext, home: string, args: string[]): Promise<void> {
  const flags = parseSetupArgs(args);
  if (flags['help'] === 'true') {
    ctx.ui.notify(SETUP_USAGE.replace(/ao setup/g, '/ao setup'), 'info');
    return;
  }
  const remote = loadClientConfig(home).hub;
  if (remote !== undefined) {
    ctx.ui.notify(`这台电脑连的是远程 hub（${remote.ssh}）。飞书在运行 hub 的那台机器上配置：在那台机器上运行 ao setup。`, 'error');
    return;
  }
  const parsed = setupOptionsFromFlags(flags);
  if (typeof parsed === 'string') {
    ctx.ui.notify(`${parsed}\n${SETUP_USAGE}`, 'error');
    return;
  }
  const opts = ctx.hasUI ? parsed : { ...parsed, yes: true };
  const started = Date.now();
  const log: string[] = [];
  let qr: string[] = [];
  let dialog = false;
  const ctl = new AbortController();
  const render = (): void => {
    if (!ctx.hasUI) return;
    ctx.ui.setWidget('ao-setup', [`ao setup${opts.mode === 'setup' ? '' : ` --${opts.mode}`}（Esc 取消等待）`, ...qr, ...log.slice(-10)]);
  };
  const stopInput = ctx.hasUI
    ? ctx.ui.onTerminalInput((data) => {
        if (dialog || data !== '\x1b') return undefined;
        ctl.abort();
        log.push('已请求取消…');
        render();
        return { consume: true };
      })
    : () => {};
  const ui: SetupUi = {
    log: (stage, text) => {
      log.push(`${new Date().toTimeString().slice(0, 8)} [${stage}] ${text}`);
      render();
    },
    showQr: (url) => {
      const lines = qrLines(url, Math.max(40, (process.stdout.columns ?? 80) - 2), flags['qr-invert'] === 'true');
      qr = [...(lines ?? ['（窗口太窄，放不下二维码：拉宽窗口，或直接打开下面的链接）']), `链接：${url}`];
      render();
    },
    hideQr: () => {
      qr = [];
      render();
    },
    confirm: async (q, def) => {
      if (!ctx.hasUI) return def;
      dialog = true;
      try {
        return await ctx.ui.confirm('ao setup', q);
      } finally {
        dialog = false;
      }
    },
    input: async (q) => {
      if (!ctx.hasUI) return undefined;
      dialog = true;
      try {
        return await ctx.ui.input(q);
      } finally {
        dialog = false;
      }
    },
  };
  let fetchImpl: typeof fetch = fetch;
  try {
    const proxy = loadConfig(home).proxy;
    fetchImpl = fetchVia(() => proxy);
  } catch {
    // 配置有问题时 setup 自己会报
  }
  render();
  try {
    const result = await runSetup(
      { home, registerApp: sdkRegisterApp, admin: (id, secret) => httpFeishuAdmin(id, secret, fetchImpl), daemon: localDaemon(home), larkCli: larkCliRunner(), ui, signal: ctl.signal, env: process.env },
      opts,
    );
    ctx.ui.notify(summaryLines(result, opts.mode, Date.now() - started).join('\n').trim(), result.ok ? 'info' : 'error');
  } finally {
    stopInput();
    if (ctx.hasUI) ctx.ui.setWidget('ao-setup', undefined);
  }
}
