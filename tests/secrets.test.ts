import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSecrets } from '../src/runtime/secrets.ts';

test('secrets.env: parses, keeps existing env, refuses open permissions', { skip: process.platform === 'win32' && 'POSIX permissions' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'ao-secrets-'));
  const file = join(home, 'secrets.env');
  writeFileSync(file, '# feishu\nFEISHU_APP_ID=cli_x\nexport FEISHU_APP_SECRET="s3cret"\nKEEP=file\n', { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { KEEP: 'env' };
  const r = loadSecrets(home, env);
  assert.deepEqual(r.loaded.sort(), ['FEISHU_APP_ID', 'FEISHU_APP_SECRET']);
  assert.equal(env['FEISHU_APP_SECRET'], 's3cret');
  assert.equal(env['KEEP'], 'env');
  chmodSync(file, 0o644);
  const r2 = loadSecrets(home, {});
  assert.match(r2.skipped ?? '', /too open/);
});
