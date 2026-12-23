import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubStore } from '../src/kernel/hub/store.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import type { Card, Channel } from '../src/kernel/hub/interfaces.ts';

const big = 'A'.repeat(200_000);

test('outbox: a sent row keeps only the attachment name; pruning strips old rows\' attachments and deletes sent rows past the keep window; pending rows are untouched', () => {
  const store = new HubStore(join(mkdtempSync(join(tmpdir(), 'ao-ob-')), 'hub.db'));
  try {
    const mk = (key: string, extra: Record<string, unknown>) => store.enqueueOutgoing({ channel: 'feishu', severity: 'info', title: key, body: '', dedupeKey: key, owner: 'system', extra: extra as never })!;
    const a = mk('a', { attachment: { name: 'v.mp4', text: '', data: big }, fields: [{ label: 'x', value: '1' }] });
    const pend = mk('p', { attachment: { name: 'p.mp4', text: '', data: big } });
    store.markOutgoing(a.id, 'sent', 'om_1');
    const sent = store.outbox('sent')[0]!;
    assert.deepEqual(sent.extra?.attachment, { name: 'v.mp4', text: '' });
    assert.deepEqual(sent.extra?.fields, [{ label: 'x', value: '1' }], 'other fields kept');
    assert.equal(sent.ref, 'om_1');
    // 旧版本留下的：已发出但附件还在（直接写库模拟）
    const old = mk('old', { attachment: { name: 'r.md', text: big } });
    store.db.prepare("UPDATE outbox SET status = 'sent' WHERE id = ?").run(old.id);
    const r = store.pruneOutbox(Date.now(), 30 * 86_400_000);
    assert.deepEqual(r, { stripped: 1, deleted: 0 });
    assert.equal(store.outbox('sent').find((m) => m.id === old.id)!.extra?.attachment?.text, '');
    assert.equal(store.outbox('pending')[0]!.extra?.attachment?.data, big, 'pending keeps its attachment');
    // 超过保留期的已发出行删除，待发的不删
    const r2 = store.pruneOutbox(Date.now() + 31 * 86_400_000, 30 * 86_400_000);
    assert.equal(r2.deleted, 2);
    assert.equal(store.outbox('sent').length, 0);
    assert.equal(store.outbox('pending')[0]!.id, pend.id);
  } finally {
    store.close();
  }
});

test('hub: the attachment is sent once; a later card update (approval refresh) does not carry it again', async () => {
  const sent: Card[] = [];
  const updated: Card[] = [];
  const ch: Channel = { name: 'fake', remote: true, send: async (c) => (sent.push(c), `ref${sent.length}`), update: async (_r, c) => (updated.push(c), undefined) } as Channel;
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-obh-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  try {
    await hub.start();
    hub.notify({ severity: 'info', title: '分享', body: '', dedupeKey: 'share:1', owner: 'system', attachment: { name: 'v.mp4', text: '', data: big } });
    await hub.tick(Date.now());
    assert.equal(sent.at(-1)!.attachment?.data, big);
    await hub.refreshCards('share:1');
    assert.equal(updated.length, 1);
    assert.equal(updated[0]!.attachment, undefined);
  } finally {
    await hub.close();
  }
});
