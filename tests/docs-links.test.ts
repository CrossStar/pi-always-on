// 文档里的相对链接和锚点必须指向存在的文件与标题；README 引用的图片必须存在。
// 拆分或改名文档时，这个测试拦住断掉的交叉引用。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const docs = ['README.md', ...readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];

// GitHub 的标题锚点：小写，去掉标点（保留字母、数字、汉字、-、_），空格换成 -
function slug(heading: string): string {
  return heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\- _]/gu, '').replace(/ /g, '-');
}

function anchors(file: string): Set<string> {
  const text = readFileSync(join(root, file), 'utf8').replace(/```[\s\S]*?```/g, '');
  return new Set([...text.matchAll(/^#+ (.*)$/gm)].map((m) => slug(m[1]!)));
}

test('relative links and anchors in the docs resolve', () => {
  const broken: string[] = [];
  for (const file of docs) {
    const text = readFileSync(join(root, file), 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const url = m[1]!;
      if (/^[a-z]+:/i.test(url)) continue;
      const [path, anchor] = url.split('#') as [string, string | undefined];
      const target = path ? normalize(join(dirname(file), path)) : file;
      if (!existsSync(join(root, target))) { broken.push(`${file}: ${url}（文件不存在）`); continue; }
      if (anchor && target.endsWith('.md') && !anchors(target).has(decodeURIComponent(anchor))) broken.push(`${file}: ${url}（没有这个标题）`);
    }
  }
  assert.deepEqual(broken, []);
});
