import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubStore } from '../src/kernel/hub/store.ts';
import { Timers, buildReport, parseDelay } from '../src/kernel/hub/timers.ts';
import type { AoEvent } from '../src/kernel/domain/event.ts';

const store = (): HubStore => new HubStore(join(mkdtempSync(join(tmpdir(), 'ao-timers-')), 'hub.db'));

test('parseDelay', () => {
  assert.equal(parseDelay('30m'), 1_800_000);
  assert.equal(parseDelay('2h'), 7_200_000);
  assert.equal(parseDelay('1.5d'), 129_600_000);
  assert.throws(() => parseDelay('soon'));
});

test('follow-up fires once; schedule coalesces missed runs into one', () => {
  const s = store();
  const t = new Timers(s, 'UTC');
  const now = Date.UTC(2026, 11, 6, 0, 0, 0);
  const f = t.create({ owner: 't_x', user: 'me', kind: 'followup', in: '10m', text: 'check eval' }, now);
  const c = t.create({ owner: 't_x', user: 'me', kind: 'schedule', cron: '0 * * * *', text: 'hourly' }, now);
  assert.equal(t.takeDue(now + 5 * 60_000).length, 0);
  const due = t.takeDue(now + 5 * 3_600_000 + 1);
  assert.deepEqual(due.map((x) => x.id).sort(), [f.id, c.id].sort());
  assert.equal(t.get(f.id)?.status, 'done');
  const next = t.get(c.id)!;
  assert.ok(next.dueAt > now + 5 * 3_600_000, 'schedule advanced past now (missed runs coalesced)');
  assert.equal(t.takeDue(now + 5 * 3_600_000 + 2).length, 0);
  s.close();
});

test('ensureReport is idempotent and can be disabled', () => {
  const s = store();
  const t = new Timers(s, 'UTC');
  t.ensureReport('daily', '30 8 * * *', 'system', 'system');
  t.ensureReport('daily', '30 8 * * *', 'system', 'system');
  assert.equal(t.list().filter((x) => x.kind === 'report').length, 1);
  t.ensureReport('daily', undefined, 'system', 'system');
  assert.equal(t.list().find((x) => x.kind === 'report')?.status, 'paused');
  s.close();
});

test('buildReport summarises failures, matrices and approvals', () => {
  const ev = (type: string, payload: Record<string, unknown>): AoEvent => ({ seq: 1, id: 'e', origin: 'moon', dedupeKey: 'k', type, severity: 'info', subject: {}, payload, owner: 't_a', user: 'me', createdAt: 0 });
  const r = buildReport(
    [
      ev('research.job.terminal', { name: 'a', state: 'completed' }),
      ev('research.job.terminal', { name: 'b', state: 'failed', failure: 'infra', evidence: 'sacct State=NODE_FAIL' }),
      ev('research.matrix.done', { name: 'sweep', completed: 5, total: 6 }),
    ],
    2,
    () => '复现 GRPO',
    '早报',
  );
  assert.equal(r.title, '早报');
  assert.match(r.body, /2 项待审批/);
  assert.match(r.body, /\[复现 GRPO\] b（infra）/);
  assert.match(r.body, /矩阵 sweep：完成 5\/6/);
});
