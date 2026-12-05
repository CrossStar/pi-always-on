// 五字段 cron（分 时 日 月 周），按 IANA 时区求下一次触发时间。
// 移植自 pi-background-tasks/src/persistent/cron.mjs，语义保持不变：
// - 只支持数字、`*`、列表、区间与步长；周日可写 0 或 7。
// - 日与周都受限时取并集（OR）；任一为 `*` 开头时取交集（AND）。
// - 春季跳过的不存在分钟不触发；秋季重复的分钟触发两次。
// - 错过的多次触发合并为一次（coalesceDue）。
// 纯函数：除 Intl 外没有外部状态；解析结果按（表达式, 时区）缓存。

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
/** 一个完整的公历周期（400 年）的天数。 */
const GREGORIAN_CYCLE_DAYS = 146_097;

interface CronField {
  readonly values: readonly number[];
  readonly wildcard: boolean;
}

export interface ParsedCron {
  readonly minute: CronField;
  readonly hour: CronField;
  readonly day: CronField;
  readonly month: CronField;
  readonly weekday: CronField;
}

interface CompiledCron {
  readonly fields: ParsedCron;
  readonly formatter: Intl.DateTimeFormat;
  readonly matchesDay: (date: Date) => boolean;
}

type FieldName = 'minute' | 'hour' | 'day' | 'month' | 'weekday';

const FIELD_SPECS: ReadonlyArray<readonly [number, number, FieldName]> = [
  [0, 59, 'minute'],
  [0, 23, 'hour'],
  [1, 31, 'day'],
  [1, 12, 'month'],
  [0, 7, 'weekday'],
];

function parseField(text: string, min: number, max: number, name: FieldName): CronField {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    const base = match?.[1];
    if (match === null || base === undefined) throw new Error(`Invalid cron ${name}: ${text}`);
    const stepText = match[2];
    const step = stepText === undefined ? 1 : Number(stepText);
    const range = base.split('-').map(Number);
    const first = range[0] ?? NaN;
    const start = base === '*' ? min : first;
    const end = base === '*' ? max : (range[1] ?? (stepText !== undefined ? max : start));
    if (!Number.isSafeInteger(step) || step < 1 || start < min || end > max || start > end) {
      throw new Error(`Invalid cron ${name}: ${text}`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(name === 'weekday' && value === 7 ? 0 : value);
    }
  }
  return { values: [...values].sort((a, b) => a - b), wildcard: text.startsWith('*') };
}

/** 只解析语法（不检查时区与日历可行性）。 */
export function parseCron(expression: string): ParsedCron {
  if (typeof expression !== 'string') throw new Error('Cron expression must contain exactly five fields');
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === '') throw new Error('Cron expression must contain exactly five fields');
  const parsed = FIELD_SPECS.map(([min, max, name], index) => parseField(parts[index] ?? '', min, max, name));
  const [minute, hour, day, month, weekday] = parsed;
  if (!minute || !hour || !day || !month || !weekday) throw new Error('Cron expression must contain exactly five fields');
  return { minute, hour, day, month, weekday };
}

function makeFormatter(timezone: string): Intl.DateTimeFormat {
  if (typeof timezone !== 'string' || timezone.length === 0) throw new Error('Invalid cron timezone');
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    });
  } catch {
    throw new Error(`Invalid cron timezone: ${timezone}`);
  }
}

const cache = new Map<string, CompiledCron>();
const CACHE_LIMIT = 256;

function compile(expression: string, timezone: string): CompiledCron {
  const key = `${timezone}\u0000${expression}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const fields = parseCron(expression);
  const formatter = makeFormatter(timezone);
  const months = new Set(fields.month.values);
  const days = new Set(fields.day.values);
  const weekdays = new Set(fields.weekday.values);
  const intersect = fields.day.wildcard || fields.weekday.wildcard;
  const matchesDay = (date: Date): boolean => {
    if (!months.has(date.getUTCMonth() + 1)) return false;
    const dom = days.has(date.getUTCDate());
    const dow = weekdays.has(date.getUTCDay());
    return intersect ? dom && dow : dom || dow;
  };
  // 公历的星期与闰日每 400 年循环一次；此检查不调用 Intl。
  let possible = false;
  for (let day = Date.UTC(2000, 0, 1); day < Date.UTC(2400, 0, 1); day += DAY) {
    if (matchesDay(new Date(day))) {
      possible = true;
      break;
    }
  }
  if (!possible) throw new Error(`Impossible cron expression (no matching calendar date): ${expression}`);
  const compiled: CompiledCron = { fields, formatter, matchesDay };
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, compiled);
  return compiled;
}

/** 校验语法、日历可行性与 IANA 时区；不合法时抛错。 */
export function validateCron(expression: string, timezone = 'UTC'): void {
  compile(expression, timezone);
}

/** 把一个瞬间换算成该时区的“墙上时间”，以 UTC 毫秒数表示。 */
function wallTime(formatter: Intl.DateTimeFormat, epoch: number): number {
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(epoch)) parts[part.type] = part.value;
  const date = new Date(0);
  date.setUTCFullYear(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']));
  date.setUTCHours(Number(parts['hour']), Number(parts['minute']), Number(parts['second']), 0);
  return date.getTime();
}

/**
 * 返回严格晚于 afterMs 的下一个匹配分钟边界（UTC 毫秒）。
 * 先按本地日期跳过不匹配的日子，再用附近的时区偏移解析墙上时间；
 * 搜索上限为一个完整公历周期，不逐分钟调用 Intl。
 */
export function nextRun(expression: string, afterMs: number, timezone = 'UTC'): number {
  const { fields, formatter, matchesDay } = compile(expression, timezone);
  if (typeof afterMs !== 'number' || !Number.isFinite(afterMs) || !Number.isFinite(new Date(afterMs).getTime())) {
    throw new Error('afterEpochMs must be a finite valid epoch timestamp');
  }
  const local = wallTime(formatter, afterMs);
  const start = Math.floor(local / DAY) * DAY;
  for (let index = 0; index <= GREGORIAN_CYCLE_DAYS; index++) {
    const day = start + index * DAY;
    if (!Number.isFinite(new Date(day + 2 * DAY).getTime())) break;
    if (!matchesDay(new Date(day))) continue;
    const offsets = new Set<number>();
    // 覆盖时区切换两侧，包括半小时夏令时与被跳过的整天。
    for (let delta = -36; delta <= 36; delta += 6) {
      const sample = day + delta * HOUR;
      offsets.add(wallTime(formatter, sample) - sample);
    }
    let best = Infinity;
    for (const hour of fields.hour.values) {
      for (const minute of fields.minute.values) {
        const wall = day + hour * HOUR + minute * MINUTE;
        for (const offset of offsets) {
          const candidate = wall - offset;
          if (
            candidate > afterMs &&
            candidate < best &&
            candidate % MINUTE === 0 &&
            wallTime(formatter, candidate) === wall
          ) {
            best = candidate;
          }
        }
      }
    }
    if (best !== Infinity) return best;
  }
  throw new Error(
    `No matching cron instant within 400 years or supported Date range: ${expression} (${timezone})`,
  );
}

/** 与旧实现同名的别名。 */
export const nextCronTime = nextRun;

export interface CronAdvance {
  /** 现在是否应触发（且只触发一次）。 */
  readonly fire: boolean;
  /** 推进后的下一次到期时间；fire 为 false 时等于原 dueMs。 */
  readonly nextDueMs: number;
}

/**
 * 错过触发的合并：dueMs 已到（<= nowMs）时只触发一次，并把下一次到期推进到 now 之后的首个匹配点，
 * 中间错过的所有时刻都被丢弃，绝不连发。dueMs 未到时不触发、保持不变。
 */
export function coalesceDue(expression: string, dueMs: number, nowMs: number, timezone = 'UTC'): CronAdvance {
  if (!Number.isFinite(dueMs) || !Number.isFinite(nowMs)) {
    throw new Error('dueMs and nowMs must be finite epoch timestamps');
  }
  if (dueMs > nowMs) return { fire: false, nextDueMs: dueMs };
  return { fire: true, nextDueMs: nextRun(expression, nowMs, timezone) };
}
