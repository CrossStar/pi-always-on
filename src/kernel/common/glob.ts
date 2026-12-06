// 路径通配（工作区 agent 的 find / grep，exec 侧）：glob → 正则，以及简化的 .gitignore 规则。
// 只覆盖常用写法：* ? ** {a,b} [abc]；.gitignore 支持注释、!否定、结尾 / 只匹配目录、开头 / 锚定到所在目录。

/** 把 glob 转成匹配整条 posix 相对路径的正则。 */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let i = 0;
  let braces = 0;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // **/ 匹配零个或多个目录；末尾的 ** 匹配任意
        const slash = glob[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 3 : 2;
        continue;
      }
      re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      braces++;
      re += '(?:';
    } else if (c === '}' && braces > 0) {
      braces--;
      re += ')';
    } else if (c === ',' && braces > 0) re += '|';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end === -1) re += '\\[';
      else {
        let cls = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        re += `[${cls}]`;
        i = end;
      }
    } else re += /[.+^$()|\\]/.test(c) ? `\\${c}` : c;
    i++;
  }
  return new RegExp(`^${re}$`);
}

/** find / grep 的 glob：不含 / 时匹配任意深度的文件名，含 / 时匹配相对路径。 */
export function globMatcher(glob: string): (rel: string) => boolean {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  const re = globToRegExp(g);
  if (!g.includes('/')) return (rel) => re.test(rel.slice(rel.lastIndexOf('/') + 1));
  return (rel) => re.test(rel);
}

interface IgnoreRule {
  re: RegExp;
  negate: boolean;
  dirOnly: boolean;
}

/** 一个目录的 .gitignore 规则；base 为该目录相对搜索根的路径（'' 为根）。 */
export class IgnoreRules {
  readonly #rules: { base: string; rule: IgnoreRule }[] = [];

  add(base: string, text: string): void {
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.replace(/\s+$/, '');
      if (line === '' || line.startsWith('#')) continue;
      let negate = false;
      if (line.startsWith('!')) {
        negate = true;
        line = line.slice(1);
      }
      let dirOnly = false;
      if (line.endsWith('/')) {
        dirOnly = true;
        line = line.slice(0, -1);
      }
      if (line === '') continue;
      const anchored = line.startsWith('/') || line.includes('/');
      if (line.startsWith('/')) line = line.slice(1);
      const body = globToRegExp(line).source.slice(1, -1);
      // 不锚定的规则匹配任意深度；规则匹配目录时目录下的一切也被忽略（由遍历时跳过目录实现）
      const re = new RegExp(anchored ? `^${body}$` : `^(?:.*/)?${body}$`);
      this.#rules.push({ base, rule: { re, negate, dirOnly } });
    }
  }

  /** rel 为相对搜索根的 posix 路径。 */
  ignored(rel: string, isDir: boolean): boolean {
    let out = false;
    for (const { base, rule } of this.#rules) {
      if (base !== '' && !rel.startsWith(`${base}/`)) continue;
      const sub = base === '' ? rel : rel.slice(base.length + 1);
      if (rule.dirOnly && !isDir) continue;
      if (rule.re.test(sub)) out = !rule.negate;
    }
    return out;
  }
}
