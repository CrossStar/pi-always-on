// 扩展开关（V4，plan-v2 §1）：进阶能力做成可选扩展，默认关闭。
// 内核只知道扩展的 ID 与开关状态；扩展对应的包（HubPack.extension）、agent 工具与网关方法据此放行或拒绝。
// 这里不依赖任何具体的包。

import { RpcError, RpcErrorCode } from '../rpc/peer.ts';

export interface ExtensionDef {
  id: string;
  name: string;
  description: string;
}

/** 已知的扩展。 */
export const KNOWN_EXTENSIONS: readonly ExtensionDef[] = [{ id: 'remote-compute', name: '远程计算', description: 'SSH 机器、Slurm 集群、实验矩阵与作业监控' }];

export const REMOTE_COMPUTE = 'remote-compute';

export interface ExtensionView extends ExtensionDef {
  enabled: boolean;
  /** 改动要重启 daemon 才完全生效（目前所有开关都即时生效，恒为 false）。 */
  restartRequired: boolean;
}

/** 扩展未启用时的错误（-32004）：消息形如 `扩展“远程计算”未启用`。 */
export function notEnabledError(id: string): RpcError {
  const def = KNOWN_EXTENSIONS.find((e) => e.id === id);
  return new RpcError(RpcErrorCode.notEnabled, `扩展“${def?.name ?? id}”未启用`);
}

/**
 * 扩展开关的当前状态。值为 undefined 表示配置里没写、也还没推断出来（hub 启动时再按包的状态推断，推断不出则关闭）。
 * 构造时传 'all' 表示不做门控（测试或内嵌使用，所有扩展视为打开）。
 */
export class Extensions {
  readonly #state = new Map<string, boolean | undefined>();

  constructor(initial: Readonly<Record<string, boolean | undefined>> | 'all') {
    for (const def of KNOWN_EXTENSIONS) this.#state.set(def.id, initial === 'all' ? true : initial[def.id]);
  }

  known(id: string): boolean {
    return this.#state.has(id);
  }

  enabled(id: string): boolean {
    return this.#state.get(id) === true;
  }

  /** 还没有确定（配置里没写）的扩展。 */
  unresolved(): string[] {
    return [...this.#state].filter(([, v]) => v === undefined).map(([k]) => k);
  }

  set(id: string, enabled: boolean): void {
    if (!this.#state.has(id)) throw new RpcError(RpcErrorCode.invalidParams, `unknown extension ${id}; known: ${[...this.#state.keys()].join(', ')}`);
    this.#state.set(id, enabled);
  }

  /** 未确定的扩展按关闭处理。 */
  resolveRest(): void {
    for (const id of this.unresolved()) this.#state.set(id, false);
  }

  /** 写进 config.json 的形状：{ [id]: { enabled } }。 */
  snapshot(): Record<string, { enabled: boolean }> {
    return Object.fromEntries([...this.#state].map(([k, v]) => [k, { enabled: v === true }]));
  }

  view(id: string): ExtensionView {
    const def = KNOWN_EXTENSIONS.find((e) => e.id === id);
    if (def === undefined) throw new RpcError(RpcErrorCode.invalidParams, `unknown extension ${id}`);
    return { ...def, enabled: this.enabled(id), restartRequired: false };
  }

  list(): ExtensionView[] {
    return KNOWN_EXTENSIONS.map((d) => this.view(d.id));
  }
}
