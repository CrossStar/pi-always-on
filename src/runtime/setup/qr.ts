// 终端里的二维码（ao setup feishu 显示飞书扫码链接用）。只做需要的部分：字节模式、纠错级别 L / M、版本 1–40、自动选掩码。
// 算法按 ISO/IEC 18004（参考 Project Nayuki 的公开实现的结构）；没有引入依赖。

export type QrEcc = 'L' | 'M';

/** 每块的纠错码字数（下标为版本，0 号不用）。 */
const ECC_PER_BLOCK: Record<QrEcc, number[]> = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
};
/** 纠错块数。 */
const NUM_BLOCKS: Record<QrEcc, number[]> = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
};
/** 格式信息里的纠错级别编码。 */
const ECC_FORMAT: Record<QrEcc, number> = { L: 1, M: 0 };

export interface QrCode {
  version: number;
  ecc: QrEcc;
  mask: number;
  size: number;
  /** modules[y][x]：true 为深色。 */
  modules: boolean[][];
}

/** 一个版本里放数据和纠错码的模块数（去掉定位、校正、时序、格式、版本图形）。 */
export function rawDataModules(ver: number): number {
  let result = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) result -= 36;
  }
  return result;
}

/** 数据码字数（不含纠错码）。 */
export function dataCodewords(ver: number, ecc: QrEcc): number {
  return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver]! * NUM_BLOCKS[ecc][ver]!;
}

/** 字节模式下最多能放几个字节。 */
export function byteCapacity(ver: number, ecc: QrEcc): number {
  const bits = dataCodewords(ver, ecc) * 8 - 4 - (ver <= 9 ? 8 : 16);
  return Math.floor(bits / 8);
}

// --- GF(256) 与 Reed-Solomon ---------------------------------------------------

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

/** 生成多项式（首项系数 1 省略），次数 degree。 */
export function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < result.length; j += 1) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < result.length) result[j] = result[j]! ^ result[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

export function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    divisor.forEach((coef, i) => {
      result[i] = result[i]! ^ gfMul(coef, factor);
    });
  }
  return result;
}

/** 码字多项式在 α^i 处的值（校验用：合法的 RS 码字在 i = 0..ecc-1 处都为 0）。 */
export function rsSyndrome(codewords: readonly number[], i: number): number {
  let x = 1;
  for (let k = 0; k < i; k += 1) x = gfMul(x, 0x02);
  let acc = 0;
  for (const c of codewords) acc = gfMul(acc, x) ^ c;
  return acc;
}

// --- 编码 -----------------------------------------------------------------------

/** 分块方式：块数、每块纠错码字数、短块长度（含纠错码）、短块个数（长块多 1 个数据码字）。 */
export function blockLayout(ver: number, ecc: QrEcc): { numBlocks: number; eccLen: number; shortBlockLen: number; numShortBlocks: number } {
  const numBlocks = NUM_BLOCKS[ecc][ver]!;
  const rawCodewords = Math.floor(rawDataModules(ver) / 8);
  return { numBlocks, eccLen: ECC_PER_BLOCK[ecc][ver]!, shortBlockLen: Math.floor(rawCodewords / numBlocks), numShortBlocks: numBlocks - (rawCodewords % numBlocks) };
}

/** 数据码字 → 分块、加纠错码、交织后的全部码字。 */
export function addEccAndInterleave(data: readonly number[], ver: number, ecc: QrEcc): number[] {
  const numBlocks = NUM_BLOCKS[ecc][ver]!;
  const blockEccLen = ECC_PER_BLOCK[ecc][ver]!;
  const rawCodewords = Math.floor(rawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const divisor = rsDivisor(blockEccLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i += 1) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const block = [...dat, ...rsRemainder(dat, divisor)];
    if (i < numShortBlocks) block.splice(shortBlockLen - blockEccLen, 0, -1); // 占位，交织时跳过
    blocks.push(block);
  }
  const result: number[] = [];
  for (let i = 0; i < blocks[0]!.length; i += 1) {
    for (const block of blocks) if (block[i]! >= 0) result.push(block[i]!);
  }
  return result;
}

/** 15 位格式信息（含 BCH 校验与掩码 0x5412）。 */
export function formatBits(ecc: QrEcc, mask: number): number {
  const data = (ECC_FORMAT[ecc] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18 位版本信息（版本 ≥ 7）。 */
export function versionBits(ver: number): number {
  let rem = ver;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (ver << 12) | rem;
}

export function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const numAlign = Math.floor(ver / 7) + 2;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (numAlign * 2 - 2)) * 2;
  const result = [6];
  for (let pos = ver * 4 + 17 - 7; result.length < numAlign; pos -= step) result.splice(1, 0, pos);
  return result;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

export function maskApplies(mask: number, x: number, y: number): boolean {
  return MASKS[mask]!(x, y);
}

class Grid {
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];
  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }
  fn(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark;
    this.isFunction[y]![x] = true;
  }
}

/** 定位、时序、校正、格式（占位）、版本图形。 */
function drawFunctionPatterns(g: Grid, ver: number): void {
  const size = g.size;
  for (let i = 0; i < size; i += 1) {
    g.fn(6, i, i % 2 === 0);
    g.fn(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) g.fn(x, y, dist !== 2 && dist !== 4);
      }
    }
  }
  const pos = alignmentPositions(ver);
  const n = pos.length;
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) g.fn(pos[i]! + dx, pos[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  drawFormat(g, 'L', 0); // 占位，选好掩码后重画
  if (ver >= 7) {
    const bits = versionBits(ver);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      g.fn(a, b, bit);
      g.fn(b, a, bit);
    }
  }
}

function drawFormat(g: Grid, ecc: QrEcc, mask: number): void {
  const bits = formatBits(ecc, mask);
  const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0;
  const size = g.size;
  for (let i = 0; i <= 5; i += 1) g.fn(8, i, bit(i));
  g.fn(8, 7, bit(6));
  g.fn(8, 8, bit(7));
  g.fn(7, 8, bit(8));
  for (let i = 9; i < 15; i += 1) g.fn(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i += 1) g.fn(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i += 1) g.fn(8, size - 15 + i, bit(i));
  g.fn(8, size - 8, true); // 固定的深色模块
}

/** 哪些模块属于功能图形（定位、时序、校正、格式、版本）：isFunction[y][x]。 */
export function functionModules(ver: number): boolean[][] {
  const g = new Grid(ver * 4 + 17);
  drawFunctionPatterns(g, ver);
  return g.isFunction;
}

/** 码字按之字形放进数据区（右下开始，两列一组，跳过第 6 列）。返回放置顺序，测试时可以反向读出。 */
export function dataModuleOrder(isFunction: readonly (readonly boolean[])[]): [number, number][] {
  const size = isFunction.length;
  const order: [number, number][] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y]![x]) order.push([x, y]);
      }
    }
  }
  return order;
}

function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  const at = (x: number, y: number, vertical: boolean): boolean => (vertical ? m[x]![y]! : m[y]![x]!);
  for (const vertical of [false, true]) {
    for (let y = 0; y < size; y += 1) {
      let run = 1;
      for (let x = 1; x <= size; x += 1) {
        if (x < size && at(x, y, vertical) === at(x - 1, y, vertical)) run += 1;
        else {
          if (run >= 5) score += 3 + (run - 5);
          run = 1;
        }
      }
      // 类似定位图形的 1:1:3:1:1 且一侧有 4 个浅色
      for (let x = 0; x + 11 <= size; x += 1) {
        const p = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
        const q = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
        let a = true;
        let b = true;
        for (let k = 0; k < 11; k += 1) {
          const v = at(x + k, y, vertical) ? 1 : 0;
          if (v !== p[k]) a = false;
          if (v !== q[k]) b = false;
        }
        if (a) score += 40;
        if (b) score += 40;
      }
    }
  }
  let dark = 0;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (m[y]![x]) dark += 1;
      if (x + 1 < size && y + 1 < size) {
        const c = m[y]![x];
        if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
      }
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  return score + Math.max(0, k) * 10;
}

/** 把文本（UTF-8）编码成二维码。放不下时抛错。 */
export function encodeQr(text: string, opts: { ecc?: QrEcc; minVersion?: number; mask?: number } = {}): QrCode {
  const ecc = opts.ecc ?? 'L';
  const bytes = [...Buffer.from(text, 'utf8')];
  let ver = Math.max(1, opts.minVersion ?? 1);
  while (ver <= 40 && byteCapacity(ver, ecc) < bytes.length) ver += 1;
  if (ver > 40) throw new Error(`text too long for a QR code (${bytes.length} bytes)`);
  // 比特流：模式 0100、字节数、数据、终止符、补齐
  const bits: number[] = [];
  const push = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, ver <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capacityBits = dataCodewords(ver, ecc) * 8;
  push(0, Math.min(4, capacityBits - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) push(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  const codewords = addEccAndInterleave(data, ver, ecc);

  const size = ver * 4 + 17;
  const base = new Grid(size);
  drawFunctionPatterns(base, ver);
  const order = dataModuleOrder(base.isFunction);
  order.forEach(([x, y], i) => {
    base.modules[y]![x] = i < codewords.length * 8 && ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) !== 0;
  });

  const build = (mask: number): Grid => {
    const g = new Grid(size);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        g.modules[y]![x] = base.modules[y]![x]! !== (!base.isFunction[y]![x] && maskApplies(mask, x, y));
        g.isFunction[y]![x] = base.isFunction[y]![x]!;
      }
    }
    drawFormat(g, ecc, mask);
    return g;
  };
  let best: { mask: number; grid: Grid; score: number } | undefined;
  for (let mask = 0; mask < 8; mask += 1) {
    if (opts.mask !== undefined && mask !== opts.mask) continue;
    const grid = build(mask);
    const score = penalty(grid.modules);
    if (best === undefined || score < best.score) best = { mask, grid, score };
  }
  return { version: ver, ecc, mask: best!.mask, size, modules: best!.grid.modules };
}

/**
 * 终端显示：每个字符上下两个模块（▀ ▄ █ 空格），四周留 quiet 个模块的空白。
 * 深色模块画成“暗”，所以假设终端是浅色字、深色背景：亮的部分用字符画出来。invert=true 时反过来（浅色背景的终端）。
 */
export function renderQr(qr: QrCode, opts: { quiet?: number; invert?: boolean } = {}): string[] {
  const quiet = opts.quiet ?? 2;
  const n = qr.size + quiet * 2;
  // light(x, y)：这个位置要不要画成亮的（深色背景的终端里，二维码的浅色模块画字符）
  const light = (x: number, y: number): boolean => {
    const qx = x - quiet;
    const qy = y - quiet;
    const dark = qx >= 0 && qy >= 0 && qx < qr.size && qy < qr.size && qr.modules[qy]![qx]!;
    return opts.invert === true ? dark : !dark;
  };
  const lines: string[] = [];
  for (let y = 0; y < n; y += 2) {
    let line = '';
    for (let x = 0; x < n; x += 1) {
      const top = light(x, y);
      const bottom = y + 1 < n ? light(x, y + 1) : opts.invert === true ? false : true;
      line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines;
}
