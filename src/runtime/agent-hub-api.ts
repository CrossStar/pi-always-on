// 同进程的 AgentHubApi（design.md §12）：agent 宿主与 hub 在同一个 daemon 时使用。
// 所有有副作用的调用都经过 hub（审批、策略、底线），宿主不直接接触 exec。

import type { AgentHubApi, ApprovalAnswer } from '../agent-host/api.ts';
import type { HubService } from '../kernel/hub/service.ts';
import { resolveId } from '../kernel/common/ids.ts';

const AGENT = 'agent';

export function inProcessAgentHubApi(hub: HubService): AgentHubApi {
  const execOf = async (jobId: string): Promise<{ exec: string; id: string }> => {
    const known = hub.store.execForJob(jobId);
    if (known !== undefined) return { exec: known, id: jobId };
    for (const exec of hub.links.keys()) {
      try {
        const jobs = await hub.callExec<{ id: string }[]>(exec, 'exec.jobs', { limit: 1_000 });
        const id = resolveId(jobId, jobs.map((j) => j.id));
        if (id !== undefined) return { exec, id };
      } catch {
        // 不可达
      }
    }
    throw new Error(`unknown job ${jobId}`);
  };
  return {
    claim: async (limit) => hub.store.claim(AGENT, limit, 600_000),
    ack: async (ids) => {
      hub.store.ack(AGENT, ids);
    },
    onAvailable: (cb) => {
      hub.signals.on('agent.available', cb);
    },
    onApprovalAnswered: (cb) => {
      hub.signals.on('approval.answered', (a: ApprovalAnswer) => cb(a));
    },
    jobsList: async ({ owner, active, limit }) => {
      const out: { exec: string; jobs: Record<string, unknown>[] }[] = [];
      for (const exec of hub.links.keys()) {
        try {
          const jobs = await hub.callExec<Record<string, unknown>[]>(exec, 'exec.jobs', { active, limit: limit ?? 50 });
          out.push({ exec, jobs: owner === undefined ? jobs : jobs.filter((j) => j['owner'] === owner) });
        } catch {
          out.push({ exec, jobs: [] });
        }
      }
      return out;
    },
    jobGet: async (id) => {
      const { exec, id: full } = await execOf(id);
      return { exec, ...(await hub.callExec<Record<string, unknown>>(exec, 'exec.job', { id: full })) };
    },
    logsRead: async ({ id, source, maxBytes }) => {
      const { exec, id: full } = await execOf(id);
      return hub.callExec(exec, 'exec.logs', { id: full, source, maxBytes: Math.min(maxBytes ?? 8_192, 65_536) });
    },
    fileRead: async ({ exec, project, path, maxBytes }) => hub.callExec(exec, 'exec.fileRead', { project, path, maxBytes }),
    ledgerAppend: async ({ exec, project, file, text, model }) => hub.callExec(exec, 'exec.ledgerAppend', { project, file, text, model }),
    requestApproval: async ({ owner, title, action, evidence, duty }) => {
      const task = owner.startsWith('t_') ? hub.store.task(owner) : undefined;
      const req: Parameters<HubService['requestApproval']>[0] = {
        kind: 'ops',
        risk: 'spend',
        title,
        action,
        evidence,
        requestedBy: 'agent',
        owner,
        user: task?.user ?? 'agent',
      };
      if (duty !== undefined) req.duty = duty;
      return { id: hub.requestApproval(req).id };
    },
    notify: async ({ owner, severity, title, body }) => {
      hub.notify({ owner, severity, title, body, dedupeKey: `agent:${owner}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}` });
    },
    task: async (id) => {
      const t = hub.store.task(id);
      if (t === undefined) return undefined;
      const out: { id: string; title: string; project?: string } = { id: t.id, title: t.title };
      if (t.project !== undefined) out.project = t.project;
      return out;
    },
    duty: async (id) => {
      const d = hub.store.duty(id);
      return d === undefined ? undefined : { id: d.id, title: d.title, fields: d.fields, notes: d.notes };
    },
    dutyNote: async (id, text) => {
      hub.store.updateDuty(id, { note: { by: 'agent', text } });
    },
  };
}
