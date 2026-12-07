// 在执行节点本地直接运行内置插件的 Python 工具（D45）：给 ao-batch 读资料用（它是 exec 上的独立进程，不经 hub 同步插件，
// 直接用 bundle 里的 plugins/core-docs）。工作区 agent 调用插件工具走 P1 的 exec.tool.run（kernel/plugins/runtime.ts）。
// 与 exec.tool.run 一致：uv 先找 AO_UV、PATH、<home>/bin（Windows 再找 %LOCALAPPDATA%\ao-desk\bin），再找 ~/.local/bin；uv 缓存放 <home>/cache/uv（两条路共用已下载的依赖）。
// uv run --no-project [--python <版本>] --with <依赖>… python <插件目录>/<工具>.py；stdin 一个 JSON，stdout 一个 JSON。
// 工作目录与 AO_WORKSPACE 为工作区文件夹，AO_PLUGIN_DIR 为插件目录，AO_SETTINGS 为插件设置（JSON）。

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { findUv as findRuntimeUv, uvPythonEnv, uvToolEnv } from '../../kernel/plugins/runtime.ts';

export interface PluginToolSpec {
  name: string;
  run: { python?: string; deps?: string[]; python_version?: string; node?: string };
  risk?: 'read' | 'compute' | 'write';
  timeoutSec?: number;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  tools?: PluginToolSpec[];
}

export class PluginToolError extends Error {
  /** missing-uv：本机没有 uv；tool：工具自己报的错（参数不对等）；crash：非 JSON 输出、超时等。 */
  readonly kind: 'missing-uv' | 'tool' | 'crash' | 'timeout';
  constructor(kind: PluginToolError['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

export function readPluginManifest(dir: string): PluginManifest {
  const file = join(dir, 'plugin.json');
  if (!existsSync(file)) throw new PluginToolError('crash', `plugin manifest not found: ${file}`);
  return JSON.parse(readFileSync(file, 'utf8')) as PluginManifest;
}

/** 找 uv：AO_UV、PATH、<home>/bin、%LOCALAPPDATA%\ao-desk\bin（Windows）、~/.local/bin（uv 官方安装脚本的位置）、~/.cargo/bin。 */
export function findUv(env: NodeJS.ProcessEnv = process.env, aoHome?: string): string | undefined {
  const exe = process.platform === 'win32' ? 'uv.exe' : 'uv';
  const explicit = env['AO_UV'];
  if (explicit !== undefined && explicit.length > 0 && existsSync(explicit)) return explicit;
  const viaRuntime = aoHome === undefined ? undefined : findRuntimeUv(aoHome, env);
  if (viaRuntime !== undefined) return viaRuntime;
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(delimiter)) {
    if (dir.length > 0 && existsSync(join(dir, exe))) return join(dir, exe);
  }
  const home = env['HOME'] ?? env['USERPROFILE'] ?? homedir();
  for (const dir of [join(home, '.local', 'bin'), join(home, '.cargo', 'bin')]) if (existsSync(join(dir, exe))) return join(dir, exe);
  return undefined;
}

export interface RunToolOptions {
  pluginDir: string;
  tool: string;
  input: Record<string, unknown>;
  /** 工作区文件夹（绝对路径）：工具的工作目录，读写都限制在里面。 */
  workspace: string;
  env?: NodeJS.ProcessEnv;
  /** daemon 的 home：uv 缓存放 <home>/cache/uv，并在 <home>/bin 找 uv。 */
  aoHome?: string;
  settings?: Record<string, unknown>;
  timeoutMs?: number;
  /** stdout 上限（字节），默认 64 MB。 */
  maxOutputBytes?: number;
  /** 工具写到 stderr 的日志行。 */
  onLog?: (line: string) => void;
}

/** 运行插件的一个 Python 工具，返回它输出的 JSON。 */
/** 去掉模型 key（AO_LLM_API_KEY_*）后的环境。 */
export function withoutModelKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^AO_LLM_API_KEY_/i.test(k)));
}

export function runPluginTool(o: RunToolOptions): Promise<Record<string, unknown>> {
  const manifest = readPluginManifest(o.pluginDir);
  const spec = (manifest.tools ?? []).find((t) => t.name === o.tool);
  if (spec === undefined || spec.run.python === undefined) return Promise.reject(new PluginToolError('crash', `plugin ${manifest.id} has no python tool ${o.tool}`));
  const env = o.env ?? process.env;
  const uv = findUv(env, o.aoHome);
  if (uv === undefined) {
    return Promise.reject(new PluginToolError('missing-uv', `读取这类文件需要在这台电脑上安装 uv（https://docs.astral.sh/uv/ ，Windows：powershell -c "irm https://astral.sh/uv/install.ps1 | iex"）`));
  }
  const args = ['run', '--no-project', '--quiet'];
  if (spec.run.python_version !== undefined) args.push('--python', spec.run.python_version);
  for (const d of spec.run.deps ?? []) args.push('--with', d);
  args.push('python', join(o.pluginDir, spec.run.python));
  const timeoutMs = o.timeoutMs ?? (spec.timeoutSec ?? 300) * 1_000;
  const maxOut = o.maxOutputBytes ?? 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(uv, args, {
      cwd: o.workspace,
      env: {
        // 读资料的插件不调模型：hub 下发给批次的模型 key（AO_LLM_API_KEY_*）不带进插件进程
        ...withoutModelKeys(env),
        // 与 exec.tool.run 共用缓存与托管的 Python（uvToolEnv）；没有 home 时只设 UTF-8 输出
        ...(o.aoHome !== undefined ? { ...uvToolEnv(o.aoHome, env), ...(env['UV_CACHE_DIR'] === undefined ? {} : { UV_CACHE_DIR: env['UV_CACHE_DIR'] }) } : uvPythonEnv(env)),
        AO_WORKSPACE: o.workspace,
        AO_PLUGIN_DIR: o.pluginDir,
        AO_SETTINGS: JSON.stringify(o.settings ?? {}),
        AO_UV: uv,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let errTail = '';
    let pending = '';
    let killed: 'timeout' | 'size' | undefined;
    const timer = setTimeout(() => {
      killed = 'timeout';
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes > maxOut) {
        killed = 'size';
        child.kill('SIGKILL');
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      errTail = (errTail + s).slice(-4_000);
      pending += s;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const l of lines) if (l.trim().length > 0) o.onLog?.(l);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new PluginToolError('crash', `cannot start uv: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (pending.trim().length > 0) o.onLog?.(pending);
      if (killed === 'timeout') return reject(new PluginToolError('timeout', `${o.tool} timed out after ${Math.round(timeoutMs / 1000)}s`));
      if (killed === 'size') return reject(new PluginToolError('crash', `${o.tool} output exceeds ${maxOut} bytes`));
      const text = Buffer.concat(out).toString('utf8').trim();
      let json: unknown;
      try {
        json = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        return reject(new PluginToolError('crash', `${o.tool} printed non-JSON output (exit ${code}): ${text.slice(0, 200)} ${errTail.slice(-400)}`));
      }
      if (typeof json !== 'object' || json === null || Array.isArray(json)) {
        return reject(new PluginToolError('crash', `${o.tool} exited ${code} without a JSON result: ${errTail.slice(-600)}`));
      }
      const obj = json as Record<string, unknown>;
      if (code !== 0 || typeof obj['error'] === 'string') return reject(new PluginToolError('tool', String(obj['error'] ?? `${o.tool} exited ${code}`)));
      resolve(obj);
    });
    child.stdin.on('error', () => {
      // 子进程提前退出：结果由 close 处理
    });
    child.stdin.end(JSON.stringify(o.input));
  });
}
