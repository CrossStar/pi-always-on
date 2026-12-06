// 工作区 agent 的 pi 工具集（D46）：read / edit / write 用 pi-durable 自带的实现（跑在 WsExecEnv 上），
// bash / grep / find / ls / web_search / web_fetch 在这里定义，都经 hub 转到工作区所在的机器（web 在 hub 上执行）。
// 风险判定与路径范围全在 hub；用户不在时有风险的命令会变成审批，bash 工具挂起等答复（与 ao_request 相同的信号）。

import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { type ToolExecutionApi, type ToolExecutionResult, type ToolPark, type ToolRegistration } from '@earendil-works/pi-durable';
import { defineTool } from './define-tool.ts';
import { createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { bool, int, num, obj, opt, str } from '@earendil-works/pi-schema';
import type { AgentHubApi } from './api.ts';
import { followShell, WsExecEnv } from './exec-env.ts';

const MAX_TEXT = 50 * 1024;

function text(s: string, isError = false): { output: { type: 'text'; text: string }[]; isError?: boolean } {
  return isError ? { output: [{ type: 'text', text: s }], isError: true } : { output: [{ type: 'text', text: s }] };
}

function clip(s: string, max = MAX_TEXT): string {
  return s.length <= max ? s : `${s.slice(0, max)}\n[… truncated, ${s.length} characters in total; narrow the search]`;
}

/** 审批的挂起：由宿主实现（登记审批、持久化、返回 sleep）。 */
export type ParkForApproval = (api: ToolExecutionApi, owner: string, title: string, approvalId: string, context: Context) => Promise<ToolPark<{ approvalId: string }>>;
/** 读审批答复：已答复返回 { status }，24 小时无答复返回 undefined。 */
export type ReadApproval = (api: ToolExecutionApi, approvalId: string, context: Context) => Promise<{ status: string } | undefined>;

export interface PiToolsOptions {
  hub: AgentHubApi;
  taskOf: (api: ToolExecutionApi) => string | undefined;
  park: ParkForApproval;
  readApproval: ReadApproval;
  forgetApproval: (api: ToolExecutionApi, approvalId: string, context: Context) => Promise<void>;
}

const NOT_WS = '这个工具只在工作区对话里可用。';

export function createPiTools(o: PiToolsOptions): ToolRegistration[] {
  const { hub } = o;
  const read = createReadTool() as unknown as ToolRegistration;
  const write = createWriteTool() as unknown as ToolRegistration;
  const piEdit = createEditTool() as unknown as ToolRegistration;
  // edit 与 write 都调用 env.writeFile：对话卡片要区分“修改了”与“写入了”
  const edit: ToolRegistration = {
    ...piEdit,
    async execute(args, api, context) {
      if (api.env instanceof WsExecEnv) api.env.writeTool = 'edit';
      return piEdit.execute(args, api, context);
    },
  };

  const BashParams = obj({
    command: str({ description: 'Command to execute (runs in the workspace folder on the machine that holds it; bash syntax, or PowerShell syntax when the workspace says shell kind="powershell")' }),
    timeout: opt(num({ description: 'Timeout in seconds (optional; default and maximum set by the owner)' })),
  });
  type BashCheckpoint = { approvalId: string };
  const bash = defineTool<typeof BashParams, JsonValue, BashCheckpoint>({
    name: 'bash',
    description:
      'Execute a shell command in the workspace folder (on the machine that holds the workspace). Returns combined stdout and stderr; output is truncated to the last 2000 lines or 50KB. ' +
      'The shell is bash on Linux and macOS and on Windows computers with Git Bash; on other Windows computers it is Windows PowerShell 5.1 (the workspace input then has <shell kind="powershell">): use PowerShell syntax there. ' +
      'When the user is away, risky commands (deleting recursively or outside the workspace, git push / reset --hard, sudo, installs, ssh / scp to other hosts, curl | sh, Stop-Process, iwr | iex, registry edits, writing outside the workspace …) ' +
      'wait for the user to approve; the call returns when they answer. Do not try to get around a denial with a different command.',
    parameters: BashParams,
    outputLimits: { retain: 'tail' },
    async execute(args, api, context) {
      const task = o.taskOf(api);
      if (task === undefined) return text(NOT_WS, true);
      const parked = api.checkpoint?.approvalId;
      let approval: string | undefined;
      if (parked !== undefined) {
        const answer = await o.readApproval(api as unknown as ToolExecutionApi, parked, context);
        if (answer === undefined) return text(`审批 ${parked} 24 小时内没有答复，命令没有运行。`, true);
        if (answer.status !== 'approved') {
          return text(`用户${answer.status === 'denied' ? '拒绝了' : '没有及时回答'}这条命令（审批 ${parked}，${answer.status}），命令没有运行。不要换个写法绕过；简短告诉用户，或者问他想怎么做。`, true);
        }
        approval = parked;
      }
      const start = await hub.wsShell({ task, op: 'start', command: args.command, ...(args.timeout === undefined ? {} : { timeout: args.timeout }), ...(approval === undefined ? {} : { approval }) });
      if (start['status'] === 'approval') {
        const id = String(start['approval']);
        const reasons = Array.isArray(start['reasons']) ? (start['reasons'] as string[]).join('；') : '';
        api.diagnostic({ severity: 'info', code: 'approval', message: `用户不在，这条命令需要他确认（审批 ${id}${reasons === '' ? '' : `：${reasons}`}）；等待答复` });
        return o.park(api as unknown as ToolExecutionApi, task, `运行命令：${args.command.slice(0, 100)}`, id, context);
      }
      if (start['status'] !== 'started') return text(String(start['text'] ?? '命令没有运行'), true);
      const timeoutSec = typeof start['timeoutSec'] === 'number' ? start['timeoutSec'] : undefined;
      if (start['via'] !== undefined && String(start['via']).startsWith('grant:')) api.diagnostic({ severity: 'info', code: 'grant', message: `依据授权 ${String(start['via']).slice(6)} 运行` });
      const run = await followShell(hub, task, String(start['id']), (t) => api.output(t), context.abortSignal);
      if (run.error !== undefined) {
        if (run.error.code === 'timeout') throw new Error(`Command timed out after ${timeoutSec ?? '?'} seconds`);
        if (run.error.code === 'aborted') throw new Error('Command aborted');
        throw new Error(run.error.message || 'command failed to start');
      }
      if (run.exitCode === 0) return api.retainedOutput().text === '' ? text('(no output)') : ({} satisfies ToolExecutionResult<JsonValue>);
      return { isError: true, diagnostics: [{ severity: 'error', code: 'exit_code', message: `Command exited with code ${run.exitCode ?? 'unknown'}` }] };
    },
    async cancel(_args, api, context) {
      const id = api.checkpoint?.approvalId;
      if (id !== undefined) await o.forgetApproval(api as unknown as ToolExecutionApi, id, context);
    },
  });

  const LsParams = obj({
    path: opt(str({ description: 'Directory to list (default: the workspace folder)' })),
    limit: opt(int({ minimum: 1, maximum: 5000, description: 'Maximum number of entries to return (default: 500)' })),
  });
  const ls = defineTool({
    name: 'ls',
    description: 'List directory contents. Returns entries sorted alphabetically, with / suffix for directories. Includes dotfiles.',
    parameters: LsParams,
    replay: 'safe',
    async execute(args, api) {
      const task = o.taskOf(api);
      if (task === undefined) return text(NOT_WS, true);
      const limit = args.limit ?? 500;
      const r = await hub.wsFs({ task, op: 'list', ...(args.path === undefined ? {} : { path: args.path }), limit });
      if (r['ok'] !== true) return text(String(r['message'] ?? 'cannot list'), true);
      const entries = (r['entries'] ?? []) as { name: string; kind: string }[];
      const lines = entries.map((e) => (e.kind === 'directory' ? `${e.name}/` : e.name));
      if (lines.length === 0) return text('(empty directory)');
      return text(clip(lines.join('\n') + (r['truncated'] === true ? `\n[${limit} entries limit reached; use limit or a narrower path]` : '')));
    },
  });

  const FindParams = obj({
    pattern: str({ description: "Glob pattern, e.g. '*.ts', '**/*.json', 'src/**/*.spec.ts'. Without '/', it matches file names at any depth" }),
    path: opt(str({ description: 'Directory to search in (default: the workspace folder)' })),
    limit: opt(int({ minimum: 1, maximum: 20000, description: 'Maximum number of results (default: 1000)' })),
  });
  const find = defineTool({
    name: 'find',
    description: 'Search for files by glob pattern. Returns paths relative to the search directory. Respects .gitignore and skips .git and node_modules.',
    parameters: FindParams,
    replay: 'safe',
    async execute(args, api) {
      const task = o.taskOf(api);
      if (task === undefined) return text(NOT_WS, true);
      const r = await hub.wsFs({ task, op: 'find', pattern: args.pattern, ...(args.path === undefined ? {} : { path: args.path }), limit: args.limit ?? 1000 });
      if (r['ok'] !== true) return text(String(r['message'] ?? 'find failed'), true);
      const paths = (r['paths'] ?? []) as string[];
      if (paths.length === 0) return text('No files found matching pattern');
      return text(clip(paths.join('\n') + (r['truncated'] === true ? '\n[results truncated: limit reached or the folder is too large; narrow the pattern or path]' : '')));
    },
  });

  const GrepParams = obj({
    pattern: str({ description: 'Search pattern (regex, or literal string with literal=true)' }),
    path: opt(str({ description: 'Directory or file to search (default: the workspace folder)' })),
    glob: opt(str({ description: "Filter files by glob, e.g. '*.py' or 'src/**/*.ts'" })),
    ignoreCase: opt(bool({ description: 'Case-insensitive search (default: false)' })),
    literal: opt(bool({ description: 'Treat pattern as a literal string (default: false)' })),
    context: opt(int({ minimum: 0, maximum: 20, description: 'Lines of context before and after each match (default: 0)' })),
    limit: opt(int({ minimum: 1, maximum: 2000, description: 'Maximum number of matches (default: 100)' })),
  });
  const grep = defineTool({
    name: 'grep',
    description: 'Search file contents for a pattern. Returns matching lines as path:line: text. Respects .gitignore; skips binary files and files over 4 MB. Long lines are truncated to 500 characters.',
    parameters: GrepParams,
    replay: 'safe',
    async execute(args, api) {
      const task = o.taskOf(api);
      if (task === undefined) return text(NOT_WS, true);
      const r = await hub.wsFs({
        task,
        op: 'grep',
        pattern: args.pattern,
        ...(args.path === undefined ? {} : { path: args.path }),
        ...(args.glob === undefined ? {} : { glob: args.glob }),
        ...(args.ignoreCase === undefined ? {} : { ignoreCase: args.ignoreCase }),
        ...(args.literal === undefined ? {} : { literal: args.literal }),
        ...(args.context === undefined ? {} : { context: args.context }),
        limit: args.limit ?? 100,
      });
      if (r['ok'] !== true) return text(String(r['message'] ?? 'grep failed'), true);
      const out = String(r['text'] ?? '');
      if (out === '') return text('No matches found');
      return text(clip(out + (r['limitReached'] === true ? `\n[${args.limit ?? 100} matches limit reached]` : r['truncated'] === true ? '\n[search stopped early: the folder is too large; narrow path or glob]' : '')));
    },
  });

  const SearchParams = obj({
    query: str({ minLength: 1, maxLength: 500, description: 'Search query' }),
    count: opt(int({ minimum: 1, maximum: 20, description: 'Number of results (default: 8)' })),
  });
  const webSearch = defineTool({
    name: 'web_search',
    description: 'Search the web. Returns titles, URLs and snippets; read a page with web_fetch.',
    parameters: SearchParams,
    replay: 'safe',
    async execute(args, api) {
      const task = o.taskOf(api);
      if (task === undefined) return text(NOT_WS, true);
      const r = await hub.wsWeb({ task, op: 'search', query: args.query, ...(args.count === undefined ? {} : { count: args.count }) });
      if (r['ok'] !== true) return text(String(r['message'] ?? 'search failed'), true);
      const results = (r['results'] ?? []) as { title: string; url: string; snippet: string }[];
      if (results.length === 0) return text(`No results (${String(r['provider'])}).`);
      return text(results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}${x.snippet === '' ? '' : `\n   ${x.snippet}`}`).join('\n'));
    },
  });

  const FetchParams = obj({
    url: str({ minLength: 8, maxLength: 4000, description: 'http(s) URL' }),
    maxChars: opt(int({ minimum: 1000, maximum: 200000, description: 'Maximum characters of page text (default: 40000)' })),
  });
  const webFetch = defineTool({
    name: 'web_fetch',
    description: 'Fetch a web page and return its readable text (title, headings, lists, tables, links). http(s) only; local and private network addresses are refused.',
    parameters: FetchParams,
    replay: 'safe',
    async execute(args, api) {
      const task = o.taskOf(api);
      if (task === undefined) return text(NOT_WS, true);
      const r = await hub.wsWeb({ task, op: 'fetch', url: args.url, ...(args.maxChars === undefined ? {} : { maxChars: args.maxChars }) });
      if (r['ok'] !== true) return text(String(r['message'] ?? 'fetch failed'), true);
      const head = [`URL: ${String(r['url'])} (HTTP ${String(r['status'])}${r['contentType'] === '' ? '' : `, ${String(r['contentType'])}`})`];
      if (typeof r['title'] === 'string' && r['title'] !== '') head.unshift(`# ${r['title']}`);
      return text(`${head.join('\n')}\n\n${String(r['text'] ?? '')}${r['truncated'] === true ? '\n[… truncated; raise maxChars to read more]' : ''}`, (r['status'] as number) >= 400);
    },
  });

  return [read, bash, edit, write, grep, find, ls, webSearch, webFetch].map((t) => t as unknown as ToolRegistration);
}
