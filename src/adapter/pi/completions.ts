// /ao 的参数补全：静态的子命令树 + 按需从 hub 取的动态值（作业、审批、任务、矩阵、机器）。
// 纯逻辑：动态值经注入的 Lookup 取得，连不上 hub 时只补静态部分。pi 把返回的 value 替换掉“正在输入的参数文字”（prefix 为整段参数），
// 所以每个 value 都是完整的参数行（例如 "task use t_01"），后面带空格以便接着输入。

/** pi-tui 的 AutocompleteItem（只用到这几个字段；不从 pi-tui 引类型，保持本文件无依赖）。 */
export interface CompletionItem {
  value: string;
  label: string;
  description?: string;
}

/** 动态值的种类。 */
export type DynamicKind = 'job' | 'approval' | 'task' | 'matrix' | 'peer';

/** 取动态值：返回 [值, 说明]；出错或超时由调用方兜底成空列表。 */
export type Lookup = (kind: DynamicKind) => Promise<readonly (readonly [string, string])[]>;

/** 一个位置能填什么：固定的词（带说明）、动态值、或自由文字（只给提示，不补全）。 */
type Slot = { words: Record<string, string> } | { dynamic: DynamicKind } | { hint: string };

/** 子命令：说明、之后各位置的候选（按位置；最后一个位置之后的不再补全）、可用的 --开关。 */
interface Sub {
  desc: string;
  args?: Slot[];
  flags?: Record<string, string>;
  /** 有下一级子命令（例如 task new）：下一个词从这里取，之后按下一级的 args / flags。 */
  subs?: Record<string, Sub>;
}

const TREE: Record<string, Sub> = {
  list: { desc: '作业列表（本任务；all 看全部）', args: [{ words: { all: '所有任务的作业' } }] },
  show: { desc: '作业详情', args: [{ dynamic: 'job' }] },
  logs: { desc: '作业日志', args: [{ dynamic: 'job' }, { words: { stdout: '标准输出', stderr: '标准错误' } }] },
  stop: { desc: '停止作业', args: [{ dynamic: 'job' }] },
  forget: { desc: '从列表里移除作业', args: [{ dynamic: 'job' }] },
  matrix: { desc: '矩阵列表 / 详情', args: [{ dynamic: 'matrix' }, { words: { pause: '暂停补位', resume: '恢复补位' } }] },
  timers: { desc: '定时器（all 看全部）', args: [{ words: { all: '所有任务的定时器' } }] },
  agent: {
    desc: '后台 agent',
    subs: {
      status: { desc: '状态' },
      ask: { desc: '直接问它', args: [{ hint: '<问题>' }] },
      move: { desc: '迁到另一台机器', args: [{ dynamic: 'peer' }], flags: { '--fresh': '不带旧对话' } },
    },
  },
  autonomy: { desc: '夜间自主模式', subs: { status: { desc: '已做的动作' }, confirm: { desc: '确认起草的配置' }, off: { desc: '立即收回' } } },
  approvals: { desc: '待审批' },
  approve: { desc: '同意', args: [{ dynamic: 'approval' }, { hint: '[选项]' }] },
  deny: { desc: '拒绝', args: [{ dynamic: 'approval' }] },
  briefs: { desc: '交代单' },
  away: { desc: '切换为离开', flags: { '--autonomy': '顺便开夜间 worktree' } },
  back: { desc: '切换为在场' },
  feishu: { desc: '把当前进展发到飞书（交接）', args: [{ hint: '[附言]' }] },
  cheatsheet: { desc: '速查表 PDF' },
  peers: { desc: '机器列表', subs: { add: { desc: '添加远端机器', args: [{ hint: '<名字>' }], flags: { '--ssh': '主机或 ssh 别名', '--home': '远端目录', '--cwd': '远端默认工作目录', '--default': '设为默认' } } } },
  notify: { desc: '通知层级', args: [{ words: { critical: '只推审批、失败', important: '再加正式实验成功等（默认）', all: '再加所有开始和结束' } }], flags: { '--present': 'on | off：在场时也推送' } },
  idle: { desc: '多久没输入算离开', args: [{ words: { '0': '只有 /ao away 才算离开', '30': '30 分钟（默认）', '60': '60 分钟' } }] },
  restart: { desc: '换成当前安装的 daemon 版本' },
  status: { desc: '连接与 hub 信息' },
  sessions: { desc: '所有会话和它们的任务' },
  member: { desc: '成员审计', subs: { log: { desc: '成员动态', args: [{ hint: '[名字]' }] } } },
  members: {
    desc: '群成员：工作树、动态、审阅、分工',
    subs: {
      list: { desc: '工作树与分工' },
      digest: { desc: '成员动态摘要' },
      review: { desc: '审阅某人的改动', args: [{ hint: '<名字>' }] },
      assign: { desc: '分配任务', args: [{ hint: '<名字>' }, { hint: '<内容>' }] },
      done: { desc: '标记分工完成', args: [{ hint: '<编号>' }] },
    },
  },
  task: {
    desc: '任务',
    subs: {
      new: { desc: '新建并绑定', args: [{ hint: '<标题>' }], flags: { '--worktree': '同时建独立 worktree' } },
      use: { desc: '在本会话接着干', args: [{ dynamic: 'task' }], flags: { '--takeover': '接管主驾驶' } },
      set: { desc: '改标题、机器、文件夹', args: [{ dynamic: 'task' }], flags: { '--title': '新标题', '--exec': '机器', '--project': '文件夹绝对路径' } },
      leave: { desc: '解除绑定' },
      list: { desc: '本目录的任务', args: [{ words: { all: '全部目录' } }] },
      chat: { desc: '建任务专属群（飞书）', args: [{ dynamic: 'task' }] },
      close: { desc: '收工', args: [{ dynamic: 'task' }] },
    },
  },
  setup: { desc: '接好一个可选渠道', subs: { feishu: { desc: '扫码接好飞书', flags: { '--check': '只检查不改', '--add-scopes': '补缺的权限' } } } },
};

/** 一个参数的取值的开关（下一个词是它的值，不当位置参数数）。 */
const VALUE_FLAGS = new Set(['--ssh', '--home', '--cwd', '--title', '--exec', '--project', '--present']);

const item = (head: string, word: string, desc: string): CompletionItem => ({ value: `${head}${word} `, label: word, description: desc });

/**
 * 补全 /ao 之后的参数文字（argText 是 "/ao " 之后、光标之前的全部文字）。没有候选时返回 null（pi 不显示菜单）。
 */
export async function aoCompletions(argText: string, lookup?: Lookup): Promise<CompletionItem[] | null> {
  const parts = argText.split(/\s+/);
  const current = parts.pop() ?? ''; // 正在输入的词（可能为空）
  const done = parts.filter((p) => p.length > 0);
  const head = done.length === 0 ? '' : `${done.join(' ')} `;
  const starts = (w: string): boolean => w.toLowerCase().startsWith(current.toLowerCase());
  const out: CompletionItem[] = [];

  // 第一个词：子命令
  if (done.length === 0) {
    for (const [w, s] of Object.entries(TREE)) if (starts(w)) out.push(item(head, w, s.desc));
    return out.length > 0 ? out : null;
  }
  let sub = TREE[done[0]!];
  let rest = done.slice(1);
  if (sub === undefined) return null;
  // 下一级子命令（task new、agent move …）
  if (sub.subs !== undefined) {
    if (rest.length === 0) {
      for (const [w, s] of Object.entries(sub.subs)) if (starts(w)) out.push(item(head, w, s.desc));
      return out.length > 0 ? out : null;
    }
    const next = sub.subs[rest[0]!];
    if (next === undefined) return null;
    sub = next;
    rest = rest.slice(1);
  }
  // 上一个词是要值的开关：--present 补 on / off，其余是自由文字
  const prev = rest[rest.length - 1];
  if (prev !== undefined && VALUE_FLAGS.has(prev)) {
    if (prev === '--present') for (const w of ['on', 'off']) if (starts(w)) out.push(item(head, w, w === 'on' ? '在场时也推送' : '只在离开后推送'));
    if (prev === '--exec' && lookup !== undefined) for (const [w, d] of await safe(lookup, 'peer')) if (starts(w)) out.push(item(head, w, d));
    return out.length > 0 ? out : null;
  }
  // 开关
  const used = new Set(rest.filter((r) => r.startsWith('--')));
  if (current.startsWith('-')) {
    for (const [w, d] of Object.entries(sub.flags ?? {})) if (!used.has(w) && starts(w)) out.push(item(head, w, d));
    return out.length > 0 ? out : null;
  }
  // 位置参数：去掉开关和开关的值后数位置
  let position = 0;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i]!.startsWith('--')) {
      if (VALUE_FLAGS.has(rest[i]!)) i += 1;
      continue;
    }
    position += 1;
  }
  const slot = sub.args?.[position];
  if (slot !== undefined && 'words' in slot) for (const [w, d] of Object.entries(slot.words)) if (starts(w)) out.push(item(head, w, d));
  if (slot !== undefined && 'dynamic' in slot && lookup !== undefined) {
    for (const [w, d] of await safe(lookup, slot.dynamic)) if (starts(w) || d.toLowerCase().includes(current.toLowerCase())) out.push(item(head, w, d));
  }
  // 位置参数之后（或者没有位置参数）还能加开关：空着时也列出来
  if (current === '' && (slot === undefined || 'hint' in slot)) {
    for (const [w, d] of Object.entries(sub.flags ?? {})) if (!used.has(w)) out.push(item(head, w, d));
  }
  return out.length > 0 ? out.slice(0, 50) : null;
}

async function safe(lookup: Lookup, kind: DynamicKind): Promise<readonly (readonly [string, string])[]> {
  try {
    return await lookup(kind);
  } catch {
    return [];
  }
}

/** 所有一级子命令（帮助文字与测试用）。 */
export const AO_SUBCOMMANDS: readonly string[] = Object.keys(TREE);
