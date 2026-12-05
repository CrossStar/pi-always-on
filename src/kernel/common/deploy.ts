// 远端 bundle 部署（design.md §16.2）：按 sha256 安装到 <home>/runtime/<sha>/，已存在则跳过。
// 通过系统 ssh 传输 tar 流；不保存凭据。

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface RemoteSpec {
  host: string;
  /** 远端 service root（可含 ~）。 */
  home: string;
  /** 远端 node：绝对路径或 "auto"。 */
  node: string;
}

export function bundleSha(distDir: string): string {
  return readFileSync(join(distDir, 'BUNDLE_SHA256'), 'utf8').trim();
}

/** 把一段 POSIX shell 脚本包成 `bash -lc '<script>'`，以便使用登录 shell 的 PATH（moon 的 node 在 ~/.local/node）。 */
export function loginShell(script: string): string {
  return `bash -lc ${posixQuote(script)}`;
}

export function posixQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function remotePath(home: string, ...parts: string[]): string {
  // 保留 ~ 由远端 shell 展开
  return [home.replace(/\/$/, ''), ...parts].join('/');
}

function runSsh(host: string, command: string, input?: NodeJS.ReadableStream): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn('ssh', ['-o', 'BatchMode=yes', host, command], { stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    p.stdout?.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    p.stderr?.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    p.once('error', reject);
    p.once('exit', (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined && p.stdin !== null) input.pipe(p.stdin);
  });
}

/** 确保远端已安装当前 bundle，返回远端 cli.mjs 路径。 */
export async function ensureRemoteBundle(remote: RemoteSpec, distDir: string, log: (line: string) => void = () => {}): Promise<string> {
  const sha = bundleSha(distDir);
  const dir = remotePath(remote.home, 'runtime', sha);
  const marker = `${dir}/BUNDLE_SHA256`;
  const check = await runSsh(remote.host, loginShell(`test -f ${marker} && echo present || echo missing`));
  if (check.code !== 0) throw new Error(`ssh ${remote.host} failed: ${check.stderr.trim().slice(-300)}`);
  if (check.stdout.trim() !== 'present') {
    log(`[deploy] ${remote.host}: installing bundle ${sha.slice(0, 12)} → ${dir}`);
    // 本地侧只用 tar（Windows 10+ 自带 System32\tar.exe），不依赖 POSIX shell；远端解包由远端 bash 完成
    const tar = spawn('tar', ['-C', distDir, '-czf', '-', '.'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    let tarError: Error | undefined;
    tar.once('error', (error) => {
      tarError = error; // 例如本机没有 tar；stdout 会结束，远端解包随之失败
    });
    const tmp = `${dir}.tmp-$$`;
    const install = await runSsh(
      remote.host,
      loginShell(`umask 077 && mkdir -p ${tmp} && tar -xzf - -C ${tmp} && test "$(cat ${tmp}/BUNDLE_SHA256)" = ${sha} && mv ${tmp} ${dir} || { rm -rf ${tmp}; exit 1; }`),
      tar.stdout,
    );
    if (install.code !== 0 || tarError !== undefined) {
      const why = tarError !== undefined ? `local tar failed: ${tarError.message}` : install.stderr.trim().slice(-300);
      throw new Error(`bundle install on ${remote.host} failed: ${why}`);
    }
    log(`[deploy] ${remote.host}: bundle ${sha.slice(0, 12)} installed`);
    // 只保留最近 3 个版本（正在运行的旧版本进程已把代码载入内存，删除目录不影响它）
    await runSsh(remote.host, loginShell(`cd ${remotePath(remote.home, 'runtime')} && ls -1dt */ 2>/dev/null | tail -n +4 | xargs -r rm -rf`));
  }
  return `${dir}/runtime/cli.mjs`;
}

/** 远端 bridge 命令：连接（必要时启动）远端角色进程，并把 stdio 接到它的 socket。 */
export function remoteBridgeCommand(remote: RemoteSpec, cliPath: string, role: string): string {
  const node = remote.node === 'auto' ? 'node' : posixQuote(remote.node);
  return loginShell(`exec ${node} --disable-warning=ExperimentalWarning ${cliPath} bridge --role ${role} --home ${remote.home}`);
}

/** agent 宿主需要的外部依赖（bundle 不包含它们）；版本与本机安装一致。 */
export const AGENT_PACKAGES = ['@earendil-works/pi-durable', '@earendil-works/pi-ai', '@earendil-works/chord', '@earendil-works/pi-schema'];

export function localPackageVersions(packageRoot: string, names: readonly string[] = AGENT_PACKAGES): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    try {
      out[name] = (JSON.parse(readFileSync(join(packageRoot, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;
    } catch {
      // 本机没装这个可选依赖
    }
  }
  return out;
}

/**
 * 在远端 <home>/runtime/node_modules 安装 agent 宿主的依赖（各版本 bundle 共享）。
 * Node 从 runtime/<sha>/runtime/chunks/ 向上解析，能找到这里。已是相同版本时跳过。
 */
export async function ensureRemoteAgentDeps(remote: RemoteSpec, versions: Record<string, string>, log: (line: string) => void = () => {}): Promise<void> {
  const specs = Object.entries(versions).map(([n, v]) => `${n}@${v}`);
  if (specs.length === 0) throw new Error('agent dependencies are not installed locally; install the optional dependencies first');
  const dir = remotePath(remote.home, 'runtime');
  const want = specs.sort().join(' ');
  const check = await runSsh(remote.host, loginShell(`cat ${dir}/.agent-deps 2>/dev/null`));
  if (check.stdout.trim() === want) return;
  log(`[deploy] ${remote.host}: installing agent dependencies (${specs.join(', ')})`);
  const r = await runSsh(
    remote.host,
    loginShell(`umask 077 && mkdir -p ${dir} && cd ${dir} && npm install --no-audit --no-fund --omit=dev --prefix . ${specs.map(posixQuote).join(' ')} >/dev/null && printf '%s' ${posixQuote(want)} > .agent-deps`),
  );
  if (r.code !== 0) throw new Error(`agent dependency install on ${remote.host} failed: ${r.stderr.trim().slice(-300)}`);
  log(`[deploy] ${remote.host}: agent dependencies installed`);
}
