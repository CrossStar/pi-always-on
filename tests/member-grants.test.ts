import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkDataPath, MemberGrants, parseDuration, parseHosts } from '../src/kernel/hub/member-grants.ts';
import { hostAllowed } from '../src/kernel/exec/egress-proxy.ts';

test('member grants: durations, hosts (with subdomains, all), data paths (no home, system or secret dirs), expiry', () => {
  assert.deepEqual(parseDuration('github.com 3d'), { ms: 3 * 86_400_000, rest: 'github.com' });
  assert.deepEqual(parseDuration('github.com 12h'), { ms: 12 * 3_600_000, rest: 'github.com' });
  assert.deepEqual(parseDuration('github.com 30m'), { ms: 30 * 60_000, rest: 'github.com' });
  assert.deepEqual(parseDuration('github.com 3天'), { ms: undefined, rest: 'github.com 3天' });
  assert.deepEqual(parseDuration('github.com'), { ms: undefined, rest: 'github.com' });
  assert.deepEqual(parseHosts(['https://github.com/foo', 'huggingface.co:443', '???']), { hosts: ['github.com', '*.github.com', 'huggingface.co', '*.huggingface.co'], all: false, bad: ['???'] });
  assert.equal(parseHosts(['all']).all, true);
  assert.equal(parseHosts(['全部']).all, false);
  assert.equal(hostAllowed('api.github.com', ['github.com', '*.github.com']), true);
  assert.equal(hostAllowed('example.org', ['github.com', '*.github.com']), false);
  assert.equal(hostAllowed('example.org', ['*']), true, '全部');

  const home = mkdtempSync(join(tmpdir(), 'ao-home-'));
  mkdirSync(join(home, '.ssh'));
  mkdirSync(join(home, 'data', 'sets'), { recursive: true });
  symlinkSync(join(home, '.ssh'), join(home, 'data', 'sneaky'));
  assert.deepEqual(checkDataPath(join(home, 'data', 'sets'), home), { ok: true, path: join(home, 'data', 'sets') });
  assert.match((checkDataPath(home, home) as { reason: string }).reason, /范围太大/);
  assert.match((checkDataPath('/', home) as { reason: string }).reason, /范围太大/);
  assert.match((checkDataPath('/etc', home) as { reason: string }).reason, /系统目录/);
  assert.match((checkDataPath(join(home, '.ssh'), home) as { reason: string }).reason, /密钥/);
  assert.match((checkDataPath(join(home, 'data', 'sneaky'), home) as { reason: string }).reason, /密钥/, 'a link into .ssh is resolved first');
  assert.match((checkDataPath('relative/x', home) as { reason: string }).reason, /不是绝对路径/);

  let now = 1_000_000;
  const g = new MemberGrants(new DatabaseSync(':memory:'), () => now);
  g.set('t', 'ou_a', 'net', ['github.com', '*.github.com'], now + 1_000);
  assert.deepEqual(g.get('t', 'ou_a', 'net')?.values, ['github.com', '*.github.com']);
  now += 2_000;
  assert.equal(g.get('t', 'ou_a', 'net'), undefined, 'expired');
  assert.equal(g.list('t').length, 0);
});

test('config forward-compat: clients read only the client section; unknown hub values (from a newer version) are dropped with a warning instead of failing', async () => {
  const { loadClientConfig, loadConfig, configWarnings } = await import('../src/kernel/common/config.ts');
  const { writeFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'ao-cfg-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ hub: { autoApprove: ['stop.own', 'submit.future-thing'], members: { autoMerge: 'someday' }, somethingNew: { x: 1 } }, client: { hub: { ssh: 'myhub' } } }));
  assert.deepEqual(loadClientConfig(home), { hub: { ssh: 'myhub' } });
  configWarnings.length = 0;
  const cfg = loadConfig(home);
  assert.deepEqual(cfg.hub.autoApprove, ['stop.own']);
  assert.equal(cfg.hub.members?.autoMerge, undefined);
  assert.equal(configWarnings.length, 2);
  // 完全坏掉的 JSON：客户端当作本机 hub，照样能连
  writeFileSync(join(home, 'config.json'), '{ not json');
  assert.deepEqual(loadClientConfig(home), {});
});
