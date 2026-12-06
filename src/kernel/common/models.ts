// 模型名的推理能力判断（D46）：自定义 OpenAI 兼容服务里的模型没有目录信息，按名字认出常见的推理模型，
// 以便默认打开 thinking（medium）。pi-ai 内置目录里的模型以目录的 reasoning 字段为准。

const REASONING: readonly RegExp[] = [
  /deepseek-(reasoner|r1)/,
  /deepseek-v3\.[1-9]/,
  /deepseek-v4/,
  /(^|[/-])o[1345](-|$)/,
  /gpt-([5-9]|\d{2,})/,
  /claude-(3-7-sonnet|(sonnet|opus|haiku)-4|4)/,
  /qwen3/,
  /qwq/,
  /glm-(4\.[5-9]|[5-9])/,
  /glm-z1/,
  /kimi-k2-thinking|kimi-k2\.5|k2-thinking/,
  /gemini-(2\.5|[3-9])/,
  /grok-(3-mini|4)/,
  /magistral/,
  /minimax-m[1-9]/,
];

export function isReasoningModelId(id: string): boolean {
  const s = id.toLowerCase();
  return REASONING.some((r) => r.test(s));
}

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** OpenAI 兼容服务的 thinking 参数写法（pi-ai compat.thinkingFormat），按 docs 的厂商猜。 */
export function thinkingFormatFor(provider: string): string | undefined {
  switch (provider) {
    case 'deepseek':
      return 'deepseek';
    case 'qwen':
      return 'qwen';
    case 'zhipu':
      return 'zai';
    default:
      return undefined;
  }
}
