// 能分享出去的文件（pi 的 ao_share、群成员开发对话的 share_file 共用）：在某个根目录内（解析符号链接后再核对）、
// 不超过 20 MB、不是密钥类文件。错误信息是英文（pi 扩展原样交给模型）。

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

/** 分享文件的大小上限。 */
export const SHAREABLE_MAX = 20 * 1024 * 1024;

/** 看起来像密钥或私有配置的路径（任何一级目录或文件名命中都拒绝）。 */
export const SECRET_PATH_RE = /(^|[\\/])(\.env[^\\/]*|\.ssh|\.git|\.aws|\.gnupg|\.npmrc|\.netrc|\.pypirc|secrets?\.[^\\/]*|credentials?[^\\/]*|id_(rsa|ed25519|ecdsa|dsa)[^\\/]*|[^\\/]*\.(pem|key|p12|pfx))([\\/]|$)/i;

/** root 里能分享的文件：返回解析符号链接后的真实路径；越界、密钥类、不是普通文件、超过 20 MB 时抛错。 */
export function shareablePath(cwd: string, path: string): string {
  const root = realpathSync(cwd);
  // 报错带上实际查找的绝对路径和工作目录：相对路径按错的根目录解析时一眼能看出来
  const wanted = isAbsolute(path) ? path : resolve(cwd, path);
  let file: string;
  try {
    file = realpathSync(wanted);
  } catch {
    throw new Error(`no such file: ${wanted} (cwd: ${cwd})`);
  }
  const rel = relative(root, file);
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) throw new Error(`only files inside the working directory (${root}) can be shared`);
  if (SECRET_PATH_RE.test(rel)) throw new Error(`refusing to share ${rel}: it looks like a secret or private config`);
  const st = statSync(file);
  if (!st.isFile()) throw new Error(`${rel} is not a regular file`);
  if (st.size > SHAREABLE_MAX) throw new Error(`${rel} is ${st.size} bytes; at most 20 MB can be shared`);
  return file;
}

const DOC_IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const DOC_IMAGE_MAX = 10 * 1024 * 1024;
const DOC_IMAGES_MAX = 50;
const DOC_IMAGES_TOTAL = 11 * 1024 * 1024;

/**
 * Markdown 里引用的本地图片（![alt](path)、<img src="path">；跳过 http/https/data 与代码块）：相对 Markdown 文件所在目录解析，
 * 规则同 ao_share（工作目录内、解析符号链接后再核对、不是密钥类文件），只收 png/jpg/jpeg/gif/webp，每张 ≤ 10 MB、最多 50 张、合计有上限。
 * ref 是 Markdown 里写的路径原文（飞书转换后按它对应图片块）；不合规的跳过并给出 warning。
 */
export async function docImages(cwd: string, mdFile: string, markdown: string, opts: { svgToPng?: SvgToPng } = {}): Promise<{ images: { ref: string; name: string; data: Buffer }[]; warnings: string[] }> {
  const svgToPng = opts.svgToPng ?? rsvgConvert;
  const body = markdown.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, '');
  const refs: string[] = [];
  for (const m of body.matchAll(/!\[[^\]]*\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g)) refs.push(m[1]!.replace(/^<|>$/g, ''));
  for (const m of body.matchAll(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) refs.push((m[1] ?? m[2] ?? m[3])!);
  const images: { ref: string; name: string; data: Buffer }[] = [];
  const warnings: string[] = [];
  let total = Buffer.byteLength(markdown);
  for (const ref of [...new Set(refs)]) {
    if (/^(https?:|data:|\/\/)/i.test(ref)) continue;
    if (images.length >= DOC_IMAGES_MAX) {
      warnings.push(`more than ${DOC_IMAGES_MAX} local images; ${ref} and later ones are not embedded`);
      break;
    }
    let raw = ref.replace(/^file:\/\//i, '').replace(/[?#].*$/, '');
    try {
      raw = existsSync(resolve(dirname(mdFile), raw)) || isAbsolute(raw) && existsSync(raw) ? raw : decodeURI(raw);
    } catch {
      // 保留原文
    }
    let file: string;
    try {
      file = shareablePath(cwd, isAbsolute(raw) ? raw : resolve(dirname(mdFile), raw));
    } catch (error) {
      warnings.push(`image ${ref} skipped: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    // SVG：飞书文档放不了。旁边有同名 PNG 就用它；否则用 rsvg-convert 转成 PNG（2 倍分辨率）；都不行时说明原因
    if (/\.svg$/i.test(file)) {
      const sibling = file.replace(/\.svg$/i, '.png');
      let png: Buffer | undefined;
      if (existsSync(sibling)) {
        try {
          png = readFileSync(shareablePath(cwd, sibling));
        } catch {
          png = undefined;
        }
      }
      if (png === undefined) {
        const r = await svgToPng(file);
        if ('error' in r) {
          warnings.push(`image ${ref} skipped: ${r.error}`);
          continue;
        }
        png = r.png;
      }
      if (png.byteLength > DOC_IMAGE_MAX || total + png.byteLength > DOC_IMAGES_TOTAL) {
        warnings.push(`image ${ref} skipped: the PNG of this SVG is too large (${png.byteLength} bytes)`);
        continue;
      }
      total += png.byteLength;
      images.push({ ref, name: basename(file).replace(/\.svg$/i, '.png'), data: png });
      continue;
    }
    if (!DOC_IMAGE_EXT.test(file)) {
      warnings.push(`image ${ref} skipped: only png, jpg, jpeg, gif, webp (and svg, converted to png) can be embedded`);
      continue;
    }
    const size = statSync(file).size;
    if (size > DOC_IMAGE_MAX) {
      warnings.push(`image ${ref} skipped: ${size} bytes (at most ${DOC_IMAGE_MAX})`);
      continue;
    }
    if (total + size > DOC_IMAGES_TOTAL) {
      warnings.push(`image ${ref} skipped: images would exceed ${DOC_IMAGES_TOTAL} bytes in total`);
      continue;
    }
    total += size;
    images.push({ ref, name: basename(file), data: readFileSync(file) });
  }
  return { images, warnings };
}

/** SVG → PNG（文档嵌图用）；失败时给出原因。 */
export type SvgToPng = (file: string) => ({ png: Buffer } | { error: string }) | Promise<{ png: Buffer } | { error: string }>;

/** 默认的转换：rsvg-convert（librsvg，用系统字体，中文正常），2 倍分辨率，20 秒超时，输出最多 10 MB。参数是数组，不经过 shell；异步，不阻塞 hub 的事件循环。 */
export const rsvgConvert: SvgToPng = (file) =>
  new Promise((resolveP) => {
    execFile('rsvg-convert', ['--format=png', '--zoom=2', file], { maxBuffer: DOC_IMAGE_MAX, timeout: 20_000, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (error !== null) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          resolveP({ error: 'SVG needs converting to PNG and rsvg-convert is not installed on this computer (sudo apt install librsvg2-bin)' });
          return;
        }
        const detail = typeof code === 'number' ? String(stderr).trim().slice(0, 200) || `exit ${code}` : error.message;
        resolveP({ error: `rsvg-convert failed: ${detail}` });
        return;
      }
      if (stdout.byteLength === 0) {
        resolveP({ error: `rsvg-convert failed: ${String(stderr).trim().slice(0, 200) || 'empty output'}` });
        return;
      }
      resolveP({ png: stdout });
    });
  });
