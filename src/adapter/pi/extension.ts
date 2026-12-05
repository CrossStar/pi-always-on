// pi 扩展：ao_* 工具、/ao 命令、事件投递、状态栏与小部件（design.md §11.3、§18）。

import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Type, type TSchema } from 'typebox';
import { HubClient } from '../../client/hub-client.ts';
import { defaultHome } from '../../kernel/common/config.ts';
import { wantsWake, type AoEvent } from '../../kernel/domain/event.ts';
import { eventOneLiner, renderEventBatch, renderJobDetail, renderJobList, statusLine, type JobSummary } from './format.ts';
import { openPanel } from './panel.ts';

const MESSAGE_TYPE = 'ao-events';
const DIGEST_TYPE = 'ao-digest';
const RECEIPT_TIMEOUT_MS = 120_000;

const lit = <T extends string>(values: readonly T[]): TSchema => Type.Union(values.map((v) => Type.Literal(v)));

function text(value: string): { content: { type: 'text'; text: string }[]; details: undefined } {
  return { content: [{ type: 'text', text: value }], details: undefined };
}

/** 旧插件 pi-background-tasks 是否也在加载（并存期间它占用 shift+down）。 */
function oldPluginInstalled(): boolean {
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), '.pi', 'agent', 'settings.json'), 'utf8')) as { packages?: unknown[] };
    return (settings.packages ?? []).some((p) => JSON.stringify(p).includes('pi-background-tasks'));
  } catch {
    return false;
  }
}

export default function piAlwaysOn(pi: ExtensionAPI): void {
  const home = defaultHome();
  let client: HubClient | undefined;
  let current: ExtensionContext | undefined;
  let presence: 'present' | 'away' = 'present';
  let pumpTimer: NodeJS.Timeout | undefined;
  let statusTimer: NodeJS.Timeout | undefined;
  let pumping = false;
  const awaitingReceipt = new Map<string, { ids: string[]; sentAt: number }>();

  const user = (): string => {
    try {
      return userInfo().username;
    } catch {
      return 'user';
    }
  };

  const need = (): HubClient => {
    if (client === undefined) throw new Error('pi-always-on is not started in this session');
    return client;
  };

  // ---------------------------------------------------------------------------
  // 事件投递：空闲时认领、合并成一条消息、确认会话树中出现后 ack

  const receiptSeen = (ctx: ExtensionContext, batchId: string): boolean => {
    for (const entry of ctx.sessionManager.getEntries()) {
      const e = entry as { type?: string; customType?: string; details?: { batchId?: string } };
      if (e.type === 'custom_message' && e.customType === MESSAGE_TYPE && e.details?.batchId === batchId) return true;
    }
    return false;
  };

  const pump = async (): Promise<void> => {
    const ctx = current;
    const c = client;
    if (ctx === undefined || c === undefined || c.state !== 'connected' || pumping) return;
    pumping = true;
    try {
      for (const [batchId, b] of awaitingReceipt) {
        if (receiptSeen(ctx, batchId)) {
          await c.call('events.ack', { ids: b.ids });
          awaitingReceipt.delete(batchId);
        } else if (Date.now() - b.sentAt > RECEIPT_TIMEOUT_MS) {
          awaitingReceipt.delete(batchId); // hub 会在认领超时后重新投递
        }
      }
      if (awaitingReceipt.size > 0 || !ctx.isIdle() || ctx.hasPendingMessages()) return;
      const { batchId, events } = await c.call<{ batchId: string; events: AoEvent[] }>('events.claim', { limit: 20 });
      if (events.length === 0) return;
      const wake = events.some((e) => wantsWake(e));
      awaitingReceipt.set(batchId, { ids: events.map((e) => e.id), sentAt: Date.now() });
      pi.sendMessage(
        { customType: MESSAGE_TYPE, content: renderEventBatch(batchId, events), display: true, details: { batchId, events } },
        { deliverAs: 'followUp', triggerTurn: wake },
      );
    } catch {
      // 下一次再试
    } finally {
      pumping = false;
      void refreshStatus();
    }
  };

  // ---------------------------------------------------------------------------
  // 状态栏与小部件（有事才显示）

  const refreshStatus = async (): Promise<void> => {
    const ctx = current;
    const c = client;
    if (ctx === undefined || c === undefined || !ctx.hasUI) return;
    if (c.state !== 'connected') {
      ctx.ui.setStatus('ao', statusLine({ connected: false, target: c.target, running: 0, failedRecent: 0, approvals: 0, presence }));
      ctx.ui.setWidget('ao', undefined);
      return;
    }
    try {
      const groups = await c.call<{ exec: string; jobs: JobSummary[] }[]>('jobs.list', { limit: 50 });
      const approvals = await c.call<{ title: string; id: string }[]>('approvals.list', { status: 'pending' });
      const jobs = groups.flatMap((g) => g.jobs.map((j) => ({ ...j, exec: g.exec })));
      const running = jobs.filter((j) => j.state === 'running' || j.state === 'admitting');
      const hour = Date.now() - 3_600_000;
      const failedRecent = jobs.filter((j) => (j.state === 'failed' || j.state === 'lost') && (j.endedAt ?? 0) > hour).length;
      ctx.ui.setStatus('ao', statusLine({ connected: true, target: c.target, running: running.length, failedRecent, approvals: approvals.length, presence }));
      const lines: string[] = [];
      const formal = running.filter((j) => j.category === 'formal');
      if (formal.length > 0) lines.push(`ao │ 正式实验运行中 ${formal.length} 个：${formal.slice(0, 3).map((j) => j.name).join('、')}${formal.length > 3 ? ' …' : ''}`);
      if (approvals.length > 0) lines.push(`ao │ ⚠ 待审批 ${approvals.length} 项：${approvals[0]?.title ?? ''}   /ao approvals`);
      ctx.ui.setWidget('ao', lines.length > 0 ? lines.slice(0, 3) : undefined);
    } catch {
      // 保持上一次显示
    }
  };

  // ---------------------------------------------------------------------------
  // 生命周期

  pi.on('session_start', async (_event, ctx) => {
    current = ctx;
    client?.close();
    const c = new HubClient(home);
    client = c;
    c.on('events', () => void pump());
    c.on('presence', (p: { presence: 'present' | 'away' }) => {
      presence = p.presence;
      void refreshStatus();
    });
    c.on('hello', (result: { digest?: Record<string, unknown> }) => {
      const d = result.digest;
      if (d === undefined) return;
      const approvals = (d['pendingApprovals'] as { title: string }[] | undefined) ?? [];
      const failures = (d['failures'] as { name: string; failure?: string }[] | undefined) ?? [];
      const counts = (d['terminalCounts'] as Record<string, number> | undefined) ?? {};
      if (approvals.length === 0 && failures.length === 0 && Object.keys(counts).length === 0) return;
      const lines = ['<ao-digest>'];
      if (approvals.length > 0) lines.push(`需要你决定：${approvals.map((a) => a.title).join('；')}`);
      if (Object.keys(counts).length > 0) lines.push(`作业结束：${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join('，')}`);
      for (const f of failures.slice(0, 5)) lines.push(`失败：${f.name}${f.failure === undefined ? '' : `（${f.failure}）`}`);
      lines.push('</ao-digest>');
      pi.sendMessage({ customType: DIGEST_TYPE, content: lines.join('\n'), display: true, details: d }, { deliverAs: 'nextTurn' });
    });
    c.on('state', () => void refreshStatus());
    void c.connect({ sessionId: ctx.sessionManager.getSessionId(), user: user(), presence, cwd: ctx.cwd });
    pumpTimer = setInterval(() => void pump(), 5_000);
    pumpTimer.unref();
    statusTimer = setInterval(() => void refreshStatus(), 10_000);
    statusTimer.unref();
  });

  pi.on('session_shutdown', async () => {
    if (pumpTimer !== undefined) clearInterval(pumpTimer);
    if (statusTimer !== undefined) clearInterval(statusTimer);
    client?.close();
    client = undefined;
    current = undefined;
  });

  pi.on('agent_settled', async (_event, ctx) => {
    current = ctx;
    void pump();
  });

  pi.on('input', async (event) => {
    const e = event as { source?: string };
    if (e.source === 'interactive' && client?.state === 'connected') {
      void client.call('session.presence', { input: true }).then((r) => {
        presence = (r as { presence: 'present' | 'away' }).presence;
      }, () => undefined);
    }
    return undefined;
  });

  // ---------------------------------------------------------------------------
  // 渲染

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, options, theme) => {
    const details = message.details as { events?: AoEvent[] } | undefined;
    const events = details?.events ?? [];
    const bad = events.some((e) => e.severity === 'error' || e.severity === 'approval');
    let out = theme.fg(bad ? 'warning' : 'accent', eventOneLiner(events));
    if (options.expanded) out += `\n${theme.fg('dim', typeof message.content === 'string' ? message.content : '')}`;
    return new Text(out, 0, 0);
  });
  pi.registerMessageRenderer(DIGEST_TYPE, (message, _options, theme) => new Text(theme.fg('accent', typeof message.content === 'string' ? message.content : ''), 0, 0));

  // ---------------------------------------------------------------------------
  // 工具

  pi.registerTool({
    name: 'ao_run',
    label: 'ao run',
    description:
      'Submit a long-running job to an always-on exec (local machine or a remote host such as moon). The job runs detached, survives disconnects, and its terminal state is delivered back later as an <ao-events> message; do not poll. Use launcher "sbatch" for Slurm, a registered template (e.g. "rs") for an existing allocation, or "local". Use attach to follow an existing Slurm job.',
    promptSnippet: 'Submit a durable background job (local, sbatch, allocation template) or attach to a Slurm job',
    promptGuidelines: [
      'Use ao_run for training, evaluation, downloads and other long commands instead of waiting in bash; end the turn after submitting and wait for the <ao-events> message.',
      'Give ao_run a category (prep, check, smoke, formal, analysis, explore) when it cannot be inferred from the command.',
    ],
    parameters: Type.Object({
      name: Type.String({ description: 'Short human-readable job name' }),
      command: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: 'argv array, or a shell string (run with bash -c)' })),
      cwd: Type.Optional(Type.String({ description: 'Absolute working directory on the exec host; defaults to the session cwd' })),
      exec: Type.Optional(Type.String({ description: 'Exec peer name, e.g. "moon"; defaults to the hub default' })),
      launcher: Type.Optional(Type.String({ description: 'local (default), sbatch, or a registered template name' })),
      launcherArgs: Type.Optional(Type.Record(Type.String(), Type.String())),
      category: Type.Optional(lit(['prep', 'check', 'smoke', 'formal', 'analysis', 'explore'])),
      sbatch: Type.Optional(
        Type.Object({
          partition: Type.Optional(Type.String()),
          gres: Type.Optional(Type.String()),
          time: Type.Optional(Type.String()),
          cpus: Type.Optional(Type.Number()),
          mem: Type.Optional(Type.String()),
          extra: Type.Optional(Type.Array(Type.String())),
        }),
      ),
      env: Type.Optional(Type.Record(Type.String(), Type.String())),
      logs: Type.Optional(Type.Array(Type.String(), { description: 'Extra log files or directories (runkit output dirs) to follow' })),
      brief: Type.Optional(Type.String({ description: 'Duty brief id (from ao_brief) this job belongs to' })),
      attach: Type.Optional(Type.Object({ slurmJobId: Type.String(), arrayTaskId: Type.Optional(Type.Number()), files: Type.Optional(Type.Array(Type.String())) })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const p = params as {
        name: string;
        command?: string | string[];
        cwd?: string;
        exec?: string;
        launcher?: string;
        launcherArgs?: Record<string, string>;
        category?: string;
        sbatch?: Record<string, unknown>;
        env?: Record<string, string>;
        logs?: string[];
        brief?: string;
        attach?: { slurmJobId: string; arrayTaskId?: number; files?: string[] };
      };
      const c = need();
      if (p.attach !== undefined) {
        const watch: Record<string, unknown> = { slurm: { jobId: p.attach.slurmJobId, ...(p.attach.arrayTaskId === undefined ? {} : { arrayTaskId: p.attach.arrayTaskId }) } };
        if (p.attach.files !== undefined) watch['files'] = p.attach.files;
        const r = await c.call<{ job: { id: string }; exec: string }>('run.attach', { name: p.name, watch, exec: p.exec, brief: p.brief });
        return text(`Attached ${r.job.id} on ${r.exec} to Slurm job ${p.attach.slurmJobId}. The terminal state will arrive as an <ao-events> message.`);
      }
      if (p.command === undefined) throw new Error('command is required unless attach is given');
      const spec: Record<string, unknown> = { command: p.command, cwd: p.cwd ?? ctx.cwd, launcher: p.launcher ?? 'local' };
      for (const k of ['launcherArgs', 'sbatch', 'env', 'logs'] as const) if (p[k] !== undefined) spec[k] = p[k];
      const req: Record<string, unknown> = { name: p.name, spec, exec: p.exec };
      if (p.category !== undefined) req['category'] = p.category;
      if (p.brief !== undefined) req['brief'] = p.brief;
      const r = await c.call<{ job?: { id: string; runDir?: string; category: string }; exec?: string; pendingApproval?: string }>('run.submit', req);
      if (r.pendingApproval !== undefined) return text(`Submission needs the user's approval (${r.pendingApproval}); it will run once approved. Do not resubmit.`);
      return text(`Submitted ${r.job?.id} (${r.job?.category}) on ${r.exec}; run dir ${r.job?.runDir ?? '?'}. End the turn; the result will arrive as an <ao-events> message.`);
    },
  });

  pi.registerTool({
    name: 'ao_inspect',
    label: 'ao inspect',
    description: 'Inspect always-on jobs. Without id: list jobs. With id: a compact summary (state, verdict, failure evidence, metrics, pointers). view "logs" returns a bounded slice of one log source.',
    promptSnippet: 'List or inspect always-on jobs and read bounded log slices',
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: 'Job id or short id' })),
      view: Type.Optional(lit(['summary', 'logs'])),
      source: Type.Optional(Type.String({ description: 'Log source name, e.g. stdout, stderr, run.log, slurm' })),
      maxBytes: Type.Optional(Type.Number({ description: 'Max bytes of log text (default 8192, max 65536)' })),
      active: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params) {
      const p = params as { id?: string; view?: string; source?: string; maxBytes?: number; active?: boolean };
      const c = need();
      if (p.id === undefined) {
        const groups = await c.call<{ exec: string; jobs: JobSummary[]; error?: string }[]>('jobs.list', { active: p.active, limit: 30 });
        return text(renderJobList(groups));
      }
      if (p.view === 'logs') {
        const r = await c.call<{ source: string; text: string; size: number }>('logs.read', { id: p.id, source: p.source, maxBytes: Math.min(p.maxBytes ?? 8_192, 65_536) });
        return text(`[${r.source}] last ${r.text.length} chars of ${r.size} bytes\n${r.text}`);
      }
      const d = await c.call<Parameters<typeof renderJobDetail>[0]>('jobs.get', { id: p.id });
      return text(renderJobDetail(d));
    },
  });

  pi.registerTool({
    name: 'ao_stop',
    label: 'ao stop',
    description: 'Stop an always-on job. Local jobs stop immediately; Slurm jobs and tasks in an allocation require the user\'s approval (the request is queued). Watches only stop monitoring.',
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, params) {
      const r = await need().call<{ pendingApproval?: string; state?: string }>('job.stop', { id: (params as { id: string }).id });
      return text(r.pendingApproval !== undefined ? `Stopping needs the user's approval (${r.pendingApproval}).` : `Stop requested; state ${r.state ?? 'pending'}.`);
    },
  });

  pi.registerTool({
    name: 'ao_brief',
    label: 'ao brief',
    description:
      'Create, update, get or list duty briefs: what a batch of experiments is for, success criteria, target numbers with tolerance, deviations, failure handling (retryInfra ask|auto), and stages. Jobs submitted with brief=<id> are handled by these rules while the user is away.',
    parameters: Type.Object({
      action: lit(['create', 'update', 'get', 'list']),
      id: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      fields: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: 'goal, success, onFailure, retryInfra, maxRetriesPerCell, targets, deviations, stages, watchPreset, project' })),
      note: Type.Optional(Type.String()),
      status: Type.Optional(lit(['active', 'closed'])),
    }),
    async execute(_id, params) {
      const p = params as { action: string; id?: string; title?: string; fields?: Record<string, unknown>; note?: string; status?: string };
      const c = need();
      switch (p.action) {
        case 'create': {
          const d = await c.call<{ id: string }>('duties.create', { title: p.title ?? 'untitled', fields: p.fields ?? {} });
          return text(`Created brief ${d.id}. Pass brief="${d.id}" to ao_run.`);
        }
        case 'update':
          return text(JSON.stringify(await c.call('duties.update', { id: p.id, title: p.title, fields: p.fields, note: p.note, status: p.status }), null, 2));
        case 'get':
          return text(JSON.stringify(await c.call('duties.get', { id: p.id }), null, 2));
        default: {
          const list = await c.call<{ id: string; title: string; status: string }[]>('duties.list', {});
          return text(list.map((d) => `${d.id} ${d.status} ${d.title}`).join('\n') || 'No briefs.');
        }
      }
    },
  });

  // ---------------------------------------------------------------------------
  // 命令

  const commandHelp = '/ao [list | show <id> | logs <id> [source] | stop <id> | forget <id> | approvals | approve <id> | deny <id> | briefs | away | back | peers | status]';
  pi.registerCommand('ao', {
    description: 'pi-always-on: panel, jobs, approvals, presence',
    handler: async (args, ctx) => {
      current = ctx;
      const [sub = '', ...rest] = args.trim().split(/\s+/).filter((x) => x.length > 0);
      try {
        const c = need();
        switch (sub) {
          case '':
            await openPanel(ctx, c);
            return;
          case 'list':
            ctx.ui.notify(renderJobList(await c.call('jobs.list', { limit: 30 })), 'info');
            return;
          case 'show':
            ctx.ui.notify(renderJobDetail(await c.call('jobs.get', { id: rest[0] })), 'info');
            return;
          case 'logs': {
            const r = await c.call<{ source: string; text: string }>('logs.read', { id: rest[0], source: rest[1], maxBytes: 8_192 });
            ctx.ui.notify(`[${r.source}]\n${r.text}`, 'info');
            return;
          }
          case 'stop': {
            const r = await c.call<{ pendingApproval?: string }>('job.stop', { id: rest[0] });
            ctx.ui.notify(r.pendingApproval !== undefined ? `需要审批：${r.pendingApproval}（/ao approve ${r.pendingApproval}）` : '已请求停止', 'info');
            return;
          }
          case 'forget':
            await c.call('job.forget', { id: rest[0] });
            ctx.ui.notify('已移除', 'info');
            return;
          case 'approvals': {
            const list = await c.call<{ id: string; kind: string; title: string; evidence: string[] }[]>('approvals.list', { status: 'pending' });
            ctx.ui.notify(list.length === 0 ? '没有待审批事项' : list.map((a) => `${a.id} [${a.kind === 'research' ? '研究' : '运维'}] ${a.title}\n    ${a.evidence.join(' · ')}`).join('\n'), 'info');
            return;
          }
          case 'approve':
          case 'deny': {
            const a = await c.call<{ status: string; title: string; result?: unknown }>('approvals.answer', { id: rest[0], decision: sub === 'approve' ? 'approved' : 'denied' });
            ctx.ui.notify(`${a.title}：${a.status}${a.result === undefined ? '' : ` → ${JSON.stringify(a.result).slice(0, 200)}`}`, 'info');
            void refreshStatus();
            return;
          }
          case 'briefs': {
            const list = await c.call<{ id: string; title: string; status: string }[]>('duties.list', {});
            ctx.ui.notify(list.map((d) => `${d.id} ${d.status} ${d.title}`).join('\n') || '没有委托', 'info');
            return;
          }
          case 'away':
          case 'back': {
            presence = sub === 'away' ? 'away' : 'present';
            await c.call('session.presence', { presence });
            ctx.ui.notify(presence === 'away' ? '已切换为离开：提交按无人值守处理，紧急事项发到通知渠道' : '已切换为在场', 'info');
            void refreshStatus();
            return;
          }
          case 'peers':
            ctx.ui.notify(JSON.stringify(await c.call('peers.list'), null, 2), 'info');
            return;
          case 'status':
            ctx.ui.notify(`${c.target} · ${c.state}${c.lastError === undefined ? '' : ` · ${c.lastError}`}\n${JSON.stringify(await c.call('hub.info'), null, 2)}`, 'info');
            return;
          default:
            ctx.ui.notify(commandHelp, 'info');
        }
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error');
      }
    },
  });

  // 快捷键：旧插件并存期间它占用 shift+down，此时不绑定（D32）
  if (!oldPluginInstalled() && !existsSync(join(home, 'no-shortcut'))) {
    pi.registerShortcut('shift+down', {
      description: 'Open the pi-always-on panel',
      handler: async (ctx) => {
        current = ctx;
        if (client !== undefined) await openPanel(ctx, client);
      },
    });
  }
}
