// 插件工具运行时（执行节点侧；ao-desk design/plugins.md §3 C2，D44）。
// - 插件文件由 hub 按内容哈希同步过来：<exec home>/plugins/<id>/<hash>/（exec.plugin.status / exec.plugin.put；
//   put 可分多次，每次一批文件的 base64，最后一次 done=true 时核对哈希再原子改名到位）。
// - exec.tool.run：Python 工具用 uv（`uv run --no-project [--python <ver>] --with <dep>… python <file>`，uv 在 PATH 或 <home>/bin），
//   Node 工具用本进程的 node；stdin 是输入 JSON，stdout 是输出 JSON（整段或最后一行），stderr 进日志文件并返回末尾；
//   工作目录是工作区文件夹；超时杀整个进程树；stdout 上限 8 MB；环境变量只留最少的几项，另给 AO_WORKSPACE、AO_PLUGIN_DIR、AO_SETTINGS；
//   uv 缓存放在 <exec home>/cache/uv，反复运行不重新下载依赖。
// 内核模块：不依赖领域包；本地 exec、ssh bridge 与中继执行节点用同一张 handler 表。

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync, type WriteStream } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import Schema from 'typebox/schema';
import { RpcError, RpcErrorCode, type Handler } from '../rpc/peer.ts';
import { DEFAULT_TIMEOUT_SEC, loadManifest, MAX_TIMEOUT_SEC, pluginFiles, pluginPathProblem, PLUGIN_ID, type PluginManifest, type PluginTool } from './manifest.ts';

/** stdout 上限（字节）。 */
export const MAX_TOOL_OUTPUT_BYTES = 8 * 1024 * 1024;
const STDERR_TAIL_BYTES = 4_000;
const STDERR_LOG_BYTES = 1024 * 1024;
const HASH = /^[0-9a-f]{24}$/;
const UPLOAD = /^[A-Za-z0-9_-]{1,40}$/;
/** 传给工具的环境变量（其余不传；UV_* 另外整体保留）。 */
const ENV_KEEP = [
  'PATH', 'Path', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'APPDATA', 'LOCALAPPDATA', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Windows：Python 与常用库会读这些（平台信息、CPU 数、用户目录）
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'HOMEDRIVE', 'HOMEPATH', 'PROGRAMDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'ALLUSERSPROFILE', 'PUBLIC', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
];

export interface PluginRuntimeConfig {
  /** exec daemon 的 home。 */
  home: string;
  /** 运行 node 工具的 node（默认本进程）。 */
  node?: string;
  /** 找 uv 与组装子进程环境用（默认 process.env；测试可改 PATH 模拟没有 uv）。 */
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
  log?: (line: string) => void;
}

export interface ToolRunRequest {
  plugin: string;
  hash: string;
  tool: string;
  input: unknown;
  /** 工作区文件夹（绝对路径，必须存在）。 */
  cwd: string;
  timeoutSec?: number;
  settings?: Record<string, unknown>;
}

export interface ToolRunResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  /** stderr 的末尾（≤ 4000 字节）。 */
  stderrTail: string;
  durationMs: number;
  exitCode?: number | null;
  timedOut?: boolean;
  /** 完整 stderr 的日志文件（执行节点上）。 */
  log?: string;
}

function bad(message: string): RpcError {
  return new RpcError(RpcErrorCode.invalidParams, message);
}

function executable(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 找 uv：AO_UV（桌面应用设为它自带的 uv.exe）、PATH、<home>/bin；Windows 上再找 %LOCALAPPDATA%\ao-desk\bin\uv.exe
 * （桌面应用的安装位置）。
 */
export function findUv(home: string, env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env['AO_UV'];
  if (explicit !== undefined && explicit.length > 0 && executable(explicit)) return explicit;
  const names = process.platform === 'win32' ? ['uv.exe', 'uv'] : ['uv'];
  const path = env['PATH'] ?? env['Path'] ?? '';
  for (const dir of path.split(delimiter).filter((d) => d.length > 0)) {
    for (const n of names) if (executable(join(dir, n))) return join(dir, n);
  }
  for (const n of names) if (executable(join(home, 'bin', n))) return join(home, 'bin', n);
  const local = env['LOCALAPPDATA'];
  if (process.platform === 'win32' && local !== undefined && local.length > 0 && executable(join(local, 'ao-desk', 'bin', 'uv.exe'))) return join(local, 'ao-desk', 'bin', 'uv.exe');
  return undefined;
}

/** Windows 上工具默认用的 Python（插件清单没写 python_version 时）：依赖（pymupdf、onnxruntime …）都有这个版本的 wheel。 */
export const WINDOWS_DEFAULT_PYTHON = '3.12';

/**
 * uv 运行 Python 工具时补上的环境变量（exec.tool.run 与 ao-batch 的读资料共用；env 里已有的不覆盖，UV_CACHE_DIR 除外）：
 * 缓存与托管的 Python 放在 <home> 下；输出用 UTF-8（Windows 上 Python 默认按 GBK 等代码页写）。
 * Windows 上另外固定 Python 版本并优先用 uv 托管的 Python：PATH 上的 Python 可能是商店占位程序或太新的版本（没有依赖的 wheel）。
 */
export function uvToolEnv(home: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { UV_CACHE_DIR: join(home, 'cache', 'uv'), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...uvPythonEnv(env) };
  if (env['UV_PYTHON_INSTALL_DIR'] === undefined) out['UV_PYTHON_INSTALL_DIR'] = join(home, 'python');
  return out;
}

/** 只含 Windows 上固定 Python 版本的部分（没有 home 时也要）。 */
export function uvPythonEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform !== 'win32') return out;
  if (env['UV_PYTHON'] === undefined) out['UV_PYTHON'] = WINDOWS_DEFAULT_PYTHON;
  if (env['UV_PYTHON_PREFERENCE'] === undefined) out['UV_PYTHON_PREFERENCE'] = 'managed';
  return out;
}

export function uvMissingMessage(home: string): string {
  return (
    `执行节点上没有 uv：在 PATH 与 ${join(home, 'bin')} 里都没找到，Python 插件工具需要它。` +
    '安装：curl -LsSf https://astral.sh/uv/install.sh | sh（Windows：powershell -c "irm https://astral.sh/uv/install.ps1 | iex"），' +
    `或把 uv 可执行文件放到 ${join(home, 'bin')} 下，然后重试。`
  );
}

/** 杀掉整个进程树（POSIX：子进程是新进程组的组长；Windows：taskkill /T）。 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {});
    else process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已经退出
    }
  }
}

/** stdout 里的 JSON：整段，或最后一个非空行。 */
export function parseToolOutput(text: string): { value?: unknown; problem?: string } {
  const t = text.trim();
  if (t.length === 0) return { problem: '工具没有输出（stdout 为空；结果要以 JSON 写到 stdout）' };
  try {
    return { value: JSON.parse(t) as unknown };
  } catch {
    const last = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0).at(-1) ?? '';
    try {
      return { value: JSON.parse(last) as unknown };
    } catch {
      return { problem: `工具的输出不是 JSON（stdout 的整段与最后一行都解析不了）：${t.slice(-300)}` };
    }
  }
}

/** JSON Schema 校验（typebox/schema，支持常用的 draft 2020-12 关键字）；合格时返回 undefined。 */
export function schemaErrors(schema: Record<string, unknown>, value: unknown, max = 8): string | undefined {
  try {
    const [ok, errors] = Schema.Errors(schema as Parameters<typeof Schema.Errors>[0], value);
    if (ok) return undefined;
    return errors
      .slice(0, max)
      .map((e) => `${e.instancePath === '' ? '/' : e.instancePath} ${e.message}`)
      .join('；');
  } catch (error) {
    return `schema 无法使用：${error instanceof Error ? error.message : String(error)}`;
  }
}

export class PluginRuntime {
  readonly #cfg: PluginRuntimeConfig;
  readonly #manifests = new Map<string, PluginManifest>();

  constructor(cfg: PluginRuntimeConfig) {
    this.#cfg = cfg;
  }

  get root(): string {
    return join(this.#cfg.home, 'plugins');
  }

  #env(): NodeJS.ProcessEnv {
    return this.#cfg.env ?? process.env;
  }

  pluginDir(plugin: string, hash: string): string {
    if (typeof plugin !== 'string' || !PLUGIN_ID.test(plugin)) throw bad('plugin must be a plugin id (kebab-case)');
    if (typeof hash !== 'string' || !HASH.test(hash)) throw bad('hash must be the 24-hex content hash');
    return join(this.root, plugin, hash);
  }

  present(plugin: string, hash: string): boolean {
    return existsSync(join(this.pluginDir(plugin, hash), 'plugin.json'));
  }

  /** 收一批文件；done 时核对哈希并改名到位（已有同一哈希的目录则丢掉这次上传）。 */
  put(p: { plugin: string; hash: string; upload: string; files?: { path: string; data: string }[]; done?: boolean }): { present: boolean } {
    const final = this.pluginDir(p.plugin, p.hash);
    if (typeof p.upload !== 'string' || !UPLOAD.test(p.upload)) throw bad('upload must be 1–40 letters, digits, _ or -');
    const staging = join(this.root, p.plugin, `.up-${p.upload}`);
    mkdirSync(staging, { recursive: true });
    for (const f of p.files ?? []) {
      const prob = pluginPathProblem(staging, f.path, { mustExist: false });
      if (prob !== undefined) throw bad(`file ${prob}`);
      if (typeof f.data !== 'string') throw bad(`file ${f.path}: data must be base64`);
      const abs = join(staging, ...f.path.split('/'));
      mkdirSync(resolve(abs, '..'), { recursive: true });
      writeFileSync(abs, Buffer.from(f.data, 'base64'));
    }
    if (p.done !== true) return { present: false };
    if (existsSync(join(final, 'plugin.json'))) {
      rmSync(staging, { recursive: true, force: true });
      return { present: true };
    }
    const got = pluginFiles(staging).hash;
    if (got !== p.hash) {
      rmSync(staging, { recursive: true, force: true });
      throw bad(`plugin ${p.plugin}: uploaded files hash to ${got}, expected ${p.hash}`);
    }
    rmSync(final, { recursive: true, force: true });
    renameSync(staging, final);
    this.#cfg.log?.(`[plugins] ${p.plugin} ${p.hash} installed under ${final}`);
    return { present: true };
  }

  #manifest(dir: string): PluginManifest {
    const known = this.#manifests.get(dir);
    if (known !== undefined) return known;
    const m = loadManifest(dir);
    this.#manifests.set(dir, m);
    return m;
  }

  async run(req: ToolRunRequest): Promise<ToolRunResult> {
    const dir = this.pluginDir(req.plugin, req.hash);
    if (!existsSync(join(dir, 'plugin.json'))) throw bad(`plugin ${req.plugin} (${req.hash}) is not on this exec; the hub syncs it before running`);
    const manifest = this.#manifest(dir);
    const tool = manifest.tools?.find((t) => t.name === req.tool);
    if (tool === undefined) throw bad(`plugin ${req.plugin} has no tool ${req.tool}`);
    if (typeof req.cwd !== 'string' || !isAbsolute(req.cwd)) throw bad('cwd must be the absolute path of the workspace folder');
    if (!existsSync(req.cwd) || !statSync(req.cwd).isDirectory()) throw bad(`工作区文件夹不存在：${req.cwd}`);
    const timeoutSec = Math.max(1, Math.min(MAX_TIMEOUT_SEC, Math.round(req.timeoutSec ?? tool.timeoutSec ?? DEFAULT_TIMEOUT_SEC)));
    const started = Date.now();
    let cmd: string;
    let args: string[];
    const run = tool.run;
    if ('python' in run) {
      const uv = findUv(this.#cfg.home, this.#env());
      if (uv === undefined) return { ok: false, error: uvMissingMessage(this.#cfg.home), stderrTail: '', durationMs: 0 };
      cmd = uv;
      args = ['run', '--no-project', '--quiet'];
      if (run.python_version !== undefined) args.push('--python', run.python_version);
      for (const d of run.deps ?? []) args.push('--with', d);
      args.push('python', join(dir, ...run.python.split('/')));
    } else {
      cmd = this.#cfg.node ?? process.execPath;
      args = [join(dir, ...run.node.split('/'))];
    }
    return this.#spawn(manifest, tool, dir, cmd, args, req, timeoutSec, started);
  }

  #childEnv(dir: string, req: ToolRunRequest): NodeJS.ProcessEnv {
    const src = this.#env();
    const env: NodeJS.ProcessEnv = {};
    // Windows 的 process.env 不分大小写：PATH 与 Path、SYSTEMROOT 与 SystemRoot 是同一个变量，只取一次（重复的键会让子进程环境块出现两份）
    const seen = new Set<string>();
    for (const k of ENV_KEEP) {
      if (src[k] === undefined) continue;
      if (process.platform === 'win32') {
        if (seen.has(k.toUpperCase())) continue;
        seen.add(k.toUpperCase());
      }
      env[k] = src[k];
    }
    for (const [k, v] of Object.entries(src)) if (k.startsWith('UV_') && v !== undefined) env[k] = v;
    // daemon 的代理设置（config.proxy → AO_PROXY）：uv 下载依赖时用
    const proxy = src['AO_PROXY'];
    if (proxy !== undefined && proxy.includes('://') && env['HTTPS_PROXY'] === undefined && env['https_proxy'] === undefined) {
      env['HTTPS_PROXY'] = proxy;
      env['HTTP_PROXY'] = proxy;
      env['ALL_PROXY'] = proxy;
    }
    Object.assign(env, uvToolEnv(this.#cfg.home, env));
    env['UV_NO_PROGRESS'] = '1';
    env['PYTHONDONTWRITEBYTECODE'] = '1';
    env['AO_WORKSPACE'] = resolve(req.cwd);
    env['AO_PLUGIN_DIR'] = dir;
    env['AO_SETTINGS'] = JSON.stringify(req.settings ?? {});
    return env;
  }

  #spawn(manifest: PluginManifest, tool: PluginTool, dir: string, cmd: string, args: string[], req: ToolRunRequest, timeoutSec: number, started: number): Promise<ToolRunResult> {
    const maxOut = this.#cfg.maxOutputBytes ?? MAX_TOOL_OUTPUT_BYTES;
    const stamp = new Date(started).toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    const logDir = join(this.root, 'logs', manifest.id);
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, `${stamp}-${tool.name}-${randomBytes(3).toString('hex')}.log`);
    let log: WriteStream | undefined = createWriteStream(logPath);
    log.on('error', () => {
      log = undefined;
    });
    log.write(`# ${new Date(started).toISOString()} ${manifest.id}@${manifest.version} ${tool.name} cwd=${req.cwd} timeout=${timeoutSec}s\n# ${[cmd, ...args].join(' ')}\n`);
    let logged = 0;
    return new Promise<ToolRunResult>((done) => {
      const out: Buffer[] = [];
      let outBytes = 0;
      let errTail = Buffer.alloc(0);
      let timedOut = false;
      let tooBig = false;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (r: Omit<ToolRunResult, 'durationMs' | 'stderrTail' | 'log'>): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        const stderrTail = errTail.toString('utf8').slice(-STDERR_TAIL_BYTES);
        const result: ToolRunResult = { ...r, stderrTail, durationMs: Date.now() - started, log: logPath };
        log?.end(`\n# exit ${String(r.exitCode)}${r.timedOut === true ? ' (timeout)' : ''} after ${result.durationMs}ms ok=${String(r.ok)}${r.error === undefined ? '' : ` error=${r.error.slice(0, 500)}`}\n`);
        this.#cfg.log?.(`[plugins] ${manifest.id}.${tool.name} ${r.ok ? 'ok' : 'failed'} in ${result.durationMs}ms${r.error === undefined ? '' : `: ${r.error.slice(0, 200)}`}`);
        done(result);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, args, { cwd: req.cwd, env: this.#childEnv(dir, req), stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
      } catch (error) {
        finish({ ok: false, error: `启动失败：${error instanceof Error ? error.message : String(error)}` });
        return;
      }
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
      }, timeoutSec * 1_000);
      child.on('error', (error) => finish({ ok: false, error: `启动失败：${error.message}` }));
      child.stdout?.on('data', (b: Buffer) => {
        if (tooBig) return;
        outBytes += b.length;
        if (outBytes > maxOut) {
          tooBig = true;
          killTree(child.pid);
          return;
        }
        out.push(b);
      });
      child.stderr?.on('data', (b: Buffer) => {
        errTail = Buffer.concat([errTail, b]);
        if (errTail.length > 64 * 1024) errTail = errTail.subarray(errTail.length - 64 * 1024);
        if (logged < STDERR_LOG_BYTES) {
          const part = b.subarray(0, STDERR_LOG_BYTES - logged);
          logged += part.length;
          log?.write(part);
        }
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(JSON.stringify(req.input ?? {}));
      child.on('close', (code) => {
        if (timedOut) return finish({ ok: false, error: `工具运行超过 ${timeoutSec} 秒，已终止`, exitCode: code, timedOut: true });
        if (tooBig) return finish({ ok: false, error: `工具输出超过 ${Math.round(maxOut / 1024 / 1024)} MB，已终止`, exitCode: code });
        const parsed = parseToolOutput(Buffer.concat(out).toString('utf8'));
        if (code !== 0) {
          const r: Omit<ToolRunResult, 'durationMs' | 'stderrTail' | 'log'> = { ok: false, error: `工具退出码 ${String(code)}`, exitCode: code };
          if (parsed.value !== undefined) r.output = parsed.value;
          return finish(r);
        }
        if (parsed.problem !== undefined) return finish({ ok: false, error: parsed.problem, exitCode: code });
        if (tool.output !== undefined) {
          const problem = schemaErrors(tool.output, parsed.value);
          if (problem !== undefined) return finish({ ok: false, error: `工具的输出不符合清单里的 output schema：${problem}`, output: parsed.value, exitCode: code });
        }
        finish({ ok: true, output: parsed.value, exitCode: code });
      });
    });
  }

  handlers(): Map<string, Handler> {
    const h = new Map<string, Handler>();
    h.set('exec.plugin.status', (p) => {
      const q = (p ?? {}) as { plugin?: unknown; hash?: unknown };
      return { present: this.present(String(q.plugin), String(q.hash)) };
    });
    h.set('exec.plugin.put', (p) => {
      try {
        return this.put(p as Parameters<PluginRuntime['put']>[0]);
      } catch (error) {
        if (error instanceof RpcError) throw error;
        throw bad(error instanceof Error ? error.message : String(error));
      }
    });
    h.set('exec.tool.run', async (p) => {
      try {
        return await this.run(p as ToolRunRequest);
      } catch (error) {
        if (error instanceof RpcError) throw error;
        throw bad(error instanceof Error ? error.message : String(error));
      }
    });
    return h;
  }
}
