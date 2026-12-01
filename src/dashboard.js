'use strict';

/**
 * 单文件管理面板（免费账号版）。GET /pool/panel
 */

function renderPanel() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Claude Pool · 免费账号池</title>
<style>
  :root{
    --bg:#0e1116; --card:#161b22; --line:#232a35; --txt:#e6edf3; --dim:#8b949e;
    --green:#3fb950; --yellow:#d29922; --red:#f85149; --blue:#58a6ff; --purple:#bc8cff;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--txt);
       font:14px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro SC","PingFang SC","Segoe UI",Roboto,sans-serif}
  .wrap{max-width:1180px;margin:0 auto;padding:28px 20px 60px}
  h1{font-size:20px;margin:0 0 4px;font-weight:650}
  .sub{color:var(--dim);font-size:13px;margin-bottom:22px}
  .bar{display:flex;gap:20px;flex-wrap:wrap;align-items:center;
       background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 18px;margin-bottom:20px}
  .k{color:var(--dim);font-size:12px}
  .v{font-weight:600}
  .badge{display:inline-block;padding:1px 9px;border-radius:999px;font-size:12px;font-weight:600}
  .b-green{background:rgba(63,185,80,.15);color:var(--green)}
  .b-yellow{background:rgba(210,153,34,.15);color:var(--yellow)}
  .b-red{background:rgba(248,81,73,.15);color:var(--red)}
  .b-blue{background:rgba(88,166,255,.15);color:var(--blue)}
  .b-dim{background:rgba(139,148,158,.15);color:var(--dim)}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px;position:relative}
  .card.ready{border-color:rgba(63,185,80,.35)}
  .card.cooling{border-color:rgba(210,153,34,.4)}
  .card.dead{border-color:rgba(248,81,73,.45)}
  .card.disabled{opacity:.5}
  .card h3{margin:0 0 2px;font-size:15px;display:flex;align-items:center;gap:8px}
  .note{color:var(--dim);font-size:12px;margin-bottom:12px;min-height:16px}
  .kv{display:flex;justify-content:space-between;font-size:12.5px;padding:3px 0}
  .kv .lbl{color:var(--dim)}
  .meta{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:var(--dim);margin-top:12px;
        border-top:1px solid var(--line);padding-top:10px;align-items:center}
  table{width:100%;border-collapse:collapse;font-size:12.5px}
  th{text-align:left;color:var(--dim);font-weight:500;padding:7px 10px;border-bottom:1px solid var(--line)}
  td{padding:7px 10px;border-bottom:1px solid rgba(35,42,53,.55)}
  .mono{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,monospace;font-size:12px}
  .sec-title{font-size:13px;color:var(--dim);margin:28px 0 10px;text-transform:uppercase;letter-spacing:.08em}
  .btn{background:#21262d;border:1px solid var(--line);color:var(--txt);border-radius:7px;
       padding:4px 11px;font-size:12px;cursor:pointer}
  .btn:hover{background:#2d333b}
  .btn:disabled{opacity:.4;cursor:default}
  .err{color:var(--red)}
  .hint{background:rgba(88,166,255,.08);border:1px solid rgba(88,166,255,.25);border-radius:10px;
        padding:12px 16px;font-size:12.5px;color:var(--dim);margin-bottom:18px;line-height:1.7}
  .hint b{color:var(--blue)}
</style>
</head>
<body>
<div class="wrap">
  <h1>Claude Pool</h1>
  <div class="sub">免费账号池 · 一个撞额度上限自动切下一个</div>

  <div class="hint">
    接入方式：<span class="mono">export ANTHROPIC_BASE_URL=http://127.0.0.1:8787</span>
    · <span class="mono">export ANTHROPIC_AUTH_TOKEN=pool</span> · 然后直接跑 <span class="mono">claude</span>
  </div>

  <div class="bar">
    <div><div class="k">优先使用的账号</div><div class="v" id="active">-</div></div>
    <div><div class="k">最近解冻</div><div class="v" id="relief">-</div></div>
    <div><div class="k">切号 / 请求 / 限流 / 失效</div><div class="v mono" id="stats">-</div></div>
    <div style="margin-left:auto;display:flex;gap:8px">
      <button class="btn" id="probe">检查账号</button>
      <button class="btn" id="reload">重载</button>
    </div>
  </div>

  <div class="grid" id="cards"></div>

  <div class="sec-title">事件</div>
  <table>
    <thead><tr><th style="width:170px">时间</th><th style="width:120px">类型</th>
      <th>账号 / 变化</th><th>原因</th></tr></thead>
    <tbody id="events"><tr><td colspan="4" style="color:#8b949e">暂无</td></tr></tbody>
  </table>

  <div class="sec-title">最近请求</div>
  <table>
    <thead><tr><th style="width:80px">账号</th><th>路径</th><th style="width:60px">状态</th>
      <th style="width:80px">耗时</th><th style="width:180px">tokens (in/out)</th></tr></thead>
    <tbody id="reqs"><tr><td colspan="5" style="color:#8b949e">暂无</td></tr></tbody>
  </table>
</div>

<script>
const $ = (id) => document.getElementById(id);
const dur = (s) => {
  if (s == null) return '-';
  if (s <= 0) return '现在';
  const d = Math.floor(s/86400), h = Math.floor((s%86400)/3600), m = Math.floor((s%3600)/60);
  if (d) return d + '天' + h + '小时';
  if (h) return h + '小时' + m + '分';
  if (m) return m + '分';
  return Math.floor(s) + '秒';
};
const ago = (ts) => (ts == null ? '从未' : dur(Math.floor(Date.now()/1000) - ts) + '前');

const STATUS = {
  ready:   ['b-green',  '可用'],
  cooling: ['b-yellow', '冷却中'],
  dead:    ['b-red',    '凭据失效'],
  disabled:['b-dim',    '已停用'],
};

async function tick() {
  let d;
  try { d = await (await fetch('/pool/status')).json(); } catch (e) { return; }

  $('active').textContent = d.active || '(无可用账号)';
  $('relief').textContent = d.reliefIn == null ? '-' : dur(d.reliefIn);
  $('stats').textContent = [d.stats.switches, d.stats.requests, d.stats.rateLimited, d.stats.dead].join(' / ');

  $('cards').innerHTML = d.accounts.map((a) => {
    const [cls, label] = STATUS[a.status] || ['b-dim', a.status];
    return \`
    <div class="card \${a.status}">
      <h3>\${a.name} <span class="badge \${cls}">\${label}</span></h3>
      <div class="note">\${a.email || a.orgName || ''} \${a.note ? '· ' + a.note : ''}</div>
      <div class="kv"><span class="lbl">状态</span><span>\${
        a.status === 'cooling' ? '还剩 ' + dur(a.cooldownIn) + ' 解冻'
        : a.status === 'dead' ? '<span class="err">' + (a.error || '需要重新导 cookie') + '</span>'
        : '就绪'}</span></div>
      <div class="kv"><span class="lbl">上次成功</span><span>\${ago(a.lastOk)}</span></div>
      <div class="kv"><span class="lbl">连续失败</span><span>\${a.failStreak || 0}</span></div>
      <div class="meta">
        <span>优先级 \${a.priority}</span>
        <span style="margin-left:auto"></span>
        <button class="btn" data-revive="\${a.name}" \${a.status === 'ready' ? 'disabled' : ''}>恢复</button>
      </div>
    </div>\`;
  }).join('');

  document.querySelectorAll('[data-revive]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      await fetch('/pool/revive', { method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({ name: b.dataset.revive }) });
      tick();
    };
  });

  const ev = d.events || [];
  $('events').innerHTML = ev.length ? ev.map((e) => \`<tr>
    <td class="mono">\${new Date(e.ts).toLocaleString('zh-CN')}</td>
    <td>\${e.type}</td><td class="mono">\${e.target || ''}</td><td>\${e.reason || ''}</td>
  </tr>\`).join('') : '<tr><td colspan="4" style="color:#8b949e">暂无</td></tr>';

  const rq = d.recent || [];
  $('reqs').innerHTML = rq.length ? rq.map((r) => \`<tr>
    <td>\${r.account || ''}</td>
    <td class="mono">\${r.path}</td>
    <td class="\${r.status >= 400 ? 'err' : ''}">\${r.status}</td>
    <td class="mono">\${r.ms}ms</td>
    <td class="mono">\${r.usage ? r.usage.input_tokens + '/' + r.usage.output_tokens : (r.error || '-')}</td>
  </tr>\`).join('') : '<tr><td colspan="5" style="color:#8b949e">暂无</td></tr>';
}

$('reload').onclick = tick;
$('probe').onclick = async () => {
  $('probe').disabled = true; $('probe').textContent = '检查中...';
  try { await fetch('/pool/probe', { method: 'POST' }); } catch (e) {}
  $('probe').disabled = false; $('probe').textContent = '检查账号';
  tick();
};

tick();
setInterval(tick, 2000);
</script>
</body>
</html>`;
}

module.exports = { renderPanel };
