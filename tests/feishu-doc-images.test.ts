// 云文档里的本地图片：ao_share 扫描 Markdown 的图片引用（路径规则）、hub 转给渠道、createDoc 上传并替换图片块（假的飞书客户端）；
// 云文档的分享范围（docShare）与链接卡片所在群的授权。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docImages } from '../src/adapter/pi/extension.ts';
import { createDocWith, FeishuApiError, imageSize, sameRef } from '../src/kernel/channels/feishu/api.ts';
import { FeishuChannel, feishuChannelFromConfig, MemoryFeishuStore } from '../src/kernel/channels/feishu/channel.ts';
import { HubService } from '../src/kernel/hub/service.ts';
import type { RpcPeer } from '../src/kernel/rpc/peer.ts';

type Rec = Record<string, unknown>;

/** 最小的 PNG 头（只有签名和 IHDR 的宽高，够 imageSize 读）。 */
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/**
 * 假的飞书 SDK 客户端：convert 返回 文本 t1、图片 i1（img/a.png）、图片 i2（missing.png）、引用块 q1（子块图片 i3：./c.png）、图片 i4（https://…）；
 * 插入时返回临时 → 真实块 ID；记录上传、patch、删除和插入。
 */
function fakeClient(opts: { upload?: (parentNode: string, n: number) => unknown } = {}) {
  const calls: { op: string; arg: Rec }[] = [];
  let uploads = 0;
  const blocks = [
    { block_id: 't1', block_type: 2, text: { elements: [{ text_run: { content: '正文' } }] } },
    { block_id: 'i1', block_type: 27, image: {} },
    { block_id: 'i2', block_type: 27, image: {} },
    { block_id: 'q1', block_type: 34, quote_container: {}, children: ['i3'] },
    { block_id: 'i3', block_type: 27, image: {} },
    { block_id: 'i4', block_type: 27, image: {} },
  ];
  const c = {
    docx: {
      v1: {
        document: {
          create: async (p: Rec) => (calls.push({ op: 'create', arg: p }), { code: 0, data: { document: { document_id: 'doc1' } } }),
          convert: async (p: Rec) => (
            calls.push({ op: 'convert', arg: p }),
            {
              code: 0,
              data: {
                first_level_block_ids: ['t1', 'i1', 'i2', 'q1', 'i4'],
                blocks,
                block_id_to_image_urls: [
                  { block_id: 'i1', image_url: 'img/a.png' },
                  { block_id: 'i2', image_url: 'missing.png' },
                  { block_id: 'i3', image_url: './c.png' },
                  { block_id: 'i4', image_url: 'https://example.com/x.png' },
                ],
              },
            }
          ),
        },
        documentBlockDescendant: {
          create: async (p: { data: { descendants: { block_id: string }[] } }) => (
            calls.push({ op: 'descendant', arg: p as unknown as Rec }), { code: 0, data: { block_id_relations: p.data.descendants.map((d) => ({ temporary_block_id: d.block_id, block_id: `R_${d.block_id}` })) } }
          ),
        },
        documentBlock: { patch: async (p: Rec) => (calls.push({ op: 'patch', arg: p }), { code: 0, data: {} }) },
        documentBlockChildren: {
          batchDelete: async (p: Rec) => (calls.push({ op: 'delete', arg: p }), { code: 0, data: {} }),
          create: async (p: Rec) => (calls.push({ op: 'insert', arg: p }), { code: 0, data: {} }),
        },
      },
    },
    drive: {
      v1: {
        media: {
          uploadAll: async (p: { data: Rec }) => {
            uploads += 1;
            calls.push({ op: 'upload', arg: p.data });
            if (opts.upload !== undefined) return opts.upload(String(p.data['parent_node']), uploads);
            return { file_token: `tok_${p.data['parent_node']}` };
          },
        },
        meta: { batchQuery: async () => ({ code: 0, data: { metas: [{ url: 'https://t.feishu.cn/docx/doc1' }] } }) },
      },
    },
  };
  return { c, calls };
}

const images = [
  { ref: 'img/a.png', name: 'a.png', data: png(2400, 600) },
  { ref: 'c.png', name: 'c.png', data: png(300, 200) },
];

test('createDoc: image blocks matched by ref are uploaded (docx_image under the real block, drive_route_token) and patched; missing ones become text placeholders', async () => {
  const { c, calls } = fakeClient();
  const logs: string[] = [];
  const r = await createDocWith(c, '方案', '# x', undefined, images, (l) => void logs.push(l), async () => undefined);
  assert.equal(r.documentId, 'doc1');
  assert.equal(r.url, 'https://t.feishu.cn/docx/doc1');
  const ups = calls.filter((x) => x.op === 'upload').map((x) => x.arg);
  assert.deepEqual(
    ups.map((u) => [u['parent_type'], u['parent_node'], u['file_name'], u['extra']]),
    [
      ['docx_image', 'R_i1', 'a.png', '{"drive_route_token":"doc1"}'],
      ['docx_image', 'R_i3', 'c.png', '{"drive_route_token":"doc1"}'],
    ],
  );
  assert.equal(ups[0]!['size'], images[0]!.data.byteLength);
  const patches = calls.filter((x) => x.op === 'patch').map((x) => x.arg as { path: Rec; data: { replace_image: Rec } });
  assert.deepEqual(patches[0], { path: { document_id: 'doc1', block_id: 'R_i1' }, data: { replace_image: { token: 'tok_R_i1', width: 1200, height: 300 } } });
  assert.deepEqual(patches[1]!.data.replace_image, { token: 'tok_R_i3', width: 300, height: 200 });
  // missing.png（第 3 个顶层块）与 https 图片（第 5 个）：删掉空图片块，原位置插文字
  const deletes = calls.filter((x) => x.op === 'delete').map((x) => x.arg);
  assert.deepEqual(deletes, [
    { path: { document_id: 'doc1', block_id: 'doc1' }, data: { start_index: 2, end_index: 3 } },
    { path: { document_id: 'doc1', block_id: 'doc1' }, data: { start_index: 4, end_index: 5 } },
  ]);
  const inserts = calls.filter((x) => x.op === 'insert').map((x) => x.arg as { data: { index: number; children: Rec[] } });
  assert.equal(inserts[0]!.data.index, 2);
  assert.match(JSON.stringify(inserts[0]!.data.children), /图片 missing\.png 没有找到这个本地文件/);
  assert.deepEqual(r.images, { total: 4, uploaded: 2, failed: ['missing.png', 'https://example.com/x.png'] });
});

test('createDoc: an upload failure leaves a placeholder in the parent block; a permission error stops uploads and reports the scope; 429 is retried', async () => {
  // c.png（引用块里）上传失败 → 在 R_q1 的第 0 位换成文字
  const one = fakeClient({ upload: (node) => (node === 'R_i3' ? null : { file_token: 't' }) });
  const r1 = await createDocWith(one.c, 't', 'x', undefined, images, () => undefined, async () => undefined);
  assert.deepEqual(r1.images?.failed, ['missing.png', 'c.png', 'https://example.com/x.png']);
  const del = one.calls.filter((x) => x.op === 'delete').map((x) => x.arg as { path: Rec; data: Rec });
  assert.ok(del.some((d) => d.path['block_id'] === 'R_q1' && d.data['start_index'] === 0));
  const ins = one.calls.filter((x) => x.op === 'insert').map((x) => JSON.stringify(x.arg));
  assert.ok(ins.some((s) => s.includes('R_q1') && s.includes('图片 c.png 上传失败')));

  // 缺权限：第一张就失败，后面的不再上传，结果里说明要开通的权限
  const denied = fakeClient({
    upload: () => {
      throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 99991672, msg: 'Access denied. One of the following scopes is required: [docs:document.media:upload]' } } });
    },
  });
  const logs: string[] = [];
  const r2 = await createDocWith(denied.c, 't', 'x', undefined, images, (l) => void logs.push(l), async () => undefined);
  assert.equal(denied.calls.filter((x) => x.op === 'upload').length, 1);
  assert.match(r2.images?.permission ?? '', /docs:document\.media:upload/);
  assert.equal(r2.images?.uploaded, 0);
  assert.equal(logs.filter((l) => /not permitted/.test(l)).length, 1);
  assert.ok(denied.calls.filter((x) => x.op === 'insert').some((x) => JSON.stringify(x.arg).includes('应用缺少上传权限')));

  // 429：退避后重试成功
  const sleeps: number[] = [];
  const busy = fakeClient({
    upload: (_node, n) => {
      if (n === 1) throw Object.assign(new Error('429'), { response: { status: 429, data: { code: 99991400, msg: 'request trigger frequency limit' } } });
      return { file_token: 'ok' };
    },
  });
  const r3 = await createDocWith(busy.c, 't', 'x', undefined, images, () => undefined, async (ms) => void sleeps.push(ms));
  assert.equal(r3.images?.uploaded, 2);
  assert.deepEqual(sleeps, [500]);
  assert.ok(new FeishuApiError(1, 'x', 429).status === 429);
});

test('imageSize reads PNG, GIF and JPEG headers; sameRef ignores ./ and URL encoding', () => {
  assert.deepEqual(imageSize(png(640, 480)), { width: 640, height: 480 });
  const gif = Buffer.alloc(13);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(32, 6);
  gif.writeUInt16LE(16, 8);
  assert.deepEqual(imageSize(gif), { width: 32, height: 16 });
  // SOI, APP0（长度 16）, SOF0（高 100、宽 200）
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14), Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x64, 0x00, 0xc8, 0x03]), Buffer.alloc(12)]);
  assert.deepEqual(imageSize(jpeg), { width: 200, height: 100 });
  assert.equal(imageSize(Buffer.from('not an image')), undefined);
  assert.ok(sameRef('./ui/a b.png', 'ui/a%20b.png'));
  assert.ok(!sameRef('a.png', 'b.png'));
});

test('docImages: local refs relative to the Markdown file, inside the working directory; http, ../ escapes, symlink escapes and non-images are skipped with warnings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ao-docimg-'));
  const proj = join(root, 'proj');
  mkdirSync(join(proj, 'design', 'ui'), { recursive: true });
  writeFileSync(join(proj, 'design', 'ui', 'p1.png'), png(10, 10));
  writeFileSync(join(proj, 'design', 'arch.png'), png(20, 10));
  writeFileSync(join(proj, 'design', 'notes.txt'), 'x');
  writeFileSync(join(root, 'outside.png'), png(1, 1));
  symlinkSync(join(root, 'outside.png'), join(proj, 'design', 'link.png'));
  const md = [
    '# 方案',
    '![登录页](ui/p1.png "标题")',
    '<img src="./arch.png" width="600">',
    '![远程](https://example.com/x.png) ![data](data:image/png;base64,AAAA)',
    '![逃出](../../outside.png) ![链接](link.png) ![不存在](nope.png) ![文本](notes.txt)',
    '```',
    '![代码里的](ui/p1.png-in-code.png)',
    '```',
    '![重复](ui/p1.png)',
  ].join('\n');
  const r = await docImages(proj, join(proj, 'design', 'plan.md'), md);
  assert.deepEqual(r.images.map((i) => [i.ref, i.name, i.data.byteLength]), [
    ['ui/p1.png', 'p1.png', 33],
    ['./arch.png', 'arch.png', 33],
  ]);
  assert.equal(r.warnings.length, 4);
  assert.match(r.warnings.join('\n'), /\.\.\/\.\.\/outside\.png skipped: only files inside the working directory/);
  assert.match(r.warnings.join('\n'), /link\.png skipped: only files inside the working directory/);
  assert.match(r.warnings.join('\n'), /nope\.png skipped: no such file/);
  assert.match(r.warnings.join('\n'), /notes\.txt skipped: only png/);
  assert.ok(!r.warnings.join('\n').includes('in-code'));
});

function docApi(opts: { chatOf?: string } = {}) {
  const calls: string[] = [];
  let gotImages: unknown;
  const api = {
    sendMessage: async (_t: string, to: string, _m: string, content: string) => (calls.push(`send:${to}:${content.includes('云文档') ? 'link' : 'card'}${content.includes('张图片没能放进文档') ? ':note' : ''}`), `om_${calls.length}`),
    replyMessage: async (id: string) => (calls.push(`reply:${id}`), `om_${calls.length}`),
    patchMessage: async () => undefined,
    urgentApp: async () => undefined,
    startWs: async () => undefined,
    close: async () => undefined,
    getMessage: async () => ({ messageType: 'text', content: '{}', ...(opts.chatOf === undefined ? {} : { chatId: opts.chatOf }) }),
    createDoc: async (_title: string, _md: string, _folder: string | undefined, imgs: unknown) => {
      gotImages = imgs;
      calls.push('doc');
      return { documentId: 'doc9', url: 'https://t.feishu.cn/docx/doc9', images: { total: 2, uploaded: 1, failed: ['b.png'] } };
    },
    grantDoc: async (id: string, type: string, member: string, perm: string) => void calls.push(`grant:${id}:${type}:${member}:${perm}`),
    setDocPublic: async (id: string, mode: string) => void calls.push(`public:${id}:${mode}`),
  };
  return { api, calls, images: () => gotImages };
}

test('doc share: the chat the link card goes to is granted view (logged); docShare tenant/anyone sets the public permission; private chats grant only the owner; docs are remembered', async () => {
  // 绑定群的任务：链接卡片发到那个群 → 那个群可阅读；docShare=anyone
  const a = docApi();
  const logs: string[] = [];
  const store = new MemoryFeishuStore();
  const ch = feishuChannelFromConfig({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics', docShare: 'anyone' }, { api: a.api as never, store, log: (l) => void logs.push(l) });
  ch.bindChat('t_1', 'oc_team');
  await ch.send({ severity: 'info', title: '分享', body: '', taskKey: 't_1', attachment: { name: 'plan.md', text: '# x', as: 'doc', images: [{ ref: 'a.png', name: 'a.png', data: Buffer.from('PNG').toString('base64') }] } });
  assert.deepEqual(a.calls, ['send:oc_team:card', 'doc', 'grant:doc9:openid:ou_me:full_access', 'grant:doc9:openchat:oc_team:view', 'public:doc9:anyone', 'send:oc_team:link:note']);
  assert.deepEqual((a.images() as { ref: string; data: Buffer }[]).map((i) => [i.ref, i.data.toString()]), [['a.png', 'PNG']]);
  assert.ok(logs.some((l) => /doc doc9: chat oc_team can view/.test(l)));
  assert.deepEqual(JSON.parse(store.get('doc:doc9')!).chat, 'oc_team');
  assert.deepEqual(JSON.parse(store.get('doc:index')!), ['doc9']);

  // 话题群里回复某条消息：授权那条消息所在的群（已知的群）
  const b = docApi({ chatOf: 'oc_topics' });
  const chB = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics', docShare: 'tenant' }, { api: b.api as never, log: () => undefined });
  await chB.send({ severity: 'info', title: '回复', body: '', replyTo: 'om_root', attachment: { name: 'r.md', text: 'x', as: 'doc' } });
  assert.ok(b.calls.includes('grant:doc9:openchat:oc_topics:view'));
  assert.ok(b.calls.includes('public:doc9:tenant'));

  // 单聊（topics=off，没有绑定群）：只给主人授权，并记一行日志；docShare 默认 chat 不改公开设置
  const c = docApi();
  const logsC: string[] = [];
  const chC = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: c.api as never, log: (l) => void logsC.push(l) });
  await chC.send({ severity: 'info', title: '私人', body: '', taskKey: 't_9', attachment: { name: 'p.md', text: 'x', as: 'doc' } });
  assert.deepEqual(c.calls.filter((x) => x.startsWith('grant') || x.startsWith('public')), ['grant:doc9:openid:ou_me:full_access']);
  assert.ok(logsC.some((l) => /private chat; only the owner/.test(l)));

  // 群授权失败：记日志，文档照常发出
  const d = docApi();
  (d.api as Rec)['grantDoc'] = async (_id: string, type: string) => {
    if (type === 'openchat') throw new Error('bot not in chat');
  };
  const logsD: string[] = [];
  const chD = new FeishuChannel({ userOpenId: 'ou_me', topics: 'group', groupChatId: 'oc_topics' }, { api: d.api as never, log: (l) => void logsD.push(l) });
  await chD.send({ severity: 'info', title: 'x', body: '', taskKey: 't_2', attachment: { name: 'p.md', text: 'x', as: 'doc' } });
  assert.ok(logsD.some((l) => /could not grant chat oc_topics view/.test(l)));
  assert.ok(d.calls.at(-1)!.startsWith('reply:'), 'the link card is still posted in the task topic');
  assert.throws(() => feishuChannelFromConfig({ userOpenId: 'ou_me', docShare: 'public' }, { api: a.api as never }), /docShare/);
});

test('session.share passes images (as=doc) through the hub to the channel; bad image params are refused', async () => {
  const a = docApi();
  const ch = new FeishuChannel({ userOpenId: 'ou_me', topics: 'off' }, { api: a.api as never, log: () => undefined });
  const hub = new HubService({ dbPath: join(mkdtempSync(join(tmpdir(), 'ao-shareimg-')), 'hub.db'), execs: {}, defaultExec: 'none', channels: [ch], packs: [], reports: { daily: null, weekly: null } });
  const h = hub.handlers();
  const peer = { state: new Map<string, unknown>(), notify: () => undefined, once: () => peer, on: () => peer, isClosed: false } as unknown as RpcPeer;
  try {
    await hub.start();
    await h.get('session.hello')!({ sessionId: 's1', user: 'u', presence: 'present' }, { peer });
    const md = Buffer.from('# x\n![a](a.png)').toString('base64');
    await h.get('session.share')!({ name: 'plan.md', data: md, as: 'doc', images: [{ ref: 'a.png', name: 'a.png', data: Buffer.from('IMG').toString('base64') }] }, { peer });
    await hub.tick(Date.now());
    assert.deepEqual((a.images() as { ref: string; data: Buffer }[]).map((i) => [i.ref, i.data.toString()]), [['a.png', 'IMG']]);
    await assert.rejects(async () => h.get('session.share')!({ name: 'plan.md', data: md, as: 'doc', images: [{ ref: 'a.png' }] }, { peer }), /ref, name and data/);
  } finally {
    await hub.close();
  }
});
