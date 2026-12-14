// 交付前检查关卡（ao-desk design/plugins.md §3 C6，D47）。
// 产出有交付状态：agent 新建或更新的版本是 draft（草稿），交付（ws_artifact deliver、create/update 的 deliver: true、
// 客户端的“交付”按钮 artifacts.deliver）之前先跑本工作区启用的插件里挂在这次交付上的关卡：
//   - 匹配：关卡的 on 为 'deliver'（所有交付）或 'deliver:<键>'，键是产出类型（table / doc / chart / html / code / file）、
//     文件扩展名（xlsx / docx / pdf…）或交付时给的标签（例如插件模板的 ID）；
//   - 工具检查（check.tool）：在工作区所在的执行节点上运行同一插件的工具，输入 { artifact, workspace }，
//     输出 { passed, items: [{ id, title, passed: true | false | null, detail?, evidence? }] }；
//   - 模型检查（check.llm）：把清单（插件里的 Markdown）与产出内容交给 agent 的模型（经宿主 host.complete），按同一 JSON 形状回答；
//   - 结果（关卡报告）存在这个版本上（artifacts.get 的 gates），对话里记一张 gate 卡片；
//   - block 的关卡不通过：不交付，结果交回给 agent（它改了再交）；同时发一张运维审批“仍然交付「X」？”，
//     用户批准即以 overridden 记录交付（审批里的版本已被新版本取代时拒绝）。客户端的 artifacts.deliver 带 override 直接放行。
//   - 用户不在时有不通过的关卡：通知一次（已发审批卡时由审批代替）。
// 检查本身出错（工具失败、输出不合格、模型不可用）按不通过计（passed: false，带 error），不会悄悄放行。
// 内核模块：不依赖领域包。

import { extname } from 'node:path';
import type { ApprovalRequest, NoticeExtra } from './interfaces.ts';
import type { Grant } from './grants.ts';
import type { Approval, HubStore } from './store.ts';
import type { MessageRole } from './conversation.ts';
import { gateSummary, type ArtifactRow, type ArtifactStore, type DeliveryInfo, type GateItem, type GateResult } from './artifacts.ts';
import type { PluginStore } from '../plugins/store.ts';
import type { PluginGate } from '../plugins/manifest.ts';
import type { Severity } from '../domain/event.ts';

/** 交给模型检查的产出内容上限（字符）。 */
const LLM_CONTENT_CHARS = 60_000;
const MAX_ITEMS = 200;
export const DELIVER_ACTION = 'artifact.deliver';

export interface GatesHub {
  readonly store: HubStore;
  readonly artifacts: ArtifactStore;
  readonly plugins: PluginStore;
  workspaceExec(task: string): string;
  userPresent(task: string): boolean;
  say(task: string, role: MessageRole, text: string, card?: Record<string, unknown>): unknown;
  notify(m: { severity: Severity; title: string; body: string; dedupeKey: string; owner: string } & NoticeExtra): void;
  requestOps(req: ApprovalRequest): { approval: Approval; grant?: Grant; done?: Promise<unknown> };
  /** 模型检查：一次性补全（agent 的模型，经宿主）；没有可用的模型时抛错。 */
  complete?(req: { system: string; user: string }): Promise<string>;
  changed(id: string): void;
}

export interface DeliverOptions {
  /** 谁交付的：agent、approval:<ID>、设备 ID、local-ui、pi。 */
  by: string;
  /** 关卡不通过也交付（用户本人放行）。 */
  override?: boolean;
  /** 交付哪个版本（默认最新；审批放行时为审批里的版本，必须仍是最新）。 */
  version?: number;
  /** 匹配 deliver:<键> 的额外标签（例如插件模板 ID）。 */
  tags?: string[];
  /** 被拦下时发“仍然交付”的审批（agent 交付时）。 */
  askOverride?: boolean;
  /** 沿用这个版本已有的关卡报告，不再重跑（审批放行时）。 */
  reuseReport?: boolean;
}

export interface DeliverResult {
  id: string;
  version: number;
  title: string;
  delivered: boolean;
  /** 已经是交付状态（没有重跑关卡）。 */
  already?: boolean;
  overridden?: boolean;
  passed: boolean;
  gates: GateResult[];
  /** 不通过的关卡里拦截交付的。 */
  blocking: string[];
  approval?: string;
}

function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 产出的匹配键：类型、文件扩展名、标签（小写）。 */
export function deliveryKeys(row: ArtifactRow, tags: readonly string[] = []): string[] {
  const keys = new Set<string>([row.type]);
  const name = row.payload.file?.name ?? row.path;
  if (name !== undefined) {
    const ext = extname(name).replace(/^\./, '').toLowerCase();
    if (ext !== '') keys.add(ext);
  }
  if (row.payload.source !== undefined && row.payload.source.kind !== 'path') keys.add(row.payload.source.kind);
  for (const t of tags) if (t.trim() !== '') keys.add(t.trim().toLowerCase());
  return [...keys];
}

export function gateMatches(gate: PluginGate, keys: readonly string[]): boolean {
  return gate.on.some((o) => o === 'deliver' || keys.some((k) => o === `deliver:${k}`));
}

/** 工具或模型给出的检查结果 → GateItem 列表与是否通过；形状不对时抛错（说明期待的形状）。 */
export function parseGateOutput(v: unknown): { passed: boolean; items: GateItem[] } {
  if (!isObj(v)) throw new Error('检查结果必须是 JSON 对象 { passed, items: [{ id, title, passed, detail?, evidence? }] }');
  const raw = v['items'];
  if (!Array.isArray(raw)) throw new Error('检查结果缺少 items 数组（[{ id, title, passed: true | false | null, detail?, evidence? }]）');
  const items: GateItem[] = raw.slice(0, MAX_ITEMS).map((x, i) => {
    const o = isObj(x) ? x : {};
    const passed = o['passed'] === true ? true : o['passed'] === false ? false : null;
    const item: GateItem = { id: clip(String(o['id'] ?? i + 1), 80), title: clip(String(o['title'] ?? o['id'] ?? `第 ${i + 1} 项`), 300), passed };
    if (o['detail'] !== undefined && o['detail'] !== null) item.detail = clip(typeof o['detail'] === 'string' ? o['detail'] : JSON.stringify(o['detail']), 2_000);
    if (o['evidence'] !== undefined && o['evidence'] !== null) item.evidence = clip(typeof o['evidence'] === 'string' ? o['evidence'] : JSON.stringify(o['evidence']), 2_000);
    return item;
  });
  // 有任何一项明确不通过就不算通过（即使工具说通过）
  const passed = (typeof v['passed'] === 'boolean' ? v['passed'] : true) && !items.some((i) => i.passed === false);
  return { passed, items };
}

/** 从模型回复里取第一个能解析的 JSON 对象。 */
export function firstJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = fenced === null ? [text] : [fenced[1] ?? '', text];
  for (const c of candidates) {
    for (let start = c.indexOf('{'); start >= 0; start = c.indexOf('{', start + 1)) {
      let depth = 0;
      let inStr = false;
      for (let i = start; i < c.length; i += 1) {
        const ch = c[i];
        if (inStr) {
          if (ch === '\\') i += 1;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            try {
              return JSON.parse(c.slice(start, i + 1)) as unknown;
            } catch {
              break;
            }
          }
        }
      }
    }
  }
  throw new Error('模型的回答里没有 JSON 对象');
}

export class DeliveryGates {
  readonly #hub: GatesHub;
  readonly #now: () => number;

  constructor(hub: GatesHub, now: () => number = Date.now) {
    this.#hub = hub;
    this.#now = now;
  }

  /** 这个产出版本交给检查工具的视图（不带文件字节）。 */
  #artifactView(row: ArtifactRow, tags: readonly string[]): Record<string, unknown> {
    const a: Record<string, unknown> = { id: row.id, version: row.version, type: row.type, title: row.title, status: row.status };
    if (row.path !== undefined) a['path'] = row.path;
    const p = row.payload;
    if (p.file !== undefined) a['file'] = p.file;
    if (p.source !== undefined) {
      if (p.source.kind === 'path') a['path'] = p.source.path;
      else a['source'] = p.source;
    }
    if (p.content !== undefined) a['content'] = p.content;
    if (p.language !== undefined) a['language'] = p.language;
    if (p.table !== undefined) a['table'] = p.table;
    if (p.chart !== undefined) a['chart'] = p.chart;
    if (tags.length > 0) a['tags'] = tags;
    return a;
  }

  /** 给模型看的产出文字。 */
  #artifactText(row: ArtifactRow): string {
    const p = row.payload;
    let body: string;
    if (p.content !== undefined) body = p.content;
    else if (p.table !== undefined) {
      const t = p.table;
      body = [t.columns.map((c) => c.label).join('\t'), ...t.rows.map((r) => t.columns.map((c) => (r[c.key] === null || r[c.key] === undefined ? '' : String(r[c.key]))).join('\t'))].join('\n');
    } else if (p.chart !== undefined) body = JSON.stringify(p.chart, null, 1);
    else if (p.source !== undefined && p.source.kind === 'docx') body = p.source.content;
    else if (p.source !== undefined && p.source.kind === 'xlsx') body = JSON.stringify(p.source.sheets, null, 1);
    else if (p.source !== undefined && p.source.kind === 'pptx') body = JSON.stringify(p.source.slides, null, 1);
    else if (p.file !== undefined && /\.(md|txt|csv|tsv|json|html?|xml|ya?ml)$/i.test(p.file.name)) body = (this.#hub.artifacts.data(row.id, row.version) ?? Buffer.alloc(0)).toString('utf8');
    else body = `（二进制文件 ${p.file?.name ?? ''}，${p.file?.size ?? 0} 字节，内容无法直接给出；按文件名、类型与清单判断，能确定的项给出结论，不能确定的 passed 填 null）`;
    return clip(body, LLM_CONTENT_CHARS);
  }

  async #runGate(task: string, row: ArtifactRow, plugin: string, gate: PluginGate, tags: readonly string[]): Promise<GateResult> {
    const base = { gateId: gate.id, plugin, title: gate.title, block: gate.block };
    const fail = (error: string): GateResult => ({ ...base, passed: false, items: [], error: clip(error, 2_000), at: this.#now() });
    try {
      let out: unknown;
      if ('tool' in gate.check) {
        const t = this.#hub.store.task(task);
        if (t?.project === undefined) return fail('这个工作区没有文件夹，检查工具无法运行');
        const r = await this.#hub.plugins.runTool({
          exec: this.#hub.workspaceExec(task),
          task,
          plugin,
          tool: gate.check.tool,
          input: { artifact: this.#artifactView(row, tags), workspace: { task, title: t.title, folder: t.project }, gate: { id: gate.id, title: gate.title } },
          cwd: t.project,
        });
        if (!r.ok) return fail(`检查工具 ${gate.check.tool} 失败：${r.error ?? 'unknown error'}${(r.stderrTail ?? '').trim() === '' ? '' : `\n${(r.stderrTail ?? '').trim().slice(-800)}`}`);
        out = r.output;
      } else {
        if (this.#hub.complete === undefined) return fail('没有可用的模型做清单检查（后台 agent 未启用或不在线）');
        const checklist = this.#hub.plugins.readText(plugin, gate.check.llm);
        const system =
          '你是交付前的检查员。按给出的检查清单逐项检查下面的产出，只根据产出里实际有的内容判断，不要猜测。' +
          '只输出一个 JSON 对象，不要别的文字：{"passed": true|false, "items": [{"id": "清单项编号或简称", "title": "检查项", "passed": true|false|null, "detail": "判断理由", "evidence": "产出里的原文依据"}]}。' +
          '无法从产出里确定的项 passed 填 null；任何一项不通过时 passed 为 false。';
        const user = `# 检查清单：${gate.title}\n\n${checklist}\n\n# 产出「${row.title}」（${row.type}${row.payload.file === undefined ? '' : `，${row.payload.file.name}`}，v${row.version}）\n\n${this.#artifactText(row)}`;
        const reply = await this.#hub.complete({ system, user });
        out = firstJsonObject(reply);
      }
      const parsed = parseGateOutput(out);
      return { ...base, passed: parsed.passed, items: parsed.items, at: this.#now() };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** 这个产出会经过哪些关卡（不运行）。 */
  matching(task: string, row: ArtifactRow, tags: readonly string[] = []): { plugin: string; gate: PluginGate }[] {
    const keys = deliveryKeys(row, tags);
    return this.#hub.plugins.gatesFor(task).filter((g) => gateMatches(g.gate, keys));
  }

  async deliver(task: string, id: string, opts: DeliverOptions): Promise<DeliverResult> {
    const latest = this.#hub.artifacts.latest(id);
    if (latest === undefined || latest.task !== task) throw new Error(`artifact ${id} does not belong to this workspace`);
    if (opts.version !== undefined && opts.version !== latest.version) {
      throw new Error(`产出「${latest.title}」已经有新版本 v${latest.version}（这次要交付的是 v${opts.version}）；请重新交付最新版本`);
    }
    const row = latest;
    const tags = (opts.tags ?? []).filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim().slice(0, 60)).slice(0, 10);
    const head = { id: row.id, version: row.version, title: row.title };
    if (row.status === 'delivered') {
      const gates = row.gates ?? [];
      return { ...head, delivered: true, already: true, passed: gates.every((g) => g.passed), gates, blocking: [], ...(row.delivery?.overridden === true ? { overridden: true } : {}) };
    }
    let gates: GateResult[];
    if (opts.reuseReport === true && row.gates !== undefined) gates = row.gates;
    else {
      gates = [];
      for (const { plugin, gate } of this.matching(task, row, tags)) gates.push(await this.#runGate(task, row, plugin, gate, tags));
      this.#hub.artifacts.setGates(row.id, row.version, gates);
    }
    const failed = gates.filter((g) => !g.passed);
    const blocking = failed.filter((g) => g.block);
    const passed = failed.length === 0;
    const overridden = blocking.length > 0 && opts.override === true;
    const delivered = blocking.length === 0 || overridden;
    if (delivered) {
      const d: DeliveryInfo = { at: this.#now(), by: opts.by };
      if (overridden) d.overridden = true;
      if (tags.length > 0) d.tags = tags;
      this.#hub.artifacts.setDelivered(row.id, row.version, d);
      // 交付了一张图（png / jpg / gif / webp 文件）：发一条带图的通知（飞书里直接看到图；其他渠道只有文字）
      const file = row.payload.file;
      if (row.type === 'file' && file !== undefined && /^image\/(png|jpeg|gif|webp)$/.test(file.mime)) {
        this.#hub.notify({
          severity: 'info',
          title: `产出：${row.title}`,
          body: `${file.name}（v${row.version}）`,
          dedupeKey: `artifact:${row.id}:${row.version}`,
          owner: task,
          images: [{ name: file.name, artifact: { id: row.id, version: row.version } }],
        });
      }
    }
    const result: DeliverResult = { ...head, delivered, passed, gates, blocking: blocking.map((g) => g.title), ...(overridden ? { overridden: true } : {}) };

    // 被拦下：agent 交付时发“仍然交付”的审批（同一版本只发一张）
    if (!delivered && opts.askOverride === true) {
      const pending = this.#hub.store
        .pendingApprovalsFor(task)
        .find((a) => a.action['type'] === DELIVER_ACTION && a.action['id'] === row.id && a.action['version'] === row.version);
      if (pending !== undefined) result.approval = pending.id;
      else {
        const t = this.#hub.store.task(task);
        const r = this.#hub.requestOps({
          kind: 'ops',
          risk: 'reversible',
          title: `仍然交付「${row.title}」？`,
          action: { type: DELIVER_ACTION, ws: task, id: row.id, version: row.version, override: true, title: row.title },
          evidence: failureLines(blocking).slice(0, 12),
          what: `把「${row.title}」（第 ${row.version} 版）标为已交付`,
          why: `交付前检查没通过：${blocking.map((g) => g.title).slice(0, 3).join('、')}${blocking.length > 3 ? ' 等' : ''}`,
          ifDenied: '先不交付，agent 按检查的问题改好再交',
          requestedBy: 'agent',
          owner: task,
          user: t?.user ?? 'user',
        });
        result.approval = r.approval.id;
      }
    }

    // 对话里的检查卡（没有关卡时也记一张，表示已交付）
    const s = gateSummary(gates);
    const text =
      gates.length === 0
        ? `已交付「${row.title}」（v${row.version}）`
        : passed
          ? `交付前检查「${row.title}」：${gates.length} 道关卡全部通过，已交付`
          : delivered
            ? `交付前检查「${row.title}」：${failed.length} 道关卡不通过${overridden ? '，用户放行，已交付（仍然交付）' : '（不拦截），已交付'}`
            : `交付前检查「${row.title}」：${failed.length} 道关卡不通过，其中 ${blocking.length} 道拦截，没有交付${result.approval === undefined ? '' : '；等用户决定是否仍然交付'}`;
    this.#hub.say(task, 'agent', text, {
      type: 'gate',
      artifact: row.id,
      version: row.version,
      title: row.title,
      passed,
      failed: s.failed,
      blocked: s.blocked,
      delivered,
      ...(overridden ? { overridden: true } : {}),
      ...(result.approval === undefined ? {} : { approval: result.approval }),
      gates: gates.map((g) => ({ gateId: g.gateId, plugin: g.plugin, title: g.title, block: g.block, passed: g.passed, failed: g.items.filter((i) => i.passed === false).length, ...(g.error === undefined ? {} : { error: clip(g.error, 300) }) })),
    });
    // 用户不在、有不通过的关卡：通知一次（已发审批卡时由审批代替）
    if (failed.length > 0 && result.approval === undefined && !this.#hub.userPresent(task)) {
      this.#hub.notify({
        severity: 'warn',
        title: `交付前检查未通过：${row.title}`,
        body: failureLines(failed).slice(0, 8).join('\n'),
        dedupeKey: `gate:${row.id}:v${row.version}:${this.#now()}`,
        owner: task,
      });
    }
    this.#hub.changed(row.id);
    return result;
  }
}

/** 不通过的关卡与条目（证据、审批卡、通知、给 agent 的说明）。 */
export function failureLines(gates: readonly GateResult[]): string[] {
  const out: string[] = [];
  for (const g of gates) {
    if (g.passed) continue;
    out.push(`【${g.title}】${g.block ? '（拦截）' : ''}${g.error === undefined ? '不通过' : `检查出错：${clip(g.error, 300)}`}`);
    for (const i of g.items.filter((x) => x.passed === false).slice(0, 10)) out.push(`  ✗ ${i.title}${i.detail === undefined ? '' : `：${clip(i.detail, 300)}`}`);
  }
  return out;
}
