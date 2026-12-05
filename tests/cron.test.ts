import test from 'node:test';
import assert from 'node:assert/strict';
import { coalesceDue, nextRun, parseCron, validateCron } from '../src/kernel/domain/cron.ts';

function next(expression: string, after: string, expected: string, timezone = 'UTC'): void {
  const result = nextRun(expression, Date.parse(after), timezone);
  assert.equal(new Date(result).toISOString(), expected, `${expression} after ${after} (${timezone})`);
  assert.equal(result % 60_000, 0);
  assert.ok(result > Date.parse(after));
}

test('strict minute boundaries and numeric lists, ranges and steps', () => {
  next('* * * * *', '2024-01-01T00:00:00Z', '2024-01-01T00:01:00.000Z');
  next('* * * * *', '2024-01-01T00:00:59.999Z', '2024-01-01T00:01:00.000Z');
  next('1,5-10/2 2-4 * * *', '2024-01-01T02:05:00Z', '2024-01-01T02:07:00.000Z');
  next('5/20 * * * *', '2024-01-01T00:05:00Z', '2024-01-01T00:25:00.000Z');
  next('*/15 * * * *', '2024-01-01T23:59:59Z', '2024-01-02T00:00:00.000Z');
  next('0 9-17/4 * * *', '2024-01-01T13:00:00Z', '2024-01-01T17:00:00.000Z');
  next('0 9-17/4 * * *', '2024-01-01T17:00:00Z', '2024-01-02T09:00:00.000Z');
});

test('parseCron expands fields and marks wildcards', () => {
  const parsed = parseCron(' 0,30  */6 1-3 * 5-7 ');
  assert.deepEqual(parsed.minute.values, [0, 30]);
  assert.deepEqual(parsed.hour.values, [0, 6, 12, 18]);
  assert.deepEqual(parsed.day.values, [1, 2, 3]);
  assert.equal(parsed.month.values.length, 12);
  assert.equal(parsed.month.wildcard, true);
  assert.deepEqual(parsed.weekday.values, [0, 5, 6]);
  assert.equal(parsed.weekday.wildcard, false);
});

test('reject malformed syntax, bounds, zones and impossible calendar dates', () => {
  for (const expression of ['', '   ', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *',
    '* * * 13 *', '* * * * 8', '5-2 * * * *', '*/0 * * * *', '1,,2 * * * *', 'a * * * *',
    '1.5 * * * *', '-1 * * * *', '0 0 31 4 *', '0 0 30 2 *', '@daily', 'MON * * * *']) {
    assert.throws(() => validateCron(expression), /cron/i, expression);
  }
  assert.throws(() => validateCron('* * * * *', 'Not/AZone'), /timezone/);
  assert.throws(() => validateCron('* * * * *', ''), /timezone/);
  for (const value of [NaN, Infinity, '2024', 9e15] as unknown[]) {
    assert.throws(() => nextRun('* * * * *', value as number), /epoch/);
  }
});

test('month ends, annual dates and Gregorian century leap rules', () => {
  next('0 0 31 * *', '2024-04-01T00:00:00Z', '2024-05-31T00:00:00.000Z');
  next('0 0 1 1 *', '2024-01-01T00:00:00Z', '2025-01-01T00:00:00.000Z');
  next('0 0 29 2 *', '2096-02-29T00:00:00Z', '2104-02-29T00:00:00.000Z');
});

test('restricted day fields use OR; wildcard-led field uses AND; Sunday accepts 0 and 7', () => {
  next('0 0 31 2 1', '2024-02-01T00:00:00Z', '2024-02-05T00:00:00.000Z');
  for (const sunday of [0, 7]) next(`0 0 * * ${sunday}`, '2024-01-06T00:00:00Z', '2024-01-07T00:00:00.000Z');
  next('0 0 15 * 1', '2024-01-14T00:00:00Z', '2024-01-15T00:00:00.000Z');
  // 2024-01-13 is Saturday; '*/1' day field starts with '*' so it is AND, i.e. only Mondays.
  next('0 0 */1 * 1', '2024-01-13T00:00:00Z', '2024-01-15T00:00:00.000Z');
});

test('IANA offsets include fractional hours and fixed-offset zones', () => {
  next('0 9 * * *', '2024-01-01T00:00:00Z', '2024-01-01T03:15:00.000Z', 'Asia/Kathmandu');
  next('0 9 * * *', '2024-01-01T00:00:00Z', '2024-01-01T01:00:00.000Z', 'Asia/Shanghai');
  next('0 9 * * *', '2024-01-01T01:00:00Z', '2024-01-02T01:00:00.000Z', 'Asia/Shanghai');
  next('30 0 * * *', '2024-03-30T16:00:00Z', '2024-03-30T16:30:00.000Z', 'Asia/Shanghai');
});

test('America/New_York spring gap skips nonexistent minutes, autumn fold fires twice', () => {
  next('30 2 * * *', '2024-03-10T00:00:00Z', '2024-03-11T06:30:00.000Z', 'America/New_York');
  next('0 3 * * *', '2024-03-10T00:00:00Z', '2024-03-10T07:00:00.000Z', 'America/New_York');
  next('59 1 * * *', '2024-03-10T00:00:00Z', '2024-03-10T06:59:00.000Z', 'America/New_York');
  next('30 1 * * *', '2024-11-03T00:00:00Z', '2024-11-03T05:30:00.000Z', 'America/New_York');
  next('30 1 * * *', '2024-11-03T05:30:00Z', '2024-11-03T06:30:00.000Z', 'America/New_York');
  next('30 1 * * *', '2024-11-03T06:30:00Z', '2024-11-04T06:30:00.000Z', 'America/New_York');
  next('45 1 * * *', '2024-04-06T14:45:00Z', '2024-04-06T15:15:00.000Z', 'Australia/Lord_Howe');
});

test('annual searches resolve dates without scanning intervening minutes', () => {
  const proto = Intl.DateTimeFormat.prototype;
  const original = proto.formatToParts;
  let calls = 0;
  proto.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) {
    calls++;
    return original.call(this, date);
  };
  try {
    next('0 0 1 1 *', '2024-01-02T00:00:00Z', '2025-01-01T05:00:00.000Z', 'America/New_York');
    assert.ok(calls < 100, `expected date skipping, observed ${calls} Intl conversions`);
  } finally {
    proto.formatToParts = original;
  }
});

test('a skipped civil day is not scheduled', () => {
  next('0 12 30 12 *', '2011-12-29T23:00:00Z', '2012-12-29T22:00:00.000Z', 'Pacific/Apia');
});

test('coalesceDue fires once for any number of missed slots and never bursts', () => {
  const expr = '*/5 * * * *';
  const due = Date.parse('2024-01-01T00:00:00Z');
  const now = Date.parse('2024-01-01T03:17:30Z'); // ~39 slots missed
  const first = coalesceDue(expr, due, now);
  assert.equal(first.fire, true);
  assert.equal(new Date(first.nextDueMs).toISOString(), '2024-01-01T03:20:00.000Z');
  const again = coalesceDue(expr, first.nextDueMs, now);
  assert.deepEqual(again, { fire: false, nextDueMs: first.nextDueMs });
  const exact = coalesceDue(expr, due, due);
  assert.equal(exact.fire, true);
  assert.equal(new Date(exact.nextDueMs).toISOString(), '2024-01-01T00:05:00.000Z');
  assert.throws(() => coalesceDue(expr, NaN, now), /finite/);
});

test('property: nextRun is strictly increasing and every result matches the expression in UTC', () => {
  const exprs = ['*/7 3-5 * * *', '0 0 1,15 * *', '30 12 * * 1-5', '0 */2 10-20 * 0'];
  for (const expr of exprs) {
    const parsed = parseCron(expr);
    let t = Date.parse('2024-02-27T00:00:00Z');
    for (let i = 0; i < 50; i++) {
      const n = nextRun(expr, t);
      assert.ok(n > t);
      const d = new Date(n);
      assert.ok(parsed.minute.values.includes(d.getUTCMinutes()));
      assert.ok(parsed.hour.values.includes(d.getUTCHours()));
      assert.ok(parsed.month.values.includes(d.getUTCMonth() + 1));
      t = n;
    }
  }
});
