// research-experiment-code 项目的能力（design.md §6.4）：gate —— 登记或补跑正式实验前的强制检查。
// 只读：读 review/status.md、review/question.md、conf/matrix/、git 状态。

import { execFileSync } from 'node:child_process';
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

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim();
  } catch {
    return undefined;
  }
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
export function checkGate(root: string, matrix?: string): GateResult {
  if (!isResearchTemplate(root)) {
    const commit = git(root, ['rev-parse', 'HEAD']);
    return { applicable: false, ok: true, reasons: [], commit, todo: {} };
  }
  const reasons: string[] = [];
  const head = git(root, ['rev-parse', 'HEAD']);
  if (head === undefined) reasons.push('not a git repository or no commits');
  const dirty = git(root, ['status', '--porcelain', '--', 'src', 'conf', 'tools']);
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

/** 从 `tools/matrix.py <名称> ...` 命令中取矩阵名。 */
export function matrixNameFromCommand(command: string[] | string): string | undefined {
  const parts = typeof command === 'string' ? command.split(/\s+/) : command;
  const i = parts.findIndex((p) => /tools\/matrix\.py$/.test(p));
  if (i < 0) return undefined;
  return parts.slice(i + 1).find((p) => !p.startsWith('-'));
}
