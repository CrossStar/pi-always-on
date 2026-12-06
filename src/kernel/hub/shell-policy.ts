// 工作区 agent 的 bash 命令分级（hub 侧；design.md §12.11、D46）。
// 用户不在时，命中“破坏性 / 不可逆 / 对外”清单的命令先走审批（或授权 shell.risky），其余直接运行。
// 这是一个分级器，不是沙箱：它按词法看命令（拆分 ; && || | & 与换行，展开 bash -c / sh -c 与 $( ) ` ` 里的命令，
// 跳过 env / nohup / time / nice / xargs 等前缀），看不懂的写法（eval、解释器里的代码、变量拼出的命令）只能按字面判断。
// 真正的边界是：命令在工作区所在的机器上以 daemon 用户的权限运行、cwd 为工作区文件夹；README 写明了这些限制。

import { isAbsolute, posix, win32 } from 'node:path';

export interface ShellVerdict {
  risky: boolean;
  /** 命中的规则（中文，给审批卡与 agent 看）。 */
  reasons: string[];
}

interface Segment {
  words: string[];
  /** 输出重定向的目标（> >> &> 2> 之后的词）。 */
  redirects: string[];
  /** 这一段的输入来自管道。 */
  piped: boolean;
}

const WRAPPERS = new Set(['env', 'nohup', 'time', 'nice', 'ionice', 'stdbuf', 'timeout', 'xargs', 'command', 'builtin', 'exec', 'then', 'do', 'else', '!', '{', '(']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'python', 'python3', 'perl', 'ruby', 'node']);
const PKG_INSTALL: Record<string, readonly string[]> = {
  pip: ['install', 'uninstall'],
  pip3: ['install', 'uninstall'],
  npm: ['install', 'i', 'add', 'uninstall', 'remove', 'ci', 'update'],
  pnpm: ['install', 'i', 'add', 'remove', 'update'],
  yarn: ['add', 'install', 'remove', 'global'],
  bun: ['install', 'add', 'remove'],
  apt: ['install', 'remove', 'purge', 'upgrade'],
  'apt-get': ['install', 'remove', 'purge', 'upgrade', 'dist-upgrade'],
  yum: ['install', 'remove', 'update'],
  dnf: ['install', 'remove', 'update'],
  brew: ['install', 'uninstall', 'upgrade'],
  pacman: ['-S', '-R', '-Syu'],
  conda: ['install', 'remove', 'create', 'update'],
  mamba: ['install', 'remove', 'create', 'update'],
  gem: ['install', 'uninstall'],
  cargo: ['install'],
  go: ['install'],
  winget: ['install', 'uninstall'],
  choco: ['install', 'uninstall'],
};
const ALWAYS: Record<string, string> = {
  sudo: '提权（sudo）',
  su: '切换用户（su）',
  doas: '提权（doas）',
  dd: '直接写磁盘 / 设备（dd）',
  shred: '不可恢复地删除（shred）',
  wipefs: '擦除文件系统（wipefs）',
  fdisk: '改分区表',
  parted: '改分区表',
  shutdown: '关机 / 重启',
  reboot: '关机 / 重启',
  halt: '关机 / 重启',
  poweroff: '关机 / 重启',
  kill: '结束进程（kill）',
  pkill: '结束进程（pkill）',
  killall: '结束进程（killall）',
  taskkill: '结束进程（taskkill）',
  scancel: '取消调度器作业（scancel）',
  ssh: '连接其他机器（ssh）',
  scp: '向其他机器拷贝（scp）',
  sftp: '向其他机器传文件（sftp）',
  ftp: '向其他机器传文件（ftp）',
  telnet: '连接其他机器',
  nc: '任意网络连接（nc）',
  ncat: '任意网络连接（ncat）',
  socat: '任意网络连接（socat）',
  crontab: '修改定时任务（crontab）',
  eval: 'eval 拼出的命令无法判断',
  mount: '挂载文件系统',
  umount: '卸载文件系统',
  useradd: '修改系统用户',
  userdel: '修改系统用户',
  passwd: '修改密码',
  iptables: '修改防火墙',
  format: '格式化磁盘',
};
const SAFE_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'nul', 'NUL']);

/** 词法拆分：引号、反斜杠、运算符；返回各段与 $( ) / 反引号里的子命令文本。 */
function lex(cmd: string): { segments: Segment[]; subs: string[] } {
  const segments: Segment[] = [];
  const subs: string[] = [];
  let cur: Segment = { words: [], redirects: [], piped: false };
  let word = '';
  let inWord = false;
  let pendingRedirect = false;
  const endWord = (): void => {
    if (!inWord) return;
    if (pendingRedirect) {
      cur.redirects.push(word);
      pendingRedirect = false;
    } else cur.words.push(word);
    word = '';
    inWord = false;
  };
  const endSeg = (piped: boolean): void => {
    endWord();
    if (cur.words.length > 0 || cur.redirects.length > 0) segments.push(cur);
    cur = { words: [], redirects: [], piped };
  };
  /** 从 i（指向开括号后）找到配对的 ) 。 */
  const closeParen = (i: number): number => {
    let depth = 1;
    for (let j = i; j < cmd.length; j++) {
      const c = cmd[j];
      if (c === '\\') j++;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return j;
    }
    return cmd.length;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === '\\') {
      word += cmd[i + 1] ?? '';
      inWord = true;
      i++;
    } else if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      word += cmd.slice(i + 1, end === -1 ? cmd.length : end);
      inWord = true;
      i = end === -1 ? cmd.length : end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === '\\') {
          word += cmd[j + 1] ?? '';
          j++;
        } else if (cmd[j] === '$' && cmd[j + 1] === '(') {
          const end = closeParen(j + 2);
          subs.push(cmd.slice(j + 2, end));
          word += cmd.slice(j, end + 1);
          j = end;
        } else if (cmd[j] === '`') {
          const end = cmd.indexOf('`', j + 1);
          subs.push(cmd.slice(j + 1, end === -1 ? cmd.length : end));
          j = end === -1 ? cmd.length : end;
        } else word += cmd[j];
      }
      inWord = true;
      i = j;
    } else if (c === '$' && cmd[i + 1] === '(') {
      const end = closeParen(i + 2);
      subs.push(cmd.slice(i + 2, end));
      word += cmd.slice(i, end + 1);
      inWord = true;
      i = end;
    } else if (c === '`') {
      const end = cmd.indexOf('`', i + 1);
      subs.push(cmd.slice(i + 1, end === -1 ? cmd.length : end));
      inWord = true;
      i = end === -1 ? cmd.length : end;
    } else if (c === '(' && cmd[i - 1] === '<') {
      // <(…) 进程替换
      const end = closeParen(i + 1);
      subs.push(cmd.slice(i + 1, end));
      i = end;
    } else if (c === '|') {
      if (cmd[i + 1] === '|') {
        endSeg(false);
        i++;
      } else endSeg(true);
    } else if (c === ';' || c === '\n' || c === '(' || c === ')') {
      endSeg(false);
    } else if (c === '&') {
      if (cmd[i + 1] === '&') {
        endSeg(false);
        i++;
      } else if (cmd[i + 1] === '>') {
        endWord();
        pendingRedirect = true;
        i += cmd[i + 2] === '>' ? 2 : 1;
      } else endSeg(false);
    } else if (c === '>') {
      // 2>&1 之类的文件描述符复制不算写文件
      if (/^\d+$/.test(word) && inWord) {
        word = '';
        inWord = false;
      } else endWord();
      if (cmd[i + 1] === '>') i++;
      if (cmd[i + 1] === '&') {
        i++;
        continue;
      }
      if (cmd[i + 1] === '|') i++;
      pendingRedirect = true;
    } else if (c === '<') {
      endWord();
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
    } else if (c === '#' && !inWord) {
      const nl = cmd.indexOf('\n', i);
      i = nl === -1 ? cmd.length : nl - 1;
    } else {
      word += c;
      inWord = true;
    }
  }
  endSeg(false);
  return { segments, subs };
}

function base(word: string): string {
  const w = word.replace(/\\/g, '/');
  const b = w.slice(w.lastIndexOf('/') + 1);
  return b.replace(/\.exe$/i, '');
}

export interface ClassifyOptions {
  /** 工作区文件夹与额外允许的目录（绝对路径）。 */
  roots: readonly string[];
}

/** 绝对路径（或 ~ 开头）且不在任何 root 里。相对路径看是否用 .. 跳出去。 */
function outsidePath(arg: string, roots: readonly string[]): boolean {
  if (arg.length === 0 || SAFE_SINKS.has(arg)) return false;
  if (arg.startsWith('~')) return true;
  const win = /^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith('\\\\');
  if (isAbsolute(arg) || win) {
    const p = win ? win32 : posix;
    const norm = p.normalize(arg);
    return !roots.some((r) => {
      const root = p.normalize(r);
      if (norm === root) return true;
      const rel = p.relative(root, norm);
      return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel);
    });
  }
  // 相对路径：从工作区文件夹出发，.. 多于下降的层数就出去了
  let depth = 0;
  for (const part of arg.split(/[\\/]+/)) {
    if (part === '..') depth--;
    else if (part !== '' && part !== '.') depth++;
    if (depth < 0) return true;
  }
  return false;
}

function hasFlag(args: readonly string[], short: string, long: readonly string[] = []): boolean {
  return args.some((a) => (a.startsWith('-') && !a.startsWith('--') && a.slice(1).includes(short)) || long.includes(a));
}

function classifySegment(seg: Segment, roots: readonly string[], out: Set<string>, depth: number): void {
  for (const r of seg.redirects) if (outsidePath(r, roots)) out.add(`写到工作区之外：${r}`);
  let words = seg.words;
  // 去掉 VAR=value 前缀与包装命令
  for (;;) {
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words = words.slice(1);
    const w = words[0];
    if (w === undefined) return;
    const b = base(w);
    if (WRAPPERS.has(b)) {
      words = words.slice(1);
      // 包装命令自己的选项（timeout 10、nice -n 5、xargs -0 …）
      while (words.length > 0 && (words[0]!.startsWith('-') || /^\d+[smhd]?$/.test(words[0]!))) words = words.slice(1);
      continue;
    }
    break;
  }
  const cmd = base(words[0]!);
  const args = words.slice(1);
  const sub = args[0] ?? '';
  if (ALWAYS[cmd] !== undefined) out.add(ALWAYS[cmd]);
  if (/^mkfs(\..*)?$/.test(cmd)) out.add('格式化（mkfs）');
  // 管道进解释器：curl … | sh
  if (seg.piped && SHELLS.has(cmd) && !args.some((a) => a === '-c' || a.endsWith('.py') || a.endsWith('.sh') || a.endsWith('.js'))) out.add(`把管道里的内容交给 ${cmd} 执行（例如 curl | sh）`);
  // bash -c "…"：递归
  if (SHELLS.has(cmd) && depth < 4) {
    const i = args.indexOf('-c');
    if (i !== -1 && args[i + 1] !== undefined && (cmd === 'sh' || cmd === 'bash' || cmd === 'zsh' || cmd === 'dash' || cmd === 'ksh')) for (const r of classifyCommand(args[i + 1]!, { roots }, depth + 1).reasons) out.add(r);
  }
  switch (cmd) {
    case 'rm':
    case 'rmdir':
    case 'del':
    case 'rd': {
      if (cmd === 'rm' && (hasFlag(args, 'r', ['--recursive']) || hasFlag(args, 'R'))) out.add('递归删除（rm -r）');
      for (const a of args) if (!a.startsWith('-') && outsidePath(a, roots)) out.add(`删除工作区之外的文件：${a}`);
      if (args.some((a) => a === '*' || a === '/' || a === '.' || a === '..')) out.add('删除整个目录的内容');
      break;
    }
    case 'git': {
      const rest = args.filter((a) => !a.startsWith('-'));
      const verb = rest[0] ?? '';
      if (verb === 'push') out.add('推送到远端仓库（git push）');
      if (verb === 'reset' && args.includes('--hard')) out.add('丢弃未提交的修改（git reset --hard）');
      if (verb === 'clean' && hasFlag(args, 'f', ['--force'])) out.add('删除未跟踪的文件（git clean -f）');
      if (verb === 'checkout' && args.includes('--')) out.add('丢弃工作区修改（git checkout --）');
      if (verb === 'restore' && !args.includes('--staged')) out.add('丢弃工作区修改（git restore）');
      if (verb === 'branch' && args.includes('-D')) out.add('强制删除分支（git branch -D）');
      if (verb === 'filter-branch' || verb === 'filter-repo') out.add('改写历史');
      if (verb === 'stash' && (rest[1] === 'drop' || rest[1] === 'clear')) out.add('删除暂存的修改（git stash drop/clear）');
      break;
    }
    case 'chmod':
    case 'chown':
    case 'chgrp': {
      if (hasFlag(args, 'R', ['--recursive'])) out.add(`递归修改权限 / 属主（${cmd} -R）`);
      for (const a of args) if (!a.startsWith('-') && (a.startsWith('/') || a.startsWith('~')) && outsidePath(a, roots)) out.add(`修改工作区之外的权限：${a}`);
      break;
    }
    case 'cp':
    case 'mv':
    case 'ln':
    case 'touch':
    case 'mkdir':
    case 'install':
    case 'tee':
    case 'truncate':
    case 'rsync': {
      for (const a of args) {
        if (a.startsWith('-')) continue;
        if (cmd === 'rsync' && /^[^/\\]*[A-Za-z0-9_.-]+:/.test(a) && !/^[A-Za-z]:[\\/]/.test(a)) out.add(`与其他机器同步（rsync ${a}）`);
        else if (cmd !== 'cp' && cmd !== 'rsync' ? outsidePath(a, roots) : false) out.add(`写到工作区之外：${a}`);
      }
      // cp / rsync：只看目标（最后一个参数）
      if (cmd === 'cp' || cmd === 'rsync') {
        const target = [...args].reverse().find((a) => !a.startsWith('-'));
        if (target !== undefined && !target.includes(':') && outsidePath(target, roots)) out.add(`写到工作区之外：${target}`);
      }
      break;
    }
    case 'find': {
      if (args.includes('-delete')) out.add('find -delete 批量删除');
      const i = args.findIndex((a) => a === '-exec' || a === '-execdir' || a === '-ok');
      if (i !== -1) {
        let end = args.findIndex((a, k) => k > i && (a === ';' || a === '+'));
        if (end === -1) end = args.length;
        const inner = args.slice(i + 1, end).filter((a) => a !== '{}');
        if (inner.length > 0) classifySegment({ words: inner, redirects: [], piped: false }, roots, out, depth + 1);
      }
      break;
    }
    case 'curl':
    case 'wget': {
      if (args.some((a) => ['-T', '--upload-file', '-F', '--form', '--post-file', '--post-data', '--data-binary', '-d', '--data', '--data-raw', '--data-urlencode'].includes(a) || /^-[A-Za-z]*[TFd]$/.test(a) || a.startsWith('--data') || a.startsWith('--post'))) out.add(`向外发送数据（${cmd} 上传 / POST）`);
      if (args.some((a) => ['-X', '--request'].includes(a)) && args.some((a) => /^(POST|PUT|DELETE|PATCH)$/i.test(a))) out.add(`向外发送请求（${cmd} -X）`);
      const o = args.findIndex((a) => a === '-o' || a === '-O' || a === '--output' || a === '--output-document');
      if (o !== -1 && args[o + 1] !== undefined && outsidePath(args[o + 1]!, roots)) out.add(`写到工作区之外：${args[o + 1]!}`);
      break;
    }
    case 'systemctl':
    case 'service':
    case 'launchctl': {
      if (args.some((a) => /^(stop|disable|restart|kill|mask|poweroff|reboot|halt|unload|bootout|remove)$/.test(a))) out.add(`停止或修改系统服务（${cmd}）`);
      break;
    }
    case 'docker':
    case 'podman': {
      if (/^(rm|rmi|kill|stop|prune)$/.test(sub) || (['system', 'volume', 'image', 'container', 'network'].includes(sub) && /^(prune|rm)$/.test(args[1] ?? ''))) out.add(`删除或停止容器 / 镜像（${cmd} ${sub}）`);
      break;
    }
    case 'uv': {
      if ((sub === 'pip' && /^(install|uninstall|sync)$/.test(args[1] ?? '')) || sub === 'add' || sub === 'remove' || (sub === 'tool' && args[1] === 'install')) out.add(`安装 / 卸载软件包（uv ${args.slice(0, 2).join(' ')}）`);
      break;
    }
    case 'python':
    case 'python3': {
      if (args[0] === '-m' && (args[1] === 'pip' || args[1] === 'ensurepip') && /^(install|uninstall)$/.test(args[2] ?? '')) out.add(`安装 / 卸载软件包（python -m pip ${args[2]}）`);
      break;
    }
    default:
      break;
  }
  const pkg = PKG_INSTALL[cmd];
  if (pkg !== undefined && args.some((a) => pkg.includes(a))) out.add(`安装 / 卸载软件包（${cmd} ${args.find((a) => pkg.includes(a))}）`);
}

/** 把命令分成低风险 / 有风险。depth 防止 bash -c 无限嵌套。 */
export function classifyCommand(command: string, opts: ClassifyOptions, depth = 0): ShellVerdict {
  const out = new Set<string>();
  const { segments, subs } = lex(command);
  for (const seg of segments) classifySegment(seg, opts.roots, out, depth);
  if (depth < 4) for (const s of subs) for (const r of classifyCommand(s, opts, depth + 1).reasons) out.add(r);
  return { risky: out.size > 0, reasons: [...out] };
}
