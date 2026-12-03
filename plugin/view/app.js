// Cage scheduler view: JSON-RPC bridge to this plugin's MCP tools.
const waiting = new Map();
let nextId = 1;
let initialized = false;
let theme = { scheme: 'dark', tokens: {} };
let snapshot = null;
let refreshing = false;
let activeTab = 'requests';
let currentPage = 'home';
let expandedLog = null;
let noticeTimer = null;

const ICONS = {
  scan: '<path d="M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2"/><circle cx="12" cy="12" r="3"/><path d="m14.5 14.5 2 2"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  chart: '<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-5 5"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.6 9A7 7 0 0 1 18 6l2 6M4 12l2 6a7 7 0 0 0 12.4-3"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5M12 15V3"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m4 4v6m6-6v6"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="10" cy="7" r="4"/><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  close: '<path d="m18 6-12 12M6 6l12 12"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  alert: '<path d="M10.3 3.9 2.5 17.4A2 2 0 0 0 4.2 20h15.6a2 2 0 0 0 1.7-2.6L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  claude: '<path d="M12 2.5 14.4 9.6 21.5 12l-7.1 2.4L12 21.5l-2.4-7.1L2.5 12l7.1-2.4L12 2.5Z"/><path d="m19 2 .8 2.2L22 5l-2.2.8L19 8l-.8-2.2L16 5l2.2-.8L19 2Z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  shuffle: '<path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  zap: '<path d="M13 2 3 14h7l-1 8 10-12h-7l1-8Z"/>',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.activity}</svg>`;
}
function paintIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((node) => { node.innerHTML = icon(node.dataset.icon); });
}

function request(method, params, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`请求超时：${method}`));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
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
    if (!message.params || message.params.visible !== false) refresh();
    return;
  }
  const pending = waiting.get(message.id);
  if (!pending) return;
  waiting.delete(message.id);
  clearTimeout(pending.timer);
  if (message.error) pending.reject(new Error(message.error.message || '请求失败'));
  else pending.resolve(message.result);
});

async function callTool(name, args = {}) {
  if (!initialized) {
    const init = await request('ui/initialize', { protocolVersion: 1 });
    initialized = true;
    if (init?.theme) { theme = init.theme; applyTheme(); }
  }
  const r = await request('tools/call', { name, arguments: args });
  if (r?.isError) throw new Error(r.content?.[0]?.text || '工具调用失败');
  if (r?.structuredContent !== undefined) return r.structuredContent;
  try { return JSON.parse(r?.content?.[0]?.text || 'null'); }
  catch { return r?.content?.[0]?.text || {}; }
}
function $(id) { return document.getElementById(id); }
function node(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
// 页内确认对话框（沙箱 iframe 里 window.confirm / ui/confirm 都可能不可用）
function confirmBox(title, message, danger = false) {
  return new Promise((resolve) => {
    const dlg = $('dlg-confirm');
    $('confirm-title').textContent = title || '确认';
    $('confirm-message').textContent = message || '';
    const ok = $('confirm-ok');
    ok.classList.toggle('btn-danger', Boolean(danger));
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      ok.onclick = null; $('confirm-cancel').onclick = null; $('confirm-close').onclick = null;
      try { dlg.close(); } catch { /* ignore */ }
      resolve(value);
    };
    ok.onclick = () => done(true);
    $('confirm-cancel').onclick = () => done(false);
    $('confirm-close').onclick = () => done(false);
    dlg.oncancel = (e) => { e.preventDefault(); done(false); };
    try { dlg.showModal(); } catch { done(false); }
  });
}
async function notify(message, tone = 'info') {
  try { await request('ui/notify', { message, tone }); } catch { /* ignore */ }
}
function setNotice(text, kind = 'success') {
  // 用 Cage 原生通知做 toast，比页内 banner 更醒目
  const tone = kind === 'error' ? 'error' : 'info';
  notify(text, tone).catch(() => {});
  // 保留页内 banner 作为兜底（通知可能被宿主忽略）
  const box = $('notice');
  box.className = `banner ${kind}`;
  box.hidden = !text;
  box.textContent = text || '';
  clearTimeout(noticeTimer);
  if (text) noticeTimer = setTimeout(() => { box.hidden = true; }, 4500);
}
function setBusy(button, busy, label) {
  if (!button.dataset.html) button.dataset.html = button.innerHTML;
  button.disabled = busy;
  button.classList.toggle('loading', busy);
  if (busy) {
    if (label) button.dataset.busyLabel = label;
    button.innerHTML = `<span class="spinner" aria-hidden="true"></span>${button.dataset.busyLabel || '处理中…'}`;
  } else {
    button.innerHTML = button.dataset.html;
  }
}
function dur(sec) {
  if (sec == null || !Number.isFinite(Number(sec))) return '—';
  const n = Math.max(0, Number(sec));
  if (n < 60) return `${Math.floor(n)}秒`;
  if (n < 3600) return `${Math.floor(n / 60)}分`;
  if (n < 86400) return `${Math.floor(n / 3600)}时${Math.floor((n % 3600) / 60)}分`;
  return `${Math.floor(n / 86400)}天${Math.floor((n % 86400) / 3600)}时`;
}
function formatTime(ts, iso) {
  const d = iso ? new Date(iso) : new Date(Number(ts) * 1000);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}
function resetCountdown(epochSec) {
  if (!epochSec || !Number.isFinite(Number(epochSec))) return '恢复时间暂无读数';
  const remain = Number(epochSec) - Math.floor(Date.now() / 1000);
  return remain <= 0 ? '已到重置时间，等待上游更新' : `预计 ${dur(remain)} 后恢复 · ${new Date(Number(epochSec) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}
function fmtNum(n) { return n == null || !Number.isFinite(Number(n)) ? '—' : Number(n).toLocaleString(); }
function durationMs(log) { return log.durationMs ?? log.ms ?? null; }
function logKey(log) { return String(log.id || `${log.tsIso || log.ts || ''}:${log.account || ''}:${log.path || ''}:${log.status || ''}:${log.durationMs || log.ms || ''}`); }
function statusLabel(status) {
  if (status === 200 || status === 'success' || status === 'ok') return ['成功', 'success'];
  if (status === 429 || status === 'rate_limited') return ['限流', 'rate_limited'];
  if (status === 'canceled' || status === 'cancelled') return ['已取消', 'error'];
  if (status === 'partial') return ['部分完成', 'error'];
  return ['异常', 'error'];
}
// 归一化结果类别：用于筛选，把 200/'ok' 归到 success，把 canceled/partial 归到 error
function resultClass(status) {
  if (status === 200 || status === 'success' || status === 'ok') return 'success';
  if (status === 429 || status === 'rate_limited') return 'rate_limited';
  return 'error';
}
function safeText(value, fallback = '—') { return value == null || value === '' ? fallback : String(value); }

function applyTheme() {
  const root = document.documentElement;
  const scheme = theme.scheme || theme.colorScheme || theme.variant || 'dark';
  root.dataset.scheme = /light/i.test(scheme) ? 'light' : 'dark';
  // Cage 传入的 theme token 名：paper/ink/strong/muted/line/chrome/hover/selected/
  // accent/link/focus/input/button/button-ink/success/danger
  const tokens = theme.tokens || theme;
  const map = {
    paper: ['paper', 'surface', 'background'],
    ink: ['ink', 'foreground', 'text'],
    strong: ['strong'],
    muted: ['muted', 'textMuted', 'text_muted'],
    line: ['line', 'border'],
    chrome: ['chrome', 'surfaceSecondary', 'surface_secondary'],
    hover: ['hover'],
    selected: ['selected'],
    accent: ['accent', 'primary'],
    link: ['link'],
    focus: ['focus'],
    input: ['input'],
    button: ['button'],
    'button-ink': ['button-ink', 'buttonInk'],
    success: ['success'],
    danger: ['danger'],
  };
  for (const [css, names] of Object.entries(map)) {
    const value = names.map((name) => tokens[name]).find((v) => typeof v === 'string' && v.length);
    if (value) root.style.setProperty(`--${css}`, value);
  }
}

function accountStatus(a) {
  if (a.disabled || a.status === 'disabled') return ['已停用', 'disabled'];
  if (a.status === 'cooling') return ['冷却中', 'cooling'];
  if (a.status === 'dead') return ['凭据失效', 'dead'];
  return ['可用', 'ready'];
}
function quotaWindow(quota, key) {
  if (!quota) return null;
  if (key === 'fiveHour') return quota.fiveHour || quota.five_hour || null;
  return quota.sevenDay || quota.seven_day || null;
}
function quotaPercent(reading) {
  const v = reading?.utilizationPercent ?? reading?.percent ?? null;
  return v == null || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.min(100, Number(v)));
}
function buildQuotaRow(label, reading, account) {
  const row = node('div', 'usage-row');
  row.appendChild(node('span', 'usage-period', label));
  const percent = quotaPercent(reading);
  const bar = node('div', 'usage-bar');
  bar.setAttribute('role', 'img');
  bar.setAttribute('aria-label', percent == null ? `${label}暂无上游用量读数` : `${label}已使用 ${Math.round(percent)}%`);
  if (percent != null) {
    const fill = node('div', `usage-fill${percent >= 95 ? ' full' : percent >= 80 ? ' warning' : ''}`);
    fill.style.width = `${percent}%`;
    bar.appendChild(fill);
  } else {
    bar.classList.add('unknown');
  }
  row.appendChild(bar);
  row.appendChild(node('span', 'usage-reading', percent == null ? '暂无读数' : `${Math.round(percent)}% 已用`));
  if (reading?.resetsAt || reading?.resets_at) {
    row.appendChild(node('span', 'usage-reset', resetCountdown(reading.resetsAt ?? reading.resets_at)));
  } else if (account.status === 'cooling' && label === '5h') {
    row.appendChild(node('span', 'usage-reset', `调度冷却 ${dur(account.cooldownIn)} · 官方重置时间暂无读数`));
  }
  return row;
}
function createAccountCard(a, index) {
  const [label, status] = accountStatus(a);
  const card = node('article', `card ${status}${a.active ? ' active' : ''}`);
  card.dataset.account = a.name;
  const main = node('div', 'card-main');
  const head = node('header', 'card-head');
  const iconBox = node('div', 'card-icon');
  iconBox.innerHTML = icon('claude');
  const top = node('div', 'card-top');
  const name = node('h3', 'card-name');
  name.appendChild(node('span', 'card-number', `#${String(a.number ?? index + 1).padStart(2, '0')}`));
  name.appendChild(document.createTextNode(safeText(a.name)));
  top.appendChild(name);
  const badges = node('div', 'card-badges');
  const stateBadge = node('span', `badge b-${status}`);
  stateBadge.appendChild(node('i', 'dot'));
  stateBadge.appendChild(document.createTextNode(label));
  badges.appendChild(stateBadge);
  if (a.plan) badges.appendChild(node('span', 'badge', String(a.plan).toLowerCase() === 'free' ? 'Free' : a.plan));
  badges.appendChild(node('span', 'card-org', a.orgUuid || a.orgName || ''));
  top.appendChild(badges);
  head.append(iconBox, top);
  const toggle = node('button', 'toggle');
  toggle.type = 'button';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-checked', a.disabled ? 'false' : 'true');
  toggle.setAttribute('aria-label', `${a.disabled ? '启用' : '停用'}账号 ${a.name}`);
  toggle.onclick = () => doSetEnabled(a.name, Boolean(a.disabled));
  head.appendChild(toggle);
  main.appendChild(head);

  const usage = node('section', 'usage-section');
  usage.setAttribute('aria-label', '账号用量');
  const quota = a.quota || {};
  usage.appendChild(buildQuotaRow('5h', quota.fiveHour || quota.five_hour, a));
  usage.appendChild(buildQuotaRow('7d', quota.sevenDay || quota.seven_day, a));
  const source = node('div', 'usage-source');
  source.innerHTML = icon(quota.source === 'response' ? 'activity' : 'chart');
  const observed = quota.fiveHour?.observedAt || quota.sevenDay?.observedAt || quota.observedAt;
  source.appendChild(document.createTextNode(quota.hasReadings || quota.fiveHour || quota.sevenDay
    ? `${quota.source === 'response' ? '上游响应读数' : '上游用量接口'}${observed ? ` · 更新于 ${formatTime(observed)}` : ''}`
    : '上游用量暂未返回读数'));
  usage.appendChild(source);
  const local = a.usage || {};
  const local5 = local.window5h || {};
  const local7 = local.window7d || {};
  const localLine = node('div', 'local-usage');
  const localA = node('span');
  localA.appendChild(document.createTextNode('本地近 5h '));
  localA.appendChild(node('strong', '', `${fmtNum(local5.observedRequests)} 次`));
  const localB = node('span');
  localB.appendChild(document.createTextNode('近 7d '));
  localB.appendChild(node('strong', '', `${fmtNum(local7.observedRequests)} 次`));
  localLine.append(localA, localB);
  usage.appendChild(localLine);
  const tokenLine = node('div', 'local-usage token-line');
  const tokenTotal = local5.totalTokens ?? ((local5.inputTokens || 0) + (local5.outputTokens || 0));
  tokenLine.appendChild(document.createTextNode('本地 Token 估算 '));
  tokenLine.appendChild(node('strong', '', fmtNum(tokenTotal)));
  usage.appendChild(tokenLine);
  main.appendChild(usage);

  if (a.status === 'cooling' || a.status === 'dead' || a.error) {
    const message = node('p', `card-message${a.status === 'dead' ? ' error' : ''}`);
    if (a.status === 'cooling') message.textContent = `调度冷却 ${dur(a.cooldownIn)}${a.error ? ` · ${a.error}` : ''}`;
    else message.textContent = a.error || '需要重新检查账号状态';
    main.appendChild(message);
  }
  const actions = node('footer', 'card-actions');
  const switchBtn = node('button', 'btn-text');
  switchBtn.type = 'button';
  switchBtn.innerHTML = `${icon('check')}设为下次优先`;
  switchBtn.disabled = a.disabled || a.active;
  switchBtn.onclick = () => doSwitch(a.name);
  actions.appendChild(switchBtn);
  const probeBtn = node('button', 'btn-text');
  probeBtn.type = 'button';
  probeBtn.innerHTML = `${icon('refresh')}重新检查`;
  probeBtn.onclick = () => doProbe(a.name, probeBtn);
  actions.appendChild(probeBtn);
  actions.appendChild(node('span', 'last-ok', a.lastOk ? `上次成功 ${timeAgo(a.lastOk)}` : '尚无成功调用'));
  const removeBtn = node('button', 'icon-btn card-remove');
  removeBtn.type = 'button';
  removeBtn.title = '移除账号';
  removeBtn.setAttribute('aria-label', `移除账号 ${a.name}`);
  removeBtn.innerHTML = icon('trash');
  removeBtn.onclick = () => doRemove(a.name);
  actions.appendChild(removeBtn);
  card.append(main, actions);
  return card;
}

function timeAgo(ts) {
  const s = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return `${Math.floor(s / 86400)} 天前`;
}
function renderAccounts(data) {
  const list = data.accounts || [];
  const root = $('accounts');
  root.classList.toggle('single', list.length === 1);
  root.innerHTML = '';
  $('empty').hidden = list.length > 0;
  $('account-count').textContent = String(list.length);
  $('tab-account-count').textContent = String(list.length);
  const available = list.filter((a) => !a.disabled && ['ready', undefined, null].includes(a.status)).length;
  $('account-summary').textContent = `${available} 个可用 · ${list.filter((a) => a.status === 'cooling').length} 个冷却`;
  list.forEach((a, i) => root.appendChild(createAccountCard(a, i)));
  const select = $('log-account');
  const selected = select.value;
  const options = ['<option value="">全部账号</option>', ...list.map((a) => `<option value="${escapeHtml(a.name)}">${escapeHtml(a.name)}</option>`)];
  select.innerHTML = options.join('');
  if (list.some((a) => a.name === selected)) select.value = selected;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
function normalizeUsageCounts(u = {}) {
  return { inTokens: u.input_tokens ?? u.inputTokens ?? 0, outTokens: u.output_tokens ?? u.outputTokens ?? 0 };
}
function renderRequestLogs(recent = []) {
  const tbody = $('logs-body');
  tbody.innerHTML = '';
  const accountFilter = $('log-account').value;
  const statusFilter = $('log-status').value;
  const rows = recent.filter((r) => (!accountFilter || r.account === accountFilter) && (!statusFilter || resultClass(r.status) === statusFilter));
  $('log-count').textContent = String(rows.length);
  $('tab-log-count').textContent = String(rows.length);
  $('logs-empty').hidden = rows.length > 0;
  $('requests-table').hidden = activeTab !== 'requests';
  $('events-table').hidden = true;
  $('log-filters').hidden = activeTab !== 'requests';
  rows.forEach((r, index) => {
    const row = node('tr');
    const timeCell = node('td', 'log-time', formatTime(r.ts, r.tsIso));
    row.appendChild(timeCell);
    const accountCell = node('td', 'log-account-cell');
    accountCell.appendChild(node('strong', '', safeText(r.account)));
    accountCell.appendChild(node('span', 'subcell', safeText(r.path)));
    row.appendChild(accountCell);
    row.appendChild(node('td', 'log-model', safeText(r.model)));
    const [label, statusClass] = statusLabel(r.status);
    const statusCell = node('td');
    statusCell.appendChild(node('span', `status-pill ${statusClass}`, label));
    if (r.statusCode && r.status !== 'success') statusCell.appendChild(node('span', 'subcell', `HTTP ${r.statusCode}`));
    else if (r.status !== 'success' && r.errorText) statusCell.appendChild(node('span', 'subcell', r.errorText));
    row.appendChild(statusCell);
    const counts = normalizeUsageCounts(r.usage || {});
    // Token 展示：入/出 分开着色，参考 new-api 的 prompt/completion 区分
    const tokenCell = node('td', 'log-tokens');
    tokenCell.innerHTML = `<span class="tok-in">入 ${fmtNum(counts.inTokens)}</span><span class="tok-sep">·</span><span class="tok-out">出 ${fmtNum(counts.outTokens)}</span>`;
    row.appendChild(tokenCell);
    const ms = durationMs(r);
    row.appendChild(node('td', 'log-duration', ms == null ? '—' : `${(Number(ms) / 1000).toFixed(2)}s`));
    const detailCell = node('td');
    if (r.error) {
      const detail = node('button', 'detail-btn', expandedLog === logKey(r) ? '−' : '+');
      detail.type = 'button'; detail.title = '查看错误详情'; detail.setAttribute('aria-label', '查看错误详情');
      detail.onclick = () => { expandedLog = expandedLog === logKey(r) ? null : logKey(r); renderRequestLogs(snapshot?.recent || []); };
      detailCell.appendChild(detail);
    }
    row.appendChild(detailCell);
    tbody.appendChild(row);
    if (r.error && expandedLog === logKey(r)) {
      const detailRow = node('tr', 'log-detail');
      const cell = node('td'); cell.colSpan = 7;
      const pre = node('pre', '', r.errorText || r.error);
      cell.appendChild(pre); detailRow.appendChild(cell); tbody.appendChild(detailRow);
    }
  });
  if (activeTab === 'requests' && rows.length === 0) $('logs-empty').hidden = false;
}
function renderEvents(events = []) {
  const tbody = $('events-body'); tbody.innerHTML = '';
  $('events-table').hidden = activeTab !== 'events';
  $('requests-table').hidden = true;
  $('log-filters').hidden = true;
  $('logs-empty').hidden = activeTab !== 'events' || events.length > 0;
  $('log-count').textContent = String(events.length);
  $('tab-log-count').textContent = String(events.length);
  for (const ev of events) {
    const row = node('tr');
    row.appendChild(node('td', 'log-time', formatTime(ev.ts, ev.tsIso)));
    row.appendChild(node('td', '', safeText(ev.type)));
    row.appendChild(node('td', 'log-account', safeText(ev.target)));
    row.appendChild(node('td', 'muted', safeText(ev.reason)));
    tbody.appendChild(row);
  }
}
function renderHome(data) {
  const strategies = data.strategies || [];
  const current = data.strategy || 'default';
  const select = $('strategy-select');
  // 只在策略列表变化时重建选项，避免刷新时丢失焦点
  if (select.dataset.sig !== String(strategies.length) + current) {
    select.innerHTML = strategies.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`).join('');
    select.value = current;
    select.dataset.sig = String(strategies.length) + current;
  } else {
    select.value = current;
  }
  const active = strategies.find((s) => s.id === current);
  $('strategy-desc').textContent = active?.desc || '';
  $('strategy-active').textContent = data.active || '—';

  renderHealthList(data.accounts || []);
  renderHomeRecent(Array.isArray(data.recent) ? data.recent : []);
}

function renderHealthList(accounts) {
  const root = $('health-list');
  root.innerHTML = '';
  if (!accounts.length) {
    root.innerHTML = '<p class="muted small-pad">还没有账号，点右上角「浏览器登录」或「同步浏览器账号」加入。</p>';
    $('health-summary').textContent = '';
    return;
  }
  const ready = accounts.filter((a) => !a.disabled && a.status === 'ready').length;
  $('health-summary').textContent = `${ready}/${accounts.length} 可用`;
  for (const a of accounts) {
    const row = node('div', 'health-row');
    const left = node('div', 'health-left');
    const nameRow = node('div', 'health-name');
    nameRow.appendChild(node('strong', '', safeText(a.name)));
    if (a.active) nameRow.appendChild(node('span', 'badge b-active', '当前'));
    if (a.disabled) nameRow.appendChild(node('span', 'badge b-disabled', '已停用'));
    left.appendChild(nameRow);
    // 5h / 7d 迷你用量条
    const bars = node('div', 'health-bars');
    for (const [label, key] of [['5h', 'fiveHour'], ['7d', 'sevenDay']]) {
      const reading = quotaWindow(a.quota, key);
      const pct = quotaPercent(reading);
      const wrap = node('div', 'health-bar-row');
      wrap.appendChild(node('span', 'health-bar-label', label));
      const bar = node('div', 'health-bar');
      if (pct != null) {
        const fill = node('div', `health-fill${pct >= 95 ? ' full' : pct >= 80 ? ' warning' : ''}`);
        fill.style.width = `${pct}%`;
        bar.appendChild(fill);
      }
      wrap.appendChild(bar);
      wrap.appendChild(node('span', 'health-bar-val', pct == null ? '—' : `${Math.round(pct)}%`));
      bars.appendChild(wrap);
    }
    left.appendChild(bars);
    // 健康度构成明细（可解释，不再"瞎算"）
    const health = a.health || {};
    const factors = Array.isArray(health.factors) ? health.factors : [];
    if (factors.length) {
      const fac = node('div', 'health-factors');
      for (const f of factors) {
        const chip = node('span', 'health-factor', `${f.delta} ${f.label}`);
        fac.appendChild(chip);
      }
      left.appendChild(fac);
    }
    row.appendChild(left);
    const right = node('div', 'health-right');
    const [label, status] = accountStatus(a);
    const badge = node('span', `badge b-${status}`);
    badge.appendChild(node('i', 'dot'));
    badge.appendChild(document.createTextNode(label));
    right.appendChild(badge);
    const score = Math.round(a.healthScore ?? 0);
    const gradeText = health.gradeText || (score >= 85 ? '健康' : score >= 60 ? '一般' : '较差');
    const scoreEl = node('span', `health-score ${health.grade || ''}`, `健康 ${score} · ${gradeText}`);
    scoreEl.title = factors.length
      ? `健康度 = 100 ${factors.map((f) => `${f.delta >= 0 ? '+' : ''}${f.delta}（${f.label}）`).join(' ')} = ${score}`
      : `健康度 100（无扣分项）`;
    right.appendChild(scoreEl);
    row.appendChild(right);
    root.appendChild(row);
  }
}

function renderHomeRecent(recent) {
  const root = $('recent-list');
  root.innerHTML = '';
  if (!recent.length) {
    root.innerHTML = '<p class="muted small-pad">还没有请求记录，接入 Agent 后这里会实时显示。</p>';
    return;
  }
  for (const r of recent.slice(0, 5)) {
    const row = node('div', 'recent-row');
    const [label, status] = statusLabel(r.status);
    row.appendChild(node('span', `recent-dot ${status}`));
    const main = node('div', 'recent-main');
    main.appendChild(node('span', 'recent-account', safeText(r.account)));
    main.appendChild(node('span', 'recent-sub', `${safeText(r.model)} · ${(Number(durationMs(r) || 0) / 1000).toFixed(2)}s`));
    row.appendChild(main);
    row.appendChild(node('span', `recent-status ${status}`, label));
    row.appendChild(node('span', 'recent-time', formatTime(r.ts, r.tsIso).slice(-8)));
    root.appendChild(row);
  }
}

function render(data) {
  snapshot = data;
  const conn = data.connection;
  $('conn').hidden = !conn;
  $('conn-error').hidden = Boolean(conn || !data.proxy?.error);
  if (data.proxy?.error && !conn) $('conn-error-text').textContent = `代理未启动：${data.proxy.error}`;
  $('proxy-dot').classList.toggle('ok', Boolean(conn));
  $('proxy-dot').classList.toggle('bad', !conn);

  // 熔断状态展示
  const circuit = data.circuit || {};
  const circuitBanner = $('circuit-banner');
  if (circuit.status === 'open') {
    circuitBanner.hidden = false;
    $('circuit-text').textContent = `检测到 ${circuit.anomalyCount || '多'} 个账号疑似封禁，已熔断暂停调度 ${dur(circuit.retryIn || 0)}，保护其余账号`;
  } else if (circuit.status === 'half_open') {
    circuitBanner.hidden = false;
    $('circuit-text').textContent = '熔断到期，正在试探性恢复（半开状态）';
  } else {
    circuitBanner.hidden = true;
  }
  $('proxy-label').textContent = conn ? `代理运行中 · 端口 ${conn.port || new URL(conn.base_url).port}` : '代理未启动';
  if (conn) {
    $('conn-base').textContent = conn.base_url || '—';
    $('conn-anthropic').textContent = conn.anthropic_base_url || conn.base_url || '—';
    $('conn-openai').textContent = conn.openai_base_url || `${conn.base_url}/v1`;
    $('conn-env').textContent = `${conn.env_anthropic || ''}  ${conn.env_openai || ''}`;
  }
  const st = data.stats || {};
  const list = data.accounts || [];
  const ready = list.filter((a) => !a.disabled && a.status === 'ready').length;
  $('st-ready').textContent = String(ready);
  $('st-total').textContent = `/ ${list.length}`;
  $('st-cooling').textContent = `${list.filter((a) => a.status === 'cooling').length} 个冷却 · ${list.filter((a) => a.status === 'dead').length} 个需检查`;
  $('st-request').textContent = fmtNum(st.window5hRequests ?? list.reduce((n, a) => n + (a.usage?.window5h?.observedRequests || 0), 0));
  $('st-tokens').textContent = fmtNum(st.window5hTokens ?? list.reduce((n, a) => n + (a.usage?.window5h?.totalTokens || 0), 0));
  $('st-switch').textContent = fmtNum(st.switches);
  $('st-limited').textContent = fmtNum(st.rateLimited);
  renderAccounts(data);
  renderHome(data);
  const recent = Array.isArray(data.recent) ? data.recent : [];
  if (activeTab === 'requests') renderRequestLogs(recent);
  else renderEvents(data.events || []);
  $('log-summary').textContent = `${fmtNum(st.requests)} 次累计账号尝试 · ${fmtNum(st.rejects)} 次未完成`;
  // 校正 tab 高亮与页面可见性（避免外部因素导致状态漂移）
  document.querySelectorAll('.top-tab[data-page]').forEach((t) => {
    const on = t.dataset.page === currentPage;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  document.querySelectorAll('.page[data-page]').forEach((p) => { p.hidden = p.dataset.page !== currentPage; });
  if (data.version) $('plugin-version').textContent = data.version;
  const pacing = data.pacing || {};
  if (pacing.gapMs) {
    const g = Math.round(pacing.gapMs / 1000);
    $('pacing-label').textContent = `节流 ${g}s/次${g >= 30 ? '（上游限流中）' : ''}`;
  }
  $('sync-time').textContent = `刚刚同步 ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  $('note').textContent = '';
}
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try { render(await callTool('scheduler_status', {})); }
  catch (e) { $('note').textContent = `状态同步失败：${e.message}`; }
  finally { refreshing = false; }
}
async function withButton(button, busyLabel, fn) {
  const previous = button.textContent;
  button.disabled = true; button.dataset.original = previous; button.textContent = busyLabel;
  try { return await fn(); }
  catch (e) { setNotice(e.message, 'error'); throw e; }
  finally { button.disabled = false; button.textContent = button.dataset.original || previous; }
}
async function doSwitch(name) {
  try {
    const r = await callTool('scheduler_switch_account', { name });
    setNotice(r?.message || `已将「${name}」设为下次优先账号`);
    await refresh();
  } catch (e) { setNotice(e.message, 'error'); }
}
async function doSetEnabled(name, enabled) {
  const card = document.querySelector(`[data-account="${CSS.escape(name)}"]`);
  const toggle = card?.querySelector('.toggle');
  if (toggle) toggle.disabled = true;
  try {
    await callTool('scheduler_set_enabled', { name, enabled });
    setNotice(enabled ? `已启用「${name}」` : `已停用「${name}」`);
    await refresh();
  } catch (e) { setNotice(e.message, 'error'); }
  finally { if (toggle) toggle.disabled = false; }
}
async function doRemove(name) {
  if (!(await confirmBox('移除账号', `确定从调度池移除「${name}」？账号的 sessionKey 会一并删除。`, true))) return;
  try {
    await callTool('scheduler_remove_account', { name });
    setNotice(`已移除「${name}」`);
    await refresh();
  } catch (e) { setNotice(e.message, 'error'); }
}
async function doProbe(name, button) {
  setBusy(button, true, '检查中…');
  try {
    const r = await callTool('scheduler_probe', name ? { name } : {});
    const ok = (r.results || []).filter((x) => x.ok).length;
    setNotice(name ? `${name} 检查完成：${ok ? '连接正常' : (r.results?.[0]?.error || '需要重新登录')}` : `检查完成：${ok}/${(r.results || []).length} 个账号连接正常`, ok === (r.results || []).length ? 'success' : 'error');
    await refresh();
  } catch (e) { setNotice(e.message, 'error'); }
  finally { setBusy(button, false); }
}
async function doUsage(button) {
  setBusy(button, true, '读取中…');
  try {
    const result = await callTool('scheduler_usage', {});
    const readings = (result.results || []).filter((x) => x.ok && (x.quota?.fiveHour || x.quota?.fiveDay || x.quota?.sevenDay)).length;
    const total = (result.results || []).length;
    const list = result.results || [];
    const probed = list.filter((x) => x.probed).length;
    const failed = list.filter((x) => !x.ok);
    let detail;
    if (readings) {
      detail = `用量已刷新：${readings}/${total} 个账号取得读数${probed ? `（${probed} 个通过探测消息获取）` : ''}`;
      if (failed.length) detail += `；${failed.map((x) => x.name).join('、')} 未取得读数`;
    } else if (!total) {
      detail = '没有可检查的账号';
    } else {
      detail = `上游未返回用量读数：${failed.map((x) => `${x.name}（${x.errorText || x.error || '无读数'}）`).join('；')}`;
    }
    setNotice(detail, readings ? 'success' : 'error');
  } catch (e) { setNotice(e.message, 'error'); }
  finally { setBusy(button, false); await refresh(); }
}
async function doAutodetect(button) {
  setBusy(button, true, '同步中…');
  try {
    const r = await callTool('scheduler_autodetect', {});
    setNotice(r.already ? `账号「${r.name}」信息已同步` : `已加入「${r.name}」`);
  } catch (e) { setNotice(e.message, 'error'); }
  finally { setBusy(button, false); await refresh(); }
}

// 浏览器登录一键流程：打开内置浏览器 → 轮询自动检测 → 登录后自动加入
async function doBrowserLogin(button) {
  if (button) setBusy(button, true, '打开浏览器…');
  try {
    const opened = await callTool('scheduler_open_browser', { url: 'https://claude.ai/login' });
    if (!opened?.ok) throw new Error(opened?.error || '打开浏览器失败');
  } catch (e) {
    setNotice(e.message, 'error');
    if (button) setBusy(button, false);
    return;
  }
  // 轮询自动检测，最多 120 秒（每 3 秒一次）
  setNotice('已打开浏览器登录页，请在浏览器里登录或注册 claude.ai，登录后自动识别', 'success');
  const started = Date.now();
  const timeoutMs = 120000;
  const tick = async () => {
    if (Date.now() - started > timeoutMs) {
      setNotice('未检测到登录，可稍后点「同步浏览器账号」重试', 'error');
      if (button) setBusy(button, false);
      return;
    }
    try {
      const r = await callTool('scheduler_autodetect', {});
      if (r?.ok && r?.name) {
        setNotice(r.already ? `账号「${r.name}」已在池子里` : `已自动加入账号「${r.name}」`);
        await refresh();
        if (button) setBusy(button, false);
        return;
      }
    } catch { /* 未登录或读取失败，继续轮询 */ }
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 3000);
}
function openAdd() { $('dlg-add').showModal(); $('f-name').value = ''; $('f-key').value = ''; $('dlg-msg').textContent = ''; $('btn-browser-login').focus(); }
async function doClearLogs(button) {
  if (!(await confirmBox('清空调用记录', '清空最近调用记录和调度事件？账号用量统计会保留。', true))) return;
  setBusy(button, true, '清理中…');
  try {
    await callTool('scheduler_clear_logs', {});
    expandedLog = null;
    setNotice('调用记录已清空；账号用量统计已保留');
    await refresh();
  } catch (e) { setNotice(e.message, 'error'); }
  finally { setBusy(button, false); }
}
function exportLogs() {
  const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  let columns, rows, filename;
  if (activeTab === 'events') {
    columns = ['timestamp', 'event', 'account', 'detail'];
    rows = snapshot?.events || [];
    filename = `scheduler-events-${new Date().toISOString().slice(0, 10)}.csv`;
    if (!rows.length) { setNotice('当前没有可导出的调度事件', 'error'); return; }
    const csv = [columns.join(','), ...rows.map((r) => [r.tsIso || formatTime(r.ts, r.tsIso), r.type, r.target, r.reason].map(csvCell).join(','))].join('\r\n');
    triggerDownload(csv, filename);
    return;
  }
  columns = ['timestamp', 'account', 'path', 'model', 'status', 'duration_ms', 'input_tokens_est', 'output_tokens_est', 'error'];
  rows = snapshot?.recent || [];
  filename = `scheduler-logs-${new Date().toISOString().slice(0, 10)}.csv`;
  if (!rows.length) { setNotice('当前没有可导出的调用记录', 'error'); return; }
  const csv = [columns.join(','), ...rows.map((r) => {
    const usage = normalizeUsageCounts(r.usage || {});
    return [r.tsIso || formatTime(r.ts, r.tsIso), r.account, r.path, r.model, r.status, durationMs(r), usage.inTokens, usage.outTokens, r.error].map(csvCell).join(',');
  })].join('\r\n');
  triggerDownload(csv, filename);
}
function triggerDownload(csv, filename) {
  const blob = new Blob([`\ufeff${csv}`], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function checkUpdate(manual = false) {
  try {
    const r = await callTool('scheduler_check_update', {});
    if (!r || !r.ok) {
      if (manual) setNotice(r?.error || '检查更新失败', 'error');
      return;
    }
    if (r.hasUpdate) {
      const btn = $('btn-update');
      btn.hidden = false;
      btn.textContent = `↑ ${r.latest}`;
      btn.title = `新版本 ${r.latest} 可用，点击更新`;
      if (manual) setNotice(`发现新版本 ${r.latest}（当前 ${r.current}）`);
    } else if (manual) {
      $('btn-update').hidden = true;
      setNotice(`已是最新版本 ${r.current}`);
    }
  } catch (e) {
    if (manual) setNotice(e.message, 'error');
  }
}

async function doUpdate() {
  const ok = await confirmBox('更新插件', '将从 Gitee Release 下载最新版本并覆盖插件代码（不会动账号和日志数据）。更新后需要重新加载插件生效。', false);
  if (!ok) return;
  const btn = $('btn-update');
  setBusy(btn, true, '更新中…');
  try {
    const r = await callTool('scheduler_apply_update', {});
    if (r?.upToDate) setNotice(`已是最新版本 ${r.current}`);
    else if (r?.ok) setNotice(`已更新到 ${r.to}，请到「插件」页点「重新加载」生效`);
    else setNotice(r?.error || '更新失败', 'error');
  } catch (e) {
    setNotice(e.message, 'error');
  } finally {
    setBusy(btn, false);
  }
}

paintIcons();
$('strategy-select').onchange = async (e) => {
  const next = e.target.value;
  try {
    const r = await callTool('scheduler_set_strategy', { strategy: next });
    setNotice(`调度策略已切换为「${r?.label || next}」`);
    await refresh();
  } catch (err) {
    setNotice(err.message, 'error');
    await refresh();
  }
};
$('btn-goto-logs').onclick = () => {
  const tab = document.querySelector('[data-page="logs"]');
  if (tab) tab.click();
};
$('qa-usage').onclick = () => doUsage($('qa-usage'));
$('qa-probe').onclick = () => doProbe(null, $('qa-probe'));
$('qa-autodetect').onclick = () => doAutodetect($('qa-autodetect'));
$('qa-login').onclick = () => doBrowserLogin($('qa-login'));
$('qa-update').onclick = () => checkUpdate(true);
$('btn-update').onclick = doUpdate;
$('btn-add').onclick = () => openAdd();
$('btn-add2').onclick = () => doBrowserLogin($('btn-add2'));
$('btn-autodetect').onclick = () => doAutodetect($('btn-autodetect'));
$('btn-probe').onclick = () => doProbe(null, $('btn-probe'));
$('btn-usage').onclick = () => doUsage($('btn-usage'));
$('btn-browser-login').onclick = () => { $('dlg-add').close(); doBrowserLogin(null); };
$('btn-cancel').onclick = () => $('dlg-add').close();
$('btn-cancel2').onclick = () => $('dlg-add').close();
$('btn-clear-logs').onclick = () => doClearLogs($('btn-clear-logs'));
$('btn-export').onclick = exportLogs;
$('btn-refresh').onclick = refresh;
$('log-account').onchange = () => { if (activeTab === 'requests') renderRequestLogs(snapshot?.recent || []); };
$('log-status').onchange = () => { if (activeTab === 'requests') renderRequestLogs(snapshot?.recent || []); };

// 页面 Tab 切换（首页/账号列表/调用记录）
document.querySelectorAll('.top-tab[data-page]').forEach((tab) => tab.onclick = () => {
  currentPage = tab.dataset.page;
  document.querySelectorAll('.top-tab[data-page]').forEach((t) => { t.classList.toggle('active', t === tab); t.setAttribute('aria-selected', String(t === tab)); });
  document.querySelectorAll('.page[data-page]').forEach((p) => { p.hidden = p.dataset.page !== currentPage; });
});

// 日志子 Tab 切换（请求/调度事件）
document.querySelectorAll('[data-logtab]').forEach((tab) => tab.onclick = () => {
  activeTab = tab.dataset.logtab;
  document.querySelectorAll('[data-logtab]').forEach((t) => { t.classList.toggle('active', t === tab); t.setAttribute('aria-selected', String(t === tab)); });
  if (activeTab === 'requests') renderRequestLogs(snapshot?.recent || []);
  else renderEvents(snapshot?.events || []);
});
document.querySelectorAll('[data-icon]').forEach((n) => n.innerHTML = icon(n.dataset.icon));
$('form-add').onsubmit = async (e) => {
  e.preventDefault();
  const name = $('f-name').value.trim();
  const sessionKey = $('f-key').value.trim();
  if (!name || !sessionKey) { $('dlg-msg').textContent = '请填写账号名称和 sessionKey'; return; }
  setBusy($('btn-submit'), true, '校验中…');
  $('dlg-msg').textContent = '';
  try {
    const r = await callTool('scheduler_add_account', { name, session_key: sessionKey });
    $('dlg-add').close();
    setNotice(`账号「${r.name || r.email || name}」已添加`);
    await refresh();
  } catch (e) { $('dlg-msg').textContent = e.message; }
  finally { setBusy($('btn-submit'), false); }
};
$('btn-copy-anthropic').onclick = () => copy($('conn-anthropic').textContent);
$('btn-copy-openai').onclick = () => copy($('conn-openai').textContent);
$('btn-copy-env').onclick = () => copy($('conn-env').textContent);
async function copy(text) {
  try { await navigator.clipboard.writeText(text); setNotice('已复制到剪贴板'); }
  catch { setNotice('复制失败，请手动选择地址', 'error'); }
}

(async () => {
  try {
    const init = await request('ui/initialize', { protocolVersion: 1 });
    initialized = true;
    if (init?.theme) { theme = init.theme; }
    applyTheme();
    await refresh();
  } catch (e) {
    $('note').textContent = `初始化失败：${e.message}`;
  }
  setInterval(refresh, 5000);
  setTimeout(() => checkUpdate(false), 5000);
})();
