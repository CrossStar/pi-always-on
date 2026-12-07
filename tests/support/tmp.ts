// 测试的临时目录卫生：每个测试进程把 TMPDIR 指向一个专属目录，进程结束时整个删掉。
// 测试里大量 mkdtemp(os.tmpdir()) 不逐一清理；/tmp 是内存盘时，累积几千次运行会把它写满（ENOSPC）。
// 用法：tsx --test --import ./tests/support/tmp.ts 'tests/**/*.test.ts'（npm test 已带上）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const base = process.env['AO_TEST_TMP_BASE'] ?? tmpdir();
const dir = mkdtempSync(join(base, 'ao-test-run-'));
process.env['AO_TEST_TMP_BASE'] = base;
process.env['TMPDIR'] = dir;
process.env['TMP'] = dir;
process.env['TEMP'] = dir;

process.on('exit', () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 尽力而为
  }
});
