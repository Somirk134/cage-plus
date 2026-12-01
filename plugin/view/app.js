// cage-scheduler 视图：通过 postMessage JSON-RPC 调用本插件的 MCP 工具。
const waiting = new Map();
let nextId = 1;
let initialized = false;
let theme = { scheme: 'dark', tokens: {} };

function request(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}

window.addEventListener('message', (event) => {
  const message = event.data;
  if (event.source !== window.parent || !message || message.jsonrpc !== '2.0') return;
  if (message.method === 'ui/themeChanged') {
    theme = message.params || theme;
    applyTheme();
    return;
  }
  if (message.method === 'ui/visibilityChanged') {
    const visible = !message.params || message.params.visible !== false;
    if (visible) refresh();
    return;
  }
  const pending = waiting.get(message.id);
  if (!pending) return;
  waiting.delete(message.id);
  if (message.error) pending.reject(new Error(message.error.message || '请求失败'));
  else pending.resolve(message.result);
});

async function callTool(name, args = {}) {
  if (!initialized) {
    await request('ui/initialize', { protocolVersion: 1 });
    initialized = true;
  }
  const r = await request('tools/call', { name, arguments: args });
  if (r.isError) throw new Error(r.content?.[0]?.text || '工具调用失败');
  return r.structuredContent ?? JSON.parse(r.content?.[0]?.text || 'null');
}

async function notify(message, tone = 'info') {
  try { await request('ui/notify', { message, tone }); } catch { /* ignore */ }
}

async function confirmBox(title, message, danger = false) {
  try {
    const r = await request('ui/confirm', { title, message, danger });
    return r.confirmed === true;
  } catch { return false; }
}

function $(id) { return document.getElementById(id); }
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

const STATUS = {
  ready: ['ready', '可用'],
  cooling: ['cooling', '冷却中'],
  dead: ['dead', '凭据失效'],
  disabled: ['disabled', '已停用'],
};

function dur(sec) {
  if (sec == null) return '';
  if (sec <= 0) return '现在';
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d}天${h}时`;
  if (h) return `${h}时${m}分`;
  if (m) return `${m}分`;
  return `${Math.floor(sec)}秒`;
}

function render(data) {
  // 连接信息
  const conn = data.connection;
  if (conn) {
    $('conn').hidden = false;
    $('conn-error').hidden = true;
    $('conn-base').textContent = conn.base_url;
    $('conn-anthropic').textContent = conn.env_anthropic;
    $('conn-openai').textContent = conn.env_openai;
    $('proxy-dot').classList.add('ok');
    $('proxy-dot').classList.remove('bad');
  } else {
    $('conn').hidden = true;
    if (data.proxy && data.proxy.error) {
      $('conn-error').hidden = false;
      $('conn-error-text').textContent = data.proxy.error;
    }
    $('proxy-dot').classList.add('bad');
    $('proxy-dot').classList.remove('ok');
  }

  // 统计
  const st = data.stats || {};
  $('stats').hidden = false;
  $('st-switch').textContent = st.switches ?? 0;
  $('st-request').textContent = st.requests ?? 0;
  $('st-limited').textContent = st.rateLimited ?? 0;
  $('st-dead').textContent = st.dead ?? 0;
  $('st-reject').textContent = st.rejects ?? 0;

  // 账号列表
  const list = data.accounts || [];
  $('accounts').innerHTML = '';
  $('empty').hidden = list.length > 0;

  for (const a of list) {
    const [cls, label] = STATUS[a.status] || ['ready', a.status];
    const card = el('article', `card ${cls}`);
    const head = el('header', 'card-head');
    head.appendChild(el('span', `badge b-${cls}`, label));
    head.appendChild(el('h3', 'card-name', a.name));
    if (a.active) head.appendChild(el('span', 'badge b-active', '使用中'));

    const meta = el('div', 'card-meta');
    meta.appendChild(el('span', null, a.email || a.orgName || a.orgUuid || ''));
    meta.appendChild(el('span', 'dim', a.note ? `· ${a.note}` : ''));

    const body = el('div', 'card-body');
    const statusLine = el('div', 'kv');
    statusLine.appendChild(el('span', 'lbl', '状态'));
    statusLine.appendChild(el('span', 'val', statusText(a)));
    body.appendChild(statusLine);

    if (a.status === 'cooling') {
      const cd = el('div', 'kv');
      cd.appendChild(el('span', 'lbl', '解冻'));
      cd.appendChild(el('span', 'val', dur(a.cooldownIn)));
      body.appendChild(cd);
    }

    const err = el('div', 'kv');
    err.appendChild(el('span', 'lbl', '上次成功'));
    err.appendChild(el('span', 'val', a.lastOk ? ago(a.lastOk) : '从未'));
    body.appendChild(err);

    const foot = el('div', 'card-actions');
    const btnSwitch = el('button', 'mini-btn', '切到此处');
    btnSwitch.disabled = a.active || a.status === 'disabled';
    btnSwitch.onclick = () => doSwitch(a.name);
    const btnRevive = el('button', 'mini-btn', '恢复');
    btnRevive.disabled = a.status === 'ready';
    btnRevive.onclick = () => doRevive(a.name);
    const btnDel = el('button', 'mini-btn danger', '删除');
    btnDel.onclick = () => doRemove(a.name);
    foot.append(btnSwitch, btnRevive, btnDel);

    card.append(head, meta, body, foot);
    $('accounts').appendChild(card);
  }

  $('note').textContent = '';
}

function statusText(a) {
  if (a.status === 'cooling') return `冷却中（还剩 ${dur(a.cooldownIn)}）`;
  if (a.status === 'dead') return `凭据失效：${a.error || '需重新登录'}`;
  if (a.status === 'disabled') return '已停用';
  return '就绪';
}

function ago(ts) {
  if (!ts) return '从未';
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 60) return `${s}秒前`;
  if (s < 3600) return `${Math.floor(s / 60)}分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)}小时前`;
  return `${Math.floor(s / 86400)}天前`;
}

async function refresh() {
  try {
    const data = await callTool('scheduler_status', {});
    render(data);
  } catch (e) {
    $('note').textContent = `读取状态失败：${e.message}`;
  }
}

async function doSwitch(name) {
  if (!(await confirmBox('切换账号', `把优先使用的账号切到「${name}」？`))) return;
  try {
    await callTool('scheduler_switch_account', { name });
    await notify(`已切到 ${name}`);
    refresh();
  } catch (e) { await notify(e.message, 'error'); }
}

async function doRevive(name) {
  try {
    await callTool('scheduler_revive', { name });
    await notify(`${name} 已恢复`);
    refresh();
  } catch (e) { await notify(e.message, 'error'); }
}

async function doRemove(name) {
  if (!(await confirmBox('删除账号', `确定删除「${name}」？这个操作会移除它的 sessionKey。`, true))) return;
  try {
    await callTool('scheduler_remove_account', { name });
    await notify(`${name} 已删除`);
    refresh();
  } catch (e) { await notify(e.message, 'error'); }
}

async function doProbe() {
  $('btn-probe').disabled = true;
  $('btn-probe').textContent = '检查中…';
  try {
    const r = await callTool('scheduler_probe', {});
    const ok = (r.results || []).filter((x) => x.ok).length;
    await notify(`检查完成：${ok}/${(r.results || []).length} 个账号可用`, ok === (r.results || []).length ? 'info' : 'error');
  } catch (e) {
    await notify(e.message, 'error');
  } finally {
    $('btn-probe').disabled = false;
    $('btn-probe').textContent = '检查账号';
    refresh();
  }
}

/* ---- 添加账号对话框 ---- */
const dlg = $('dlg-add');

function openDlg() {
  $('f-name').value = '';
  $('f-key').value = '';
  $('dlg-msg').textContent = '';
  dlg.showModal();
}

$('btn-add').onclick = openDlg;
$('btn-add2').onclick = openDlg;
$('btn-cancel').onclick = () => dlg.close();

$('form-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('f-name').value.trim();
  const key = $('f-key').value.trim();
  if (!name || !key) { $('dlg-msg').textContent = '请填写账号名和 sessionKey'; return; }

  const btn = $('btn-submit');
  btn.disabled = true;
  btn.textContent = '校验中…';
  $('dlg-msg').textContent = '';
  try {
    const r = await callTool('scheduler_add_account', { name, session_key: key });
    await notify(`账号 ${name} 已添加（${r.email || r.org || ''}）`);
    dlg.close();
    refresh();
  } catch (err) {
    $('dlg-msg').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '校验并添加';
  }
});

/* ---- 复制 ---- */
async function copyText(text) {
  if (!text || text === '-') return;
  try {
    await request('ui/copy', { text });
    await notify('已复制');
  } catch { /* ignore */ }
}

$('btn-copy-base').onclick = () => copyText($('conn-base').textContent);
$('btn-copy-anthropic').onclick = () => copyText($('conn-anthropic').textContent);
$('btn-copy-openai').onclick = () => copyText($('conn-openai').textContent);

function applyTheme() {
  const t = theme.tokens || {};
  const root = document.documentElement;
  const map = {
    paper: '--paper', ink: '--ink', line: '--line', chrome: '--chrome',
    accent: '--accent', muted: '--muted', danger: '--danger', success: '--success',
    'button-ink': '--button-ink',
  };
  for (const [k, v] of Object.entries(map)) {
    if (t[k]) root.style.setProperty(v, t[k]);
  }
}

// 启动
(async () => {
  try {
    await request('ui/initialize', { protocolVersion: 1 });
    initialized = true;
    applyTheme();
    await refresh();
  } catch (e) {
    $('note').textContent = `初始化失败：${e.message}`;
  }
  setInterval(refresh, 2000);
})();
