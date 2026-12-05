// 网关调试页（gateway.md §10 G1 验收）：GET /demo。连上本机网关，列出作业和待审批，回答审批。
// 页面不含令牌；从 <home>/gateway.json 复制 token 粘贴进来（或用 /demo#token=… 打开，片段不会发给服务器）。

export const DEMO_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>pi-always-on gateway demo</title>
<style>
  body { font: 13px/1.5 system-ui, sans-serif; margin: 24px; color: #18181b; background: #f4f4f6; }
  section { background: #fff; border: 1px solid #ececef; border-radius: 12px; padding: 16px 20px; margin-bottom: 16px; }
  h1 { font-size: 18px; margin: 0 0 12px; } h2 { font-size: 14px; margin: 0 0 8px; }
  input { width: 420px; padding: 4px 8px; } button { margin-left: 4px; }
  table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: 4px 8px; border-top: 1px solid #ececef; }
  pre { background: #f7f7f8; padding: 8px; max-height: 240px; overflow: auto; }
  .muted { color: #6b6b76; }
</style>
</head>
<body>
<h1>pi-always-on 本机网关</h1>
<section>
  <label>token <input id="token" type="password" placeholder="gateway.json 里的 token"></label>
  <button id="connect">连接</button>
  <span id="status" class="muted">未连接</span>
</section>
<section><h2>作业</h2><button id="refresh">刷新</button><table id="jobs"></table></section>
<section><h2>待审批</h2><table id="approvals"></table></section>
<section><h2>日志</h2><pre id="log"></pre></section>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const log = (line) => { $('log').textContent = new Date().toTimeString().slice(0, 8) + ' ' + line + '\\n' + $('log').textContent; };
  const text = (s) => document.createTextNode(String(s ?? ''));
  let ws, next = 1; const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++; pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
  const hash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (hash) { $('token').value = hash; history.replaceState(null, '', location.pathname); }
  function row(table, cells) {
    const tr = document.createElement('tr');
    for (const c of cells) { const td = document.createElement('td'); td.append(c instanceof Node ? c : text(c)); tr.append(td); }
    table.append(tr);
  }
  async function refresh() {
    const groups = await call('jobs.list', { limit: 50 });
    const jobs = $('jobs'); jobs.replaceChildren(); row(jobs, ['exec', 'id', '名称', '状态', '归属']);
    for (const g of groups) {
      if (g.error) row(jobs, [g.exec, '—', g.error, '', '']);
      for (const j of g.jobs) row(jobs, [g.exec, j.id, j.name ?? j.command ?? '', j.state ?? j.status ?? '', j.ownerLabel ?? j.owner ?? '']);
    }
    const list = await call('approvals.list', { status: 'pending' });
    const t = $('approvals'); t.replaceChildren(); row(t, ['id', '标题', '证据', '']);
    for (const a of list) {
      const actions = document.createElement('span');
      for (const [label, decision] of [['批准', 'approved'], ['拒绝', 'denied']]) {
        const b = document.createElement('button'); b.textContent = label;
        b.onclick = async () => { try { const r = await call('approvals.answer', { id: a.id, decision }); log(a.id + ' → ' + r.status); } catch (e) { log('answer failed: ' + e.message); } refresh(); };
        actions.append(b);
      }
      row(t, [a.id, a.title, (a.evidence ?? []).join(' · '), actions]);
    }
  }
  $('connect').onclick = () => {
    ws?.close();
    ws = new WebSocket('ws://' + location.host + '/v1');
    $('status').textContent = '连接中…';
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== undefined && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      } else if (m.method) log('notify ' + m.method + ' ' + JSON.stringify(m.params).slice(0, 200));
    };
    ws.onclose = (e) => { $('status').textContent = '已断开 (' + e.code + (e.reason ? ' ' + e.reason : '') + ')'; };
    ws.onopen = async () => {
      try {
        const hello = await call('auth.hello', { token: $('token').value, client: 'local-ui', name: 'gateway-demo' });
        await call('session.hello', { sessionId: 'ui:gateway-demo', name: '网关调试页' });
        const api = await call('api.describe');
        $('status').textContent = '已连接 · hub ' + (hello.hub.host ?? '') + ' · ' + api.methods.length + ' 个方法 · schema ' + api.schemaHash;
        await refresh();
      } catch (e) { $('status').textContent = '失败：' + e.message; }
    };
  };
  $('refresh').onclick = () => refresh().catch((e) => log(e.message));
  if (hash) $('connect').click();
})();
</script>
</body>
</html>
`;
