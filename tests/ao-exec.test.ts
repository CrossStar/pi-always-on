import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunExitFile, RunStartFile } from '../src/packs/research/run-contract.ts';
import { parseArgs } from '../src/runtime/ao-exec.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AO_EXEC = path.join(ROOT, 'src', 'runtime', 'ao-exec.ts');
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX only' : false } as const;

interface Run {
  pid: number;
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>;
}

function startAoExec(args: string[], env: NodeJS.ProcessEnv = {}): Run {
  const proc = spawn(process.execPath, ['--import', 'tsx', AO_EXEC, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  proc.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve) => proc.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })),
  );
  assert.ok(proc.pid !== undefined);
  return { pid: proc.pid, done };
}

function tmpRun(name = 'run-1'): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ao-exec-')), name);
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

async function waitFor(predicate: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('parseArgs validates arguments', () => {
  assert.deepEqual(parseArgs(['--run', '/tmp/x/r9', '--', 'echo', 'a']), {
    runDir: path.resolve('/tmp/x/r9'), // Windows 上解析为当前盘符下的绝对路径
    runId: 'r9',
    shell: false,
    command: ['echo', 'a'],
  });
  assert.equal(parseArgs(['--run=/tmp/r', '--run-id', 'id7', '--', 'true']).runId, 'id7');
  assert.throws(() => parseArgs(['--', 'true']), /--run/);
  assert.throws(() => parseArgs(['--run', '/tmp/r', 'true']), /unknown argument/);
  assert.throws(() => parseArgs(['--run', '/tmp/r']), /missing --/);
  assert.throws(() => parseArgs(['--run', '/tmp/r', '--']), /command/);
  assert.throws(() => parseArgs(['--run', '/tmp/r', '--shell', '--', 'a', 'b']), /exactly one/);
  assert.throws(() => parseArgs(['--bogus', '--run', '/tmp/r', '--', 'x']), /unknown/);
});

test('usage error exits 2 without touching run dir', async () => {
  const res = await startAoExec(['--run', tmpRun()]).done;
  assert.equal(res.code, 2);
  assert.match(res.stderr, /usage: ao-exec/);
});

test('exit 0 propagates; exit.json, start.json, tee and run dir mode', posixOnly, async () => {
  const runDir = tmpRun('abc');
  const res = await startAoExec(['--run', runDir, '--', 'sh', '-c', 'echo out1; echo err1 >&2; echo out2'], {
    SLURM_JOB_ID: '4242',
    SLURM_STEP_ID: '0',
    SLURM_NODELIST: 'node[01-02]',
    SLURM_ARRAY_TASK_ID: '',
    SLURMD_NODENAME: 'node01',
  }).done;
  assert.equal(res.code, 0);
  assert.equal(res.stdout, 'out1\nout2\n');
  assert.match(res.stderr, /err1/);
  assert.equal(fs.statSync(runDir).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), 'out1\nout2\n');
  assert.equal(fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'), 'err1\n');
  const start = readJson<RunStartFile>(path.join(runDir, 'start.json'));
  assert.equal(start.contract, 'ao.run.v1');
  assert.equal(start.runId, 'abc');
  assert.equal(start.host, os.hostname());
  assert.equal(start.platform, process.platform);
  assert.ok(start.pid > 0 && start.childPid > 0 && start.pid !== start.childPid);
  assert.ok(!Number.isNaN(Date.parse(start.startedAt)));
  assert.deepEqual(start.slurm, {
    SLURM_JOB_ID: '4242',
    SLURM_STEP_ID: '0',
    SLURM_NODELIST: 'node[01-02]',
    SLURMD_NODENAME: 'node01',
  });
  const exit = readJson<RunExitFile>(path.join(runDir, 'exit.json'));
  assert.deepEqual(
    { ...exit, endedAt: 'x', durationMs: 0 },
    {
      contract: 'ao.run.v1',
      runId: 'abc',
      exitCode: 0,
      signal: null,
      termination: null,
      childAlive: false,
      endedAt: 'x',
      durationMs: 0,
    },
  );
  assert.ok(exit.durationMs >= 0);
  assert.ok(fs.existsSync(path.join(runDir, 'alive')));
  assert.deepEqual(fs.readdirSync(runDir).filter((n) => n.endsWith('.tmp')), []);
});

test('exit 3 propagates and logs append across runs', posixOnly, async () => {
  const runDir = tmpRun();
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'stdout.log'), 'previous\n');
  const res = await startAoExec(['--run', runDir, '--run-id', 'custom', '--', 'sh', '-c', 'echo again; exit 3']).done;
  assert.equal(res.code, 3);
  const exit = readJson<RunExitFile>(path.join(runDir, 'exit.json'));
  assert.equal(exit.exitCode, 3);
  assert.equal(exit.runId, 'custom');
  assert.equal(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), 'previous\nagain\n');
  assert.equal(readJson<RunStartFile>(path.join(runDir, 'start.json')).slurm, undefined);
});

test('--shell runs a single string through /bin/sh and env vars reach the child', posixOnly, async () => {
  const runDir = tmpRun('envrun');
  const res = await startAoExec(
    ['--run', runDir, '--shell', '--', 'echo "$PI_AO_RUN_DIR|$PI_AO_RUN_ID|$KEEP_ME" | tr a-z A-Z; exit 5'],
    { KEEP_ME: 'inherited' },
  ).done;
  assert.equal(res.code, 5);
  assert.equal(res.stdout, `${runDir.toUpperCase()}|ENVRUN|INHERITED\n`);
  assert.equal(readJson<RunExitFile>(path.join(runDir, 'exit.json')).exitCode, 5);
});

test('stdout.log is written as data arrives', posixOnly, async () => {
  const runDir = tmpRun();
  const run = startAoExec(['--run', runDir, '--shell', '--', 'echo early; sleep 1; echo late']);
  const log = path.join(runDir, 'stdout.log');
  await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8') === 'early\n', 5_000);
  assert.ok(!fs.existsSync(path.join(runDir, 'exit.json')));
  assert.equal((await run.done).code, 0);
  assert.equal(fs.readFileSync(log, 'utf8'), 'early\nlate\n');
});

test('alive is touched periodically (PI_AO_ALIVE_INTERVAL_MS)', posixOnly, async () => {
  const runDir = tmpRun();
  const run = startAoExec(['--run', runDir, '--', 'sleep', '1.2'], { PI_AO_ALIVE_INTERVAL_MS: '100' });
  const aliveFile = path.join(runDir, 'alive');
  await waitFor(() => fs.existsSync(aliveFile));
  const first = fs.statSync(aliveFile).mtimeMs;
  await waitFor(() => fs.statSync(aliveFile).mtimeMs > first + 150, 5_000);
  assert.equal((await run.done).code, 0);
});

test('failure to start the command exits 127 with exit.json', posixOnly, async () => {
  const runDir = tmpRun();
  const res = await startAoExec(['--run', runDir, '--', '/nonexistent/definitely-not-here']).done;
  assert.equal(res.code, 127);
  assert.match(fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'), /failed to start/);
  assert.equal(readJson<RunExitFile>(path.join(runDir, 'exit.json')).exitCode, 127);
});

test('PI_AO_EXEC_ECHO=0 disables echo but keeps logs; variable is not passed to the child', posixOnly, async () => {
  const runDir = tmpRun();
  const res = await startAoExec(
    ['--run', runDir, '--shell', '--', 'echo "out:${PI_AO_EXEC_ECHO-unset}"; echo err1 >&2'],
    { PI_AO_EXEC_ECHO: '0' },
  ).done;
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '');
  assert.doesNotMatch(res.stderr, /err1/);
  assert.equal(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), 'out:unset\n');
  assert.equal(fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'), 'err1\n');
});

test('PI_AO_EXEC_ECHO other values keep echo and are not passed to the child', posixOnly, async () => {
  const runDir = tmpRun();
  const res = await startAoExec(['--run', runDir, '--shell', '--', 'echo "out:${PI_AO_EXEC_ECHO-unset}"'], {
    PI_AO_EXEC_ECHO: '1',
  }).done;
  assert.equal(res.stdout, 'out:unset\n');
  assert.equal(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), 'out:unset\n');
});

function runWithOwnOutputInLogs(echo: string | undefined): Promise<number | null> {
  // 模拟 sbatch --output=<runDir>/stdout.log --error=<runDir>/stderr.log。
  const runDir = tmpRun();
  fs.mkdirSync(runDir, { recursive: true });
  const out = fs.openSync(path.join(runDir, 'stdout.log'), 'a');
  const err = fs.openSync(path.join(runDir, 'stderr.log'), 'a');
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['PI_AO_EXEC_ECHO'];
  if (echo !== undefined) env['PI_AO_EXEC_ECHO'] = echo;
  const proc = spawn(process.execPath, ['--import', 'tsx', AO_EXEC, '--run', runDir, '--shell', '--', 'echo once; echo e1 >&2'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', out, err],
  });
  fs.closeSync(out);
  fs.closeSync(err);
  return new Promise((resolve) =>
    proc.on('close', (code) => {
      assert.equal(fs.readFileSync(path.join(runDir, 'stdout.log'), 'utf8'), 'once\n');
      assert.equal(fs.readFileSync(path.join(runDir, 'stderr.log'), 'utf8'), 'e1\n');
      resolve(code);
    }),
  );
}

test('own output already pointing at the logs is written exactly once (echo on and off)', posixOnly, async () => {
  assert.equal(await runWithOwnOutputInLogs(undefined), 0);
  assert.equal(await runWithOwnOutputInLogs('0'), 0);
});

test('child killed by a signal: exit.json signal and ao-exec re-raises it', posixOnly, async () => {
  const runDir = tmpRun();
  const res = await startAoExec(['--run', runDir, '--shell', '--', 'kill -USR2 $$; sleep 5']).done;
  assert.equal(res.signal, 'SIGUSR2');
  const exit = readJson<RunExitFile>(path.join(runDir, 'exit.json'));
  assert.equal(exit.signal, 'SIGUSR2');
  assert.equal(exit.exitCode, null);
  assert.equal(exit.termination, null);
});

test('SIGUSR1 death is not re-raised (Node would start the inspector); exits 128+signo', posixOnly, async () => {
  const runDir = tmpRun();
  const res = await startAoExec(['--run', runDir, '--shell', '--', 'kill -USR1 $$; sleep 5']).done;
  assert.equal(res.signal, null);
  assert.equal(res.code, 128 + os.constants.signals.SIGUSR1);
  assert.equal(readJson<RunExitFile>(path.join(runDir, 'exit.json')).signal, 'SIGUSR1');
});

test('SIGTERM to ao-exec kills the whole child process group', posixOnly, async () => {
  const runDir = tmpRun();
  const run = startAoExec(['--run', runDir, '--shell', '--', 'sleep 30 & echo $! > "$PI_AO_RUN_DIR/gpid"; wait']);
  const gpidFile = path.join(runDir, 'gpid');
  await waitFor(() => fs.existsSync(path.join(runDir, 'start.json')) && fs.existsSync(gpidFile) && fs.readFileSync(gpidFile, 'utf8').trim() !== '');
  const start = readJson<RunStartFile>(path.join(runDir, 'start.json'));
  const grandchild = Number(fs.readFileSync(gpidFile, 'utf8').trim());
  assert.ok(alive(grandchild));
  const t0 = Date.now();
  process.kill(run.pid, 'SIGTERM');
  const res = await run.done;
  assert.ok(Date.now() - t0 < 3_000);
  assert.equal(res.signal, 'SIGTERM');
  const exit = readJson<RunExitFile>(path.join(runDir, 'exit.json'));
  assert.equal(exit.termination, 'SIGTERM');
  assert.equal(exit.childAlive, false);
  assert.equal(exit.signal, 'SIGTERM');
  await waitFor(() => !alive(grandchild) && !alive(start.childPid), 3_000);
});

test('child ignoring SIGTERM: exit.json with childAlive within deadline, then child killed', posixOnly, async () => {
  const runDir = tmpRun();
  const run = startAoExec(['--run', runDir, '--shell', '--', 'trap "" TERM; while :; do sleep 0.1; done']);
  await waitFor(() => fs.existsSync(path.join(runDir, 'start.json')));
  const start = readJson<RunStartFile>(path.join(runDir, 'start.json'));
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  process.kill(run.pid, 'SIGTERM');
  const exitFile = path.join(runDir, 'exit.json');
  await waitFor(() => fs.existsSync(exitFile), 6_000);
  const recordedAfter = Date.now() - t0;
  assert.ok(recordedAfter <= 4_500, `exit.json after ${recordedAfter}ms`);
  const exit = readJson<RunExitFile>(exitFile);
  assert.equal(exit.childAlive, true);
  assert.equal(exit.exitCode, null);
  assert.equal(exit.signal, null);
  assert.equal(exit.termination, 'SIGTERM');
  const res = await run.done;
  assert.equal(res.signal, 'SIGTERM');
  await waitFor(() => !alive(start.childPid), 3_000);
  // exit.json was written exactly once (not overwritten after the child died).
  assert.deepEqual(readJson<RunExitFile>(exitFile), exit);
});

test('SIGINT is forwarded and recorded', posixOnly, async () => {
  const runDir = tmpRun();
  const run = startAoExec(['--run', runDir, '--shell', '--', 'trap "exit 7" INT; while :; do sleep 0.1; done']);
  await waitFor(() => fs.existsSync(path.join(runDir, 'start.json')));
  await new Promise((r) => setTimeout(r, 200));
  process.kill(run.pid, 'SIGINT');
  const res = await run.done;
  assert.equal(res.code, 7);
  const exit = readJson<RunExitFile>(path.join(runDir, 'exit.json'));
  assert.equal(exit.termination, 'SIGINT');
  assert.equal(exit.exitCode, 7);
  assert.equal(exit.childAlive, false);
});
