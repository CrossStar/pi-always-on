// 工作区 agent 的 bash 命令分级（hub 侧；design.md §12.11、D46）。
// 用户不在时，命中“破坏性 / 不可逆 / 对外”清单的命令先走审批（或授权 shell.risky），其余直接运行。
// 这是一个分级器，不是沙箱：它按词法看命令（拆分 ; && || | & 与换行，展开 bash -c / sh -c 与 $( ) ` ` 里的命令，
// 跳过 env / nohup / time / nice / xargs 等前缀），看不懂的写法（eval、解释器里的代码、变量拼出的命令）只能按字面判断。
// 真正的边界是：命令在工作区所在的机器上以 daemon 用户的权限运行、cwd 为工作区文件夹；docs/engine.md 写明了这些限制。
// Windows 上没有 Git Bash 时命令由 PowerShell 运行（kernel/exec/shell.ts）：shell = 'powershell' 时按 PowerShell 的词法拆分
// （反引号转义、\ 是路径分隔符、{ } 脚本块里的命令也要看），命令名不分大小写并展开常用别名（rm → Remove-Item、iex、iwr …）；
// PowerShell 与 Windows 自带命令（Remove-Item -Recurse、Stop-Process、Invoke-Expression、Set-ExecutionPolicy、reg、format、
// diskpart、schtasks、netsh …）的规则对所有 shell 都生效（bash 里也可以 powershell -c / cmd /c 调它们）。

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
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'python', 'python3', 'perl', 'ruby', 'node', 'powershell', 'pwsh', 'cmd']);
/** PowerShell 里跳过的前缀：& 调用运算符、. dot-source。 */
const PS_WRAPPERS = new Set(['&', '.']);
/** PowerShell 的常用别名（小写）→ 命令名（小写）。只在 shell = 'powershell' 时展开（bash 里 rm 就是 rm）。 */
const PS_ALIASES: Record<string, string> = {
  rm: 'remove-item', del: 'remove-item', erase: 'remove-item', ri: 'remove-item', rd: 'remove-item', rmdir: 'remove-item',
  kill: 'stop-process', spps: 'stop-process',
  iex: 'invoke-expression',
  iwr: 'invoke-webrequest', curl: 'invoke-webrequest', wget: 'invoke-webrequest',
  irm: 'invoke-restmethod',
  saps: 'start-process', start: 'start-process',
  cp: 'copy-item', copy: 'copy-item', cpi: 'copy-item',
  mv: 'move-item', move: 'move-item', mi: 'move-item',
  sc: 'set-content', ac: 'add-content',
  ni: 'new-item', md: 'new-item', mkdir: 'new-item',
  ren: 'rename-item', rni: 'rename-item',
  icm: 'invoke-command', etsn: 'enter-pssession', nsn: 'new-pssession',
  sp: 'set-itemproperty', si: 'set-item',
};
/** 一律有风险的 PowerShell 命令与 Windows 自带程序（小写）。 */
const PS_ALWAYS: Record<string, string> = {
  'invoke-expression': 'Invoke-Expression 拼出的命令无法判断（iex）',
  'stop-process': '结束进程（Stop-Process）',
  'stop-computer': '关机 / 重启',
  'restart-computer': '关机 / 重启',
  'set-executionpolicy': '修改 PowerShell 执行策略（Set-ExecutionPolicy）',
  'stop-service': '停止或修改系统服务',
  'remove-service': '停止或修改系统服务',
  'set-service': '停止或修改系统服务',
  'suspend-service': '停止或修改系统服务',
  'format-volume': '格式化磁盘',
  'clear-disk': '擦除磁盘',
  'initialize-disk': '改分区表',
  'remove-partition': '改分区表',
  'new-partition': '改分区表',
  'resize-partition': '改分区表',
  diskpart: '改分区表（diskpart）',
  bcdedit: '修改系统启动配置（bcdedit）',
  'new-localuser': '修改系统用户',
  'remove-localuser': '修改系统用户',
  'set-localuser': '修改系统用户',
  'add-localgroupmember': '修改系统用户',
  'register-scheduledtask': '修改定时任务',
  'unregister-scheduledtask': '修改定时任务',
  'set-scheduledtask': '修改定时任务',
  'set-mppreference': '修改 Windows 安全中心设置',
  'add-mppreference': '修改 Windows 安全中心设置',
  'new-netfirewallrule': '修改防火墙',
  'set-netfirewallprofile': '修改防火墙',
  'remove-netfirewallrule': '修改防火墙',
  netsh: '修改网络 / 防火墙设置（netsh）',
  takeown: '取得文件所有权（takeown）',
  runas: '提权（runas）',
  'enter-pssession': '连接其他机器（PowerShell 远程）',
  'new-pssession': '连接其他机器（PowerShell 远程）',
  'send-mailmessage': '向外发送邮件',
  'start-bitstransfer': '后台传输文件（BITS）',
  'clear-recyclebin': '清空回收站',
  'set-acl': '修改权限（Set-Acl）',
};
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
const SAFE_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', 'nul', 'NUL', '$null', '$NULL', '$Null']);

/** 词法拆分：引号、反斜杠、运算符；返回各段与 $( ) / 反引号里的子命令文本。 */
function lex(cmd: string, mode: ClassifyMode = 'bash'): { segments: Segment[]; subs: string[] } {
  if (mode !== 'bash') return lexPs(cmd);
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

/**
 * PowerShell 的词法拆分（粗略）：反引号转义，'…' 原样（'' 为一个单引号），"…" 里的 $( ) 是子命令，\ 是普通字符；
 * ; 换行 | && || ( ) { } 分段（脚本块里的命令也当作命令看），& 单独出现是调用运算符；# 与 <# #> 是注释；
 * > >> 2> *> 是重定向（2>&1 不算写文件）。
 */
function lexPs(cmd: string): { segments: Segment[]; subs: string[] } {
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
  const closeParen = (i: number): number => {
    let depth = 1;
    for (let j = i; j < cmd.length; j++) {
      const c = cmd[j];
      if (c === '`') j++;
      else if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return j;
    }
    return cmd.length;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === '`') {
      const n = cmd[i + 1] ?? '';
      if (n === '\n' || n === '\r') {
        // 行尾的反引号：续行
        i += cmd[i + 1] === '\r' && cmd[i + 2] === '\n' ? 2 : 1;
        endWord();
        continue;
      }
      word += n;
      inWord = true;
      i++;
    } else if (c === "'") {
      let j = i + 1;
      for (; j < cmd.length; j++) {
        if (cmd[j] === "'") {
          if (cmd[j + 1] === "'") {
            word += "'";
            j++;
          } else break;
        } else word += cmd[j];
      }
      inWord = true;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length; j++) {
        const d = cmd[j];
        if (d === '`') {
          word += cmd[j + 1] ?? '';
          j++;
        } else if (d === '"') {
          if (cmd[j + 1] === '"') {
            word += '"';
            j++;
          } else break;
        } else if (d === '$' && cmd[j + 1] === '(') {
          const end = closeParen(j + 2);
          subs.push(cmd.slice(j + 2, end));
          word += cmd.slice(j, end + 1);
          j = end;
        } else word += d;
      }
      inWord = true;
      i = j;
    } else if ((c === '$' || c === '@') && cmd[i + 1] === '(') {
      const end = closeParen(i + 2);
      subs.push(cmd.slice(i + 2, end));
      word += cmd.slice(i, end + 1);
      inWord = true;
      i = end;
    } else if (c === '$' && cmd[i + 1] === '{') {
      // ${env:PATH} 这类变量名
      const end = cmd.indexOf('}', i + 2);
      word += cmd.slice(i, end === -1 ? cmd.length : end + 1);
      inWord = true;
      i = end === -1 ? cmd.length : end;
    } else if (c === '|') {
      if (cmd[i + 1] === '|') {
        endSeg(false);
        i++;
      } else endSeg(true);
    } else if (c === ';' || c === '\n' || c === '(' || c === ')' || c === '{' || c === '}') {
      endSeg(false);
    } else if (c === '&') {
      if (cmd[i + 1] === '&') {
        endSeg(false);
        i++;
      } else {
        // 调用运算符：& 'C:\x\tool.exe' 参数
        endWord();
        cur.words.push('&');
      }
    } else if (c === '>') {
      // 2>&1、*>&1 之类的流合并不算写文件
      if (inWord && /^[\d*]$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      if (cmd[i + 1] === '>') i++;
      if (cmd[i + 1] === '&') {
        i += /\d/.test(cmd[i + 2] ?? '') ? 2 : 1;
        continue;
      }
      pendingRedirect = true;
    } else if (c === '<' && cmd[i + 1] === '#') {
      const end = cmd.indexOf('#>', i + 2);
      i = end === -1 ? cmd.length : end + 1;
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

export type ShellMode = 'bash' | 'sh' | 'powershell' | 'cmd';
/** 词法与规则用的模式（sh 按 bash 处理）。 */
type ClassifyMode = 'bash' | 'powershell' | 'cmd';

export interface ClassifyOptions {
  /** 工作区文件夹与额外允许的目录（绝对路径）。 */
  roots: readonly string[];
  /** 运行命令的 shell（exec 报告的，kernel/exec/shell.ts）；默认 bash。 */
  shell?: ShellMode;
}

/** 绝对路径（或 ~ 开头）且不在任何 root 里。相对路径看是否用 .. 跳出去。 */
function outsidePath(arg: string, roots: readonly string[]): boolean {
  if (arg.length === 0 || SAFE_SINKS.has(arg)) return false;
  if (arg.startsWith('~')) return true;
  // 用户目录、环境变量拼出的路径：$HOME/x、${HOME}、$env:USERPROFILE\x、%APPDATA%\x
  if (/^\$(\{)?(home|env:)/i.test(arg) || /^%[A-Za-z_][A-Za-z0-9_()]*%/.test(arg)) return true;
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

/** PowerShell 参数的前缀匹配（-Rec 即 -Recurse；-Path:x 写法取冒号前）。 */
function isParam(a: string, full: string): boolean {
  if (!a.startsWith('-') || a.length < 2) return false;
  const p = a.slice(1).toLowerCase().replace(/:.*$/, '');
  return p.length > 0 && full.startsWith(p);
}

/** 参数 names 之一后面的值（-Path x、-Path:x）。 */
function paramValues(args: readonly string[], names: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-') || a.length < 3) continue;
    const name = a.slice(1).toLowerCase().replace(/:.*$/, '');
    if (!names.includes(name)) continue;
    const colon = a.indexOf(':');
    if (colon !== -1) out.push(a.slice(colon + 1));
    else if (args[i + 1] !== undefined) out.push(args[i + 1]!);
  }
  return out;
}

const REGISTRY_PATH = /^(hklm|hkcu|hkcr|hku|hkcc|hkey_[a-z_]+)(:|\\|$)|^registry::/i;

/** 内层命令（bash -c、powershell -Command / -EncodedCommand、cmd /c）。 */
function nestedCommand(cmd: string, args: readonly string[]): { text: string; mode: ClassifyMode } | { opaque: string } | undefined {
  if (cmd === 'sh' || cmd === 'bash' || cmd === 'zsh' || cmd === 'dash' || cmd === 'ksh') {
    const i = args.indexOf('-c');
    return i !== -1 && args[i + 1] !== undefined ? { text: args[i + 1]!, mode: 'bash' } : undefined;
  }
  if (cmd === 'powershell' || cmd === 'pwsh') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (/^-(e|ec|enc|encodedcommand|encodedcomman|encodedcomma|encodedcomm|encodedcom|encodedco|encodedc|encoded|encode|encod|enco)$/i.test(a)) {
        const b64 = args[i + 1] ?? '';
        const text = Buffer.from(b64, 'base64').toString('utf16le');
        if (b64 === '' || !/^[A-Za-z0-9+/=]+$/.test(b64) || text.includes('\uFFFD')) return { opaque: '编码过的 PowerShell 命令（-EncodedCommand）无法判断' };
        return { text, mode: 'powershell' };
      }
      if (/^-(c|co|com|comm|comma|comman|command)$/i.test(a)) return { text: args.slice(i + 1).join(' '), mode: 'powershell' };
      if (/^-(f|fi|fil|file)$/i.test(a)) return undefined;
    }
    // powershell "Remove-Item …"：没有 -Command 时剩下的参数就是命令
    const rest = args.filter((a) => !a.startsWith('-'));
    return rest.length > 0 ? { text: rest.join(' '), mode: 'powershell' } : undefined;
  }
  if (cmd === 'cmd') {
    const i = args.findIndex((a) => /^\/[ck]$/i.test(a));
    return i !== -1 ? { text: args.slice(i + 1).join(' '), mode: 'cmd' } : undefined;
  }
  return undefined;
}

function own(map: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function classifySegment(seg: Segment, roots: readonly string[], out: Set<string>, depth: number, mode: ClassifyMode = 'bash'): void {
  const ps = mode === 'powershell';
  const win = mode === 'powershell' || mode === 'cmd';
  for (const r of seg.redirects) if (outsidePath(r, roots)) out.add(`写到工作区之外：${r}`);
  let words = seg.words;
  // 去掉 VAR=value 前缀与包装命令
  for (;;) {
    if (!win) while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words = words.slice(1);
    const w = words[0];
    if (w === undefined) return;
    if (ps && PS_WRAPPERS.has(w)) {
      words = words.slice(1);
      continue;
    }
    const b = base(w);
    if (WRAPPERS.has(win ? b.toLowerCase() : b)) {
      words = words.slice(1);
      // 包装命令自己的选项（timeout 10、nice -n 5、xargs -0 …）
      while (words.length > 0 && (words[0]!.startsWith('-') || /^\d+[smhd]?$/.test(words[0]!))) words = words.slice(1);
      continue;
    }
    break;
  }
  const word0 = words[0]!;
  const lc = base(word0).toLowerCase();
  // PowerShell：命令名不分大小写、展开别名（sc.exe 这种写了 .exe 的是程序本身，不是别名）
  const cmd = win ? (ps && !/\.exe$/i.test(word0) ? (own(PS_ALIASES, lc) ?? lc) : lc) : base(word0);
  const args = words.slice(1);
  const sub = args[0] ?? '';
  const always = own(ALWAYS, win ? lc : cmd) ?? own(PS_ALWAYS, cmd) ?? (win ? undefined : own(PS_ALWAYS, lc));
  if (always !== undefined) out.add(always);
  if (/^mkfs(\..*)?$/.test(cmd)) out.add('格式化（mkfs）');
  // 管道进解释器：curl … | sh、iwr … | powershell -
  if (seg.piped && SHELLS.has(cmd) && !args.some((a) => a === '-c' || /^-(c|command|f|file)$/i.test(a) || /^\/c$/i.test(a) || a.endsWith('.py') || a.endsWith('.sh') || a.endsWith('.js') || /\.ps1$/i.test(a))) out.add(`把管道里的内容交给 ${cmd} 执行（例如 curl | sh）`);
  // bash -c "…"、powershell -Command "…"、cmd /c "…"：递归
  if (SHELLS.has(cmd) && depth < 4) {
    const inner = nestedCommand(cmd, args);
    if (inner !== undefined && 'opaque' in inner) out.add(inner.opaque);
    else if (inner !== undefined) for (const r of classifyCommand(inner.text, { roots, shell: inner.mode }, depth + 1).reasons) out.add(r);
  }
  classifyWindows(cmd, args, roots, out, mode, /\.exe$/i.test(word0));
  switch (cmd) {
    case 'rm':
    case 'rmdir':
    case 'del':
    case 'rd': {
      if (cmd === 'rm' && (hasFlag(args, 'r', ['--recursive']) || hasFlag(args, 'R'))) out.add('递归删除（rm -r）');
      // cmd 的 del /s、rd /s（/q 之类的开关不是路径）
      const switches = cmd !== 'rm' && win;
      if (cmd !== 'rm' && args.some((a) => /^\/s$/i.test(a))) out.add(`递归删除（${cmd} /s）`);
      for (const a of args) if (!a.startsWith('-') && !(switches && /^\/[a-z](:.*)?$/i.test(a)) && outsidePath(a, roots)) out.add(`删除工作区之外的文件：${a}`);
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
        if (inner.length > 0) classifySegment({ words: inner, redirects: [], piped: false }, roots, out, depth + 1, mode);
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

/** PowerShell 命令与 Windows 自带程序的规则（cmd 已小写、别名已展开）。 */
function classifyWindows(cmd: string, args: readonly string[], roots: readonly string[], out: Set<string>, mode: ClassifyMode, exe: boolean): void {
  const nonFlag = args.filter((a) => !a.startsWith('-'));
  const lcArgs = args.map((a) => a.toLowerCase());
  const outside = (paths: readonly string[], what: string): void => {
    for (const a of paths) if (a !== '' && outsidePath(a, roots)) out.add(`${what}：${a}`);
  };
  if (['set-itemproperty', 'new-itemproperty', 'remove-itemproperty', 'rename-itemproperty', 'new-item', 'remove-item', 'set-item', 'copy-item', 'move-item', 'clear-itemproperty'].includes(cmd) && args.some((a) => REGISTRY_PATH.test(a))) {
    out.add('修改注册表');
    return;
  }
  switch (cmd) {
    case 'remove-item': {
      if (args.some((a) => isParam(a, 'recurse'))) out.add('递归删除（Remove-Item -Recurse）');
      outside(nonFlag, '删除工作区之外的文件');
      if (nonFlag.some((a) => a === '*' || a === '.' || a === '..' || a === '/' || a === '\\' || /^[A-Za-z]:[\\/]?$/.test(a))) out.add('删除整个目录的内容');
      break;
    }
    case 'copy-item':
    case 'move-item': {
      const dest = paramValues(args, ['destination']);
      outside(dest.length > 0 ? dest : nonFlag.slice(-1), '写到工作区之外');
      if (cmd === 'move-item') outside(paramValues(args, ['path', 'literalpath']).concat(dest.length > 0 ? [] : nonFlag.slice(0, -1)), '移走工作区之外的文件');
      break;
    }
    case 'set-content':
    case 'add-content':
    case 'out-file':
    case 'new-item':
    case 'rename-item':
    case 'clear-content':
    case 'export-csv':
    case 'expand-archive':
    case 'compress-archive': {
      const named = paramValues(args, ['path', 'literalpath', 'filepath', 'destinationpath', 'newname']);
      outside(named.length > 0 ? named : nonFlag.slice(0, 1), '写到工作区之外');
      break;
    }
    case 'invoke-webrequest':
    case 'invoke-restmethod': {
      const method = paramValues(args, ['method']).map((m) => m.toLowerCase());
      if (method.some((m) => ['post', 'put', 'delete', 'patch'].includes(m))) out.add('向外发送请求（-Method）');
      if (args.some((a) => isParam(a, 'body') || isParam(a, 'infile'))) out.add('向外发送数据（-Body / -InFile）');
      outside(paramValues(args, ['outfile']), '写到工作区之外');
      break;
    }
    case 'start-process': {
      const verb = paramValues(args, ['verb']).map((v) => v.toLowerCase());
      if (verb.includes('runas')) out.add('提权（Start-Process -Verb RunAs）');
      break;
    }
    case 'invoke-command': {
      if (args.some((a) => isParam(a, 'computername') || a.toLowerCase() === '-cn' || isParam(a, 'session') || isParam(a, 'hostname'))) out.add('连接其他机器（PowerShell 远程）');
      break;
    }
    case 'install-module':
    case 'install-package':
    case 'uninstall-module':
    case 'uninstall-package':
    case 'install-script':
      out.add(`安装 / 卸载软件包（${cmd}）`);
      break;
    case 'reg': {
      if (/^(add|delete|import|restore|load|unload|copy)$/i.test(args[0] ?? '')) out.add(`修改注册表（reg ${args[0]!.toLowerCase()}）`);
      break;
    }
    case 'schtasks': {
      if (lcArgs.some((a) => ['/create', '/delete', '/change', '/run', '/end'].includes(a))) out.add('修改定时任务（schtasks）');
      break;
    }
    case 'net': {
      const v = (args[0] ?? '').toLowerCase();
      if ((v === 'user' || v === 'localgroup') && lcArgs.some((a) => a === '/add' || a === '/delete' || a === '/active:no')) out.add('修改系统用户（net）');
      if (v === 'stop') out.add('停止或修改系统服务');
      if (v === 'share' || v === 'use') out.add('连接或共享网络文件夹（net）');
      break;
    }
    case 'sc': {
      if ((mode !== 'powershell' || exe) && /^(stop|delete|config|create|failure)$/i.test(args[0] ?? '')) out.add('停止或修改系统服务（sc）');
      break;
    }
    case 'icacls': {
      if (lcArgs.some((a) => /^\/(grant|deny|reset|setowner|remove|setintegritylevel)/.test(a))) out.add('修改权限（icacls）');
      break;
    }
    case 'vssadmin': {
      if (/^(delete|resize)$/i.test(args[0] ?? '')) out.add('删除卷影副本（vssadmin）');
      break;
    }
    case 'wmic': {
      if (lcArgs.some((a) => a === 'delete' || a === 'call' || a === 'terminate')) out.add('用 wmic 修改系统或结束进程');
      break;
    }
    case 'cipher': {
      if (lcArgs.some((a) => a.startsWith('/w'))) out.add('擦除磁盘空闲空间（cipher /w）');
      break;
    }
    case 'wevtutil': {
      if (/^(cl|clear-log)$/i.test(args[0] ?? '')) out.add('清除事件日志');
      break;
    }
    case 'scoop': {
      if (/^(install|uninstall)$/i.test(args[0] ?? '')) out.add(`安装 / 卸载软件包（scoop ${args[0]!.toLowerCase()}）`);
      break;
    }
    default:
      break;
  }
}

/** 把命令分成低风险 / 有风险。depth 防止 bash -c 无限嵌套。 */
export function classifyCommand(command: string, opts: ClassifyOptions, depth = 0): ShellVerdict {
  const out = new Set<string>();
  const mode: ClassifyMode = opts.shell === 'powershell' || opts.shell === 'cmd' ? opts.shell : 'bash';
  const { segments, subs } = lex(command, mode);
  for (const seg of segments) classifySegment(seg, opts.roots, out, depth, mode);
  if (depth < 4) for (const s of subs) for (const r of classifyCommand(s, opts, depth + 1).reasons) out.add(r);
  return { risky: out.size > 0, reasons: [...out] };
}
