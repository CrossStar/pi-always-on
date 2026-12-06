// 工具定义的统一入口：先修正模型常见的参数问题，再交给 pi-durable 校验。
// OpenAI 的严格函数调用（Responses / strict）会把没用到的可选参数填成 "" 或 null（实测 gpt-6-astra 给 ws_trigger
// 同时填了 glob 与 url: ""、tool: ""）；这里把顶层的 "" 与 null 当作没填。必填参数被清掉后仍会在校验里报出来。

import type { JsonValue } from '@earendil-works/chord/json';
import { defineTool as baseDefineTool, type ToolRegistration } from '@earendil-works/pi-durable';

/** 去掉顶层值为 "" 或 null 的字段（不改原对象）。 */
export function dropBlankArgs(args: unknown): unknown {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (v === null || v === '') continue;
    out[k] = v;
  }
  return out;
}

export function defineTool<TParameters extends object, TDetails extends JsonValue = JsonValue, C extends JsonValue = JsonValue>(
  tool: ToolRegistration<TParameters, TDetails, C>,
): ToolRegistration<TParameters, TDetails, C> {
  const own = tool.prepareArguments?.bind(tool);
  return baseDefineTool({
    ...tool,
    prepareArguments: (args: unknown) => {
      const cleaned = dropBlankArgs(args);
      return (own === undefined ? cleaned : own(cleaned)) as ReturnType<NonNullable<ToolRegistration<TParameters, TDetails, C>['prepareArguments']>>;
    },
  });
}
