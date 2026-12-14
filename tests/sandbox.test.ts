// 群成员“开发”权限（docs/feishu.md §6.6）：bwrap 沙箱里的命令、成员的 git 工作树、hub 的路径与命令策略、宿主的成员对话。
// (a) 沙箱（Linux 且 bwrap 可用时）：能写工作树，看不到工作树外的文件和主人的 HOME，没有网络，进程号空间独立；
// (b) bwrap 不可用（注入假的探测）时拒绝，绝不退回到不加沙箱的 shell；
// (c) hub：开发成员的消息 → 建工作树、ask 带上成员信息、回答后改动提交到 member/<slug>；策略只放行工作树、拒绝 web 与领域操作；
//     任务不在主人电脑上 → 拒绝说明；
// (d) 宿主：成员对话的工具带着成员工作区 ID，越界路径被 hub 拒绝，写入落在工作树里。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { AgentShells, agentToolHandlers } from '../src/kernel/exec/agent-tools.ts';
import { defaultSandboxProbe, SANDBOX_HOME_DIR } from '../src/kernel/exec/sandbox.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import { inProcessOpener } from '../src/kernel/hub/peers.ts';
import { memberSlug } from '../src/kernel/hub/member-workspaces.ts';
import { agentOps, inProcessAgentHubApi } from '../src/runtime/agent-hub-api.ts';
import { createAgentHost } from '../src/agent-host/host.ts';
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

const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

async function run(shells: AgentShells, p: Rec): Promise<{ start: Rec; text: string; exitCode?: number }> {
  const start = (await shells.start(p)) as Rec;
  if (start['ok'] !== true) return { start, text: '' };
  let text = '';
  for (;;) {
    const r = await shells.poll({ id: start['id'], waitMs: 2_000 });
    text += String(r['text'] ?? '');
    if (r['done'] === true) return { start, text, ...(typeof r['exitCode'] === 'number' ? { exitCode: r['exitCode'] } : {}) };
  }
}

function fakePeer(): { peer: RpcPeer } {
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  return { peer };
}

function gitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'ao-sbx-repo-'));
  const g = (...args: string[]): void => void execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# 项目\n');
  g('add', '.');
  g('-c', 'user.name=owner', '-c', 'user.email=o@x', 'commit', '-q', '-m', 'init');
  return repo;
}

// ---------------------------------------------------------------------------------------------
// (a) 沙箱本身

test('sandboxed shell: writes inside the root; the home folder, other folders, the network and other processes are invisible', { skip: NO_SANDBOX }, async () => {
  const shells = new AgentShells();
  cleanups.push(() => shells.close());
  const root = mkdtempSync(join(tmpdir(), 'ao-sbx-root-'));
  const other = mkdtempSync(join(tmpdir(), 'ao-sbx-other-'));
  writeFileSync(join(other, 'secret.txt'), 'top secret');
  // 宿主机上监听一个端口：沙箱里连不上（独立的网络命名空间）
  const server = createServer((s) => s.end('hello'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  const port = (server.address() as AddressInfo).port;
  const sandbox = { root };
  const p = (command: string): Rec => ({ cwd: root, roots: [root], command, timeoutMs: 30_000, sandbox });

  const w = await run(shells, p('echo inside > made.txt && echo "HOME=$HOME" && pwd'));
  assert.equal(w.exitCode, 0, w.text);
  assert.equal(w.start['sandbox'], true);
  assert.equal(readFileSync(join(root, 'made.txt'), 'utf8'), 'inside\n');
  assert.match(w.text, new RegExp(`HOME=${join(root, SANDBOX_HOME_DIR).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  const r = await run(shells, p(`cat ${join(other, 'secret.txt')}`));
  assert.notEqual(r.exitCode, 0, 'a file outside the root is not readable');
  assert.doesNotMatch(r.text, /top secret/);

  // 主人的 HOME：只剩通往工作树的路径（工作树不在 HOME 下时根本不存在）
  const home = homedir();
  const ls = await run(shells, p(`ls -A ${home} 2>/dev/null; true`));
  const visible = ls.text.split('\n').filter((x) => x !== '');
  const onPath = root.startsWith(home + sep) ? [root.slice(home.length + 1).split(sep)[0]!] : [];
  assert.deepEqual(visible.filter((x) => !onPath.includes(x)), [], `home entries leaked: ${visible.join(', ')}`);
  const realHome = readdirSync(home).filter((x) => !onPath.includes(x));
  for (const x of realHome.slice(0, 20)) assert.ok(!visible.includes(x));

  const net = await run(shells, p(`(exec 3<>/dev/tcp/127.0.0.1/${port} && echo CONNECTED) 2>&1; cat /proc/net/dev | tail -n +3 | cut -d: -f1 | tr -d ' '`));
  assert.doesNotMatch(net.text, /CONNECTED/);
  assert.deepEqual(net.text.split('\n').filter((x) => /^[a-z0-9]+$/.test(x)), ['lo'], 'only the loopback interface');

  const ps = await run(shells, p(`ls /proc | grep -E '^[0-9]+$' | wc -l; test -e /proc/${process.pid} && echo SEES_PARENT; true`));
  assert.ok(Number(ps.text.trim().split('\n')[0]) < 10, `process list not isolated: ${ps.text}`);
  assert.doesNotMatch(ps.text, /SEES_PARENT/);

  const env = await run(shells, p('env'));
  assert.doesNotMatch(env.text, /^PI_AO_HOME=|^SSH_AUTH_SOCK=/m);
  assert.match(env.text, /^PATH=\/usr\/local\/bin:\/usr\/bin:\/bin$/m);
});

// ---------------------------------------------------------------------------------------------
// (b) 不可用时拒绝

test('sandbox unavailable (injected probe) or too broad a root: refused, never run unsandboxed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-sbx-noop-'));
  let probed = 0;
  const shells = new AgentShells({ sandboxProbe: () => (probed++, { ok: false, reason: '这台电脑不允许非特权用户命名空间' }) });
  cleanups.push(() => shells.close());
  const r = (await shells.start({ cwd: root, roots: [root], command: 'echo ran > ran.txt', sandbox: { root } })) as Rec;
  assert.equal(r['ok'], false);
  assert.equal(r['code'], 'sandbox_unavailable');
  assert.match(String(r['message']), /非特权用户命名空间/);
  assert.equal(probed, 1);
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(existsSync(join(root, 'ran.txt')), false, 'nothing ran');
  // 失败的探测不缓存（装上 bwrap 后不用重启）
  await shells.start({ cwd: root, roots: [root], command: 'true', sandbox: { root } });
  assert.equal(probed, 2);
  // 根目录不能是 HOME、/ 或 HOME 的上级
  const ok = new AgentShells({ sandboxProbe: () => ({ ok: true, bwrap: '/nonexistent/bwrap' }) });
  for (const bad of [homedir(), '/']) {
    const b = await ok.start({ cwd: bad, roots: [bad], command: 'true', sandbox: { root: bad } });
    assert.equal(b['code'], 'permission_denied', bad);
  }
  // cwd 必须在沙箱根目录里（roots 由 sandbox.root 决定，不认调用方给的）
  const outside = mkdtempSync(join(tmpdir(), 'ao-sbx-out-'));
  const c = await ok.start({ cwd: outside, roots: [outside, root], command: 'true', sandbox: { root } });
  assert.equal(c['code'], 'permission_denied');
});

test('member slugs are ASCII-safe', () => {
  assert.equal(memberSlug('Alice Wang', 'ou_1'), 'alice-wang');
  assert.equal(memberSlug('张三', 'ou_abcDEF1234567'), 'm-def1234567');
  assert.match(memberSlug('李', ''), /^member$/);
});

// ---------------------------------------------------------------------------------------------
// (c) hub：路由、工作树、策略；(d) 宿主的成员对话

async function setupHub(shells: AgentShells): Promise<{
  hub: HubService;
  out: string[];
  msg: (sender: string, text: string, chat: string, extra?: Rec) => Promise<void>;
  flush: () => Promise<void>;
  call: <T = Rec>(m: string, p?: unknown) => Promise<T>;
}> {
  const { FeishuChannel } = await import('../src/kernel/channels/feishu/channel.ts');
  const out: string[] = [];
  let handlers: { onMessage(e: unknown): Promise<void> } | undefined;
  const api = {
    sendMessage: async (_t: string, _to: string, _m: string, content: string) => (out.push(content), `om_${out.length}`),
    replyMessage: async (_m: string, _t: string, content: string) => (out.push(content), `om_${out.length}`),
    patchMessage: async (_id: string, content: string) => void out.push(content),
    urgentApp: async () => undefined,
    startWs: async (h: typeof handlers) => void (handlers = h),
    close: async () => undefined,
  };
  const ch = new FeishuChannel({ userOpenId: 'ou_owner', topics: 'group', groupChatId: 'oc_private' }, { api: api as never, log: () => undefined });
  // 只要 exec 的 agent 原语（文件、命令、沙箱）；事件订阅给个空实现
  const execHandlers = (sh: AgentShells): ReturnType<typeof agentToolHandlers> => {
    const m = agentToolHandlers(sh);
    m.set('events.subscribe', () => ({ ok: true }));
    return m;
  };
  const gpuShells = new AgentShells();
  cleanups.push(() => gpuShells.close());
  const hub = new HubService({
    dbPath: join(mkdtempSync(join(tmpdir(), 'ao-sbx-hub-')), 'hub.db'),
    execs: { local: inProcessOpener(execHandlers(shells), 'local'), gpu: inProcessOpener(execHandlers(gpuShells), 'gpu') },
    defaultExec: 'local',
    localExec: 'local',
    channels: [ch],
    packs: [],
    agentEnabled: true,
    handoffGraceMs: 0,
    reports: { daily: null, weekly: null },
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

test('hub: a 开发 member gets a worktree on member/<slug>; ask carries the member; changes are committed to the branch; policy confines paths, denies web and job actions; non-local tasks refused', { skip: HAS_GIT ? false : 'git not installed' }, async () => {
  // 沙箱用假的探测（不可用）：hub 的命令请求必须带 sandbox 并被拒绝，而不是在沙箱外运行
  const shells = new AgentShells({ sandboxProbe: () => ({ ok: false, reason: 'fake: no bwrap' }) });
  cleanups.push(() => shells.close());
  const { hub, out, msg, flush, call } = await setupHub(shells);
  const repo = gitRepo();
  const t = await call<{ id: string }>('tasks.create', { title: '消融', project: repo });
  const asked: { owner: string; q: string; member?: MemberAsk }[] = [];
  hub.agent = {
    status: () => ({}),
    ask: async (owner, q, opts) => {
      asked.push({ owner, q, ...(opts?.member === undefined ? {} : { member: opts.member }) });
      // 模拟 agent 在工作树里改了文件
      if (opts?.member !== undefined) {
        writeFileSync(join(opts.member.workspace.folder, 'fix.py'), 'print(1)\n');
        writeFileSync(join(opts.member.workspace.folder, SANDBOX_HOME_DIR, '.bash_history'), 'ls\n');
      }
      return '已修好。';
    },
  };
  await msg('ou_owner', 'bind 消融', 'oc_team');
  await msg('ou_owner', 'grant dev', 'oc_team', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  await flush();
  assert.ok(out.some((c) => c.includes('已授权开发')), out.join('\n'));
  await msg('ou_dev', '把 fix.py 补上', 'oc_team');
  await flush();
  const m = asked.at(-1)?.member;
  assert.ok(m !== undefined, out.join('\n'));
  assert.equal(asked.at(-1)!.owner, t.id);
  assert.equal(m.name, 'Alice');
  assert.equal(m.workspace.branch, 'member/alice');
  assert.equal(m.workspace.folder, `${repo}-member-alice`);
  assert.match(m.workspace.id, /^mw_/);
  assert.ok(existsSync(join(m.workspace.folder, 'README.md')), 'worktree checked out');
  assert.equal(existsSync(join(repo, 'fix.py')), false, "the owner's working tree is untouched");
  const log = execFileSync('git', ['-C', repo, 'log', 'member/alice', '-1', '--format=%an|%s', '--name-only'], { encoding: 'utf8' });
  assert.match(log, /^Alice\|Alice：把 fix\.py 补上/);
  assert.match(log, /fix\.py/);
  assert.doesNotMatch(log, new RegExp(SANDBOX_HOME_DIR));
  assert.ok(out.some((c) => c.includes('已修好') && c.includes('member/alice')), 'answer and commit note go to the group');
  const note = hub.store.eventsForOwner(t.id, 0, 50).filter((e) => e.type === 'kernel.user.message').at(-1)!;
  assert.equal(note.payload['member'], true, 'owner gets a non-waking note');
  // 第二条消息复用同一个工作区
  await msg('ou_dev', '再看看', 'oc_team');
  await flush();
  assert.equal(asked.at(-1)?.member?.workspace.id, m.workspace.id);

  // 策略：只有工作树
  const id = m.workspace.id;
  const tools = hub.tools;
  assert.equal((await tools.fs(id, { op: 'read', path: 'README.md' }))['ok'], true);
  for (const bad of ['/etc/passwd', join(repo, 'README.md'), '../x', '~/.ssh/id_rsa']) {
    const r = await tools.fs(id, { op: 'read', path: bad });
    assert.equal(r['ok'], false, bad);
    assert.equal(r['code'], 'permission_denied', bad);
  }
  assert.deepEqual(tools.roots(id).roots, [m.workspace.folder], 'no extraRoots');
  assert.equal((await tools.fs(id, { op: 'write', path: 'new.txt', data: 'x' }))['ok'], true);
  const web = await tools.web(id, { op: 'search', query: 'x' });
  assert.equal(web['ok'], false);
  assert.match(String(web['message']), /不能联网/);
  // 命令：带着 sandbox 请求；沙箱不可用时失败，不在沙箱外运行
  const sh = await tools.shell(id, { op: 'start', command: 'echo ran > ran.txt' });
  assert.equal(sh['status'], 'failed');
  assert.match(String(sh['text']), /fake: no bwrap/);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(existsSync(join(m.workspace.folder, 'ran.txt')), false);
  // 伪造的 ID 不认
  await assert.rejects(tools.fs('mw_forged', { op: 'read', path: 'README.md' }), /unknown member workspace/);
  // 领域操作（提交作业等）拒绝
  const ops = agentOps(hub);
  await assert.rejects(ops.wsAct({ task: id, action: { kind: 'run.submit', name: 'x', category: 'analysis', command: 'ls' } as never }), /请找任务主人提交/);
  await assert.rejects(ops.wsBatch({ task: id, batch: {} as never }), /请找任务主人提交/);
  // 成员列表里有工作树分支
  out.length = 0;
  await msg('ou_owner', 'members', 'oc_team');
  await flush();
  assert.ok(out.some((c) => c.includes('member/alice')), out.join('\n'));

  // 任务不在主人电脑上：拒绝
  const remoteProject = mkdtempSync(join(tmpdir(), 'ao-sbx-remote-'));
  await call('tasks.create', { title: '远程', project: remoteProject, exec: 'gpu' });
  await msg('ou_owner', 'bind 远程', 'oc_remote');
  await msg('ou_owner', 'grant dev', 'oc_remote', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  out.length = 0;
  const before = asked.length;
  await msg('ou_dev', '改一下代码', 'oc_remote');
  await flush();
  assert.equal(asked.length, before, 'agent not asked');
  assert.ok(out.some((c) => c.includes('开发权限目前只支持项目在主人电脑上的任务')), out.join('\n'));
  // 不是 git 仓库：拒绝
  const plain = mkdtempSync(join(tmpdir(), 'ao-sbx-plain-'));
  await call('tasks.create', { title: '普通', project: plain });
  await msg('ou_owner', 'bind 普通', 'oc_plain');
  await msg('ou_owner', 'grant dev', 'oc_plain', { mentions: [{ openId: 'ou_dev', name: 'Alice' }] });
  out.length = 0;
  await msg('ou_dev', '改一下代码', 'oc_plain');
  await flush();
  assert.equal(asked.length, before);
  assert.ok(out.some((c) => c.includes('不是 git 仓库')), out.join('\n'));
});

test('host: the member conversation uses pi file and command tools locked to the worktree (hub policy), without web tools', { skip: HAS_GIT ? false : 'git not installed' }, async () => {
  const shells = new AgentShells();
  cleanups.push(() => shells.close());
  const { hub, msg, flush, call, out } = await setupHub(shells);
  const repo = gitRepo();
  await call('tasks.create', { title: '主机', project: repo });
  const faux = fauxProvider({ models: [{ id: 'chat-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const host = createAgentHost({ storageDir: join(tmpdir(), 'ao-sbx-agent'), models: { default: { model: 'faux/chat-1' } } }, inProcessAgentHubApi(hub), { models, storage: 'memory', retry: { maxRetries: 0 } });
  await host.start();
  cleanups.push(() => host.close());
  hub.agent = { status: () => ({}), ask: (o, q, opts) => host.ask(o, q, opts) };
  const toolUse = { stopReason: 'toolUse' as const };
  const seen: string[] = [];
  let offered: string[] = [];
  let keys = '';
  const last = (c: unknown): string => JSON.stringify((c as { messages: unknown[] }).messages.at(-1));
  faux.setResponses([
    (context) => {
      // 工具清单在系统条目里（toolsAdded）
      const all = JSON.stringify(context);
      offered = [...all.matchAll(/\\"name\\":\\"([a-z_]+)\\"/g)].map((x) => x[1]!);
      if (offered.length === 0) offered = [...all.matchAll(/"name":"([a-z_]+)"/g)].map((x) => x[1]!);
      keys = all.slice(0, 400);
      keys = Object.keys(context as object).join(',') + JSON.stringify((context as Rec)['tools'] ?? null).slice(0, 300);
      return fauxAssistantMessage(fauxToolCall('read', { path: join(repo, 'README.md') }), toolUse);
    },
    (c) => (seen.push(last(c)), fauxAssistantMessage(fauxToolCall('write', { path: 'notes.md', content: '成员的笔记\n' }), toolUse)),
    (c) => (seen.push(last(c)), fauxAssistantMessage(fauxToolCall('bash', { command: 'echo boxed > boxed.txt; cat /etc/hostname >/dev/null; echo done' }), toolUse)),
    (c) => (seen.push(last(c)), fauxAssistantMessage('已写好笔记。')),
  ]);
  await msg('ou_owner', 'bind 主机', 'oc_host');
  await msg('ou_owner', 'grant dev', 'oc_host', { mentions: [{ openId: 'ou_bob', name: 'Bob' }] });
  await msg('ou_bob', '写个笔记', 'oc_host');
  await flush();
  const folder = `${repo}-member-bob`;
  assert.ok(offered.includes('read') && offered.includes('bash') && offered.includes('write'), offered.join(',') + keys);
  assert.ok(!offered.includes('web_search') && !offered.includes('web_fetch') && !offered.includes('ws_run'), offered.join(','));
  assert.match(seen[0]!, /outside the workspace folder/, "the owner's working tree is out of reach");
  assert.equal(readFileSync(join(folder, 'notes.md'), 'utf8'), '成员的笔记\n');
  assert.equal(existsSync(join(repo, 'notes.md')), false);
  if (NO_SANDBOX === false) {
    assert.equal(readFileSync(join(folder, 'boxed.txt'), 'utf8'), 'boxed\n');
  } else {
    assert.match(seen[2]!, /bwrap|bubblewrap|沙箱|Linux/);
    assert.equal(existsSync(join(folder, 'boxed.txt')), false);
  }
  assert.ok(out.some((c) => c.includes('已写好笔记')), out.join('\n'));
  const files = execFileSync('git', ['-C', repo, 'show', '--name-only', '--format=', 'member/bob'], { encoding: 'utf8' });
  assert.match(files, /notes\.md/);
});
