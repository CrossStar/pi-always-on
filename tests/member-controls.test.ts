// 群成员 agent 的共享上下文与控制（docs/feishu.md §6.6）：
// (a) 包镜像出口的代理：白名单里的主机经 CONNECT 放行，其余（主机、端口、方法）一律 403，每个请求都有记录；
// (b) 真的 bwrap 沙箱（可用时）：命令经沙箱里的转发脚本只能走代理；非白名单主机被拒，直连主机的端口仍然不通，退出码原样带回；
// (c) 成员分支的 git 操作：主线快进 / 合并 / 冲突（冲突时中止、工作树不变）、按范围提交（范围外的改动还原）；
// (d) hub：共享上下文（任务、记下来的结论、其他成员的分支、待办）、主线同步与冲突提示（主人的不叫醒提示）、
//     额度（主人命令设置、超额拒绝、宿主报告的 token 计入）、路径范围（写入拒绝 + 提交时还原）、审计（私发主人）、share_file；
// (e) 解析：额度与范围的参数。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentShells, agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { defaultSandboxProbe } from '../src/kernel/exec/sandbox.ts';
import { EgressProxy, hostAllowed, type EgressRecord } from '../src/kernel/exec/egress-proxy.ts';
import { commitMemberChanges, syncMemberWorktree } from '../src/kernel/exec/member-sync.ts';
import { prepareMemberWorktree } from '../src/kernel/exec/sandbox.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { memberUsage, parseQuotaArg } from '../src/kernel/hub/member-quota.ts';
import { inScopes, parseScopeArg } from '../src/kernel/hub/member-scopes.ts';
import type { MemberAsk } from '../src/kernel/hub/interfaces.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;
const probe = await defaultSandboxProbe();
const NO_SANDBOX = probe.ok ? false : `bwrap sandbox unavailable here: ${probe.reason}`;
const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const NO_GIT = HAS_GIT ? false : 'git not installed';

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function echoServer(): Promise<number> {
  const server = createServer((s) => {
    s.on('data', (d) => s.write(`echo:${d.toString()}`));
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as AddressInfo).port;
}

/** 经代理发一个原始请求，返回响应的开头（CONNECT 成功后再发 ping 读回声）。 */
async function rawProxy(proxyPort: number, request: string, after?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(proxyPort, '127.0.0.1');
    let buf = '';
    let sent = false;
    s.on('data', (d) => {
      buf += d.toString();
      if (!sent && after !== undefined && buf.includes('\r\n\r\n') && buf.startsWith('HTTP/1.1 200')) {
        sent = true;
        s.write(after);
        return;
      }
      if (sent && buf.includes('echo:')) s.end();
    });
    s.on('end', () => resolve(buf));
    s.on('close', () => resolve(buf));
    s.on('error', reject);
    s.write(request);
  });
}

// ---------------------------------------------------------------------------------------------
// (a) 代理

test('egress proxy: CONNECT to an allowlisted host passes; other hosts, ports and methods get 403; every request is recorded', async () => {
  const target = await echoServer();
  const log: EgressRecord[] = [];
  const proxy = new EgressProxy({ allowHosts: ['127.0.0.1', '*.mirror.test'], allowPorts: [target], onRequest: (r) => log.push(r) });
  await proxy.listen(0);
  cleanups.push(() => proxy.close());
  const port = (proxy.address() as AddressInfo).port;
  const ok = await rawProxy(port, `CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`, 'ping');
  assert.match(ok, /^HTTP\/1\.1 200/);
  assert.match(ok, /echo:ping/);
  const evil = await rawProxy(port, 'CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com\r\n\r\n');
  assert.match(evil, /^HTTP\/1\.1 403/);
  assert.match(evil, /不在白名单/);
  const badPort = await rawProxy(port, 'CONNECT 127.0.0.1:22 HTTP/1.1\r\n\r\n');
  assert.match(badPort, /^HTTP\/1\.1 403/);
  const get = await rawProxy(port, 'GET http://evil.example.com/simple/ HTTP/1.1\r\nHost: evil.example.com\r\nConnection: close\r\n\r\n');
  assert.match(get, /^HTTP\/1\.1 403/);
  const post = await rawProxy(port, `POST http://127.0.0.1:${target}/ HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  assert.match(post, /^HTTP\/1\.1 403/);
  assert.deepEqual(
    log.map((r) => `${r.method} ${r.host}:${r.port} ${r.allowed}`),
    [`CONNECT 127.0.0.1:${target} true`, 'CONNECT evil.example.com:443 false', 'CONNECT 127.0.0.1:22 false', 'GET evil.example.com:80 false', `POST 127.0.0.1:${target} false`],
  );
  assert.equal(hostAllowed('files.pythonhosted.org', ['files.pythonhosted.org']), true);
  assert.equal(hostAllowed('a.mirror.test', ['*.mirror.test']), true);
  assert.equal(hostAllowed('mirror.test.evil.com', ['*.mirror.test']), false);
  assert.equal(hostAllowed('pypi.org.evil.com', ['pypi.org']), false);
});

// ---------------------------------------------------------------------------------------------
// (b) 沙箱 + 出口

async function run(shells: AgentShells, p: Rec): Promise<{ start: Rec; text: string; exitCode?: number; egress: Rec[] }> {
  const start = (await shells.start(p)) as Rec;
  if (start['ok'] !== true) return { start, text: '', egress: [] };
  let text = '';
  const egress: Rec[] = [];
  for (;;) {
    const r = await shells.poll({ id: start['id'], waitMs: 2_000 });
    text += String(r['text'] ?? '');
    if (Array.isArray(r['egress'])) egress.push(...(r['egress'] as Rec[]));
    if (r['done'] === true) return { start, text, egress, ...(typeof r['exitCode'] === 'number' ? { exitCode: r['exitCode'] } : {}) };
  }
}

test('sandbox egress: only the proxy is reachable; a non-allowlisted host is refused; the host network stays unreachable; exit codes pass through', { skip: NO_SANDBOX }, async () => {
  const target = await echoServer();
  const shells = new AgentShells({ egressPorts: [target] });
  cleanups.push(() => shells.close());
  const root = mkdtempSync(join(tmpdir(), 'ao-mc-root-'));
  const sandbox = { root, egress: { allowHosts: ['127.0.0.1'], env: { PIP_INDEX_URL: 'https://pypi.tuna.tsinghua.edu.cn/simple' } } };
  const p = (command: string): Rec => ({ cwd: root, roots: [root], command, timeoutMs: 30_000, sandbox });
  // 沙箱里用挂进来的 node 发 CONNECT（经 127.0.0.1:3128 的转发 → socket → 代理）
  const script = `
const net = require('node:net');
const ask = (target, then) => new Promise((res) => {
  const s = net.connect(3128, '127.0.0.1');
  let buf = ''; let sent = false;
  s.on('data', (d) => { buf += d; if (!sent && buf.startsWith('HTTP/1.1 200') && buf.includes('\\r\\n\\r\\n')) { sent = true; s.write('ping'); } else if (sent && buf.includes('echo:')) s.end(); });
  s.on('close', () => res(buf.split('\\r\\n')[0] + (buf.includes('echo:ping') ? ' ECHO' : '')));
  s.on('error', (e) => res('ERR ' + e.code));
  s.write('CONNECT ' + target + ' HTTP/1.1\\r\\n\\r\\n');
});
const direct = (port, host) => new Promise((res) => { const s = net.connect(port, host); s.on('connect', () => { res('CONNECTED'); s.destroy(); }); s.on('error', (e) => res('ERR ' + e.code)); });
(async () => {
  console.log('allowed: ' + await ask('127.0.0.1:${target}'));
  console.log('denied: ' + await ask('evil.example.com:443'));
  console.log('direct-host: ' + await direct(${target}, '127.0.0.1'));
  console.log('direct-net: ' + await direct(443, '1.1.1.1'));
  console.log('proxy-env: ' + process.env.HTTPS_PROXY + ' ' + process.env.PIP_INDEX_URL);
})();
`;
  writeFileSync(join(root, 'probe.cjs'), script);
  const r = await run(shells, p('/run/ao-egress/node probe.cjs'));
  assert.equal(r.exitCode, 0, r.text);
  assert.match(r.text, /^allowed: HTTP\/1\.1 200 Connection Established ECHO$/m, r.text);
  assert.match(r.text, /^denied: HTTP\/1\.1 403 Forbidden$/m, r.text);
  assert.match(r.text, /^direct-host: ERR ECONNREFUSED$/m, 'the host loopback is not the sandbox loopback');
  assert.match(r.text, /^direct-net: ERR (ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)$/m, r.text);
  assert.match(r.text, /^proxy-env: http:\/\/127\.0\.0\.1:3128 https:\/\/pypi\.tuna/m);
  assert.deepEqual(
    r.egress.map((e) => `${String(e['host'])} ${String(e['allowed'])}`),
    ['127.0.0.1 true', 'evil.example.com false'],
  );
  // 退出码原样带回；不带 egress 时照旧（没有转发脚本）
  const code = await run(shells, p('echo hi; exit 7'));
  assert.equal(code.exitCode, 7);
  assert.match(code.text, /hi/);
  const plain = await run(shells, { cwd: root, roots: [root], command: 'test -e /run/ao-egress/node && echo HAS || echo NONE', sandbox: { root } });
  assert.match(plain.text, /NONE/);
});

// ---------------------------------------------------------------------------------------------
// (c) 成员分支的 git 操作

function gitRepo(): { repo: string; g: (...args: string[]) => string } {
  const repo = mkdtempSync(join(tmpdir(), 'ao-mc-repo-'));
  const g = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=owner', '-c', 'user.email=o@x', ...args], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# 项目\n');
  writeFileSync(join(repo, 'shared.txt'), 'a\n');
  g('add', '.');
  g('commit', '-q', '-m', 'init');
  return { repo, g };
}

test('member branch: fast-forward and clean merges from the main line; a conflict aborts and leaves the tree as it was; scoped commits revert the rest', { skip: NO_GIT }, async () => {
  const { repo, g } = gitRepo();
  const w = await prepareMemberWorktree({ project: repo, slug: 'alice' });
  assert.equal(w.base, 'main');
  const p = { gitDir: w.gitDir, folder: w.folder, branch: w.branch, base: 'main', author: 'Alice' };
  assert.equal((await syncMemberWorktree(p)).status, 'up-to-date');
  // 主线前进：快进
  writeFileSync(join(repo, 'owner1.txt'), 'x\n');
  g('add', '.');
  g('commit', '-q', '-m', 'owner 1');
  const ff = await syncMemberWorktree(p);
  assert.equal(ff.status, 'fast-forward');
  assert.equal(ff.behind, 1);
  assert.ok(existsSync(join(w.folder, 'owner1.txt')));
  // 两边都有提交：合并提交
  writeFileSync(join(w.folder, 'mine.txt'), 'm\n');
  assert.equal((await commitMemberChanges({ ...p, message: 'mine' })).committed, true);
  writeFileSync(join(repo, 'owner2.txt'), 'y\n');
  g('add', '.');
  g('commit', '-q', '-m', 'owner 2');
  const merged = await syncMemberWorktree(p);
  assert.equal(merged.status, 'merged');
  assert.ok(existsSync(join(w.folder, 'owner2.txt')) && existsSync(join(w.folder, 'mine.txt')));
  // 冲突：中止，工作树与 HEAD 不变
  writeFileSync(join(w.folder, 'shared.txt'), 'member\n');
  await commitMemberChanges({ ...p, message: 'member edit' });
  writeFileSync(join(repo, 'shared.txt'), 'owner\n');
  g('commit', '-q', '-am', 'owner edit');
  const head = g('rev-parse', 'member/alice');
  const c = await syncMemberWorktree(p);
  assert.equal(c.status, 'conflict');
  assert.deepEqual(c.conflicts, ['shared.txt']);
  assert.equal(g('rev-parse', 'member/alice'), head);
  assert.equal(readFileSync(join(w.folder, 'shared.txt'), 'utf8'), 'member\n');
  assert.equal(execFileSync('git', ['-C', w.folder, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
  assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'owner\n', "owner's tree untouched");
  // 有未提交的改动时不合并
  writeFileSync(join(w.folder, 'wip.txt'), 'w\n');
  assert.equal((await syncMemberWorktree(p)).status, 'dirty');
  // 范围：只提交 docs/ 里的改动；范围外的新文件删除、改动恢复
  mkdirSync(join(w.folder, 'docs'), { recursive: true });
  writeFileSync(join(w.folder, 'docs', 'a.md'), 'doc\n');
  writeFileSync(join(w.folder, 'README.md'), 'changed\n');
  const sc = await commitMemberChanges({ ...p, message: 'scoped', scopes: ['docs/'] });
  assert.equal(sc.committed, true);
  assert.deepEqual([...(sc.reverted ?? [])].sort(), ['README.md', 'wip.txt']);
  assert.equal(readFileSync(join(w.folder, 'README.md'), 'utf8'), '# 项目\n');
  assert.equal(existsSync(join(w.folder, 'wip.txt')), false);
  assert.equal(g('show', '--name-only', '--format=', 'member/alice'), 'docs/a.md');
});

// ---------------------------------------------------------------------------------------------
// (d) hub

function fakePeer(): { peer: RpcPeer } {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return { peer };
}

async function setupHub(shells: AgentShells): Promise<{ hub: HubService; out: string[]; msg: (sender: string, text: string, chat: string, extra?: Rec) => Promise<void>; flush: () => Promise<void>; call: <T = Rec>(m: string, p?: unknown) => Promise<T> }> {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const out: string[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (out.push(content), `om_${out.length}`),
    replyMessage: async (_m: string, _t: string, content: string) => (out.push(content), `om_${out.length}`),
    patchMessage: async (_id: string, content: string) => void out.push(content),
    urgentApp: async () => undefined,
    uploadFile: async () => 'file_key',
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_owner', topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  const execHandlers = agentToolHandlers(shells);
  execHandlers.set('events.subscribe', () => ({ ok: true }));
  const hub = new HubService({
    dbPath: join(mkdtempSync(join(tmpdir(), 'ao-mc-hub-')), 'hub.db'),
    execs: { local: inProcessOpener(execHandlers, 'local') },
    defaultExec: 'local',
    localExec: 'local',
    channels: [ch],
    packs: [],
    agentEnabled: true,
    handoffGraceMs: 0,
    reports: { daily: null, weekly: null },
    memberControls: () => ({ quota: { requestsPerDay: 50, tokensPerDay: 0 } }),
    agentTools: () => ({ sandbox: { packageMirror: false } }),
  });
  await hub.start();
  cleanups.push(() => hub.close());
  const h = hub.handlers();
  const pi = fakePeer();
  await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer: pi.peer });
  const msg = async (sender: string, text: string, chat: string, extra: Rec = {}): Promise<void> =>
    handlers!.onMessage({ senderOpenId: sender, messageId: `m${Math.random()}`, chatId: chat, chatType: 'group', messageType: 'text', text, rootId: undefined, threadId: undefined, ...extra });
  const flush = async (): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    await hub.tick(new Date(2026, 0, 1, 12, 0).getTime());
  };
  const call = async <T = Rec>(m: string, p?: unknown): Promise<T> => (await h.get(m)!(p, { peer: pi.peer })) as T;
  return { hub, out, msg, flush, call };
}

test('hub: shared context, main-line sync and conflicts, quota, path scopes, audit and share_file for member agents', { skip: NO_GIT }, async () => {
  const shells = new AgentShells({ sandboxProbe: () => ({ ok: false, reason: 'fake: no bwrap' }) });
  cleanups.push(() => shells.close());
  const { hub, out, msg, flush, call } = await setupHub(shells);
  const { repo, g } = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '消融实验', project: repo });
  hub.say(t.id, 'system', '群里讨论的结论（张三 让我记下，3 条消息）\n结论：先跑 seed 0-2', { type: 'decision', by: '张三' });
  hub.memberControls.assignments = (task, member) => (task === t.id && member === 'ou_dev' ? [{ title: '整理 docs/plan.md', due: '周五' }] : []);
  const asked: { q: string; member?: MemberAsk; guest?: string }[] = [];
  let writeOutside = false;
  hub.agent = {
    status: () => ({}),
    ask: async (_owner, q, opts) => {
      asked.push({ q, ...(opts?.member === undefined ? {} : { member: opts.member }), ...(opts?.guest === undefined ? {} : { guest: opts.guest }) });
      opts?.onUsage?.({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, tokens: 150, costUsd: 0.01 });
      if (opts?.member !== undefined) {
        mkdirSync(join(opts.member.workspace.folder, 'docs'), { recursive: true });
        writeFileSync(join(opts.member.workspace.folder, 'docs', 'plan.md'), `# 计划 ${asked.length}\n`);
        if (writeOutside) writeFileSync(join(opts.member.workspace.folder, 'train.py'), 'print(1)\n');
      }
      return '好了。';
    },
  };
  await msg('ou_owner', 'bind 消融实验', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await msg('ou_owner', 'grant qa', 'oc_team', { mentions: [{ openId: 'ou_qa', name: 'Bob' }] });
  await flush();

  // C1：问答与开发都带上共享上下文
  await msg('ou_qa', 'loss 为什么不降', 'oc_team');
  await flush();
  const qa = asked.at(-1)!;
  assert.equal(qa.guest, 'Bob');
  assert.match(qa.q, /\[共享上下文/);
  assert.match(qa.q, /任务：消融实验/);
  assert.match(qa.q, /先跑 seed 0-2/);
  assert.match(qa.q, /loss 为什么不降/);
  await msg('ou_dev', '写一下计划', 'oc_team');
  await flush();
  const dev = asked.at(-1)!;
  assert.ok(dev.member !== undefined, out.join('\n'));
  assert.match(dev.q, /整理 docs\/plan\.md（截止 周五）/);
  assert.match(dev.q, /先跑 seed 0-2/);
  const mw = hub.memberWorkspaces.get(dev.member.workspace.id)!;
  assert.equal(mw.base, 'main');
  // E1：宿主报告的用量计入
  const u = memberUsage(hub.store, t.id, 'ou_dev');
  assert.equal(u.requests, 1);
  assert.equal(u.tokens, 150);
  assert.equal(memberUsage(hub.store, t.id, 'ou_qa').tokens, 150);

  // C2：主线前进 → 下次请求前合并进来；其他成员的分支出现在上下文里
  writeFileSync(join(repo, 'owner.txt'), 'o\n');
  g('add', '.');
  g('commit', '-q', '-m', 'owner work');
  await msg('ou_dev', '继续', 'oc_team');
  await flush();
  assert.ok(existsSync(join(mw.folder, 'owner.txt')), 'main line merged into the member branch');
  assert.match(asked.at(-1)!.q, /已把主线 main 的 1 个新提交合并/);
  // 冲突：成员分支改了 README.md，主线也改了
  writeFileSync(join(mw.folder, 'README.md'), 'member\n');
  await hub.memberControls.commit(mw, 'member readme');
  writeFileSync(join(repo, 'README.md'), 'owner\n');
  g('commit', '-q', '-am', 'owner readme');
  out.length = 0;
  await msg('ou_dev', '再来', 'oc_team');
  await flush();
  assert.match(asked.at(-1)!.q, /与主线 main 有冲突/);
  assert.ok(out.some((c) => c.includes('与主线 main 有冲突') && c.includes('README.md')), out.join('\n'));
  assert.equal(readFileSync(join(mw.folder, 'README.md'), 'utf8'), 'member\n', 'member tree left as it was');
  const ext = hub.store.eventsForOwner(t.id, 0, 200).filter((e) => e.type === 'kernel.external').at(-1);
  assert.ok(ext !== undefined && String(ext.payload['title']).includes('冲突'));
  assert.equal(ext.severity, 'info', 'non-waking note for the owner');
  g('reset', '-q', '--hard', 'HEAD~1'); // 主人撤回，避免影响后面的请求

  // E2：范围。写入范围外被拒；bash 留下的范围外改动不提交、还原，回复里列出
  await msg('ou_owner', 'scope docs/', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await flush();
  const denied = await hub.tools.fs(mw.id, { op: 'write', path: 'train.py', data: 'x' });
  assert.equal(denied['ok'], false);
  assert.match(String(denied['message']), /不在这位成员能改的范围/);
  assert.equal((await hub.tools.fs(mw.id, { op: 'write', path: 'docs/ok.md', data: 'x' }))['ok'], true);
  assert.equal((await hub.tools.fs(mw.id, { op: 'read', path: 'README.md' }))['ok'], true, 'reads stay allowed');
  writeOutside = true;
  out.length = 0;
  await msg('ou_dev', '顺便改训练脚本', 'oc_team');
  await flush();
  writeOutside = false;
  assert.equal(existsSync(join(mw.folder, 'train.py')), false, 'out-of-scope file reverted');
  assert.ok(out.some((c) => c.includes('train.py') && c.includes('已还原')), out.join('\n'));
  assert.doesNotMatch(g('show', '--name-only', '--format=', 'member/alice'), /train\.py/);

  // C4：share_file 发到绑定群，署名成员；工作树外与密钥类文件拒绝
  out.length = 0;
  // 云文档带上 Markdown 引用的本地图片（只在他的工作树里找；工作树外的跳过并说明）
  mkdirSync(join(mw.folder, 'docs', 'img'), { recursive: true });
  writeFileSync(join(mw.folder, 'docs', 'img', 'fig.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  writeFileSync(join(mw.folder, 'docs', 'plan.md'), `# 计划\n![图](img/fig.png)\n<img src="../../outside.png">\n`);
  const shared = await hub.memberShare(mw.id, { path: 'docs/plan.md', as: 'doc' });
  assert.equal(shared['ok'], true);
  assert.equal(shared['images'], 1);
  assert.match(String((shared['warnings'] as string[] | undefined)?.[0]), /outside\.png skipped/);
  const att = hub.store.outbox('pending').concat(hub.store.outbox('sent')).map((o) => o.extra?.attachment).find((x) => x?.name === 'plan.md');
  assert.deepEqual(att?.images?.map((i) => [i.ref, i.name]), [['img/fig.png', 'fig.png']]);
  await flush();
  assert.ok(out.some((c) => c.includes('Alice 分享了文档')), out.join('\n'));
  writeFileSync(join(mw.folder, '.env'), 'KEY=1\n');
  assert.equal((await hub.memberShare(mw.id, { path: '.env' }))['ok'], false);
  assert.equal((await hub.memberShare(mw.id, { path: join(repo, 'README.md') }))['ok'], false);
  await assert.rejects(hub.memberShare(t.id, { path: 'docs/plan.md' }), /only for member workspaces/);

  // E1：主人设额度；超额拒绝
  await msg('ou_owner', 'quota 3req', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await flush();
  const before = asked.length;
  out.length = 0;
  await msg('ou_dev', '还有一件事', 'oc_team');
  await flush();
  assert.equal(asked.length, before, 'over the quota: the agent is not asked');
  assert.ok(out.some((c) => c.includes('今天的额度用完了')), out.join('\n'));
  out.length = 0;
  await msg('ou_owner', 'quota', 'oc_team');
  await flush();
  assert.ok(out.some((c) => c.includes('Alice') && c.includes('/3 次请求')), out.join('\n'));
  // 成员不能设额度 / 范围 / 审计（走成员的流程，不会改设置）
  await msg('ou_dev', 'quota unlimited', 'oc_team');
  await flush();
  assert.equal(hub.memberControls.quota.limits(t.id, 'ou_dev').requestsPerDay, 3);

  // E3：审计记录（私发主人）；/ao member log 的数据
  out.length = 0;
  await msg('ou_owner', 'audit', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await flush();
  const priv = out.join('\n');
  assert.match(priv, /审计：Alice/);
  assert.match(priv, /\[请求\]/);
  assert.match(priv, /\[合并主线\] merge-main/);
  assert.match(priv, /\[分享\] share_file docs\/plan\.md/);
  assert.match(priv, /\[额度\]/);
  assert.match(priv, /write train\.py → denied/);
  const log = hub.memberControls.log(t.id, 'Alice');
  assert.equal(log.member, 'ou_dev');
  assert.ok(log.entries.some((e) => e.kind === 'commit' && e.status === 'ok'));
  assert.ok(log.entries.some((e) => e.kind === 'scope' && e.summary.includes('train.py')));
});

// ---------------------------------------------------------------------------------------------
// (e) 解析

test('quota and scope arguments', () => {
  assert.deepEqual(parseQuotaArg('quota 30req'), { requestsPerDay: 30 });
  assert.deepEqual(parseQuotaArg('quota 2m'), { tokensPerDay: 2_000_000 });
  assert.deepEqual(parseQuotaArg('Quota 500k'), { tokensPerDay: 500_000 });
  assert.deepEqual(parseQuotaArg('quota 2000000'), { tokensPerDay: 2_000_000 });
  assert.deepEqual(parseQuotaArg('quota 20req 1m'), { requestsPerDay: 20, tokensPerDay: 1_000_000 });
  assert.deepEqual(parseQuotaArg('quota unlimited'), { tokensPerDay: 0, requestsPerDay: 0 });
  assert.equal(parseQuotaArg('quota default'), 'reset');
  assert.equal(parseQuotaArg('quota'), undefined);
  assert.equal(parseQuotaArg('quota 30次'), undefined, 'Chinese units are no longer understood');
  assert.deepEqual(parseScopeArg('grant dev scope design/ docs/ 7d'), ['design/', 'docs/']);
  assert.deepEqual(parseScopeArg('scope ./src/a.py, ../x /etc'), ['src/a.py', 'etc']);
  assert.deepEqual(parseScopeArg('scope all'), []);
  assert.equal(parseScopeArg('grant dev'), undefined);
  assert.equal(parseScopeArg('范围 docs/'), undefined);
  assert.equal(inScopes('docs/a/b.md', ['docs/']), true);
  assert.equal(inScopes('docs', ['docs/']), true);
  assert.equal(inScopes('docsx/a', ['docs/']), false);
  assert.equal(inScopes('README.md', ['README.md']), true);
  assert.equal(inScopes('anything', undefined), true);
});
