// agent 的模型调用走出站代理（V2；ao-desk design/plan-v2.md §4.2 第 6 项）。
// pi-ai 的每个请求都接受 options.fetch（默认 globalThis.fetch）；pi-durable 的 stream 设置会序列化进检查点，
// 不能放函数，所以在 Models 外面包一层：只给这个 agent 宿主发出的请求注入代理 fetch，不改全局 fetch。

import type { Models } from '@earendil-works/pi-ai';

/** 带请求选项（第三个参数）的 Models 方法：注入 fetch。 */
const REQUEST_METHODS = new Set(['stream', 'complete', 'streamSimple', 'completeSimple', 'streamDeferred', 'fetchDeferred', 'cancelDeferred', 'generateImages', 'classify']);

/**
 * 返回一个与 models 行为相同的视图，模型请求默认用 fetchImpl（调用方显式给了 fetch 时不覆盖）。
 * 其余方法（getModel、setProvider…）原样转给 models。
 */
export function withFetch<M extends Models>(models: M, fetchImpl: typeof fetch): M {
  return new Proxy(models, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (typeof prop === 'string' && REQUEST_METHODS.has(prop)) {
        return (...args: unknown[]): unknown => {
          const opts = (args[2] ?? {}) as { fetch?: unknown };
          const next = [...args];
          while (next.length < 2) next.push(undefined);
          next[2] = { ...opts, fetch: opts.fetch ?? fetchImpl };
          return fn.apply(target, next);
        };
      }
      return fn.bind(target);
    },
  });
}
