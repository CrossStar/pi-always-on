import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { BatchWriter, classifyByMounts, detectFs, migrate, openDatabase, parseMountOutput, transaction } from '../src/kernel/store/db.ts';
import { expandHome } from '../src/kernel/common/config.ts';
import { currentUser } from '../src/kernel/common/os-user.ts';
import { InstanceLock, LockHeldError } from '../src/kernel/common/lock.ts';
import { RpcPeer, RpcError, listen, connectLocal, socketAddress, MAX_SOCKET_PATH_BYTES, type Handler } from '../src/kernel/rpc/peer.ts';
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
  // 本机、记录的是本进程号但本进程并不持有（容器里 pid 1 被强杀后重启）：接管
  writeFileSync(path, JSON.stringify({ host: 'box', pid: process.pid, token: 'old', acquiredAt: '' }));
  const restarted = InstanceLock.acquire(path, { host: 'box' });
  assert.ok(restarted.held());
  // 本进程真的持有时仍然拒绝
  assert.throws(() => InstanceLock.acquire(path, { host: 'box' }), LockHeldError);
  restarted.release();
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

test('socketAddress: named pipe on Windows; short /tmp fallback for long POSIX paths', () => {
  const short = socketAddress('/srv/ao', 'hub');
  const long = socketAddress(`/var/folders/${'x'.repeat(120)}/T/ao`, 'hub');
  if (process.platform === 'win32') {
    assert.match(short, /^\\\\\.\\pipe\\pi-ao-[0-9a-f]{12}-hub$/);
    return;
  }
  assert.equal(short, '/srv/ao/hub.sock');
  assert.match(long, /^\/tmp\/pi-ao-\d+-[0-9a-f]{12}-hub\.sock$/);
  assert.ok(Buffer.byteLength(long) <= MAX_SOCKET_PATH_BYTES);
  assert.notEqual(long, socketAddress(`/var/folders/${'y'.repeat(120)}/T/ao`, 'hub'), 'different roots get different sockets');
});

test('listen/connectLocal work through the short-path fallback', { skip: process.platform === 'win32' && 'named pipes have no length limit' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), `ao-long-${'d'.repeat(110)}-`));
  const address = socketAddress(dir, 'exec');
  assert.ok(address.startsWith('/tmp/pi-ao-'));
  const srv = await listen(address, new Map<string, Handler>([['echo', (p) => p]]));
  const peer = await connectLocal(address);
  assert.deepEqual(await peer.call('echo', 7), 7);
  peer.close();
  await srv.close();
});

test('macOS mount parsing: longest mount point wins; network types by name', () => {
  const mounts = parseMountOutput(
    [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)',
      '//user@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by user)',
      'nas:/export on /Volumes/nfs dir (nfs, nodev)',
    ].join('\n'),
  );
  assert.equal(mounts.length, 4);
  assert.deepEqual(classifyByMounts('/System/Volumes/Data/Users/me', mounts), { kind: 'local', name: 'apfs' });
  assert.deepEqual(classifyByMounts('/Volumes/share/proj', mounts), { kind: 'network', name: 'smbfs' });
  assert.deepEqual(classifyByMounts('/Volumes/nfs dir/x', mounts), { kind: 'network', name: 'nfs' });
  assert.deepEqual(classifyByMounts('/Volumes/sharex', mounts), { kind: 'local', name: 'apfs' });
});

test('expandHome and currentUser', () => {
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('~/a'), join(homedir(), 'a'));
  assert.equal(expandHome('~x/a'), '~x/a');
  assert.equal(expandHome('/abs'), '/abs');
  assert.equal(currentUser({ USERNAME: 'win' }), 'win');
  assert.equal(currentUser({ USER: 'posix', USERNAME: 'win' }), 'posix');
  assert.ok(currentUser({}).length > 0);
});
