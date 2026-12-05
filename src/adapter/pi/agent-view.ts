// /ao agent status 与 /ao agent move 的展示（design.md §12.6、§16.4 第 7 步）。

export function formatAgentStatus(s: Record<string, unknown>): string {
  const duty = (s['duty'] ?? {}) as { host?: string | null; token?: number; state?: string; online?: boolean; offlineSince?: number | null; digestMode?: boolean; candidates?: string[] };
  const lines: string[] = [];
  if (s['enabled'] === false) lines.push('后台 agent 未启用（hub.agent.enabled）');
  const online = duty.online === true ? '在线' : `离线${typeof duty.offlineSince === 'number' ? `（自 ${new Date(duty.offlineSince).toLocaleString()}）` : ''}`;
  lines.push(`宿主 ${duty.host ?? '（未接任）'} · 令牌 #${duty.token ?? 0} · ${online}${duty.state !== undefined && duty.state !== 'active' ? ` · ${duty.state}` : ''}${duty.digestMode === true ? ' · 事件改进摘要' : ''}`);
  if (Array.isArray(duty.candidates) && duty.candidates.length > 0) lines.push(`已连接的宿主：${duty.candidates.join(', ')}`);
  const today = s['today'] as { costUsd?: number; runs?: number } | undefined;
  if (today !== undefined) lines.push(`今日花费 $${today.costUsd ?? 0} · 运行 ${today.runs ?? 0} 次`);
  const models = s['models'] as { triage?: string; chat?: string } | undefined;
  if (models !== undefined) lines.push(`模型 triage=${models.triage ?? '?'} chat=${models.chat ?? '?'}`);
  if (s['paused'] !== undefined && s['paused'] !== null) lines.push(`已暂停：${String(s['paused'])}`);
  const rest = Object.fromEntries(Object.entries(s).filter(([k]) => !['duty', 'enabled', 'today', 'models'].includes(k)));
  if (Object.keys(rest).length > 0) lines.push(JSON.stringify(rest, null, 2));
  return lines.join('\n');
}

export function formatMoveResult(r: Record<string, unknown>): string {
  const to = String(r['to'] ?? '?');
  const from = r['from'] === undefined || r['from'] === null ? '（无）' : String(r['from']);
  if (r['ok'] !== true) {
    const doctor = r['doctor'] as { checks?: { name: string; ok: boolean; detail: string }[] } | undefined;
    const failed = (doctor?.checks ?? []).filter((c) => !c.ok).map((c) => `  · ${c.name}: ${c.detail}`);
    return [`迁移失败（${String(r['stage'] ?? '?')}）：${String(r['error'] ?? '')}`, ...failed, r['rolledBack'] === true ? `已回滚：${from} 继续值班` : `${from} 继续值班`].join('\n');
  }
  const snap = r['snapshot'] as { id: string; size: number; sha256: string } | undefined;
  return [
    `后台 agent 已迁移：${from} → ${to}，令牌 #${String(r['token'])}`,
    r['fresh'] === true ? '新对话（--fresh）' : snap === undefined ? '' : `快照 ${snap.id}（${snap.size} 字节，sha256 ${snap.sha256.slice(0, 12)}）已校验`,
    r['takenOver'] === true ? `${to} 已接任` : `${to} 尚未接任：${String(r['error'] ?? '')}`,
  ]
    .filter((x) => x.length > 0)
    .join('\n');
}
