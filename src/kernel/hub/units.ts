// 单位换算（平台参数表用；ao-desk design/plugins.md C3）。
// 单位写成 “分子/分母”，各边是用 · 或 * 连起来的若干单位，例如 元/kW、万元/MW、元/kW·年、万kWh。
// 认识的单位按量纲换算（金额、功率、电量、时长、质量、长度、面积、比例）；不认识的单位当作字面量，只有写法相同时才算同一单位。
// 内核模块：不依赖领域包。

interface UnitDef {
  dim: string;
  f: number;
}

const DEFS: Record<string, UnitDef> = {};
function def(dim: string, f: number, ...names: string[]): void {
  for (const n of names) DEFS[n] = { dim, f };
}
def('money', 1, '元', 'CNY', 'RMB');
def('money', 1e3, '千元');
def('money', 1e4, '万元');
def('money', 1e6, '百万元');
def('money', 1e8, '亿元');
def('power', 1, 'W', '瓦');
def('power', 1e3, 'kW', '千瓦');
def('power', 1e6, 'MW', '兆瓦');
def('power', 1e7, '万kW', '万千瓦');
def('power', 1e9, 'GW', '吉瓦');
def('energy', 1, 'Wh');
def('energy', 1e3, 'kWh', '千瓦时', '度');
def('energy', 1e6, 'MWh', '兆瓦时');
def('energy', 1e7, '万kWh', '万千瓦时', '万度');
def('energy', 1e9, 'GWh');
def('energy', 1e11, '亿kWh', '亿千瓦时', '亿度');
def('hours', 1, 'h', '小时', 'hr');
def('months', 1, '月', '个月');
def('months', 3, '季度');
def('months', 12, '年', 'a');
def('mass', 1, 'kg', '千克', '公斤');
def('mass', 1e3, 't', '吨');
def('mass', 1e7, '万t', '万吨');
def('length', 1, 'm', '米');
def('length', 1e3, 'km', '公里', '千米');
def('area', 1, 'm2', 'm²', '平方米');
def('area', 10_000 / 15, '亩');
def('area', 1e4, 'hm2', 'hm²', '公顷');
def('area', 1e6, 'km2', 'km²', '平方公里');
def('ratio', 1, '小数');
def('ratio', 0.01, '%', '％');
def('ratio', 0.001, '‰');

const LOWER = new Map<string, string>();
for (const k of Object.keys(DEFS)) if (!LOWER.has(k.toLowerCase())) LOWER.set(k.toLowerCase(), k);

function token(t: string): UnitDef {
  const s = t.trim();
  const d = DEFS[s] ?? DEFS[LOWER.get(s.toLowerCase()) ?? ''];
  return d ?? { dim: `lit:${s}`, f: 1 };
}

function side(s: string): UnitDef {
  const parts = s.split(/[·*×]/).map((x) => x.trim()).filter((x) => x.length > 0);
  let f = 1;
  const dims: string[] = [];
  for (const p of parts) {
    const d = token(p);
    f *= d.f;
    dims.push(d.dim);
  }
  return { dim: dims.sort().join('·'), f };
}

/** 单位的量纲签名与换算到基本单位的系数。 */
export function parseUnit(unit: string): UnitDef {
  const u = unit.trim().replace(/\s+/g, '');
  if (u === '') return { dim: '', f: 1 };
  const [num, ...dens] = u.split('/');
  const n = side(num ?? '');
  let f = n.f;
  const den: string[] = [];
  for (const d of dens) {
    const x = side(d);
    f /= x.f;
    den.push(x.dim);
  }
  return { dim: den.length === 0 ? n.dim : `${n.dim}/${den.join('/')}`, f };
}

/** 换算：同一单位（或同量纲）返回换算后的值；量纲不同返回 undefined。 */
export function convertUnit(value: number, from: string, to: string): number | undefined {
  if (from.trim().replace(/\s+/g, '') === to.trim().replace(/\s+/g, '')) return value;
  const a = parseUnit(from);
  const b = parseUnit(to);
  if (a.dim !== b.dim) return undefined;
  return (value * a.f) / b.f;
}

const NUM = /^\s*(?:约|大约|~|≈)?\s*([-+]?(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?)\s*(.*?)\s*$/;

/** 带单位的数字文字：“1,234.5 万元”“3.5%”“100MW” → { value, unit }；不是数字时返回 undefined。 */
export function parseQuantity(text: string): { value: number; unit: string } | undefined {
  const m = NUM.exec(text);
  if (m === null || m[1] === undefined || m[1] === '' || m[1] === '+' || m[1] === '-') return undefined;
  const value = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(value)) return undefined;
  return { value, unit: (m[2] ?? '').replace(/^[（(]|[）)]$/g, '').trim() };
}
