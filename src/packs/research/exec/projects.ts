// research-experiment-code 项目的能力（design.md §6.4）：gate —— 登记或补跑正式实验前的强制检查。
// 只读：读 review/status.md、review/question.md、conf/matrix/、git 状态。

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface GateResult {
  /** 项目是否是 research-experiment-code 模板（有 review/question.md 与 tools/matrix.py）。 */
  applicable: boolean;
  ok: boolean;
  reasons: string[];
  commit: string | undefined;
  /** status.md 中“需要你处理”的条目类型计数。 */
  todo: Record<string, number>;
}

/** 运行 git（异步，exec 与 hub 同进程时不阻塞事件循环）；失败时 undefined。 */
function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolveP) => {
    execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15_000, windowsHide: true }, (error, stdout) => {
      resolveP(error === null ? String(stdout).trim() : undefined);
    });
  });
}

export function isResearchTemplate(root: string): boolean {
  return existsSync(join(root, 'review', 'question.md')) && existsSync(join(root, 'tools', 'matrix.py'));
}

/** 解析 status.md：commit、检查是否全绿、“需要你处理”的条目。 */
export function parseStatus(text: string): { commit: string | undefined; allGreen: boolean; todo: Record<string, number>; failedSteps: string[] } {
  const commit = /^# 状态 · commit (\S+)/m.exec(text)?.[1];
  // 第一张表：检查步骤标记
  const lines = text.split('\n');
  const tableStart = lines.findIndex((l) => l.startsWith('|'));
  let allGreen = false;
  const failedSteps: string[] = [];
  if (tableStart >= 0) {
    const header = (lines[tableStart] ?? '').split('|').map((c) => c.trim()).filter((c) => c.length > 0);
    const marks = (lines[tableStart + 2] ?? '').split('|').map((c) => c.trim()).filter((c) => c.length > 0);
    allGreen = marks.length > 0;
    marks.forEach((m, i) => {
      // 最后一列“变异”是计数或“未运行”，不计入全绿判断
      if (i === marks.length - 1 && header[i] === '变异') return;
      if (!m.includes('✅')) {
        allGreen = false;
        failedSteps.push(header[i] ?? `#${i}`);
      }
    });
  }
  const todo: Record<string, number> = {};
  const section = /^## 需要你处理\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1] ?? '';
  if (!/^\s*无。\s*$/m.test(section)) {
    for (const row of section.split('\n').filter((l) => l.startsWith('|')).slice(2)) {
      const type = row.split('|')[1]?.trim();
      if (type !== undefined && type.length > 0) todo[type] = (todo[type] ?? 0) + 1;
    }
  }
  return { commit, allGreen, todo, failedSteps };
}

/** 正式实验的 gate（design.md §6.4、§9.1）：任何一项不满足都返回 ok=false 和原因。 */
export async function checkGate(root: string, matrix?: string): Promise<GateResult> {
  if (!isResearchTemplate(root)) {
    const commit = await git(root, ['rev-parse', 'HEAD']);
    return { applicable: false, ok: true, reasons: [], commit, todo: {} };
  }
  const reasons: string[] = [];
  const head = await git(root, ['rev-parse', 'HEAD']);
  if (head === undefined) reasons.push('not a git repository or no commits');
  const dirty = await git(root, ['status', '--porcelain', '--', 'src', 'conf', 'tools']);
  if (dirty !== undefined && dirty.length > 0) reasons.push(`uncommitted changes under src/conf/tools: ${dirty.split('\n').slice(0, 5).join('; ')}`);
  const statusPath = join(root, 'review', 'status.md');
  let todo: Record<string, number> = {};
  if (!existsSync(statusPath)) reasons.push('review/status.md missing; run uv run python tools/review.py');
  else {
    const st = parseStatus(readFileSync(statusPath, 'utf8'));
    todo = st.todo;
    if (head !== undefined && st.commit !== undefined && !head.startsWith(st.commit) && !st.commit.startsWith(head.slice(0, st.commit.length))) {
      reasons.push(`status.md is stale (commit ${st.commit}, HEAD ${head.slice(0, 12)}); rerun tools/review.py`);
    }
    if (!st.allGreen) reasons.push(`checks not green: ${st.failedSteps.join(', ') || 'unknown'}`);
    if ((todo['待批决定'] ?? 0) > 0) reasons.push(`${todo['待批决定']} research decision(s) awaiting approval in status.md`);
  }
  if (matrix !== undefined) {
    if (!existsSync(join(root, 'conf', 'matrix', `${matrix}.yaml`))) reasons.push(`conf/matrix/${matrix}.yaml not found`);
    const question = existsSync(join(root, 'review', 'question.md')) ? readFileSync(join(root, 'review', 'question.md'), 'utf8') : '';
    const formal = /^## +\S+ +正式实验\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(question)?.[1] ?? '';
    if (!formal.includes(matrix)) reasons.push(`matrix ${matrix} is not listed in question.md section 正式实验`);
  }
  return { applicable: true, ok: reasons.length === 0, reasons, commit: head, todo };
}

/** 从 `tools/matrix.py <名称> ...` 命令中取矩阵名（也识别 `sh -c '... tools/matrix.py x'` 这类拼在一个参数里的写法）。 */
export function matrixNameFromCommand(command: string[] | string): string | undefined {
  const parts = (typeof command === 'string' ? command : command.join(' ')).split(/\s+/).map((p) => p.replace(/^['"]|['"]$/g, ''));
  const i = parts.findIndex((p) => /(^|\/)tools\/matrix\.py$/.test(p));
  if (i < 0) return undefined;
  const rest = parts.slice(i + 1);
  for (let k = 0; k < rest.length; k += 1) {
    const p = rest[k] ?? '';
    if (p === '--jobs' || p === '--override') {
      k += 1; // 带值的选项
      continue;
    }
    if (p.startsWith('-') || p.length === 0) continue;
    return p;
  }
  return undefined;
}

/** 命令是否为正式（非 --smoke）的 matrix.py 运行。 */
export function isFormalMatrixCommand(command: string[] | string): boolean {
  const text = typeof command === 'string' ? command : command.join(' ');
  return matrixNameFromCommand(command) !== undefined && !/--smoke\b/.test(text) && !/--dry-run\b/.test(text);
}

/** 项目能力（design.md §6.4）；只探测，不执行。 */
export interface ProjectCapabilities {
  template: boolean;
  gate: boolean;
  /** tools/matrix.py 支持 --retry-failed（D25）。 */
  retryCell: boolean;
  /** 项目声明支持从 checkpoint 续跑（存在 .ao/resume）（D26）。 */
  resume: boolean;
  categorize: boolean;
}

export function projectCapabilities(root: string): ProjectCapabilities {
  const template = isResearchTemplate(root);
  let retryCell = false;
  try {
    retryCell = readFileSync(join(root, 'tools', 'matrix.py'), 'utf8').includes('--retry-failed');
  } catch {
    retryCell = false;
  }
  return { template, gate: template, retryCell, resume: existsSync(join(root, '.ao', 'resume')), categorize: true };
}

/** 补跑命令：在原命令（保留 `uv run python` 前缀与 --jobs）上加 --retry-failed；没有原命令时用标准写法。 */
export function retryCellsCommand(name: string, jobs: number | undefined, base?: string[] | string): string[] | string {
  const jobsArgs = jobs === undefined ? [] : ['--jobs', String(jobs)];
  if (base !== undefined && matrixNameFromCommand(base) === name && isFormalMatrixCommand(base)) {
    const text = typeof base === 'string' ? base : base.join(' ');
    if (/--retry-failed\b/.test(text)) return base;
    const patchText = (s: string): string => {
      const withJobs = jobs === undefined ? s : /--jobs[\s=]+\d+/.test(s) ? s.replace(/--jobs[\s=]+\d+/, `--jobs ${jobs}`) : `${s} --jobs ${jobs}`;
      return `${withJobs} --retry-failed`;
    };
    if (typeof base === 'string') return patchText(base);
    const out = [...base];
    const last = out.length - 1;
    // `sh -c '<命令>'` 或单个带空格的参数：改脚本字符串
    if (/tools\/matrix\.py/.test(out[last] ?? '') && /\s/.test(out[last] ?? '')) {
      out[last] = patchText(out[last] ?? '');
      return out;
    }
    const j = out.indexOf('--jobs');
    if (jobs !== undefined) {
      if (j >= 0 && j + 1 < out.length) out[j + 1] = String(jobs);
      else out.push(...jobsArgs);
    }
    out.push('--retry-failed');
    return out;
  }
  return ['uv', 'run', 'python', 'tools/matrix.py', name, ...jobsArgs, '--retry-failed'];
}
