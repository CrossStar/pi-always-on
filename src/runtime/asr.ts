// 本地语音识别（faster-whisper）的安装位置与安装命令：`ao asr install`。
// 装在 <AO_HOME>/asr/venv，模型缓存在 <AO_HOME>/asr/models；识别脚本是包里的 scripts/asr-whisper.py。
// daemon 每条语音检查一次装好没有，装好后不用重启。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { findOnPath } from '../kernel/channels/feishu/media.ts';
import { packageRoot } from './paths.ts';

export const ASR_INSTALL_COMMAND = 'ao asr install';

export function asrPaths(home: string): { dir: string; venv: string; python: string; models: string; script: string } {
  const dir = join(home, 'asr');
  const venv = join(dir, 'venv');
  const python = process.platform === 'win32' ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python');
  return { dir, venv, python, models: join(dir, 'models'), script: join(packageRoot(), 'scripts', 'asr-whisper.py') };
}

/** 装好了：虚拟环境里有 python、包里有识别脚本、已经装过 faster-whisper（安装成功时写的标记）。 */
export function asrInstalled(home: string): boolean {
  const p = asrPaths(home);
  return existsSync(p.python) && existsSync(p.script) && existsSync(join(p.dir, 'installed'));
}

/** 默认的本地识别命令（装好时）。 */
export function defaultAsrCommand(home: string): string[] {
  const p = asrPaths(home);
  return [p.python, p.script];
}

function ts(): string {
  return new Date().toTimeString().slice(0, 8);
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env, input?: Buffer): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: [input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit'], env });
    child.on('error', (e) => {
      process.stderr.write(`${ts()} [asr] ${cmd}: ${e.message}\n`);
      resolve(127);
    });
    child.on('close', (code) => resolve(code ?? 1));
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** ao asr install：建虚拟环境、装 faster-whisper、下载模型并自检。返回退出码。 */
export async function installAsr(home: string, model = 'small'): Promise<number> {
  const p = asrPaths(home);
  const t0 = Date.now();
  process.stdout.write(`=== ao asr install start ${new Date().toISOString().slice(0, 19).replace('T', ' ')} | model=${model} | dir=${p.dir} ===\n`);
  const step = (s: string): void => void process.stdout.write(`${ts()} [asr] ${s}\n`);
  const fail = (why: string): number => {
    process.stdout.write(`=== ao asr install FAILED | ${why} | ${Math.round((Date.now() - t0) / 1000)}s ===\n`);
    return 1;
  };
  const uv = findOnPath('uv');
  const py = findOnPath('python3') ?? findOnPath('python');
  if (!existsSync(p.python)) {
    step(`创建虚拟环境 ${p.venv}（${uv !== undefined ? 'uv' : 'python -m venv'}）`);
    const code = uv !== undefined ? await run(uv, ['venv', '-q', p.venv]) : py !== undefined ? await run(py, ['-m', 'venv', p.venv]) : 127;
    if (code !== 0) return fail(uv === undefined && py === undefined ? '没有找到 uv 或 python3，请先安装其中一个' : `创建虚拟环境失败（exit ${code}）`);
  }
  step('安装 faster-whisper');
  const env = { ...process.env, VIRTUAL_ENV: p.venv };
  const code = uv !== undefined ? await run(uv, ['pip', 'install', '-q', 'faster-whisper'], env) : await run(p.python, ['-m', 'pip', 'install', '-q', 'faster-whisper'], env);
  if (code !== 0) return fail(`安装 faster-whisper 失败（exit ${code}）`);
  step(`下载模型 ${model} 并自检（第一次约 500 MB）`);
  const silence = Buffer.alloc(16_000 * 2); // 1 秒静音
  const test = await run(p.python, [p.script], { ...process.env, AO_ASR_MODEL: model, AO_ASR_MODELS: p.models }, silence);
  if (test !== 0) return fail(`自检失败（exit ${test}）`);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(p.dir, 'installed'), `${model}\n`);
  process.stdout.write(`=== ao asr install SUCCEEDED | 之后飞书语音都在本机识别，不用重启 | ${Math.round((Date.now() - t0) / 1000)}s ===\n`);
  return 0;
}
