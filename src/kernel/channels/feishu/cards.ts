// 飞书卡片 JSON 2.0（design.md §14.4、§14.7）。纯函数，不做 IO。
// 统一 schema 2.0 + update_multi（共享卡片，才能原地更新）；每张卡最多 200 个组件、请求体不超过 30KB。

import type { Card, CardChart, CardKind, ControlRow } from '../../hub/interfaces.ts';
import { downsample, roundSig } from '../../common/series.ts';

export const MAX_ELEMENTS = 200;
/** 正文最多显示的行数；超出部分提示到 pi 查看。 */
export const MAX_BODY_LINES = 40;
/** 正文字符上限（远低于 30KB 的请求体限制）。 */
export const MAX_BODY_CHARS = 12_000;

export type FeishuTemplate = 'orange' | 'red' | 'yellow' | 'purple' | 'green' | 'blue' | 'grey' | 'indigo';

export interface FeishuCardJson {
  schema: '2.0';
  config: { update_multi: true; summary?: { content: string } };
  header: { title: { tag: 'plain_text'; content: string }; template: FeishuTemplate; subtitle?: { tag: 'plain_text'; content: string } };
  body: { elements: Record<string, unknown>[] };
}

export function cardKind(card: Card): CardKind {
  if (card.kind !== undefined) return card.kind;
  if (card.question !== undefined) return 'question';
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
  question: 'indigo',
};

export function templateFor(card: Card): FeishuTemplate {
  const kind = cardKind(card);
  // 审批处理后：同意为绿（执行失败为红），拒绝/过期为灰
  if ((kind === 'ops-approval' || kind === 'research-approval') && card.approval !== undefined && card.approval.status !== 'pending') {
    if (card.approval.outcome?.startsWith('执行失败') === true) return 'red';
    return card.approval.status === 'approved' ? 'green' : 'grey';
  }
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
  const via = approval.via === undefined ? undefined : approval.via.startsWith('feishu:') ? `由 ${approval.via.slice('feishu:'.length)} 在飞书处理` : (VIA[approval.via] ?? approval.via);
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

/** 审批卡正文：每行“标签：内容”，标签加粗（要做什么 / 为什么要你批 / 代价 / 不批会怎样）。 */
function approvalBody(body: string): string {
  return truncateBody(body, 12, 2_000)
    .split('\n')
    .map((line) => {
      const i = line.indexOf('：');
      return i > 0 && i <= 8 ? `**${escapeMd(line.slice(0, i))}**：${escapeMd(line.slice(i + 1))}` : escapeMd(line);
    })
    .join('\n');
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

/** 可折叠的详情（默认收起）：code = 按代码块显示末尾 40 行（例如日志）；markdown = 原样显示全部（例如超长回复的其余部分）。 */
function detailsPanel(title: string, text: string, format: 'code' | 'markdown' = 'code'): Record<string, unknown> {
  const content = format === 'markdown' ? escapeMd(text) : `\`\`\`\n${text.replace(/```/g, "'''").split('\n').slice(-40).join('\n').slice(-4_000)}\n\`\`\``;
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
    elements: [md(content)],
  };
}

/** 一张卡片 JSON 最多多少字节：飞书卡片消息体上限约 30 KB，留出余量。 */
export const MAX_CARD_BYTES = 28_000;

/**
 * 超长文字折叠进卡片：正文放开头（到第一个合适的段落结尾，不超过 headLines 行），其余放进默认收起的“展开全文”面板。
 * 断在代码块中间时，两边各自补全代码块。
 */
export function foldLong(text: string, headLines = 15): { body: string; rest: string; restLines: number } {
  const lines = text.split('\n');
  let cut = Math.min(headLines, lines.length);
  for (let i = cut; i >= Math.ceil(headLines / 2); i--) if (lines[i - 1]?.trim() === '') { cut = i; break; }
  let fence: string | undefined;
  for (const l of lines.slice(0, cut)) if (/^\s*```/.test(l)) fence = fence === undefined ? l.trim() : undefined;
  const head = lines.slice(0, cut).join('\n').trimEnd();
  const tail = lines.slice(cut).join('\n').replace(/^\n+/, '');
  return { body: fence === undefined ? head : `${head}\n\`\`\``, rest: fence === undefined ? tail : `${fence}\n${tail}`, restLines: lines.length - cut };
}

const Q_VIA: Record<string, string> = { feishu: '飞书', relay: '手机', terminal: '终端', 'session-closed': 'pi 会话已关闭' };

/**
 * agent 的提问：
 * - 只有一道单选题：每个选项一个按钮，点一下就提交；
 * - 否则：表单（单选下拉 / 多选下拉 + 可选的文字回答），一次提交全部；
 * - 已回答 / 已失效：只显示问题和结果，不再有按钮。
 */
function questionElements(q: NonNullable<Card['question']>, token: string | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const withToken = (v: Record<string, unknown>): Record<string, unknown> => (token === undefined ? v : { ...v, token });
  if (q.status !== 'open') {
    const line =
      q.status === 'answered'
        ? q.via?.startsWith('feishu:') === true
          ? `✓ ${q.via.slice('feishu:'.length)} 已在飞书回答`
          : `✓ 已在${Q_VIA[q.via ?? ''] ?? q.via ?? '其他地方'}回答`
        : q.status === 'terminal'
          ? '✓ 已在终端处理（回答或取消）'
          : '提问已失效（pi 会话已关闭或提问已结束）';
    out.push(md(`**${escapeMd(line)}**`));
    for (const item of q.items) out.push(md(`${item.header.length > 0 ? `**${escapeMd(item.header)}**  ` : ''}${escapeMd(item.question)}`));
    if (q.answerText !== undefined) out.push(md(`<font color='grey'>你的回答</font>\n${escapeMd(q.answerText)}`));
    return out;
  }
  if (q.pending === true) {
    // 已提交、等 pi 确认：只显示问题（飞书要求表单里至少有一个提交按钮，所以这时不放表单）
    out.push(md(`<font color='grey'>已提交，等待 pi 确认…</font>`));
    for (const item of q.items) out.push(md(`${item.header.length > 0 ? `**${escapeMd(item.header)}**  ` : ''}${escapeMd(item.question)}`));
    return out;
  }
  if (q.error !== undefined) out.push(md(`<font color='red'>上次提交没有被接受：${escapeMd(q.error)}。请重新选择。</font>`));
  const single = q.items.length === 1 && q.items[0]!.multiSelect !== true && q.items[0]!.options.length > 0 && q.items[0]!.options.length <= 6;
  if (single) {
    const item = q.items[0]!;
    out.push(md(`${item.header.length > 0 ? `**${escapeMd(item.header)}**  ` : ''}${escapeMd(item.question)}`));
    const desc = item.options.filter((o) => o.description.length > 0).map((o) => `· **${escapeMd(o.label)}**：${escapeMd(o.description)}`);
    if (desc.length > 0) out.push(md(desc.join('\n')));
    {
      out.push({
        tag: 'column_set',
        flex_mode: 'flow',
        horizontal_spacing: 'small',
        columns: item.options.map((o, i) => ({
          tag: 'column',
          width: 'auto',
          elements: [button(o.label.slice(0, 40), withToken({ question: q.id, answers: [{ questionIndex: 0, optionIndexes: [i] }] }), i === 0)],
        })),
      });
      out.push(md(`<font color='grey'>想写自己的答案：在 pi 里回答。</font>`));
    }
    return out;
  }
  const form: Record<string, unknown>[] = [];
  q.items.forEach((item, i) => {
    form.push(md(`**${i + 1}. ${escapeMd(item.header.length > 0 ? `${item.header}  ` : '')}**${escapeMd(item.question)}`));
    const desc = item.options.filter((o) => o.description.length > 0).map((o) => `· **${escapeMd(o.label)}**：${escapeMd(o.description)}`);
    if (desc.length > 0) form.push(md(desc.join('\n')));
    if (item.options.length > 0) {
      form.push({
        tag: item.multiSelect ? 'multi_select_static' : 'select_static',
        name: `q${i}`,
        placeholder: { tag: 'plain_text', content: item.multiSelect ? '选择（可多选）' : '选择一项' },
        options: item.options.map((o, k) => ({ text: { tag: 'plain_text', content: o.label.slice(0, 60) }, value: String(k) })),
        width: 'fill',
      });
    }
    form.push({ tag: 'input', name: `t${i}`, placeholder: { tag: 'plain_text', content: item.options.length > 0 ? '或者写自己的答案（可选）' : '写下你的答案' }, width: 'fill' });
  });
  {
    form.push({
      tag: 'button',
      name: 'submit',
      text: { tag: 'plain_text', content: '提交回答' },
      type: 'primary_filled',
      form_action_type: 'submit',
      behaviors: [{ type: 'callback', value: withToken({ question: q.id, form: true }) }],
    });
  }
  out.push({ tag: 'form', name: `form_${q.id}`, elements: form });
  return out;
}

/**
 * 成员改动的审阅卡：状态行；待处理时【合并】按钮，和一个表单（预设意见下拉框 + 文字输入 +【退回】提交按钮）。
 * 处理后（已合并 / 已退回 / 有冲突）只显示结果。
 */
function reviewElements(r: NonNullable<Card['review']>, token: string | undefined): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const withToken = (v: Record<string, unknown>): Record<string, unknown> => (token === undefined ? v : { ...v, token });
  if (r.status !== 'open') {
    out.push(md(`**${escapeMd(r.line ?? r.status)}**`));
    return out;
  }
  if (r.line !== undefined) out.push(md(`<font color='red'>${escapeMd(r.line)}</font>`));
  if (token === undefined) return out;
  out.push(button('合并', withToken({ review: r.id, decision: 'merge' }), true));
  const form: Record<string, unknown>[] = [md('**退回**：选一项或写下意见，会交给这个成员的 agent 去改')];
  if ((r.presets?.length ?? 0) > 0) {
    form.push({
      tag: 'select_static',
      name: 'preset',
      placeholder: { tag: 'plain_text', content: '常用意见（可选）' },
      options: r.presets!.slice(0, 10).map((p, i) => ({ text: { tag: 'plain_text', content: p.slice(0, 60) }, value: String(i) })),
      width: 'fill',
    });
  }
  form.push({ tag: 'input', name: 'feedback', placeholder: { tag: 'plain_text', content: '退回意见' }, width: 'fill' });
  form.push({
    tag: 'button',
    name: 'return',
    text: { tag: 'plain_text', content: '退回' },
    type: 'danger',
    form_action_type: 'submit',
    behaviors: [{ type: 'callback', value: withToken({ review: r.id, decision: 'return', form: true }) }],
  });
  out.push({ tag: 'form', name: `form_${r.id}`, elements: form });
  return out;
}

function button(label: string, value: Record<string, unknown>, primary: boolean, danger = false): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type: danger ? 'danger' : primary ? 'primary' : 'default',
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
  /** 已上传的图片（im.v1.image.create 的 image_key），按顺序放在正文之后。 */
  imageKeys?: string[];
}

/** 每张卡最多的图表数（飞书建议 ≤ 5）与所有图表点数的总预算（请求体 ≤ 30KB）。 */
export const MAX_CHARTS = 3;
export const CHART_POINT_BUDGET = 400;
/** 单张图最多的点数。 */
export const MAX_CHART_POINTS = 200;

/**
 * 折线图（卡片 JSON 2.0 的 chart 组件，VChart 定义）：多条线用 seriesField 区分。
 * 每张图先分到 perChart 个点，再均分给各条线降采样。
 */
export function chartElement(chart: CardChart, perChart = MAX_CHART_POINTS): Record<string, unknown> | undefined {
  const series = chart.series.filter((s) => s.points.some(([x, y]) => Number.isFinite(x) && Number.isFinite(y))).slice(0, 6);
  if (series.length === 0) return undefined;
  const each = Math.max(4, Math.floor(Math.min(perChart, MAX_CHART_POINTS) / series.length));
  const values: { x: number; y: number; s: string }[] = [];
  for (const s of series) {
    const pts = s.points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
    for (const [x, y] of downsample(pts, each)) values.push({ x: roundSig(x, 6), y: roundSig(y), s: s.name.slice(0, 40) });
  }
  return {
    tag: 'chart',
    aspect_ratio: '2:1',
    chart_spec: {
      type: 'line',
      title: { text: chart.title.slice(0, 60) },
      data: { values },
      xField: 'x',
      yField: 'y',
      seriesField: 's',
      point: { visible: false },
      axes: [
        { orient: 'bottom', type: 'linear', ...(chart.xLabel === undefined ? {} : { title: { visible: true, text: chart.xLabel.slice(0, 20) } }) },
        { orient: 'left', type: 'linear', zero: false },
      ],
      legends: { visible: series.length > 1, orient: 'bottom' },
    },
  };
}

function chartElements(charts: readonly CardChart[] | undefined): Record<string, unknown>[] {
  if (charts === undefined || charts.length === 0) return [];
  const list = charts.slice(0, MAX_CHARTS);
  const per = Math.floor(CHART_POINT_BUDGET / list.length);
  return list.map((c) => chartElement(c, per)).filter((e): e is Record<string, unknown> => e !== undefined);
}

function imageElement(key: string, alt: string): Record<string, unknown> {
  return { tag: 'img', img_key: key, alt: { tag: 'plain_text', content: alt.slice(0, 60) }, preview: true, scale_type: 'fit_horizontal' };
}

/** 带一个链接按钮的小卡片（例如“完整内容在云文档里”）。 */
export function linkCard(title: string, body: string, label: string, url: string): FeishuCardJson {
  return {
    schema: '2.0',
    config: { update_multi: true, summary: { content: title.slice(0, 100) } },
    header: { title: { tag: 'plain_text', content: title.slice(0, 200) }, template: 'blue' },
    body: {
      elements: [
        md(escapeMd(body)),
        { tag: 'button', text: { tag: 'plain_text', content: label }, type: 'primary', width: 'default', behaviors: [{ type: 'open_url', default_url: url }] },
      ],
    },
  };
}

/** 按钮是否应出现：审批（运维类与研究类）仍待处理且有按钮定义；提问与成员审阅卡按各自的状态。 */
export function wantsButtons(card: Card): boolean {
  if (card.question !== undefined) return card.question.status === 'open' && card.question.pending !== true;
  if (card.review !== undefined) return card.review.status === 'open';
  const kind = cardKind(card);
  return (kind === 'ops-approval' || kind === 'research-approval') && (card.approval === undefined || card.approval.status === 'pending') && (card.actions?.length ?? 0) > 0;
}

export function buildCard(card: Card, opts: BuildOptions = {}): FeishuCardJson {
  const elements: Record<string, unknown>[] = [];
  if (opts.migrated === true) elements.push(md('**已迁移**：此卡超过更新期限，后续状态见新卡。'));
  const resolved = card.approval === undefined ? undefined : resolvedLine(card.approval);
  if (resolved !== undefined) elements.push(md(`**${escapeMd(resolved)}**`));
  if (card.approval?.outcome !== undefined) elements.push(md(card.approval.outcome.startsWith('执行失败') ? `<font color='red'>${escapeMd(card.approval.outcome)}</font>` : escapeMd(card.approval.outcome)));
  if (card.fields !== undefined && card.fields.length > 0) elements.push(...fieldRows(card.fields));
  if (card.question !== undefined) {
    elements.push(...questionElements(card.question, opts.token));
    return finish(card, elements);
  }
  if (card.approval !== undefined && card.body.trim().length > 0) elements.push(md(approvalBody(card.body)));
  else if (card.body.trim().length > 0) elements.push(md(escapeMd(truncateBody(card.body))));
  elements.push(...chartElements(card.charts));
  (opts.imageKeys ?? []).forEach((k, i) => elements.push(imageElement(k, card.images?.[i]?.name ?? '图片')));
  if (card.details !== undefined && card.details.text.trim().length > 0) elements.push(detailsPanel(card.details.title, card.details.text, card.details.format));
  if (card.approval?.status === 'pending' && card.approval.expiresAt !== undefined) elements.push(md(`过期时间 ${formatTime(card.approval.expiresAt)}（过期视为拒绝）`));
  if (card.hint !== undefined) elements.push(md(`在 pi 中处理：\n\`\`\`\n${card.hint}\n\`\`\``));
  if (card.review !== undefined) elements.push(...reviewElements(card.review, opts.migrated === true ? undefined : opts.token));
  // 控制台的行（ao 命令）：左边文字，右边按钮；按钮点了以主人身份执行“ao <ao>”
  if (card.controls !== undefined) elements.push(...controlElements(card.controls, opts.migrated === true));
  // 指令按钮（交接卡等）：点了以主人身份执行文字指令
  if (opts.migrated !== true && card.commands !== undefined && card.commands.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'default',
      columns: card.commands.slice(0, 6).map((c, i) => ({ tag: 'column', width: 'auto', elements: [button(c.label, { cmd: c.cmd }, i === 0)] })),
    });
  }
  if (opts.migrated !== true && wantsButtons(card) && card.review === undefined) {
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
  return finish(card, elements);
}

/** 控制台行 → 元素：有文字时一行两栏（文字占满、按钮靠右），只有按钮时一排按钮；过期（migrated）的卡不放按钮。 */
function controlElements(rows: readonly ControlRow[], migrated: boolean): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const r of rows) {
    const buttons = migrated ? [] : (r.buttons ?? []).slice(0, 4).map((b) => button(b.label, { ao: b.ao }, b.primary === true, b.danger === true));
    if (r.text === undefined || r.text.length === 0) {
      if (buttons.length > 0) out.push({ tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small', columns: buttons.map((b) => ({ tag: 'column', width: 'auto', elements: [b] })) });
      continue;
    }
    const text = md(escapeMd(r.text));
    if (buttons.length === 0) {
      out.push(text);
      continue;
    }
    out.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: 'small',
      columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [text] },
        ...buttons.map((b) => ({ tag: 'column', width: 'auto', vertical_align: 'center', elements: [b] })),
      ],
    });
  }
  return out;
}

function finish(card: Card, elements: Record<string, unknown>[]): FeishuCardJson {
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
