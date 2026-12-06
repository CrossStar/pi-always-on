// 给批量处理读资料（D45）：文本 / Word 用引擎自带的提取；PDF、图片、Excel、PPT 用内置插件 core-docs 的 doc_read（uv 运行的 Python 工具）。
// 结果是分页的文字；扫描页与图片文件给出页面图片（交给能看图的模型，不做本地 OCR）。

import { readFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { extractText, formatOf } from './extract.ts';
import { runPluginTool } from './pytool.ts';

export interface DocPage {
  /** 页码（从 1 开始）；Word 与纯文本没有页码，为 null。 */
  page: number | null;
  /** Excel 的工作表名。 */
  label?: string;
  text: string;
  /** 扫描页 / 图片：渲染好的页面图片（绝对路径）。 */
  image?: { path: string; mime: string; width: number; height: number };
}

export interface DocContent {
  file: string;
  kind: string;
  pages: DocPage[];
  truncated: boolean;
}

/** 由 core-docs 读的扩展名。 */
export const TOOL_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp', '.xlsx', '.xlsm', '.pptx'] as const;

export function needsTool(path: string): boolean {
  return (TOOL_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase());
}

export interface ReadOptions {
  /** 插件根目录（含 core-docs/）。 */
  pluginsDir?: string;
  env?: NodeJS.ProcessEnv;
  /** daemon 的 home（uv 缓存与 <home>/bin）。 */
  aoHome?: string;
  maxChars?: number;
  images?: 'auto' | 'never' | 'always';
  onLog?: (line: string) => void;
}

/** 读一个文件为分页内容。工具类格式以文件所在目录为工作区运行 doc_read（页面图片缓存在该目录的 .ao/pages/ 下）。 */
export async function readDocument(path: string, o: ReadOptions = {}): Promise<DocContent> {
  if (!needsTool(path)) {
    const ex = extractText(path);
    return { file: basename(path), kind: ex.format === 'docx' ? 'docx' : 'text', pages: [{ page: null, text: ex.text }], truncated: false };
  }
  if (o.pluginsDir === undefined) throw new Error('core-docs plugin directory is unknown on this computer');
  const workspace = dirname(path);
  const input: Record<string, unknown> = { path: basename(path), images: o.images ?? 'auto' };
  if (o.maxChars !== undefined) input['maxChars'] = Math.max(100, o.maxChars);
  const r = await runPluginTool({ pluginDir: join(o.pluginsDir, 'core-docs'), tool: 'doc_read', input, workspace, ...(o.env === undefined ? {} : { env: o.env }), ...(o.aoHome === undefined ? {} : { aoHome: o.aoHome }), ...(o.onLog === undefined ? {} : { onLog: o.onLog }) });
  const pages = ((r['pages'] ?? []) as { page: number | null; label?: string; text?: string; image?: { path: string; mime: string; width: number; height: number } }[]).map((p) => {
    const out: DocPage = { page: p.page ?? null, text: p.text ?? '' };
    if (p.label !== undefined) out.label = p.label;
    if (p.image !== undefined) out.image = { ...p.image, path: isAbsolute(p.image.path) ? p.image.path : join(workspace, p.image.path) };
    return out;
  });
  return { file: basename(path), kind: String(r['kind'] ?? 'pdf'), pages, truncated: r['truncated'] === true };
}

/** 页面图片的 base64（给模型）。 */
export function imageData(p: DocPage): { mime: string; data: string } | undefined {
  if (p.image === undefined) return undefined;
  return { mime: p.image.mime, data: readFileSync(p.image.path).toString('base64') };
}

/** 支持批量处理的扩展名：引擎自带的加上 core-docs 的。 */
export function isBatchSupported(path: string): boolean {
  return formatOf(path) !== undefined || needsTool(path);
}
