// 领域包注册表：组装层（runtime/daemon.ts）只经这里认识领域包。内核（src/kernel）不引用 src/packs（tests/pack-boundary.test.ts 检查）。
//
// 一个包 = 一条 PackDef：hub 侧（HubPack：方法、事件、审批动作、通知……）、执行端方法、给工作区 agent 的工具名。
// config.json 的 packs 决定加载哪些（省略时为 DEFAULT_PACKS，即 research 与 docs，和以前一样）。
// 没加载的包：它的方法返回 -32004“包…未启用”且不出现在 api.describe 里，它的 agent 工具从工作区 agent 的工具集里去掉。
// 新增一个包的步骤见 ao-desk 仓库 docs/new-pack.md；examples/packs/coop 是一个可运行的骨架。

import type { HubPack } from '../kernel/hub/interfaces.ts';
import type { Handler } from '../kernel/rpc/peer.ts';
import type { ModelSettings } from '../kernel/models/settings.ts';
import { DocsExec } from './docs/exec.ts';
import { DocsHubPack } from './docs/hub-pack.ts';
import { ResearchHubPack } from './research/hub-pack.ts';

/** hub 侧构造包时可用的依赖（由 daemon 提供）。 */
export interface HubPackDeps {
  /** daemon 的 home（config.json、secrets.env 所在目录）。 */
  home: string;
  /** daemon 的环境变量（含 secrets.env 里的 key）。 */
  env: NodeJS.ProcessEnv;
  /** 内核的模型设置（服务商、key、选中的模型）。 */
  models: ModelSettings;
  /** 写一条凭据到 secrets.env。 */
  saveSecret(key: string, value: string): void;
  /** 走出站代理的 fetch。 */
  fetchImpl: typeof fetch;
  /** 工作区 agent 单独选的厂商与模型（hub.agent.model）。 */
  agentModel(): { provider?: string | undefined; model?: string | undefined } | undefined;
  log(line: string): void;
}

/** 执行端构造包的方法时可用的依赖。 */
export interface ExecPackDeps {
  home: string;
  env: NodeJS.ProcessEnv;
  /** 执行端用来跑子进程的 node。 */
  node: string;
  /** bundle 里的脚本与内置插件目录。 */
  paths: { aoBatch: string; pluginsDir: string };
  log(line: string): void;
}

export interface PackDef {
  /** 包名：HubPack.name、方法前缀（<name>.*）、config.json packs 里的名字。小写字母、数字、-。 */
  name: string;
  /** 给人看的名字（-32004 的消息里用）。 */
  title: string;
  description: string;
  /**
   * 包的网关方法名。内置包的方法写在协议定义（src/sdk/protocol.ts，来自 always-on SDK），可以省略（按前缀从 schema 取）；
   * schema 之外的包（内嵌、测试）列在这里，包没加载时这些方法同样返回 -32004。
   */
  methods?: readonly string[];
  /** 这个包的工作区 agent 工具（agent-host 里定义）；包没加载时从工具集里去掉。 */
  agentTools?: readonly string[];
  /** hub 侧：创建 HubPack（每个 hub 一次）。 */
  hub?(deps: HubPackDeps): HubPack;
  /**
   * 执行端方法（方法名以 exec.<name>. 开头）。执行端总是注册全部包的执行端方法：执行节点不知道连它的 hub 启用了哪些包，
   * 只有启用了这个包的 hub 才会调用它们。
   */
  exec?(deps: ExecPackDeps): Map<string, Handler>;
}

/** 内置的领域包。 */
export const BUILTIN_PACKS: readonly PackDef[] = [
  {
    name: 'research',
    title: '科研流水线',
    description: '实验矩阵、多阶段流水线、夜间自主运行（Slurm 等）；作业按类别的准入规则与监控预设',
    hub: () => new ResearchHubPack(),
  },
  {
    name: 'docs',
    title: '批量处理',
    description: '一个文件夹逐份交给模型处理、结果成表、逐份审阅（docs.batch.*、docs.review.*、docs.files.*）',
    agentTools: ['ws_batch'],
    hub: (d) => new DocsHubPack({ home: d.home, env: d.env, saveSecret: (k, v) => d.saveSecret(k, v), fetchImpl: d.fetchImpl, agentModel: () => d.agentModel(), models: d.models }),
    // exec.docs.files.* 也被内核的工作区文件工具使用（读 docx / pdf 等），所以执行端总是注册
    exec: (d) => new DocsExec({ home: d.home, node: d.node, script: d.paths.aoBatch, env: d.env, pluginsDir: d.paths.pluginsDir }).handlers(),
  },
];

/** 按 config.packs 选出要加载的包；不认识的名字报错（列出可用的）。extra 为内嵌或测试额外注册的包。 */
export function selectPacks(names: readonly string[], extra: readonly PackDef[] = []): { enabled: PackDef[]; disabled: PackDef[] } {
  const all = [...BUILTIN_PACKS, ...extra];
  const seen = new Set<string>();
  for (const d of all) {
    if (seen.has(d.name)) throw new Error(`pack ${d.name} is registered twice`);
    seen.add(d.name);
  }
  const unknown = names.filter((n) => !seen.has(n));
  if (unknown.length > 0) throw new Error(`config.json: unknown pack(s) ${unknown.join(', ')}; available: ${[...seen].join(', ')}`);
  return { enabled: all.filter((d) => names.includes(d.name)), disabled: all.filter((d) => !names.includes(d.name)) };
}

/** 所有包的执行端方法（执行端总是全部注册）。 */
export function packExecHandlers(deps: ExecPackDeps, extra: readonly PackDef[] = []): Map<string, Handler> {
  const out = new Map<string, Handler>();
  for (const d of [...BUILTIN_PACKS, ...extra]) {
    for (const [m, h] of d.exec?.(deps) ?? []) {
      if (!m.startsWith(`exec.${d.name}.`)) throw new Error(`pack ${d.name} exec method ${m} must be prefixed with exec.${d.name}.`);
      out.set(m, h);
    }
  }
  return out;
}
