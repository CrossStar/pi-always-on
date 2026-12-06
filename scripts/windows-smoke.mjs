#!/usr/bin/env node
// Windows 本机模式的端到端冒烟检查（也能在 Linux / macOS 上跑，shell 部分按平台断言）。
// 用 Windows 的 node.exe 运行：node.exe scripts\windows-smoke.mjs --home <空目录> [--runtime <含 dist\ 的目录>] [--shell powershell|bash]
//   [--only daemon,gateway,…] [--keep]
// 依次检查：daemon start / 单实例锁 / status / gateway.json / stop；网关 tasks.create（默认文件夹与 C:\ 文件夹）、
// files.upload / files.list / tasks.list；run.submit 的日志与退出码、job.stop 杀掉整个进程树；工作区 agent 工具
// （路径限制：盘符大小写、/ 与 \、其他盘、UNC；读写 / 列目录 / find / grep；shell 与退出码、中止）；
// 插件工具（uv：core-docs doc_read 读 PDF、docx_fill 填 Word 模板）；docs.files.read；docs 批处理（ao-batch，假模型服务）；
// 后台 agent（pi-durable，同一个假模型服务）回答一条消息。
// 每行 `HH:MM:SS [阶段] 内容`，最后一行 SUCCEEDED / FAILED；退出码 0 / 1。
// 需要：uv（PATH、AO_UV 或 %LOCALAPPDATA%\ao-desk\bin\uv.exe）与网络（第一次下载 Python 依赖）；没有 uv 时插件阶段记为失败。

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const t0 = Date.now();
const ts = () => new Date().toTimeString().slice(0, 8);
const log = (stage, msg) => console.log(`${ts()} [${stage}] ${msg}`);
const dur = (ms) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`);

// ---- 参数 ----
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? undefined : (argv[i + 1] ?? 'true');
};
const here = dirname(fileURLToPath(import.meta.url));
const runtime = resolve(flag('runtime') ?? join(here, '..'));
const cli = join(runtime, 'dist', 'runtime', 'cli.mjs');
const home = resolve(flag('home') ?? join(tmpdir(), `ao-smoke-home-${Date.now().toString(36)}`));
const keep = argv.includes('--keep');
const only = flag('only')?.split(',');
// --shell powershell | bash：工作区 agent 的 shell（daemon 经 AO_SHELL 读到；默认自动：Git Bash，没有时 PowerShell）
if (flag('shell') !== undefined) process.env.AO_SHELL = flag('shell');
const win = process.platform === 'win32';
const tag = Date.now().toString(36);
const scratch = join(tmpdir(), `ao-smoke-${tag}`, '工作区 甲');

const results = [];
async function stage(name, fn) {
  if (only !== undefined && !only.includes(name)) return;
  const started = Date.now();
  log(name, 'start');
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    log(name, `ok (${dur(Date.now() - started)})`);
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) });
    log(name, `FAILED: ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof Error && error.stack !== undefined) for (const l of error.stack.split('\n').slice(1, 5)) log(name, `  ${l.trim()}`);
  }
}
function check(cond, what) {
  if (!cond) throw new Error(what);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 60_000, every = 300) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${dur(ms)} waiting for ${what}`);
    await sleep(every);
  }
}

function runCli(args, timeoutMs = 60_000) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

// ---- 本机角色的 RPC（按行分隔的 JSON-RPC，与 src/kernel/rpc/peer.ts 的 socketAddress 一致）----
function socketAddress(role) {
  const key = win ? home.toLowerCase() : home;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
  if (win) return `\\\\.\\pipe\\pi-ao-${hash}-${role}`;
  const preferred = `${home}/${role}.sock`;
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  return `/tmp/pi-ao-${process.getuid?.() ?? 0}-${createHash('sha256').update(home).digest('hex').slice(0, 12)}-${role}.sock`;
}
function rpcConnect(address) {
  return new Promise((res, rej) => {
    const sock = connect(address);
    let buf = '';
    let id = 1;
    const pending = new Map();
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim() === '') continue;
        const m = JSON.parse(line);
        if (m.id !== undefined && pending.has(m.id)) {
          const p = pending.get(m.id);
          pending.delete(m.id);
          if (m.error) p.rej(new Error(`${m.error.message} (${m.error.code})`));
          else p.res(m.result);
        }
      }
    });
    sock.once('error', rej);
    sock.once('connect', () =>
      res({
        call: (method, params = {}, timeoutMs = 300_000) =>
          new Promise((ok, fail) => {
            const i = id++;
            const timer = setTimeout(() => fail(new Error(`${method} timed out`)), timeoutMs);
            pending.set(i, { res: (v) => (clearTimeout(timer), ok(v)), rej: (e) => (clearTimeout(timer), fail(e)) });
            sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method, params })}\n`);
          }),
        close: () => sock.end(),
      }),
    );
  });
}

// ---- 网关客户端（WebSocket，Node 22 自带）----
async function gatewayConnect() {
  const info = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8'));
  const ws = new WebSocket(info.url);
  let id = 1;
  const pending = new Map();
  const notes = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id !== undefined && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.rej(new Error(`${m.error.message} (${m.error.code})`));
      else p.res(m.result);
    } else if (m.method !== undefined) notes.push(m);
  };
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = () => j(new Error(`cannot connect to ${info.url}`));
  });
  const call = (method, params = {}) =>
    new Promise((res, rej) => {
      const i = id++;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }));
    });
  await call('auth.hello', { token: info.token, client: 'local-ui', name: 'windows-smoke' });
  await call('session.hello', { sessionId: `ui:smoke-${tag}`, kind: 'ui', name: 'windows smoke', presence: 'present' });
  return { call, notes, close: () => ws.close(), info };
}

// ---- 假的 OpenAI 兼容模型服务：批处理请求回 JSON，agent（stream）回一句话 ----
const AGENT_REPLY = '冒烟测试：后台 agent 已收到。';
const agentRequests = [];
async function fakeLlm() {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let j = {};
      try {
        j = JSON.parse(body);
      } catch {
        // 忽略
      }
      if (!String(req.url).includes('/chat/completions')) {
        res.writeHead(404).end('{}');
        return;
      }
      if (j.stream === true) {
        agentRequests.push(body);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (o) => res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: j.model, ...o })}\n\n`);
        chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: AGENT_REPLY }, finish_reason: null }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 1, model: j.model, choices: [{ index: 0, message: { role: 'assistant', content: '{"score": 36, "comment": "好"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

// ---- 一个只有文字层的最小 PDF（ASCII，交叉引用表按实际偏移生成）----
function tinyPdf(text) {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---- 插件同步（与 src/kernel/plugins/manifest.ts 的 pluginFiles / filesHash 一致）----
const PLUGIN_SKIP = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', '.venv', '.mypy_cache', '.pytest_cache']);
function pluginFiles(dir) {
  const files = [];
  const walk = (abs) => {
    for (const d of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (PLUGIN_SKIP.has(d.name) || d.name.endsWith('.pyc')) continue;
      const p = join(abs, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.isFile()) {
        const data = readFileSync(p);
        files.push({ path: relative(dir, p).split(sep).join('/'), sha256: createHash('sha256').update(data).digest('hex'), data });
      }
    }
  };
  walk(dir);
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\0${f.sha256}\n`);
  return { hash: h.digest('hex').slice(0, 24), files };
}

// 进程树检查：命令行里含 marker 的进程（marker 由两段拼出，查询进程自己的命令行里没有它）
function processesWith(markerA, markerB) {
  if (win) {
    const ps = `$m = '${markerA}' + '${markerB}'; @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$m*" }).Count`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    return Number.parseInt((r.stdout ?? '').trim(), 10);
  }
  const r = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
  return (r.stdout ?? '').split('\n').filter((l) => l.includes(markerA + markerB)).length;
}

// 有可见窗口的进程（Windows）：作业的进程树与 daemon 自己都不应该弹出控制台窗口
function visibleWindows(markerA, markerB, pids = []) {
  if (!win) return 0;
  const ps =
    `$m = '${markerA}' + '${markerB}'; $ids = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*$m*" } | ForEach-Object { $_.ProcessId }) + @(${pids.join(',') || '0'}); ` +
    '@(Get-Process -Id $ids -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }).Count';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return Number.parseInt((r.stdout ?? '').trim(), 10);
}

// =====================================================================================
console.log(`=== windows-smoke start ${new Date().toISOString()} | node ${process.version} ${process.platform}-${process.arch} ===`);
log('setup', `runtime=${runtime}`);
log('setup', `home=${home}`);
log('setup', `scratch=${scratch}`);
log('setup', `shell=${process.env.AO_SHELL ?? 'auto'} uv=${findUvForSmoke() ?? '(none)'}`);
check(existsSync(cli), `no ${cli}; build first (npm run build) or pass --runtime`);
mkdirSync(home, { recursive: true });
mkdirSync(scratch, { recursive: true });
const llm = await fakeLlm();
log('setup', `fake model service ${llm.url}`);
const configPath = join(home, 'config.json');
writeFileSync(configPath, `${JSON.stringify({ roles: ['hub', 'exec'], gateway: { enabled: true }, hub: { agent: { enabled: true } } }, null, 2)}\n`);

let gw;
let execRpc;
let daemonPid;
const ctx = {};

await stage('daemon', async () => {
  // 像桌面应用那样拉起：node <runtime>\dist\runtime\cli.mjs daemon --home <home> --log（分离、无窗口、不接 stdout）
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'daemon', '--home', home, '--log'], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  const g = await until(() => {
    try {
      return JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8'));
    } catch {
      return undefined;
    }
  }, 'gateway.json', 30_000, 200);
  daemonPid = child.pid;
  log('daemon', `started pid=${child.pid} (app-style launch with --log)`);
  check(g.pid === child.pid && typeof g.token === 'string' && g.token.length >= 32, `gateway.json content (pid ${g.pid})`);
  const startLine = readFileSync(join(home, 'logs', 'daemon.log'), 'utf8').split('\n').find((l) => l.includes('=== pi-always-on daemon start'));
  check(startLine !== undefined, '--log: logs/daemon.log has no start line');
  // start 对已在运行的 daemon 只返回它的信息
  const start = runCli(['start'], 60_000);
  check(start.code === 0, `start exit ${start.code}: ${start.out.slice(-400)}`);
  const info = JSON.parse(start.out.split('\n').find((l) => l.startsWith('{')) ?? '{}');
  check(info.pid === child.pid, `start found pid ${info.pid}, want the running ${child.pid}`);
  log('daemon', `gateway ${g.url}`);
  // 第二个实例：单实例锁让它失败退出
  const second = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'daemon', '--home', home], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  check(second.status !== 0 && second.status !== null, `second daemon should fail on the lock (exit ${second.status})`);
  log('daemon', `second instance refused (exit ${second.status}): ${`${second.stdout}${second.stderr}`.trim().split('\n').at(-2) ?? ''}`);
  const st = runCli(['status']);
  check(st.code === 0 && /^hub: \{/m.test(st.out) && /^exec: \{/m.test(st.out), `status: ${st.out.slice(0, 300)}`);
  check(existsSync(join(home, 'logs', 'daemon.log')), 'logs/daemon.log missing');
  // 凭据文件：Windows 上没有 POSIX 权限位，靠 %LOCALAPPDATA% 的用户 ACL
  gw = await gatewayConnect();
  execRpc = await rpcConnect(socketAddress('exec'));
  const h = await execRpc.call('exec.agent.home');
  log('daemon', `exec home=${h.home} platform=${h.platform} shell=${h.shell?.kind ?? '?'}${h.shell?.file === undefined ? '' : ` (${h.shell.file})`}`);
  ctx.shell = h.shell?.kind;
});

await stage('gateway', async () => {
  check(gw !== undefined, 'no gateway connection');
  const a = await gw.call('tasks.create', { title: `冒烟 默认 ${tag}` });
  log('gateway', `default folder: ${a.project}`);
  check(typeof a.project === 'string' && a.project.toLowerCase().startsWith(join(homedir(), 'ao-desk').toLowerCase()), `default folder should be under ${join(homedir(), 'ao-desk')}`);
  check(existsSync(a.project), 'default folder was not created');
  ctx.defaultFolder = a.project;
  const b = await gw.call('tasks.create', { title: `冒烟 指定 ${tag}`, project: scratch });
  check(b.project === scratch, `project ${b.project} != ${scratch}`);
  ctx.task = b.id;
  const text = Buffer.from('第一行：你好\nsecond line: hello smoke\n', 'utf8');
  const up = await gw.call('files.upload', { task: b.id, name: '说明.txt', data: text.toString('base64') });
  check(up.size === text.length, `upload size ${up.size}`);
  await gw.call('files.upload', { task: b.id, dir: '资料', name: 'report.pdf', data: tinyPdf('Smoke PDF total 42 MW').toString('base64') });
  const ls = await gw.call('files.list', { task: b.id });
  const names = ls.entries.map((e) => `${e.name}${e.kind === 'directory' ? '/' : ''}`);
  log('gateway', `files.list ${ls.dir}: ${names.join(' ')}`);
  check(names.includes('说明.txt') && names.includes('资料/'), 'uploaded files not listed');
  check(readFileSync(join(scratch, '说明.txt'), 'utf8').includes('你好'), 'uploaded text not on disk');
  const tasks = await gw.call('tasks.list', { scope: 'all' });
  check(tasks.some((t) => t.id === b.id) && tasks.some((t) => t.id === a.id), 'tasks.list misses the new tasks');
  log('gateway', `tasks.list ${tasks.length} tasks`);
});

await stage('jobs', async () => {
  check(ctx.task !== undefined, 'no task');
  const command = win ? 'echo hello-from-job & echo 中文输出 & exit /b 3' : 'echo hello-from-job; echo 中文输出; exit 3';
  const sub = await gw.call('run.submit', { name: `smoke-exit-${tag}`, spec: { command, cwd: scratch, launcher: 'local' }, category: 'check' });
  check(sub.job !== undefined, `run.submit: ${JSON.stringify(sub).slice(0, 200)}`);
  const id = sub.job.id;
  const done = await until(async () => {
    const d = await gw.call('jobs.get', { id });
    return ['completed', 'failed', 'killed', 'lost'].includes(d.job.state) ? d : undefined;
  }, 'job end', 120_000, 500);
  log('jobs', `${id} ${done.job.state} exit=${done.job.exitCode}`);
  check(done.job.exitCode === 3, `exit code ${done.job.exitCode} (want 3)`);
  const out = await gw.call('logs.read', { id, source: 'stdout' });
  check(out.text.includes('hello-from-job'), `stdout: ${out.text.slice(0, 200)}`);
  log('jobs', `stdout ok (${out.size} bytes, 中文 ${out.text.includes('中文输出') ? 'ok' : 'garbled'})`);
  // 停止：作业起一个子进程（powershell / sleep），stop 后整棵树都没了
  const ma = 'smk';
  const mb = `tree${tag}`;
  const long = win ? `powershell -NoProfile -Command "Start-Sleep 300 # ${ma}${mb}"` : `sleep 300 # ${ma}${mb}`;
  const cmd2 = win ? long : `bash -c 'sleep 300; : ${ma}${mb}'`;
  const s2 = await gw.call('run.submit', { name: `smoke-stop-${tag}`, spec: { command: cmd2, cwd: scratch, launcher: 'local' }, category: 'check' });
  const id2 = s2.job.id;
  await until(async () => processesWith(ma, mb) > 0, 'the job child process', 60_000, 1000);
  log('jobs', `${id2} running; child processes with marker: ${processesWith(ma, mb)}`);
  const visible = visibleWindows(ma, mb, [daemonPid]);
  log('jobs', `visible windows (daemon + job tree): ${visible}`);
  check(visible === 0, `${visible} process(es) of the daemon / job tree show a window`);
  await gw.call('job.stop', { id: id2 });
  const stopped = await until(async () => {
    const d = await gw.call('jobs.get', { id: id2 });
    return ['completed', 'failed', 'killed', 'lost'].includes(d.job.state) ? d : undefined;
  }, 'stopped job', 60_000, 500);
  const left = await until(async () => (processesWith(ma, mb) === 0 ? 'none' : undefined), 'process tree gone', 20_000, 1000).catch(() => processesWith(ma, mb));
  log('jobs', `${id2} ${stopped.job.state}; processes left: ${left}`);
  check(left === 'none', `process tree not killed (${left} left)`);
});

await stage('agent-tools', async () => {
  check(execRpc !== undefined, 'no exec connection');
  const roots = [scratch];
  const r = (op, p) => execRpc.call(`exec.agent.fs.${op}`, { roots, ...p });
  const file = join(scratch, '子目录', 'a.txt');
  const w = await r('write', { path: file, data: 'alpha\nBeta 你好\ngamma\n' });
  check(w.ok === true, `write: ${JSON.stringify(w)}`);
  const rd = await r('read', { path: file });
  check(rd.ok === true && Buffer.from(String(rd.data), 'base64').toString('utf8').includes('你好'), `read: ${JSON.stringify(rd).slice(0, 200)}`);
  const ls = await r('list', { path: scratch });
  check(ls.ok === true && ls.entries.some((e) => e.name === '子目录'), 'list');
  const fd = await r('find', { path: scratch, pattern: '*.txt' });
  check(fd.ok === true && fd.paths.some((p) => p.replace(/\\/g, '/') === '子目录/a.txt'), `find: ${JSON.stringify(fd.paths)}`);
  const gp = await r('grep', { path: scratch, pattern: 'beta', ignoreCase: true });
  check(gp.ok === true && gp.matches === 1, `grep: ${JSON.stringify(gp).slice(0, 200)}`);
  log('agent-tools', 'write / read / list / find / grep ok');
  // 路径限制
  const cases = win
    ? [
        ['other case', file.toUpperCase().replace(/^([A-Z]):/, (m) => m.toLowerCase()), true],
        ['forward slashes', file.replace(/\\/g, '/'), true],
        ['dot-dot escape', join(scratch, '..', '..', 'x.txt'), false],
        ['system folder', 'C:\\Windows\\win.ini', false],
        ['other drive', `${scratch[0] === 'D' ? 'E' : 'D'}:\\x.txt`, false],
        ['UNC', `\\\\localhost\\c$\\${scratch.slice(3)}\\说明.txt`, false],
        ['device path', `\\\\?\\${file}`, false],
        ['relative', '子目录\\a.txt', false],
      ]
    : [
        ['dot-dot escape', join(scratch, '..', '..', 'x.txt'), false],
        ['system folder', '/etc/hostname', false],
        ['relative', '子目录/a.txt', false],
      ];
  for (const [what, path, allowed] of cases) {
    const st = await r('stat', { path });
    const ok = st.ok === true || st.code === 'not_found';
    log('agent-tools', `confine ${what}: ${ok ? 'allowed' : `refused (${st.code})`}`);
    check(ok === allowed, `${what} (${path}) should be ${allowed ? 'allowed' : 'refused'}: ${JSON.stringify(st).slice(0, 200)}`);
  }
  // shell
  const sh = async (command, timeoutMs = 60_000) => {
    const s = await execRpc.call('exec.agent.shell.start', { cwd: scratch, roots, command, timeoutMs });
    check(s.ok === true, `shell.start: ${JSON.stringify(s)}`);
    let text = '';
    for (;;) {
      const p = await execRpc.call('exec.agent.shell.poll', { id: s.id, waitMs: 2_000 });
      text += p.text;
      if (p.done) return { ...p, text, shell: s.shell };
    }
  };
  const ps = ctx.shell === 'powershell';
  const hello = await sh(ps ? 'Write-Output "你好 shell"; Get-ChildItem -Name' : 'echo "你好 shell"; ls');
  log('agent-tools', `shell ${hello.shell}: exit=${hello.exitCode} ${JSON.stringify(hello.text.slice(0, 80))}`);
  check(hello.exitCode === 0 && hello.text.includes('你好 shell') && hello.text.includes('子目录'), 'shell output');
  const seven = await sh('exit 7');
  check(seven.exitCode === 7, `exit code ${seven.exitCode} (want 7)`);
  const fail = await sh(ps ? 'Get-Item does-not-exist' : 'ls does-not-exist');
  check(fail.exitCode !== 0, `failing command exit ${fail.exitCode}`);
  log('agent-tools', `failing command exit=${fail.exitCode}`);
  const s = await execRpc.call('exec.agent.shell.start', { cwd: scratch, roots, command: ps ? 'Start-Sleep 120' : 'sleep 120', timeoutMs: 600_000 });
  await sleep(1500);
  await execRpc.call('exec.agent.shell.kill', { id: s.id });
  const killed = await until(async () => {
    const p = await execRpc.call('exec.agent.shell.poll', { id: s.id, waitMs: 1_000 });
    return p.done ? p : undefined;
  }, 'killed command', 20_000, 100);
  check(killed.error?.code === 'aborted', `kill: ${JSON.stringify(killed)}`);
  log('agent-tools', 'shell exit codes and kill ok');
});

await stage('plugins', async () => {
  check(execRpc !== undefined, 'no exec connection');
  const dir = join(runtime, 'dist', 'plugins', 'core-docs');
  const { hash, files } = pluginFiles(dir);
  const st = await execRpc.call('exec.plugin.status', { plugin: 'core-docs', hash });
  if (!st.present) {
    await execRpc.call('exec.plugin.put', { plugin: 'core-docs', hash, upload: `smoke${tag}`, files: files.map((f) => ({ path: f.path, data: f.data.toString('base64') })), done: true });
  }
  log('plugins', `core-docs ${hash} synced (${files.length} files); first run downloads Python deps with uv, may take minutes`);
  const read = await execRpc.call('exec.tool.run', { plugin: 'core-docs', hash, tool: 'doc_read', input: { path: '资料/report.pdf' }, cwd: scratch }, 900_000);
  if (!read.ok) log('plugins', `doc_read stderr: ${read.stderrTail.slice(-600)}`);
  check(read.ok === true, `doc_read: ${read.error}`);
  const textOut = JSON.stringify(read.output);
  check(textOut.includes('42 MW'), `doc_read text: ${textOut.slice(0, 300)}`);
  log('plugins', `doc_read ok in ${dur(read.durationMs)}`);
  // Word 模板：用同一套依赖的 Python 生成，再 docx_fill
  const tplPy = join(scratch, 'make_tpl.py');
  writeFileSync(tplPy, 'import docx\nd = docx.Document()\nd.add_paragraph("项目：{{ name }}，容量 {{ mw }} MW")\nd.save("模板.docx")\nprint("{}")\n');
  const uv = findUvForSmoke();
  check(uv !== undefined, 'no uv found (PATH, AO_UV, %LOCALAPPDATA%\\ao-desk\\bin)');
  const mkr = spawnSync(uv, ['run', '--no-project', '--quiet', '--with', 'python-docx==1.2.0', 'python', tplPy], { cwd: scratch, encoding: 'utf8', windowsHide: true, timeout: 600_000, env: { ...process.env, PYTHONUTF8: '1', UV_CACHE_DIR: join(home, 'cache', 'uv'), UV_PYTHON_INSTALL_DIR: join(home, 'python'), ...(win ? { UV_PYTHON: '3.12', UV_PYTHON_PREFERENCE: 'managed' } : {}) } });
  check(mkr.status === 0, `make template: ${mkr.stderr}`);
  const fill = await execRpc.call('exec.tool.run', { plugin: 'core-docs', hash, tool: 'docx_fill', input: { template: '模板.docx', out: '输出/结果.docx', context: { name: '风电场', mw: 100 } }, cwd: scratch }, 900_000);
  if (!fill.ok) log('plugins', `docx_fill stderr: ${fill.stderrTail.slice(-600)}`);
  check(fill.ok === true, `docx_fill: ${fill.error}`);
  const outDir = join(scratch, '输出');
  check(existsSync(outDir) && readdirSync(outDir).some((n) => n.endsWith('.docx')), 'docx_fill wrote no file');
  log('plugins', `docx_fill ok in ${dur(fill.durationMs)}: ${JSON.stringify(fill.output).slice(0, 160)}`);
  // docs.files.read：hub → exec → reader（uv 跑 doc_read）
  const dr = await gw.call('docs.files.read', { path: join(scratch, '资料', 'report.pdf') });
  check(JSON.stringify(dr).includes('42 MW'), `docs.files.read: ${JSON.stringify(dr).slice(0, 300)}`);
  log('plugins', 'docs.files.read (pdf) ok');
});

function findUvForSmoke() {
  const exe = win ? 'uv.exe' : 'uv';
  const cands = [process.env.AO_UV, win && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'ao-desk', 'bin', exe) : undefined, join(home, 'bin', exe), ...(process.env.PATH ?? process.env.Path ?? '').split(win ? ';' : ':').map((d) => join(d, exe))];
  return cands.find((c) => c !== undefined && c !== '' && existsSync(c));
}

await stage('docs-batch', async () => {
  check(gw !== undefined, 'no gateway');
  await gw.call('docs.models.set', { provider: 'custom', model: 'fake-model', baseUrl: llm.url, apiKey: 'sk-smoke' });
  const dir = join(scratch, '作文');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '学生01.txt'), '我的家乡很美。');
  writeFileSync(join(dir, '学生02.txt'), '春天来了。');
  const schema = { type: 'object', required: ['score', 'comment'], properties: { score: { type: 'number' }, comment: { type: 'string' } } };
  const b = await gw.call('docs.batch.create', { name: `冒烟批次 ${tag}`, dir, instruction: '打分', schema, concurrency: 2 });
  log('docs-batch', `batch ${b.id} job ${b.jobId} total=${b.total}`);
  const done = await until(async () => {
    const d = await gw.call('docs.batch.get', { id: b.id });
    const c = d.counts ?? d.batch?.counts ?? {};
    return c.pending === 0 && c.total > 0 ? d : undefined;
  }, 'batch done', 180_000, 1000);
  const c = done.counts ?? done.batch?.counts;
  log('docs-batch', `counts ok=${c.ok} failed=${c.failed} total=${c.total}`);
  check(c.ok === c.total, `batch items failed: ${JSON.stringify(c)}`);
});

await stage('agent', async () => {
  check(gw !== undefined, 'no gateway');
  // 模型用假服务：重启 daemon，让同进程的 agent 宿主带着模型启动
  await gw.call('docs.models.set', { provider: 'custom', model: 'fake-model', baseUrl: llm.url, apiKey: 'sk-smoke' });
  runCli(['stop']);
  const start = runCli(['start'], 60_000);
  check(start.code === 0, `restart: ${start.out.slice(-300)}`);
  daemonPid = JSON.parse(start.out.split('\n').find((l) => l.startsWith('{')) ?? '{}').pid;
  gw.close();
  execRpc?.close();
  gw = await gatewayConnect();
  execRpc = await rpcConnect(socketAddress('exec'));
  const logText = readFileSync(join(home, 'logs', 'daemon.log'), 'utf8');
  const lastStart = logText.slice(logText.lastIndexOf('=== pi-always-on daemon start'));
  const line = lastStart.split('\n').find((l) => l.includes('[agent]'));
  log('agent', `daemon.log: ${line ?? '(no [agent] line)'}`);
  check(line !== undefined && line.includes('in-process host started'), 'agent host did not start');
  await gw.call('session.update', { presence: 'away' }).catch(() => undefined);
  const posted = await gw.call('agent.post', { task: ctx.task, text: '你好，请回复一句话。' });
  log('agent', `agent.post agent=${posted.agent}`);
  const reply = await until(async () => {
    const h = await gw.call('agent.history', { task: ctx.task, limit: 20 });
    return h.messages.find((m) => m.role === 'agent' && m.text.includes(AGENT_REPLY));
  }, 'agent reply', 120_000, 1000);
  log('agent', `reply: ${reply.text.slice(0, 80)}`);
  // agent 的输入里写明了 shell（PowerShell 时有 <shell kind="powershell"> 提示）
  const sent = agentRequests.join('\n');
  const kind = /<shell kind=\\?"([a-z]+)\\?">bash 工具/.exec(sent)?.[1];
  log('agent', `shell hint in the agent input: ${kind ?? '(none)'}`);
  if (win) check(kind === ctx.shell, `the agent input says shell ${kind ?? '(none)'}, the exec uses ${ctx.shell}`);
});

await stage('stop', async () => {
  gw?.close();
  execRpc?.close();
  const r = runCli(['stop'], 60_000);
  check(r.code === 0 && /daemon stopped/.test(r.out), `stop: ${r.out}`);
  let alive = true;
  try {
    process.kill(daemonPid, 0);
  } catch {
    alive = false;
  }
  check(!alive, `daemon pid ${daemonPid} still alive`);
  check(!existsSync(join(home, 'gateway.json')), 'gateway.json left behind after stop');
  const tail = readFileSync(join(home, 'logs', 'daemon.log'), 'utf8').trim().split('\n').at(-1);
  log('stop', `daemon.log: ${tail}`);
  // 被强行结束（任务管理器、卸载时 TerminateProcess）之后：锁与 gateway.json 是残留的，下一次启动要接得上
  const a = runCli(['start'], 60_000);
  const pidA = JSON.parse(a.out.split('\n').find((l) => l.startsWith('{')) ?? '{}').pid;
  check(typeof pidA === 'number', `restart: ${a.out.slice(-300)}`);
  if (win) spawnSync('taskkill', ['/PID', String(pidA), '/T', '/F'], { windowsHide: true });
  else process.kill(pidA, 'SIGKILL');
  await until(() => {
    try {
      process.kill(pidA, 0);
      return undefined;
    } catch {
      return true;
    }
  }, 'killed daemon gone', 10_000, 100);
  const b = runCli(['start'], 60_000);
  const pidB = JSON.parse(b.out.split('\n').find((l) => l.startsWith('{')) ?? '{}').pid;
  check(typeof pidB === 'number' && pidB !== pidA, `start after a hard kill: ${b.out.slice(-300)}`);
  const g = JSON.parse(readFileSync(join(home, 'gateway.json'), 'utf8'));
  check(g.pid === pidB, 'gateway.json not rewritten after a hard kill');
  log('stop', `hard kill of ${pidA} → next start ok (pid ${pidB}, stale lock taken over)`);
  const c = runCli(['stop'], 60_000);
  check(c.code === 0, `final stop: ${c.out}`);
});

llm.close();
if (!keep) {
  rmSync(dirname(scratch), { recursive: true, force: true });
  if (ctx.defaultFolder !== undefined) rmSync(ctx.defaultFolder, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log('');
for (const r of results) console.log(`${ts()} [summary] ${r.ok ? 'ok    ' : 'FAILED'} ${r.name.padEnd(12)} ${dur(r.ms).padStart(7)}${r.ok ? '' : `  ${r.error.slice(0, 160)}`}`);
console.log(`=== windows-smoke ${failed.length === 0 ? 'SUCCEEDED' : 'FAILED'} | ${results.length - failed.length}/${results.length} stages ok${failed.length === 0 ? '' : `, failed: ${failed.map((r) => r.name).join(', ')}`} | home ${home} | total ${dur(Date.now() - t0)} ===`);
process.exit(failed.length === 0 ? 0 : 1);
