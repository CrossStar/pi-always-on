// 飞书卡片 JSON 2.0（design.md §14.4、§14.7）。纯函数，不做 IO。
// 统一 schema 2.0 + update_multi（共享卡片，才能原地更新）；每张卡最多 200 个组件、请求体不超过 30KB。

import type { Card, CardKind } from '../../hub/interfaces.ts';

export const MAX_ELEMENTS = 200;
/** 正文最多显示的行数；超出部分提示到 pi 查看。 */
export const MAX_BODY_LINES = 40;
/** 正文字符上限（远低于 30KB 的请求体限制）。 */
export const MAX_BODY_CHARS = 12_000;

export type FeishuTemplate = 'orange' | 'red' | 'yellow' | 'purple' | 'green' | 'blue' | 'grey';

export interface FeishuCardJson {
  schema: '2.0';
  config: { update_multi: true; summary?: { content: string } };
  header: { title: { tag: 'plain_text'; content: string }; template: FeishuTemplate; subtitle?: { tag: 'plain_text'; content: string } };
  body: { elements: Record<string, unknown>[] };
}

export function cardKind(card: Card): CardKind {
  if (card.kind !== undefined) return card.kind;
  if (card.approval !== undefined) return card.approval.kind === 'ops' ? 'ops-approval' : 'research-approval';
  switch (card.severity) {
    case 'approval':
      return 'ops-approval';
    case 'error':
      return 'error';
    case 'warn':
      return 'warn';
    default:
      return 'info';
  }
}

const TEMPLATES: Record<CardKind, FeishuTemplate> = {
  'ops-approval': 'orange',
  'research-approval': 'purple',
  error: 'red',
  warn: 'yellow',
  report: 'green',
  progress: 'blue',
  info: 'blue',
  status: 'grey',
};

export function templateFor(card: Card): FeishuTemplate {
  const kind = cardKind(card);
  // 运维审批处理后：同意为绿，拒绝/过期为灰
  if (kind === 'ops-approval' && card.approval !== undefined && card.approval.status !== 'pending') return card.approval.status === 'approved' ? 'green' : 'grey';
  return TEMPLATES[kind];
}

/** 转义飞书 markdown 中会被当作标签的字符。 */
export function escapeMd(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const VIA: Record<string, string> = { feishu: '飞书', pi: 'pi', timeout: '超时' };

/** 审批处理后的状态行（原地更新用）。 */
export function resolvedLine(approval: NonNullable<Card['approval']>): string | undefined {
  const via = approval.via === undefined ? undefined : (VIA[approval.via] ?? approval.via);
  const parts = (head: string): string => [head, via, approval.answeredAt === undefined ? undefined : formatTime(approval.answeredAt)].filter((x) => x !== undefined).join(' · ');
  switch (approval.status) {
    case 'pending':
      return undefined;
    case 'approved':
      return parts('✓ 已同意');
    case 'denied':
      return parts('✗ 已拒绝');
    case 'expired':
      return parts('⌛ 已过期（视为拒绝）');
    default:
      return parts(approval.status);
  }
}

/** 截断正文：最多 MAX_BODY_LINES 行、MAX_BODY_CHARS 字符，超出时注明。 */
export function truncateBody(body: string, maxLines = MAX_BODY_LINES, maxChars = MAX_BODY_CHARS): string {
  const lines = body.split('\n');
  let cut = lines.length > maxLines;
  let text = lines.slice(0, maxLines).join('\n');
  if (text.length > maxChars) {
    text = text.slice(0, maxChars);
    cut = true;
  }
  return cut ? `${text}\n…（更多见 pi）` : text;
}

function md(content: string): Record<string, unknown> {
  return { tag: 'markdown', content };
}

/** 字段：每行最多 3 个，标签灰色、值正常色，手机上也能一眼看完。 */
function fieldRows(fields: readonly { label: string; value: string }[]): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < fields.length; i += 3) {
    rows.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'default',
      columns: fields.slice(i, i + 3).map((f) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [md(`<font color='grey'>${escapeMd(f.label)}</font>\n${escapeMd(f.value)}`)],
      })),
    });
  }
  return rows;
}

/** 可折叠的详情（默认收起），内容按代码块显示，例如最后几行日志。 */
function detailsPanel(title: string, text: string): Record<string, unknown> {
  const body = text.replace(/```/g, "'''").split('\n').slice(-40).join('\n').slice(-4_000);
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: { tag: 'markdown', content: `**${escapeMd(title)}**` },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '5px' },
    elements: [md(`\`\`\`\n${body}\n\`\`\``)],
  };
}

function button(label: string, value: Record<string, unknown>, primary: boolean): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type: primary ? 'primary' : 'default',
    width: 'default',
    behaviors: [{ type: 'callback', value }],
  };
}

/** 组件计数（含嵌套）。 */
export function countElements(elements: readonly unknown[]): number {
  let n = 0;
  for (const e of elements) {
    n += 1;
    if (typeof e !== 'object' || e === null) continue;
    const r = e as Record<string, unknown>;
    if (Array.isArray(r['columns'])) n += countElements(r['columns']);
    if (Array.isArray(r['elements'])) n += countElements(r['elements']);
  }
  return n;
}

export interface BuildOptions {
  /** 每个按钮附带的一次性令牌（只对运维审批的待处理状态生效）。 */
  token?: string;
  /** 卡片已被新卡接替（13 天更新上限）。 */
  migrated?: boolean;
}

/** 按钮是否应出现：只有运维审批、且仍待处理、且有按钮定义。 */
export function wantsButtons(card: Card): boolean {
  return cardKind(card) === 'ops-approval' && (card.approval === undefined || card.approval.status === 'pending') && (card.actions?.length ?? 0) > 0;
}

export function buildCard(card: Card, opts: BuildOptions = {}): FeishuCardJson {
  const kind = cardKind(card);
  const elements: Record<string, unknown>[] = [];
  if (opts.migrated === true) elements.push(md('**已迁移**：此卡超过更新期限，后续状态见新卡。'));
  const resolved = card.approval === undefined ? undefined : resolvedLine(card.approval);
  if (resolved !== undefined) elements.push(md(`**${escapeMd(resolved)}**`));
  if (card.fields !== undefined && card.fields.length > 0) elements.push(...fieldRows(card.fields));
  if (card.body.trim().length > 0) elements.push(md(escapeMd(truncateBody(card.body))));
  if (card.details !== undefined && card.details.text.trim().length > 0) elements.push(detailsPanel(card.details.title, card.details.text));
  if (kind === 'research-approval') elements.push(md('研究类决定只能在 pi 终端中批准，飞书仅作通知。'));
  if (card.approval?.status === 'pending' && card.approval.expiresAt !== undefined) elements.push(md(`过期时间 ${formatTime(card.approval.expiresAt)}（过期视为拒绝）`));
  if (card.hint !== undefined) elements.push(md(`在 pi 中处理：\n\`\`\`\n${card.hint}\n\`\`\``));
  if (opts.migrated !== true && wantsButtons(card)) {
    const actions = (card.actions ?? []).slice(0, 6);
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'default',
      columns: actions.map((a, i) => ({
        tag: 'column',
        width: 'auto',
        elements: [button(a.label, opts.token === undefined ? { ...a.value } : { ...a.value, token: opts.token }, i === 0)],
      })),
    });
  }
  const capped = capElements(elements);
  if (capped.length === 0) capped.push(md(' '));
  const json: FeishuCardJson = {
    schema: '2.0',
    config: { update_multi: true, summary: { content: card.title.slice(0, 100) } },
    header: { title: { tag: 'plain_text', content: card.title.slice(0, 200) }, template: templateFor(card) },
    body: { elements: capped },
  };
  return json;
}

/** 200 组件上限：按顺序保留，放不下时截断并追加“更多见 pi”。 */
export function capElements(elements: readonly Record<string, unknown>[], max = MAX_ELEMENTS): Record<string, unknown>[] {
  if (countElements(elements) <= max) return [...elements];
  const out: Record<string, unknown>[] = [];
  let used = 1; // 留给提示
  for (const e of elements) {
    const n = countElements([e]);
    if (used + n > max) break;
    out.push(e);
    used += n;
  }
  out.push(md('…内容过多，更多见 pi'));
  return out;
}

/** 把多个条目渲染成 markdown 元素，超过上限时截断并提示“更多见 pi”（矩阵网格、决策日志等）。 */
export function listElements(items: readonly string[], limit = MAX_ELEMENTS - 10): Record<string, unknown>[] {
  const out = items.slice(0, limit).map((x) => md(escapeMd(x)));
  if (items.length > limit) out.push(md(`…还有 ${items.length - limit} 项，更多见 pi`));
  return out;
}
