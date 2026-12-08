// 飞书发来的图片、文件、语音（入站）：安全文件名、落盘（0600，不执行）、类型识别、opus → 16k PCM（ffmpeg）。

import { spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/** 单个文件的上限：20 MB。 */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  'audio/ogg': '.opus',
  'video/mp4': '.mp4',
};

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.opus': 'audio/ogg',
};

/**
 * 安全文件名：去掉路径部分与控制字符，只留字母数字、中文、点、横线、下划线；不以点开头；最长 80 字符（保留扩展名）。
 * 文件名来自发消息的人，不可信；只作为文件名的一部分，从不拼进命令。
 */
export function safeFileName(raw: string | undefined, fallback: string): string {
  const base = (raw ?? '').split(/[\\/]/).pop() ?? '';
  let name = base
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+/, '');
  if (name.length === 0 || name === '.' || name === '..') name = fallback;
  if (name.length > 80) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : '';
    name = name.slice(0, 80 - ext.length) + ext;
  }
  return name;
}

/** 按文件头识别常见图片类型；认不出时用响应头或扩展名。 */
export function sniffMime(data: Buffer, hinted?: string, name?: string): string {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && (data.subarray(0, 6).toString('latin1') === 'GIF87a' || data.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.length >= 4 && data.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (data.length >= 4 && data.subarray(0, 4).toString('latin1') === 'OggS') return 'audio/ogg';
  if (hinted !== undefined && hinted.length > 0 && hinted !== 'application/octet-stream') return hinted;
  const dot = name?.lastIndexOf('.') ?? -1;
  const ext = name !== undefined && dot > 0 ? name.slice(dot).toLowerCase() : '';
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

export function extForMime(mime: string): string {
  return MIME_EXT[mime] ?? '';
}

/**
 * 存到 <root>/<group>/<日期时间>-<名字>：目录 0700，文件 0600（没有执行位），不覆盖已有文件（重名时加序号）。返回绝对路径。
 * group 由调用方给出（任务 ID 或 chat-<群>），这里同样做安全处理。
 */
export function saveMedia(root: string, group: string, name: string, data: Buffer, now: Date = new Date()): string {
  const dir = join(root, safeFileName(group, 'misc'));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  const safe = safeFileName(name, 'file');
  for (let i = 0; i < 100; i++) {
    const file = join(dir, `${stamp}-${i === 0 ? '' : `${i}-`}${safe}`);
    try {
      writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error(`too many files named ${safe} in ${dir}`);
}

/** PATH 里的可执行文件（找不到时 undefined）。 */
export function findOnPath(cmd: string, env: Record<string, string | undefined> = process.env): string | undefined {
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir.length === 0) continue;
    const p = join(dir, cmd);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // 下一个
    }
  }
  return undefined;
}

/**
 * 用 ffmpeg 把飞书语音（opus）转成飞书语音识别要的 16k 单声道 16 位 PCM，最多 55 秒（接口限 60 秒）。
 * 数据经 stdin / stdout 传递，参数是固定数组，不经过 shell，也不涉及任何来自消息的文件名。
 */
export function ffmpegToPcm(ffmpeg: string, input: Buffer, timeoutMs = 30_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-t', '55', '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', '16000', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    let size = 0;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('ffmpeg timed out'));
    }, timeoutMs);
    child.stdout.on('data', (b: Buffer) => {
      size += b.length;
      if (size <= 4 * 1024 * 1024) out.push(b);
    });
    child.stderr.on('data', (b: Buffer) => {
      if (err.length < 2_000) err += b.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exited ${code}: ${err.trim().slice(0, 300)}`));
    });
    child.stdin.on('error', () => undefined); // ffmpeg 提前退出时的 EPIPE
    child.stdin.end(input);
  });
}

/** 默认的语音转码：PATH 里有 ffmpeg 就用，没有返回 undefined（调用方提示需要 ffmpeg）。 */
export async function defaultTranscode(opus: Buffer): Promise<Buffer | undefined> {
  const ffmpeg = findOnPath('ffmpeg');
  if (ffmpeg === undefined) return undefined;
  return ffmpegToPcm(ffmpeg, opus);
}

/** 文件大小的简短写法。 */
export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1_048_576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1_048_576).toFixed(1)} MB`;
}
