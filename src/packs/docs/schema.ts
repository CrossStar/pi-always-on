// 输出校验：一个小的 JSON Schema 子集（type、required、properties、enum、minimum/maximum、
// minLength/maxLength、items、minItems/maxItems）。模型输出按批次的 schema 校验，不符合时把错误回给模型重试一次。

export type JsonSchema = {
  type?: string | string[];
  required?: string[];
  properties?: Record<string, JsonSchema>;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  description?: string;
  [k: string]: unknown;
};

const TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'];

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

/** 校验 schema 本身（只检查本校验器认识的关键字）；返回错误列表。 */
export function checkSchema(schema: unknown, path = '$'): string[] {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return [`${path}: schema must be an object`];
  const s = schema as JsonSchema;
  const errors: string[] = [];
  const types = s.type === undefined ? [] : Array.isArray(s.type) ? s.type : [s.type];
  for (const t of types) if (!TYPES.includes(t)) errors.push(`${path}: unknown type ${String(t)}`);
  if (s.required !== undefined && (!Array.isArray(s.required) || s.required.some((r) => typeof r !== 'string'))) errors.push(`${path}: required must be a list of names`);
  if (s.enum !== undefined && !Array.isArray(s.enum)) errors.push(`${path}: enum must be a list`);
  if (s.properties !== undefined) {
    if (typeof s.properties !== 'object' || s.properties === null) errors.push(`${path}: properties must be an object`);
    else for (const [k, sub] of Object.entries(s.properties)) errors.push(...checkSchema(sub, `${path}.${k}`));
  }
  if (s.items !== undefined) errors.push(...checkSchema(s.items, `${path}[]`));
  return errors;
}

/** 按 schema 校验一个值；返回错误列表（空表示通过）。 */
export function validate(schema: JsonSchema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  // 空的 enum 不算约束（旧批次的 batch.json 里可能有 enum: []，见 agent-host ws_batch）
  if (schema.enum !== undefined && schema.enum.length > 0 && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push(`${path}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: must have at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: must have at most ${schema.maxLength} characters`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: must have at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: must have at most ${schema.maxItems} items`);
    if (schema.items !== undefined) value.forEach((v, i) => errors.push(...validate(schema.items!, v, `${path}[${i}]`)));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in obj) || obj[r] === undefined) errors.push(`${path}.${r}: is required`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) {
      if (k in obj && obj[k] !== undefined) errors.push(...validate(sub, obj[k], `${path}.${k}`));
    }
  }
  return errors;
}
