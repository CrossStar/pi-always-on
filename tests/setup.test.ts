import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuSetupError, type FeishuAdmin, type ScopeStatus } from '../src/runtime/setup/feishu-admin.ts';
import { OPTIONAL_SCOPES, REQUIRED_SCOPES, runSetup, scopesFromLog, type DaemonControl, type LarkCli, type RegisterAppOptions, type RegisterAppResult, type SetupOptions, type SetupUi } from '../src/runtime/setup/setup.ts';
import { blockLayout, byteCapacity, dataModuleOrder, encodeQr, formatBits, functionModules, maskApplies, renderQr, rsSyndrome, versionBits } from '../src/runtime/setup/qr.ts';
import { parseSetupArgs } from '../src/adapter/pi/setup-command.ts';
import { visibleWidth } from '@earendil-works/pi-tui';
import { setupOptionsFromFlags } from '../src/runtime/setup/cli-setup.ts';

const ALL = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES] as string[];
const OWNER = 'ou_owner123456';

interface World {
  home: string;
  log: string;
  calls: string[];
  registerOpts: RegisterAppOptions[];
  restarts: number;
  qr: string[];
  logs: string[];
}

/** 假的外部世界：飞书接口、扫码、daemon（重启时往日志里写 connected）、你在飞书里的回复（发欢迎消息后写一行 message）。 */
function world(opts: {
  register?: (o: RegisterAppOptions) => Promise<RegisterAppResult>;
  validSecrets?: Record<string, string>;
  scopes?: () => ScopeStatus;
  createGroup?: () => Promise<string>;
  reply?: boolean;
  larkCli?: LarkCli;
  confirm?: boolean;
} = {}): { w: World; deps: Parameters<typeof runSetup>[0] } {
  const home = mkdtempSync(join(tmpdir(), 'ao-setup-'));
  mkdirSync(join(home, 'logs'));
  const log = join(home, 'logs', 'daemon.log');
  const w: World = { home, log, calls: [], registerOpts: [], restarts: 0, qr: [], logs: [] };
  let t = 1_700_000_000_000;
  let running = false;
  const secrets = opts.validSecrets ?? { cli_new: 'sec_new', cli_lark: 'sec_lark', cli_old: 'sec_old' };
  const alive = new Set<string>();
  const admin = (appId: string, secret: string): FeishuAdmin => ({
    async tenantToken() {
      w.calls.push(`token:${appId}`);
      if (secrets[appId] !== secret) throw new FeishuSetupError(10014, 'app secret invalid');
      return 't-1';
    },
    async botInfo() {
      return { openId: 'ou_bot', name: 'pi 助手' };
    },
    async scopes() {
      w.calls.push('scopes');
      if (opts.scopes === undefined) return { granted: ALL, pending: [] };
      return opts.scopes();
    },
    async sendCard(type, id, title) {
      w.calls.push(`send:${type}:${id}:${title}`);
      if (opts.reply !== false && type === 'open_id') appendFileSync(log, '12:00:01 [feishu] message text in p2p: 6 chars\n');
      return 'om_1';
    },
    async createTopicGroup(owner, name) {
      w.calls.push(`group:${owner}:${name}`);
      const id = opts.createGroup === undefined ? 'oc_group1' : await opts.createGroup();
      alive.add(id);
      return id;
    },
    async chatAlive(id) {
      w.calls.push(`alive:${id}`);
      return alive.has(id);
    },
    async setOwnerMenu(owner, items) {
      w.calls.push(`menu:${owner}:${items.length}`);
    },
    async useLongConnection() {
      w.calls.push('longconn');
      throw new FeishuSetupError(99991672, 'Access denied. One of the following scopes is required: [application:application:patch]');
    },
  });
  const daemon: DaemonControl = {
    async running() {
      return running;
    },
    async restart() {
      w.restarts += 1;
      running = true;
      appendFileSync(log, `12:00:00 === pi-always-on daemon start x | home=${home} ===\n12:00:00 [feishu] connected (topics=group)\n`);
    },
  };
  const ui: SetupUi = {
    log: (stage, text) => void w.logs.push(`[${stage}] ${text}`),
    showQr: (url) => void w.qr.push(url),
    confirm: async (_q, def) => opts.confirm ?? def,
    input: async () => undefined,
  };
  const register = async (o: RegisterAppOptions): Promise<RegisterAppResult> => {
    w.registerOpts.push(o);
    o.onQRCodeReady({ url: 'https://open.feishu.cn/page/launcher?user_code=AB', expireIn: 600 });
    if (opts.register !== undefined) return opts.register(o);
    return { client_id: 'cli_new', client_secret: 'sec_new', user_info: { open_id: OWNER, tenant_brand: 'feishu' } };
  };
  return {
    w,
    deps: {
      home,
      registerApp: register,
      admin,
      daemon,
      ...(opts.larkCli === undefined ? {} : { larkCli: opts.larkCli }),
      ui,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
      env: {},
    },
  };
}

const setupOpts = (o: Partial<SetupOptions> = {}): SetupOptions => ({ mode: 'setup', groupMsg: false, ...o });
const readJson = (p: string): Record<string, any> => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>;

test('ao setup feishu: fresh setup writes secrets (600) and config with the scanned open_id, creates the topic group, keeps other config', async () => {
  const { w, deps } = world();
  writeFileSync(join(w.home, 'config.json'), JSON.stringify({ roles: ['hub', 'exec'], packs: ['research'], hub: { quietHours: { start: '23:30', end: '08:00' }, channels: { console: true } }, custom: { keep: 1 } }), { mode: 0o600 });
  writeFileSync(join(w.home, 'secrets.env'), '# mine\nOTHER_KEY=1\n', { mode: 0o600 });
  const r = await runSetup(deps, setupOpts());
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  // 扫码：新建应用、预设 + 追加的权限、菜单事件、名字带 {user}
  assert.equal(w.registerOpts.length, 1);
  const o = w.registerOpts[0]!;
  assert.equal(o.createOnly, true);
  assert.match(o.appPreset?.name ?? '', /\{user\}/);
  assert.ok(o.addons?.scopes?.tenant?.includes('im:message'));
  assert.ok(!o.addons?.scopes?.tenant?.includes('im:message:send_as_bot'), 'scopes already in the one-click preset are not repeated');
  assert.ok(!o.addons?.scopes?.tenant?.includes('im:message.group_msg'));
  assert.deepEqual(o.addons?.events?.items?.tenant, ['im.message.receive_v1', 'application.bot.menu_v6']);
  assert.deepEqual(o.addons?.callbacks?.items, ['card.action.trigger']);
  assert.equal(o.source, 'pi-always-on');
  // 凭据
  const sec = join(w.home, 'secrets.env');
  if (process.platform !== 'win32') assert.equal(statSync(sec).mode & 0o777, 0o600);
  const secText = readFileSync(sec, 'utf8');
  assert.match(secText, /^OTHER_KEY=1$/m);
  assert.match(secText, /^FEISHU_APP_ID=cli_new$/m);
  assert.match(secText, /^FEISHU_APP_SECRET=sec_new$/m);
  // 配置：主人、话题群、在场也推，其他字段原样
  const cfg = readJson(join(w.home, 'config.json'));
  assert.deepEqual(cfg['hub']['channels']['feishu'], { userOpenId: OWNER, topics: 'group', groupChatId: 'oc_group1' });
  assert.equal(cfg['hub']['channels']['console'], true);
  assert.deepEqual(cfg['hub']['quietHours'], { start: '23:30', end: '08:00' });
  assert.equal(cfg['hub']['notify']['whenPresent'], true);
  assert.deepEqual(cfg['custom'], { keep: 1 });
  assert.deepEqual(cfg['packs'], ['research']);
  // 备份
  const baks = readdirSync(w.home).filter((f) => f.includes('.bak-'));
  assert.ok(baks.some((f) => f.startsWith('config.json.bak-')) && baks.some((f) => f.startsWith('secrets.env.bak-')), baks.join(','));
  // daemon 重启一次；菜单；欢迎消息（单聊 + 群）；收到回复
  assert.equal(w.restarts, 1);
  assert.ok(w.calls.includes(`group:${OWNER}:pi 任务`));
  assert.ok(w.calls.includes(`menu:${OWNER}:5`));
  assert.ok(w.calls.some((c) => c.startsWith(`send:open_id:${OWNER}`)));
  assert.ok(w.calls.some((c) => c.startsWith('send:chat_id:oc_group1')));
  const byName = Object.fromEntries(r.checks.map((c) => [c.name, c.status]));
  assert.equal(byName['接收'], 'ok');
  assert.equal(byName['长连接'], 'ok', 'a one-click app already uses the long connection even if the patch API is not allowed');
  assert.equal(w.qr.length, 1);
});

test('ao setup feishu: re-running is idempotent (no scan, no rewrite, no restart, no new group or menu)', async () => {
  const { w, deps } = world();
  assert.equal((await runSetup(deps, setupOpts())).exitCode, 0);
  const cfgBefore = readFileSync(join(w.home, 'config.json'), 'utf8');
  const filesBefore = readdirSync(w.home).sort();
  const restarts = w.restarts;
  w.calls.length = 0;
  const r = await runSetup(deps, setupOpts());
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  assert.equal(w.registerOpts.length, 1, 'no second scan');
  assert.equal(readFileSync(join(w.home, 'config.json'), 'utf8'), cfgBefore);
  assert.deepEqual(readdirSync(w.home).sort(), filesBefore, 'no new backups');
  assert.equal(w.restarts, restarts);
  assert.ok(!w.calls.some((c) => c.startsWith('group:') || c.startsWith('menu:')), w.calls.join(','));
  assert.deepEqual(r.changed, []);
});

test('ao setup feishu: an existing notify.whenPresent is kept; group creation failure falls back to topics=thread', async () => {
  const { w, deps } = world({ createGroup: async () => Promise.reject(new FeishuSetupError(99991672, 'scope im:chat:create required')) });
  writeFileSync(join(w.home, 'config.json'), JSON.stringify({ hub: { notify: { whenPresent: false, level: 'critical' } } }));
  const r = await runSetup(deps, setupOpts());
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  const cfg = readJson(join(w.home, 'config.json'));
  assert.deepEqual(cfg['hub']['notify'], { whenPresent: false, level: 'critical' });
  assert.equal(cfg['hub']['channels']['feishu']['topics'], 'thread');
  assert.equal(cfg['hub']['channels']['feishu']['groupChatId'], undefined);
  const g = r.checks.find((c) => c.name === '话题群')!;
  assert.equal(g.status, 'warn');
  assert.match(g.detail, /单聊里的话题/);
  assert.match(g.fix ?? '', /--add-scopes/);
});

test('ao setup feishu: reuses the app lark-cli is configured with (scan once to add scopes, no createOnly)', async () => {
  const { w, deps } = world({
    larkCli: { show: async () => ({ appId: 'cli_lark', brand: 'feishu' }) },
    register: async () => ({ client_id: 'cli_lark', client_secret: 'sec_lark', user_info: { open_id: OWNER } }),
  });
  const r = await runSetup(deps, setupOpts());
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  const o = w.registerOpts[0]!;
  assert.equal(o.appId, 'cli_lark');
  assert.equal(o.createOnly, undefined);
  assert.match(readFileSync(join(w.home, 'secrets.env'), 'utf8'), /^FEISHU_APP_ID=cli_lark$/m);
  assert.ok(r.checks.find((c) => c.name === '凭据')!.detail.includes('已复用'));
  // 复用 lark-cli 的应用时长连接没法用接口确认：收到回复后算通过
  assert.equal(r.checks.find((c) => c.name === '长连接')!.status, 'ok');
});

test('ao setup feishu --check reports missing pieces and writes nothing', async () => {
  const { w, deps } = world({ scopes: () => ({ granted: ALL.filter((s) => s !== 'im:message' && s !== 'im:resource'), pending: ['im:message.group_msg'] }) });
  const cfgText = JSON.stringify({ roles: ['hub', 'exec'], hub: { channels: { feishu: { userOpenId: 'ou_placeholder', topics: 'thread' } } } });
  writeFileSync(join(w.home, 'config.json'), cfgText);
  writeFileSync(join(w.home, 'secrets.env'), 'FEISHU_APP_ID=cli_old\nFEISHU_APP_SECRET=sec_old\n', { mode: 0o600 });
  const before = readdirSync(w.home).sort();
  const r = await runSetup(deps, { mode: 'check' });
  assert.equal(r.exitCode, 1);
  const by = Object.fromEntries(r.checks.map((c) => [c.name, c]));
  assert.equal(by['凭据']!.status, 'ok');
  assert.equal(by['主人']!.status, 'fail');
  assert.equal(by['权限']!.status, 'fail');
  assert.match(by['权限']!.detail, /im:message\b/);
  assert.match(by['权限']!.detail, /im:resource/);
  assert.match(by['权限']!.fix ?? '', /ao setup feishu --add-scopes/);
  assert.equal(by['待审批']!.status, 'warn');
  assert.equal(by['话题群']!.status, 'warn');
  assert.equal(by['daemon']!.status, 'fail');
  assert.equal(readFileSync(join(w.home, 'config.json'), 'utf8'), cfgText);
  assert.deepEqual(readdirSync(w.home).sort(), before);
  assert.equal(w.registerOpts.length, 0);
  assert.equal(w.restarts, 0);
});

test('ao setup feishu --check infers missing scopes from permission errors in the daemon log when the scope API is unavailable', async () => {
  const { w, deps } = world({ scopes: () => Promise.reject(new FeishuSetupError(99991672, 'no')) as never });
  writeFileSync(join(w.home, 'config.json'), JSON.stringify({ hub: { channels: { feishu: { userOpenId: OWNER, topics: 'thread' } } } }));
  writeFileSync(join(w.home, 'secrets.env'), 'FEISHU_APP_ID=cli_old\nFEISHU_APP_SECRET=sec_old\n', { mode: 0o600 });
  writeFileSync(w.log, '10:00:00 [feishu] attachment upload failed (grant "获取与上传图片或文件资源" im:resource): feishu error 99991672: Access denied. One of the following scopes is required: [im:resource]\n');
  const r = await runSetup(deps, { mode: 'check' });
  const p = r.checks.find((c) => c.name === '权限')!;
  assert.equal(p.status, 'warn');
  assert.match(p.detail, /日志/);
  assert.match(p.detail, /im:resource/);
  assert.deepEqual(scopesFromLog('x [feishu] reaction failed (needs im:message or im:message.reactions:write_only): 99991672'), ['im:message', 'im:message.reactions:write_only']);
});

test('ao setup feishu --add-scopes scans with the app id and only the missing scopes', async () => {
  let granted = ALL.filter((s) => s !== 'im:resource' && s !== 'speech_to_text:speech');
  const { w, deps } = world({
    scopes: () => ({ granted, pending: [] }),
    register: async () => {
      granted = ALL;
      return { client_id: 'cli_old', client_secret: 'sec_old' };
    },
  });
  writeFileSync(join(w.home, 'secrets.env'), 'FEISHU_APP_ID=cli_old\nFEISHU_APP_SECRET=sec_old\n', { mode: 0o600 });
  const r = await runSetup(deps, { mode: 'add-scopes' });
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  const o = w.registerOpts[0]!;
  assert.equal(o.appId, 'cli_old');
  assert.equal(o.createOnly, undefined);
  assert.deepEqual(o.addons, { preset: false, scopes: { tenant: ['im:resource', 'speech_to_text:speech'] } });
  assert.equal(r.checks.find((c) => c.name === '权限')!.status, 'ok');
  // 都开通了：不扫码
  const again = await runSetup(deps, { mode: 'add-scopes' });
  assert.equal(again.exitCode, 0);
  assert.equal(w.registerOpts.length, 1);
});

test('ao setup feishu: access_denied / expired_token give a clear reason and a non-zero exit, nothing written', async () => {
  for (const [code, re] of [
    ['access_denied', /拒绝/],
    ['expired_token', /过期/],
  ] as const) {
    const { w, deps } = world({ register: async () => Promise.reject({ code, description: 'x' }) });
    const r = await runSetup(deps, setupOpts());
    assert.equal(r.exitCode, 1);
    assert.match(r.reason ?? '', re);
    assert.equal(existsSync(join(w.home, 'secrets.env')), false);
    assert.equal(w.restarts, 0);
  }
});

test('ao setup feishu: invalid existing credentials with --yes rescan; cancel during the scan exits 130', async () => {
  const ctl = new AbortController();
  const { w, deps } = world({
    register: async () => {
      ctl.abort();
      return Promise.reject({ code: 'abort', description: 'aborted' });
    },
  });
  writeFileSync(join(w.home, 'secrets.env'), 'FEISHU_APP_ID=cli_old\nFEISHU_APP_SECRET=wrong\n', { mode: 0o600 });
  const r = await runSetup({ ...deps, signal: ctl.signal }, setupOpts({ yes: true }));
  assert.equal(r.exitCode, 130);
  assert.equal(w.registerOpts.length, 1);
  assert.match(readFileSync(join(w.home, 'secrets.env'), 'utf8'), /wrong/, 'cancelled before anything was replaced');
});

test('ao setup feishu: no reply within the wait is a warning with a fix, not a failure', async () => {
  const { deps } = world({ reply: false });
  const r = await runSetup(deps, setupOpts({ replyTimeoutMs: 5_000 }));
  assert.equal(r.exitCode, 0);
  const c = r.checks.find((x) => x.name === '接收')!;
  assert.equal(c.status, 'warn');
  assert.match(c.fix ?? '', /长连接/);
});

test('ao setup feishu: refuses on a machine whose roles have no hub', async () => {
  const { w, deps } = world();
  writeFileSync(join(w.home, 'config.json'), JSON.stringify({ roles: ['exec'], client: { hub: { ssh: 'box' } } }));
  const r = await runSetup(deps, setupOpts());
  assert.equal(r.exitCode, 1);
  assert.match(r.reason ?? '', /hub/);
  assert.equal(w.registerOpts.length, 0);
});

test('setup flags: CLI and /ao setup feishu parse the same options', () => {
  assert.deepEqual(setupOptionsFromFlags(parseSetupArgs(['--check'])), { mode: 'check' });
  assert.deepEqual(setupOptionsFromFlags(parseSetupArgs(['--topics', 'thread', '--no-wait', '--lark-cli', 'skip'])), { mode: 'setup', larkCli: 'skip', topics: 'thread', waitReply: false });
  assert.equal(typeof setupOptionsFromFlags({ topics: 'bogus' }), 'string');
});

// ---------------------------------------------------------------------------
// 二维码

/** 从矩阵里读回码字：按放置顺序取数据模块、去掉掩码。 */
function readCodewords(qr: ReturnType<typeof encodeQr>): number[] {
  const order = dataModuleOrder(functionModules(qr.version));
  const bits: number[] = order.map(([x, y]) => (qr.modules[y]![x]! !== maskApplies(qr.mask, x, y) ? 1 : 0));
  const out: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  return out;
}

test('qr: known constants (format / version bits, capacities, sizes)', () => {
  assert.equal(formatBits('L', 0), 0x77c4); // 111011111000100
  assert.equal(formatBits('M', 0), 0x5412);
  assert.equal(versionBits(7), 0x07c94);
  assert.equal(byteCapacity(1, 'L'), 17);
  assert.equal(byteCapacity(1, 'M'), 14);
  assert.equal(byteCapacity(10, 'L'), 271);
  assert.equal(byteCapacity(40, 'L'), 2953);
  const q = encodeQr('hello');
  assert.equal(q.version, 1);
  assert.equal(q.size, 21);
  assert.equal(encodeQr('x'.repeat(18)).version, 2);
  assert.throws(() => encodeQr('x'.repeat(3000)), /too long/);
});

test('qr: round trip — format bits, payload and Reed-Solomon syndromes read back from the matrix', () => {
  for (const [text, ecc] of [
    ['https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH&from=sdk&tp=sdk', 'L'],
    ['飞书 ' + 'x'.repeat(400), 'L'],
    ['short', 'M'],
    ['m'.repeat(700), 'M'],
  ] as const) {
    const qr = encodeQr(text, { ecc });
    // 格式信息（左上角那一份）
    const bitAt = (x: number, y: number): number => (qr.modules[y]![x]! ? 1 : 0);
    const pos: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    const fmt = pos.reduce((acc, [x, y], i) => acc | (bitAt(x, y) << i), 0);
    assert.equal(fmt, formatBits(ecc, qr.mask));
    // 码字去交织，每块的 RS 校验子为 0
    const cw = readCodewords(qr);
    const { numBlocks, eccLen, shortBlockLen, numShortBlocks } = blockLayout(qr.version, ecc);
    const blocks: number[][] = Array.from({ length: numBlocks }, () => []);
    let k = 0;
    for (let i = 0; i < shortBlockLen + 1; i += 1) {
      for (let b = 0; b < numBlocks; b += 1) {
        if (i === shortBlockLen - eccLen && b < numShortBlocks) continue;
        blocks[b]!.push(cw[k++]!);
      }
    }
    for (const block of blocks) for (let i = 0; i < eccLen; i += 1) assert.equal(rsSyndrome(block, i), 0);
    const data = blocks.flatMap((b) => b.slice(0, b.length - eccLen));
    const bits = data.flatMap((byte) => [7, 6, 5, 4, 3, 2, 1, 0].map((s) => (byte >>> s) & 1));
    const read = (from: number, n: number): number => bits.slice(from, from + n).reduce((a, b) => a * 2 + b, 0);
    assert.equal(read(0, 4), 0b0100);
    const lenBits = qr.version <= 9 ? 8 : 16;
    const len = read(4, lenBits);
    const bytes = Array.from({ length: len }, (_, i) => read(4 + lenBits + i * 8, 8));
    assert.equal(Buffer.from(bytes).toString('utf8'), text);
  }
});

test('qr: terminal rendering uses half blocks with a quiet zone', () => {
  const qr = encodeQr('hello');
  const lines = renderQr(qr, { quiet: 2 });
  assert.equal(lines.length, Math.ceil((21 + 4) / 2));
  assert.ok(lines.every((l) => l.length === 25));
  assert.match(lines[0]!, /^█+$/); // 留白（深色终端上画成亮色）
});

test('feishu admin (HTTP): token, error codes, long-connection patch and topic group request bodies', async () => {
  const { httpFeishuAdmin } = await import('../src/runtime/setup/feishu-admin.ts');
  const seen: { url: string; method: string; body: any; auth: string | undefined }[] = [];
  const fake = (async (url: string, init: RequestInit) => {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    seen.push({ url, method: String(init.method), body, auth: (init.headers as Record<string, string>)['authorization'] });
    if (url.endsWith('/tenant_access_token/internal')) {
      return new Response(JSON.stringify(body.app_secret === 'good' ? { code: 0, tenant_access_token: 't-abc', expire: 7200 } : { code: 10014, msg: 'app secret invalid' }));
    }
    if (url.includes('/im/v1/chats?')) return new Response(JSON.stringify({ code: 0, data: { chat_id: 'oc_x' } }));
    return new Response(JSON.stringify({ code: 0, data: {} }));
  }) as unknown as typeof fetch;
  await assert.rejects(httpFeishuAdmin('cli_a', 'bad', fake, 'https://f').tenantToken(), (e: unknown) => e instanceof FeishuSetupError && e.code === 10014);
  const a = httpFeishuAdmin('cli_a', 'good', fake, 'https://f');
  await a.useLongConnection('cli_a', ['im.message.receive_v1'], ['card.action.trigger']);
  const patch = seen.at(-1)!;
  assert.equal(patch.method, 'PATCH');
  assert.equal(patch.url, 'https://f/open-apis/application/v7/applications/cli_a/config');
  assert.equal(patch.auth, 'Bearer t-abc');
  assert.deepEqual(patch.body, { event: { subscription_type: 'websocket', add_events: ['im.message.receive_v1'] }, callback: { callback_type: 'websocket', add_callbacks: ['card.action.trigger'] } });
  assert.equal(await a.createTopicGroup(OWNER, 'pi 任务', 'u1'), 'oc_x');
  const chat = seen.at(-1)!;
  assert.match(chat.url, /user_id_type=open_id/);
  assert.equal(chat.body.group_message_type, 'thread');
  assert.deepEqual(chat.body.user_id_list, [OWNER]);
  assert.equal(chat.body.owner_id, OWNER);
  await a.setOwnerMenu(OWNER, [{ name: '状态', eventKey: 'status' }]);
  assert.deepEqual(seen.at(-1)!.body.bot_menu.bot_menu_items[0].behaviors, [{ type: 'event_key', event_key: 'status', is_primary: true }]);
  assert.equal(seen.filter((x) => x.url.endsWith('/tenant_access_token/internal')).length, 2, 'token cached');
});

test('lark-cli runner: reads the app id from `lark-cli config show`, never the secret', { skip: process.platform === 'win32' && 'shell script' }, async () => {
  const { larkCliRunner } = await import('../src/runtime/setup/cli-setup.ts');
  const dir = mkdtempSync(join(tmpdir(), 'ao-larkcli-'));
  const bin = join(dir, 'lark-cli');
  writeFileSync(bin, '#!/bin/sh\nif [ "$1 $2" = "config show" ]; then echo \'{"profile":"default","appId":"cli_fromlark","appSecret":"****","brand":"feishu"}\'; echo "Config file path: x" >&2; exit 0; fi\nexit 3\n', { mode: 0o755 });
  assert.deepEqual(await larkCliRunner(bin).show(), { appId: 'cli_fromlark', brand: 'feishu' });
  assert.equal(await larkCliRunner(join(dir, 'missing')).show(), undefined);
});

test('qr: the create-app link (built the way the SDK builds it) fits an 80-column terminal', async () => {
  const { gzipSync } = await import('node:zlib');
  const { qrLines } = await import('../src/runtime/setup/cli-setup.ts');
  const { w, deps } = world();
  await runSetup(deps, setupOpts({ waitReply: false }));
  const o = w.registerOpts[0]!;
  // 与 @larksuiteoapi/node-sdk 的 registerApp / encodeAddons 相同：gzip + base64url
  const addons = gzipSync(Buffer.from(JSON.stringify(o.addons))).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const u = new URL('https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH');
  u.searchParams.set('from', 'sdk');
  u.searchParams.set('source', `node-sdk/${o.source}`);
  u.searchParams.set('tp', 'sdk');
  if (o.appPreset?.name !== undefined) u.searchParams.set('name', o.appPreset.name);
  u.searchParams.set('addons', addons);
  u.searchParams.set('createOnly', 'true');
  assert.ok(qrLines(u.toString(), 80) !== undefined, `QR for a ${u.toString().length}-byte link is wider than 80 columns`);
});

test('ao setup feishu --check: an optional scope covered by a broader granted scope (reactions by im:message) is not reported missing', async () => {
  const { w, deps } = world({ scopes: () => ({ granted: ALL.filter((s) => s !== 'im:message.reactions:write_only'), pending: [] }) });
  writeFileSync(join(w.home, 'secrets.env'), 'FEISHU_APP_ID=cli_old\nFEISHU_APP_SECRET=sec_old\n', { mode: 0o600 });
  const r = await runSetup(deps, { mode: 'add-scopes' });
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  assert.equal(w.registerOpts.length, 0, 'nothing missing: no scan');
});

test('ao setup feishu --add-scopes --topics chat: writes topics=chat, and after granting new scopes restarts the daemon so they take effect; topics only (nothing missing) still applies and restarts', async () => {
  let granted = ALL.filter((s) => s !== 'im:chat:create');
  const { w, deps } = world({
    scopes: () => ({ granted, pending: [] }),
    register: async () => {
      granted = ALL;
      return { client_id: 'cli_old', client_secret: 'sec_old' };
    },
  });
  writeFileSync(join(w.home, 'secrets.env'), 'FEISHU_APP_ID=cli_old\nFEISHU_APP_SECRET=sec_old\n', { mode: 0o600 });
  writeFileSync(join(w.home, 'config.json'), JSON.stringify({ roles: ['hub', 'exec'], hub: { channels: { feishu: { userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_g' } } } }));
  await deps.daemon.restart(); // daemon 在运行
  const before = w.restarts;
  const r = await runSetup(deps, { mode: 'add-scopes', topics: 'chat' });
  assert.equal(r.exitCode, 0, JSON.stringify(r.checks));
  assert.equal((readJson(join(w.home, 'config.json')) as { hub: { channels: { feishu: { topics?: string; groupChatId?: string } } } }).hub.channels.feishu.topics, 'chat');
  assert.equal((readJson(join(w.home, 'config.json')) as { hub: { channels: { feishu: { topics?: string; groupChatId?: string } } } }).hub.channels.feishu.groupChatId, 'oc_g', 'other fields kept');
  assert.equal(w.restarts, before + 1, 'restarted once');
  // 什么都不缺，只改 topics：不扫码，照样写配置并重启
  const scans = w.registerOpts.length;
  const r2 = await runSetup(deps, { mode: 'add-scopes', topics: 'group' });
  assert.equal(r2.exitCode, 0, JSON.stringify(r2.checks));
  assert.equal(w.registerOpts.length, scans);
  assert.equal((readJson(join(w.home, 'config.json')) as { hub: { channels: { feishu: { topics?: string; groupChatId?: string } } } }).hub.channels.feishu.topics, 'group');
  assert.equal(w.restarts, before + 2);
  // 没有变化：不重启
  await runSetup(deps, { mode: 'add-scopes', topics: 'group' });
  assert.equal(w.restarts, before + 2);
});

test('/ao setup feishu widget is a component, so a QR code taller than pi\'s 10-line string widget limit is shown whole; lines are clipped to the terminal width', async () => {
  const { setupWidget, SETUP_LOG_LINES } = await import('../src/adapter/pi/setup-command.ts');
  const qr = Array.from({ length: 30 }, (_, i) => `${'█'.repeat(20)}${i}`);
  const log = Array.from({ length: 20 }, (_, i) => `12:00:0${i} [权限] 第 ${i} 行`);
  const lines = setupWidget('ao setup feishu', qr, log)(undefined, undefined).render(200);
  assert.equal(lines.length, 1 + 30 + SETUP_LOG_LINES);
  assert.equal(lines[1], qr[0]);
  assert.equal(lines.at(-1), log.at(-1));
  for (const l of setupWidget('标题很长很长很长', [], [])(undefined, undefined).render(6)) assert.ok(visibleWidth(l) <= 6, l);
});
