import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { BatchWriter, detectFs, migrate, openDatabase, transaction } from '../src/kernel/store/db.ts';
import { InstanceLock, LockHeldError } from '../src/kernel/common/lock.ts';
import { RpcPeer, RpcError, listen, connectLocal, socketAddress, type Handler } from '../src/kernel/rpc/peer.ts';
import { newId, resolveId, shortId } from '../src/kernel/common/ids.ts';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'ao-core-'));

test('ids are sortable and resolvable by short form', () => {
  const a = newId('j', 1_000);
  const b = newId('j', 2_000);
  assert.ok(a < b);
  assert.match(a, /^j_[0-9a-z]{20}$/);
  assert.equal(resolveId(shortId(a), [a, b]), a);
  assert.equal(resolveId('j_', [a, b]), undefined);
});

test('detectFs reports local for tmp', () => {
  assert.equal(detectFs(tmpdir()).kind, 'local');
});

test('openDatabase picks journal mode by filesystem kind', () => {
  const dir = tmp();
  const local = openDatabase(join(dir, 'a.db'));
  assert.equal(local.journalMode, 'wal');
  local.db.close();
  const net = openDatabase(join(dir, 'b.db'), { forceFs: 'network' });
  assert.equal(net.journalMode, 'delete');
  net.db.close();
});

test('migrate is idempotent and versioned', () => {
  const { db } = openDatabase(join(tmp(), 'm.db'));
  const migrations = ['CREATE TABLE t(x INTEGER)', 'ALTER TABLE t ADD COLUMN y TEXT'];
  assert.equal(migrate(db, migrations), 2);
  assert.equal(migrate(db, migrations), 2);
  db.prepare('INSERT INTO t(x, y) VALUES (1, ?)').run('a');
  db.close();
});

test('BatchWriter commits a batch in one transaction and isolates failures', async () => {
  const { db } = openDatabase(join(tmp(), 'w.db'));
  db.exec('CREATE TABLE t(x INTEGER UNIQUE)');
  const writer = new BatchWriter(db, 20);
  const ok1 = writer.enqueue(() => db.prepare('INSERT INTO t VALUES (1)').run());
  const bad = writer.enqueue(() => db.prepare('INSERT INTO t VALUES (1)').run());
  const ok2 = writer.enqueue(() => db.prepare('INSERT INTO t VALUES (2)').run().changes);
  await ok1;
  await assert.rejects(bad);
  assert.equal(await ok2, 1);
  const count = db.prepare('SELECT count(*) AS c FROM t').get() as { c: number };
  assert.equal(count.c, 2);
  writer.close();
  db.close();
});

test('transaction rolls back on error', () => {
  const { db } = openDatabase(join(tmp(), 'r.db'));
  db.exec('CREATE TABLE t(x INTEGER)');
  assert.throws(() =>
    transaction(db, () => {
      db.prepare('INSERT INTO t VALUES (1)').run();
      throw new Error('boom');
    }),
  );
  assert.equal((db.prepare('SELECT count(*) AS c FROM t').get() as { c: number }).c, 0);
  db.close();
});

test('InstanceLock excludes live owners and takes over stale ones', () => {
  const dir = tmp();
  const path = join(dir, 'exec.lock');
  const lock = InstanceLock.acquire(path);
  assert.ok(lock.held());
  assert.throws(() => InstanceLock.acquire(path), LockHeldError);
  lock.release();
  // 本机但进程已死：可接管
  writeFileSync(path, JSON.stringify({ host: 'thishost', pid: 999_999_999, token: 'x', acquiredAt: '' }));
  const again = InstanceLock.acquire(path, { host: 'thishost' });
  assert.ok(again.held());
  again.release();
  // 异机且心跳新鲜：拒绝；心跳过期：接管
  writeFileSync(path, JSON.stringify({ host: 'other', pid: 1, token: 'y', acquiredAt: '' }));
  assert.throws(() => InstanceLock.acquire(path, { host: 'me' }), LockHeldError);
  const old = new Date(Date.now() - 120_000);
  utimesSync(path, old, old);
  const taken = InstanceLock.acquire(path, { host: 'me' });
  assert.ok(taken.held());
  taken.release();
});

test('RpcPeer supports calls, errors and notifications in both directions', async () => {
  const a = new PassThrough();
  const b = new PassThrough();
  const duplexA = Object.assign(new PassThrough(), {});
  void duplexA;
  // 交叉连接两个 PassThrough 组成一对 Duplex
  const left = makeDuplex(a, b);
  const right = makeDuplex(b, a);
  const handlers = new Map<string, Handler>([
    ['add', (p) => (p as { x: number; y: number }).x + (p as { x: number; y: number }).y],
    ['fail', () => {
      throw new RpcError(-32003, 'nope');
    }],
  ]);
  const server = new RpcPeer(right, handlers, 'server');
  const client = new RpcPeer(left, new Map(), 'client');
  assert.equal(await client.call('add', { x: 2, y: 3 }), 5);
  await assert.rejects(client.call('fail'), (e: unknown) => e instanceof RpcError && e.code === -32003);
  await assert.rejects(client.call('missing'), (e: unknown) => e instanceof RpcError && e.code === -32601);
  const got = new Promise((resolve) => client.onNotification('ping', resolve));
  server.notify('ping', { n: 1 });
  assert.deepEqual(await got, { n: 1 });
  client.close();
});

test('listen/connectLocal over a unix socket', async () => {
  const dir = tmp();
  const address = socketAddress(dir, 'hub');
  const srv = await listen(address, new Map<string, Handler>([['echo', (p) => p]]));
  const peer = await connectLocal(address);
  assert.deepEqual(await peer.call('echo', { a: 1 }), { a: 1 });
  peer.close();
  await srv.close();
});

import { Duplex } from 'node:stream';
function makeDuplex(readFrom: PassThrough, writeTo: PassThrough): Duplex {
  const d = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      writeTo.write(chunk);
      cb();
    },
  });
  readFrom.on('data', (chunk) => d.push(chunk));
  return d;
}
