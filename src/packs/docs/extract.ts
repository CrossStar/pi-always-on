// 文档文字提取（framework.md §2）：ao-batch 工具与 exec 的预览方法共用。
// 第一版支持 .txt、.md（UTF-8，失败时按 GB18030 解码）与 .docx（自带最小 zip 读取，不加依赖）。
// PDF 与图片放到 F7。

import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const SUPPORTED_EXTENSIONS = ['.txt', '.md', '.docx'] as const;

export type DocFormat = 'text' | 'docx';

export class UnsupportedFormatError extends Error {}

export function isSupported(path: string): boolean {
  return (SUPPORTED_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase());
}

export function formatOf(path: string): DocFormat | undefined {
  const ext = extname(path).toLowerCase();
  if (ext === '.txt' || ext === '.md') return 'text';
  if (ext === '.docx') return 'docx';
  return undefined;
}

export interface Extracted {
  text: string;
  format: DocFormat;
}

/** 提取文件的文字；不支持的格式抛 UnsupportedFormatError，读不到文件抛原始错误。 */
export function extractText(path: string): Extracted {
  const format = formatOf(path);
  if (format === undefined) throw new UnsupportedFormatError(`unsupported format ${extname(path) || '(no extension)'}; supported: ${SUPPORTED_EXTENSIONS.join(', ')}`);
  const buf = readFileSync(path);
  if (format === 'text') return { text: decodeText(buf), format };
  return { text: docxText(buf), format };
}

/** UTF-8（去掉 BOM）；不是合法 UTF-8 时按 GB18030 解码（国内 Windows 上常见的记事本文件）。 */
export function decodeText(buf: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return new TextDecoder('utf-8').decode(buf);
    }
  }
}

/** 截断到 maxChars 个字符（按 UTF-16 码元，避免切开代理对）。 */
export function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let end = Math.max(0, maxChars);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

// ---------------------------------------------------------------------------
// 最小 zip 读取：中央目录 + stored / deflate；不支持 ZIP64 与加密

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** 读 zip 里的一个条目；不存在时返回 undefined。 */
export function readZipEntry(buf: Buffer, name: string): Buffer | undefined {
  let eocd = -1;
  const stop = Math.max(0, buf.length - 22 - 65_535);
  for (let i = buf.length - 22; i >= stop; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no end-of-central-directory record)');
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff || entries === 0xffff) throw new Error('ZIP64 archives are not supported');
  for (let i = 0; i < entries; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) throw new Error('corrupt zip central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const entryName = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (entryName !== name) continue;
    if ((flags & 1) !== 0) throw new Error('encrypted zip entries are not supported');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOC_SIG) throw new Error('corrupt zip local header');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 0) return Buffer.from(data);
    if (method === 8) return inflateRawSync(data);
    throw new Error(`unsupported zip compression method ${method}`);
  }
  return undefined;
}

/** .docx → 纯文字：取 word/document.xml，段落换行、去标签、解实体。 */
export function docxText(buf: Buffer): string {
  const xml = readZipEntry(buf, 'word/document.xml');
  if (xml === undefined) throw new Error('not a .docx file (word/document.xml missing)');
  return wordXmlToText(xml.toString('utf8'));
}

export function wordXmlToText(xml: string): string {
  const body = xml
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:(?:br|cr)(?:\s[^>]*)?\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(body)
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (_, e: string) => {
    switch (e) {
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'amp':
        return '&';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const code = e.startsWith('#x') ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
    }
  });
}
