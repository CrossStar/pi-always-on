// 领域包的开关（config.json 的 packs）在内核里的部分：没启用的包的方法与错误。
// 内核不引用任何具体的包：哪些包存在、各自有哪些方法，由组装层（runtime/daemon.ts 经 packs/registry.ts）告诉它。

import { RpcError, RpcErrorCode, type Handler } from '../rpc/peer.ts';

/** 没启用的包的错误（-32004）：消息形如 `包“批量处理”（docs）未启用`。 */
export function packNotEnabledError(name: string, title?: string): RpcError {
  return new RpcError(RpcErrorCode.notEnabled, `包“${title ?? name}”（${name}）未启用：在 config.json 的 packs 里加上 "${name}" 后重启`, { pack: name });
}

/** 占位方法：调用时返回 -32004，不出现在 api.describe 里（见 isUnavailable）。 */
const unavailable = new WeakSet<Handler>();

export function notEnabledHandler(name: string, title?: string): Handler {
  const h: Handler = () => {
    throw packNotEnabledError(name, title);
  };
  unavailable.add(h);
  return h;
}

/** 是否为没启用的包的占位方法（api.describe 不列出它们）。 */
export function isUnavailable(h: Handler | undefined): boolean {
  return h !== undefined && unavailable.has(h);
}

/** api.describe 列出的方法：去掉没启用的包的占位方法。 */
export function availableMethods(handlers: ReadonlyMap<string, Handler>): string[] {
  return [...handlers].filter(([, h]) => !isUnavailable(h)).map(([m]) => m);
}
