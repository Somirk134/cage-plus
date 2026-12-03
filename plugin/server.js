'use strict';

/**
 * cage-scheduler 插件主进程。
 *
 * 一个 Node 进程同时做两件事：
 *   1. MCP 服务（标准输入/输出 JSON-RPC）—— 供侧栏页面调用管理工具
 *   2. HTTP 反向代理（Anthropic + OpenAI 双协议）—— 供外部 agent 接入
 *
 * 它跑在 Cage 环境内（guest），所以所有 claude.ai 请求都经 Cage 的代理出口，
 * 与账号登录环境保持一致。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { log, sleep, nowSec, humanDuration, readJson, writeJsonAtomic } = require('./lib/util');
const cw = require('./lib/claude-web');
const { Pool } = require('./lib/pool');
const { createServer } = require('./lib/proxy');
const updater = require('./lib/updater');

/* -------------------------------------------------------------------------- */
/* 状态目录与配置                                                             */
/* -------------------------------------------------------------------------- */

const DATA_DIR = path.join(os.homedir(), '.local', 'share', 'cage-scheduler');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

function readTimezone() {
  try {
    const t = fs.readFileSync('/etc/timezone', 'utf8').trim();
    if (t) return t;
  } catch {
    /* ignore */
  }
  return 'Asia/Taipei';
}

function readAcceptLanguage() {
  const lang = process.env.LANG || process.env.LC_ALL || '';
  if (!lang) return 'zh-TW,zh;q=0.9,en;q=0.8';
  const base = lang.split('.')[0].replace('_', '-');
  const langPart = base.split('-')[0];
  return `${base},${langPart};q=0.9,en;q=0.8`;
}

function linuxUA() {
  return (
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
}

// 版本号（与 plugin.json 保持一致；guest 内没有 manifest 文件，故用常量）
const PLUGIN_VERSION = process.env.CLAUDE_SCHEDULER_VERSION || '0.6.0';

const CFG = {
  version: PLUGIN_VERSION,
  port: 8787,
  claudeBase: process.env.CLAUDE_SCHEDULER_BASE || 'https://claude.ai',
  defaultModel: null,
  timezone: readTimezone(),
  userAgent: linuxUA(),
  acceptLanguage: readAcceptLanguage(),
  defaultCooldownSec: 1800,
  maxRetries: 4,
  allSpentPolicy: 'hold',
  holdMaxMs: 300000,
  minGapMs: 3000,          // 同账号最小间隔
  globalMinGapMs: 6000,    // 全局最小间隔（同出口 IP 共享限流，必须全局节流）
  maxConcurrent: 2,
  apiKey: null,
  // 上下文压缩：避免历史越滚越长、切号时重复投喂完整上下文
  context: {
    enabled: true,
    maxContextTokens: 16000,
    summarizeThreshold: 0.6,
    keepRecentMessages: 6,
    minMessagesToCompress: 12,
    maxSummaryInputTokens: 8000,
  },
  // 账号异常熔断：区分正常限流(429)与疑似封禁(401/403/400)，
  // 封禁类异常在窗口内累积到阈值就熔断，暂停所有调度，防止连坐封禁
  circuitWindowSec: 600,   // 异常统计窗口（秒）
  circuitThreshold: 2,     // 窗口内 ≥2 个不同账号异常就熔断
  circuitOpenSec: 900,     // 熔断时长（秒），到期后半开试探
  // 出口守卫：确保所有流量走隔离环境出口，防止直连泄漏真实 IP（fail closed）
  egress: {
    enabled: true,
    expectedIp: process.env.CLAUDE_SCHEDULER_EXPECTED_IP || null, // 期望出口 IP（空=首次自动学习）
    checkIntervalMs: 60000,  // 每 60 秒体检一次
    failThreshold: 3,        // 连续 3 次异常即熔断
    timeoutMs: 8000,
  },
};

/* -------------------------------------------------------------------------- */
/* 账号持久化                                                                */
/* -------------------------------------------------------------------------- */

function loadAccounts() {
  const raw = readJson(ACCOUNTS_FILE, { accounts: [] });
  const list = (raw.accounts || []).filter((a) => a && a.name && a.sessionKey);
  // 兜底补 addedAt（早期版本没有这个字段）：按数组顺序递增，越靠前导入越早，
  // 并以 accounts.json 的 mtime 为基准，保证 reload 后稳定不变。
  let base = Math.floor(Date.now() / 1000);
  try {
    base = Math.floor(fs.statSync(ACCOUNTS_FILE).mtimeMs / 1000) || base;
  } catch {
    /* 文件不存在时用当前时间 */
  }
  let patched = false;
  list.forEach((account, index) => {
    if (!Number.isFinite(Number(account.addedAt)) || Number(account.addedAt) <= 0) {
      account.addedAt = base - (list.length - index) * 60;
      patched = true;
    }
  });
  if (patched) {
    try {
      writeJsonAtomic(ACCOUNTS_FILE, { accounts: list });
    } catch {
      /* 写失败不阻塞启动，下次再补 */
    }
  }
  return list;
}

function saveAccounts(accounts) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeJsonAtomic(ACCOUNTS_FILE, { accounts });
  try {
    fs.chmodSync(ACCOUNTS_FILE, 0o600);
  } catch {
    /* ignore */
  }
}

/* -------------------------------------------------------------------------- */
/* 全局状态                                                                   */
/* -------------------------------------------------------------------------- */

const accounts = loadAccounts();
let pool = null; // 使用代理内部的 pool 实例，避免状态分裂

let proxy = null; // { server, port }
let proxyError = null;

/* -------------------------------------------------------------------------- */
/* 启动 HTTP 代理                                                             */
/* -------------------------------------------------------------------------- */

function startProxy() {
  if (proxy) return proxy;
  let port = CFG.port;
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = port + attempt;
    try {
      const inst = createServer(CFG, accounts, STATE_FILE, ACCOUNTS_FILE);
      const server = inst.server;
      // 同步绑定，捕获端口占用
      server.listen(candidate, '0.0.0.0');
      pool = inst.pool;
      pool.restore(readJson(STATE_FILE, null));
      // restore 会替换 pool.state.egress；把恢复值合并回守卫对象并重新挂引用，
      // 否则守卫状态与持久化状态脱钩（快照永远显示 unknown）。
      if (inst.egress && pool.state.egress) {
        Object.assign(inst.egress.state, pool.state.egress);
        pool.state.egress = inst.egress.state;
      }
      proxy = { server, port: candidate, recent: inst.recent, getRecent: inst.getRecent, clearLogs: inst.clearLogs };
      log('ok', `HTTP 代理已启动 0.0.0.0:${candidate}`);
      return proxy;
    } catch (e) {
      if (e.code === 'EADDRINUSE') {
        log('warn', `端口 ${candidate} 被占用，尝试下一个`);
        continue;
      }
      proxyError = e.message;
      log('error', `代理启动失败: ${e.message}`);
      return null;
    }
  }
  proxyError = '没有可用端口';
  return null;
}

startProxy();

/* -------------------------------------------------------------------------- */
/* 自动检测：从 Cage 内置浏览器读取已登录账号的 sessionKey                    */
/* -------------------------------------------------------------------------- */

/**
 * Cage 内置浏览器是 guest 里的 Chromium，跑在隔离用户 alex07 下。
 * 它的 cookie 库是 SQLite（v10 加密），而该 Chromium 的 os_crypt 密钥环
 * 初始化失败，退回到了 Linux Chromium 的固定密钥 "peanuts"。
 *
 * 所以这里可以：sudo 读 alex07 的 cookie 库 → 用 "peanuts" 解密 → 拿到 sessionKey。
 */

const BROWSER_COOKIE_DB = '/home/alex07/profile/Default/Cookies';
const BROWSER_PROFILE_DIRS = [
  '/home/alex07/profile/Default/Cookies',
  '/home/alex07/profile/Cookies',
];

const READ_COOKIE_PY = `
import sqlite3, base64, json, sys, os
paths = ${JSON.stringify(BROWSER_PROFILE_DIRS)}
found = None
for p in paths:
    if os.path.exists(p):
        found = p
        break
if not found:
    print(json.dumps({"error": "no cookie db"}))
    sys.exit(1)
try:
    con = sqlite3.connect(found)
    rows = con.execute("SELECT host_key,name,encrypted_value FROM cookies WHERE host_key LIKE '%claude.ai%'").fetchall()
    out = [{"host": h, "name": n, "enc": base64.b64encode(e).decode()} for h, n, e in rows]
    print(json.dumps(out))
    con.close()
except Exception as e:
    print(json.dumps({"error": str(e)}))
    sys.exit(1)
`;

function readBrowserCookies() {
  const raw = execFileSync('sudo', ['-n', 'python3', '-c', READ_COOKIE_PY], {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const parsed = JSON.parse(raw);
  if (parsed.error) return { ok: false, error: parsed.error };
  return { ok: true, cookies: parsed };
}

/**
 * 通过浏览器控制 API 读 cookie（优先方案）。
 * 优点：能读无痕（incognito）标签、拿到明文、不受 v10/v11 加密和 keyring 限制。
 * 浏览器控制服务在 guest 内 127.0.0.1:18500，token 在 /etc/claude-cage/browser-control.json。
 */
const BROWSER_CONTROL_FILE = '/etc/claude-cage/browser-control.json';
const BROWSER_CONTROL_URL = 'http://127.0.0.1:18500/cookies';
// 完整 cookie 头需要的关键项（sessionKey 认证 + Cloudflare 通行证）
const WANTED_COOKIES = ['sessionKey', 'sessionKeyV3', 'lastActiveOrg', 'cf_clearance', '__cf_bm', '_dd_s', '_cfuvid'];

function readCookiesViaBrowserApi(urls = ['https://claude.ai/new', 'https://claude.ai/']) {
  let token;
  try {
    // 该文件仅 root 可读，用 sudo -n 读（与读 cookie 库一致）
    const raw = execFileSync('sudo', ['-n', 'cat', BROWSER_CONTROL_FILE], {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    token = JSON.parse(raw).token;
  } catch (e) {
    try {
      token = JSON.parse(fs.readFileSync(BROWSER_CONTROL_FILE, 'utf8')).token;
    } catch (e2) {
      return { ok: false, error: `读不到浏览器控制 token：${e2.message || e.message}` };
    }
  }
  const post = (body) => {
    const out = execFileSync(
      'curl',
      ['-s', '-m', '15', '-X', 'POST', BROWSER_CONTROL_URL, '-H', `Authorization: Bearer ${token}`, '-H', 'Content-Type: application/json', '-d', JSON.stringify(body)],
      { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return JSON.parse(out);
  };

  let lastError = '浏览器里没有 claude.ai 标签';
  for (const url of urls) {
    let list;
    try {
      list = post({ url, mode: 'list', scope: 'site' });
    } catch (e) {
      lastError = e.message;
      continue;
    }
    if (!list || !Array.isArray(list.cookies) || !list.cookies.length) {
      lastError = list?.error || `标签 ${url} 没有可读 cookie`;
      continue;
    }
    const wanted = list.cookies.filter((c) => WANTED_COOKIES.includes(c.name));
    const found = {};
    const all = {};
    for (const c of wanted) {
      try {
        const detail = post({ url, mode: 'details', scope: 'site', cookieKey: c.key });
        if (detail && typeof detail.value === 'string' && detail.value) {
          all[c.name] = detail.value;
          if (['sessionKey', 'sessionKeyV3', 'lastActiveOrg'].includes(c.name)) found[c.name] = detail.value;
        }
      } catch {
        /* 单个 cookie 读失败跳过 */
      }
    }
    if (!found.sessionKey && !found.sessionKeyV3) {
      lastError = `标签 ${url} 里没有 sessionKey（可能未登录）`;
      continue;
    }
    const cookieHeader = Object.entries(all).map(([k, v]) => `${k}=${v}`).join('; ');
    return {
      ok: true,
      sessionKey: found.sessionKey || null,
      sessionKeyV3: found.sessionKeyV3 || null,
      lastActiveOrg: found.lastActiveOrg || null,
      cookieHeader,
      incognito: Boolean(list.incognito),
      hostname: list.hostname || 'claude.ai',
      via: 'browser-api',
    };
  }
  return { ok: false, error: lastError };
}

/** 用 Linux Chromium 的固定密钥 "peanuts" 解密 v10 cookie */
function decryptPeanuts(blob) {
  if (!blob || blob.length < 4) return null;
  const version = blob.slice(0, 3).toString('latin1');
  if (version !== 'v10' && version !== 'v11') return blob.toString('utf8');
  for (const [iter, algo] of [[1, 'sha1'], [1003, 'sha1'], [1, 'sha256']]) {
    try {
      const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', iter, 16, algo);
      const iv = Buffer.alloc(16, 0x20);
      const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
      d.setAutoPadding(false);
      let out = Buffer.concat([d.update(blob.slice(3)), d.final()]);
      const pad = out[out.length - 1];
      if (pad > 0 && pad <= 16 && out.length >= pad) out = out.slice(0, -pad);
      if (out.length > 32) out = out.slice(32); // 剥 32 字节 host hash 前缀
      const s = out.toString('utf8');
      if (/^[\x20-\x7e]{8,}$/.test(s)) return s;
    } catch {
      /* try next */
    }
  }
  return null;
}

/**
 * 从浏览器读取当前登录账号的凭据。
 * 优先走浏览器控制 API（能读无痕标签、拿到明文），失败再回退读 cookie 文件（旧方式）。
 */
function detectBrowserAccount() {
  // 1) 优先：浏览器控制 API（支持无痕标签，不受加密限制）
  const viaApi = readCookiesViaBrowserApi();
  if (viaApi.ok) return viaApi;

  // 2) 回退：读 Chromium 的 cookie 文件并用 peanuts 解密（只支持普通 profile 的 v10）
  const got = readBrowserCookies();
  if (!got.ok) {
    return { ok: false, error: `${viaApi.error || '浏览器 API 读取失败'}；cookie 文件读取也失败：${got.error}` };
  }

  // 解密所有 claude.ai cookie，拼成完整 Cookie 头（含 cf_clearance 等 Cloudflare 通行证）
  const decoded = [];
  for (const c of got.cookies) {
    const v = decryptPeanuts(Buffer.from(c.enc, 'base64'));
    if (v && /^[\x20-\x7e]+$/.test(v)) decoded.push({ name: c.name, value: v });
  }

  const sessionKey = decoded.find((c) => c.name === 'sessionKey')?.value || null;
  const sessionKeyV3 = decoded.find((c) => c.name === 'sessionKeyV3')?.value || null;
  const lastActiveOrg = decoded.find((c) => c.name === 'lastActiveOrg')?.value || null;
  const cookieHeader = decoded.map((c) => `${c.name}=${c.value}`).join('; ');

  return { ok: true, sessionKey, sessionKeyV3, lastActiveOrg, cookieHeader, via: 'cookie-file' };
}

/* -------------------------------------------------------------------------- */
/* 工具定义                                                                   */
/* -------------------------------------------------------------------------- */

const TOOLS = [
  {
    name: 'scheduler_status',
    description: '查看账号池状态：每个账号的可用/冷却/失效状态、冷却倒计时、切号与请求统计。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'scheduler_connection',
    description: '返回让外部 agent 接入本调度器的连接信息（地址与环境变量）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'scheduler_add_account',
    description: '添加一个 claude.ai 免费账号。传入 sessionKey（浏览器 cookie），自动校验并获取组织信息。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '账号显示名，例如 free-1' },
        session_key: { type: 'string', description: 'claude.ai 的 sessionKey cookie 值，sk-ant-sid01- 开头' },
        sessionKey: { type: 'string', description: 'session_key 的兼容别名' },
      },
      required: ['name'],
      anyOf: [{ required: ['session_key'] }, { required: ['sessionKey'] }],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_autodetect',
    description: '从内置浏览器自动读取当前登录的 claude.ai 账号并加入池子，无需手动复制 sessionKey。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '可选的账号显示名；省略时按邮箱自动命名' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_open_browser',
    description: '在内置浏览器打开 claude.ai 登录页，用户登录或注册后即可自动识别账号。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要打开的地址，默认 claude.ai 登录页' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_remove_account',
    description: '从池子里删除一个账号。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_switch_account',
    description: '手动把当前优先使用的账号切换到指定账号。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_set_strategy',
    description: '切换账号调度策略：默认（健康度）、优先剩余量多、优先用得最少、按导入时间、按优先级、严格轮询。',
    inputSchema: {
      type: 'object',
      properties: {
        strategy: {
          type: 'string',
          description: '策略 ID：default / most-remaining / least-used / oldest / priority / round-robin',
          enum: ['default', 'most-remaining', 'least-used', 'oldest', 'priority', 'round-robin'],
        },
      },
      required: ['strategy'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_set_enabled',
    description: '启用或停用指定账号；停用的账号不会接收代理请求。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, enabled: { type: 'boolean' } },
      required: ['name', 'enabled'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_clear_logs',
    description: '清空请求日志和切换事件，保留账号状态与用量统计。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_usage',
    description: '刷新指定账号或全部账号的上游用量读数，与本地观测用量分别返回。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: '可选账号名；省略时刷新全部账号' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_probe',
    description: '重新校验指定账号或全部账号的 cookie，并刷新组织信息。',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: '可选账号名；省略时检查全部账号' } } },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_revive',
    description: '手动解除某个账号的冷却或失效标记，让它恢复可用。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_reset_circuit',
    description: '复位账号熔断（清空异常计数），用于误触发后恢复调度。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_check_update',
    description: '检查是否有新版本（读取项目 Release）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_apply_update',
    description: '下载并安装最新版本，完成后需要重新加载插件生效。',
    inputSchema: {
      type: 'object',
      properties: { force: { type: 'boolean', description: '即使已是最新也强制重装' } },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_egress_status',
    description: '查看出口状态：当前出口 IP、期望 IP、是否熔断（防止真实 IP 泄漏）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_egress_check',
    description: '立即体检出口 IP，确认流量仍走隔离出口。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'scheduler_egress_trust',
    description: '人工确认当前出口可信并解除出口熔断（把当前 IP 设为新基线）。',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
];

/* -------------------------------------------------------------------------- */
/* 工具实现                                                                   */
/* -------------------------------------------------------------------------- */

function sessionKeyOf(input) {
  const t = String(input || '').trim();
  let m = /sk-ant-sid\d+-[A-Za-z0-9_\-]+/.exec(t);
  if (m) return m[0];
  m = /session_?key\s*[=:]\s*"?([^";\s]+)"?/i.exec(t);
  if (m) return m[1];
  return null;
}

function buildSnapshot() {
  if (!pool) {
    return { accounts: [], recent: [], version: PLUGIN_VERSION, proxy: { running: false, error: proxyError || '代理未启动' }, connection: null, stats: { requests: 0, switches: 0, rateLimited: 0, dead: 0, rejects: 0 } };
  }
  const snap = pool.snapshot();
  const connection = proxy
    ? {
        base_url: `http://127.0.0.1:${proxy.port}`,
        anthropic_base_url: `http://127.0.0.1:${proxy.port}`,
        openai_base_url: `http://127.0.0.1:${proxy.port}/v1`,
        env_anthropic: `ANTHROPIC_BASE_URL=http://127.0.0.1:${proxy.port}`,
        env_openai: `OPENAI_BASE_URL=http://127.0.0.1:${proxy.port}/v1`,
      }
    : null;
  const recent = proxy?.getRecent ? proxy.getRecent() : proxy?.recent ? proxy.recent.slice(-300).reverse() : [];
  // recent 必须放在顶层，前端读 data.recent；proxy 里不再重复塞 recent
  return { ...snap, version: PLUGIN_VERSION, recent, egress: proxy?.egress?.snapshot ? proxy.egress.snapshot() : snap.egress, proxy: proxy ? { port: proxy.port, running: true, error: null } : { running: false, error: proxyError }, connection };
}

/**
 * 自动检测核心：读浏览器 cookie → 解密 → bootstrap 验证 → 加入池子。
 * 供「自动检测」工具和启动时的兜底逻辑复用。
 * @returns {{ok, already?, name?, email?, org?, error?}}
 */
async function performAutodetect(requestedName) {
  const det = detectBrowserAccount();
  if (!det.ok) return { ok: false, error: `无法读取浏览器 cookie：${det.error || '未知错误'}` };
  if (!det.sessionKey && !det.sessionKeyV3) {
    return { ok: false, error: '浏览器里没找到 claude.ai 的 sessionKey（可能还没登录 claude.ai）' };
  }

  // 优先 sessionKey，失败再试 sessionKeyV3；bootstrap 带完整 cookie 过 Cloudflare
  let key = det.sessionKey;
  let boot = key
    ? await cw.bootstrap(key, { cookieHeader: det.cookieHeader }).catch((e) => ({ ok: false, error: e.message }))
    : null;
  if ((!boot || !boot.ok) && det.sessionKeyV3) {
    key = det.sessionKeyV3;
    boot = await cw.bootstrap(key, { cookieHeader: det.cookieHeader }).catch((e) => ({ ok: false, error: e.message }));
  }
  if (!boot || !boot.ok) {
    return { ok: false, error: `校验失败：${boot?.error || boot?.kind || '未知'}（浏览器里登录的这个账号可能已失效）` };
  }

  const orgUuid = det.lastActiveOrg || boot.orgUuid || '';
  const email = boot.email || '';

  // 已在池子里就跳过（按 sessionKey 去重），并刷新完整 cookie
  const dup = accounts.find((a) => a.sessionKey === key);
  if (dup) {
    dup.cookieHeader = det.cookieHeader;
    if (det.lastActiveOrg) dup.orgUuid = det.lastActiveOrg;
    if (email) dup.email = email;
    saveAccounts(accounts);
    return { ok: true, already: true, name: dup.name, email: dup.email };
  }

  // 命名：用户给的 name 优先，否则邮箱前缀
  let name = String(requestedName || '').trim();
  if (!name) {
    name = email ? email.split('@')[0].replace(/[^\w.-]+/g, '-') : `auto-${accounts.length + 1}`;
  }
  if (accounts.some((a) => a.name === name)) {
    let n = 2;
    while (accounts.some((a) => a.name === `${name}-${n}`)) n++;
    name = `${name}-${n}`;
  }

  const acct = {
    name,
    sessionKey: key,
    cookieHeader: det.cookieHeader,
    orgUuid,
    orgName: boot.orgName || '',
    email,
    plan: boot.plan || '',
    priority: 100,
    disabled: false,
    addedAt: Math.floor(Date.now() / 1000),
    note: '自动检测（浏览器登录）',
  };
  accounts.push(acct);
  pool.state.accounts[name] = { status: 'ready' };
  saveAccounts(accounts);
  log('ok', `自动检测到账号 ${name}（${email || orgUuid}）已加入池子`);

  // 自动探测用量：发一条最小的 "Hi" 消息触发 message_limit，获取 5h/7d 读数
  probeUsage(acct).catch(() => null).then((r) => {
    if (r?.ok) log('ok', `账号 ${name} 用量探测成功`);
  });

  return { ok: true, name, email, org: orgUuid };
}

let usageRefresh = null;

async function refreshUsage(name, probe = false) {
  if (!pool) return [{ ok: false, error: '代理未启动' }];
  if (usageRefresh) await usageRefresh;
  const selected = name ? accounts.filter((account) => account.name === name) : accounts.filter((account) => !account.disabled);
  if (name && !selected.length) return [{ name, ok: false, error: `没有账号 "${name}"` }];
  const task = (async () => {
    const results = [];
    for (const account of selected) {
      try {
        const result = await cw.getUsage(account.sessionKey, account.orgUuid, account.cookieHeader ? { cookieHeader: account.cookieHeader } : {});
        const quota = result?.quota || result;
        const hasReadings = Boolean(quota?.hasReadings || quota?.fiveHour || quota?.sevenDay || quota?.five_hour || quota?.seven_day);
        if (result && result.ok && hasReadings) {
          pool.setQuota(account.name, quota);
          results.push({ name: account.name, ok: true, quota: pool.info(account.name).quota || null });
          continue;
        }
        // GET /usage 无读数（免费档常见）：如果允许探测，发一条最小 "Hi" 触发 message_limit
        if (probe) {
          const probed = await probeUsage(account).catch(() => ({ ok: false, error: '探测失败' }));
          if (probed?.ok && (probed.quota?.fiveHour || probed.quota?.sevenDay)) {
            results.push({ name: account.name, ok: true, quota: probed.quota, probed: true });
            continue;
          }
          results.push({ name: account.name, ok: false, probed: true, error: probed?.error || '仍无用量读数（免费档有时不返回）' });
          continue;
        }
        results.push({ name: account.name, ok: false, error: result?.error || result?.kind || '没有用量读数' });
      } catch (error) {
        results.push({ name: account.name, ok: false, error: error.message });
      }
    }
    return results;
  })();
  usageRefresh = task;
  try { return await task; } finally { if (usageRefresh === task) usageRefresh = null; }
}

// 只读刷新与状态轮询分开；不从 UI 状态请求触发上游调用。
const usageRefreshTimer = setInterval(() => { refreshUsage().catch((error) => log('warn', `用量刷新失败: ${error.message}`)); }, 15 * 60 * 1000);
usageRefreshTimer.unref?.();
setImmediate(() => { refreshUsage().catch((error) => log('warn', `用量刷新失败: ${error.message}`)); });

// cookie 自动续期：定期从浏览器读新鲜 cookie（含 cf_clearance），更新池子里账号的 cookieHeader。
// cf_clearance 约 30~60 分钟过期，所以每 10 分钟刷一次，保证调度器始终持有有效通行证。
const cookieRefreshTimer = setInterval(() => {
  try {
    const updated = refreshCookiesFromBrowser();
    if (updated) log('ok', `cookie 自动续期：更新了 ${updated} 个账号`);
  } catch (e) {
    log('warn', `cookie 续期失败: ${e.message}`);
  }
}, 10 * 60 * 1000);
cookieRefreshTimer.unref?.();

// 出口守卫：每 60 秒体检一次出口 IP，异常时 fail closed（不发上游请求）
const egressTimer = setInterval(async () => {
  try {
    if (!proxy?.egress) return;
    const r = await proxy.egress.check();
    pool.save();
    if (!r.ok && r.status === 'tripped') log('error', `出口守卫熔断：${r.reason}`);
  } catch (e) {
    log('warn', `出口体检失败：${e.message}`);
  }
}, 60 * 1000);
egressTimer.unref?.();
setImmediate(async () => {
  try {
    if (!proxy?.egress) return;
    const r = await proxy.egress.check();
    pool.save();
    if (r.ok) log('ok', `出口体检通过，出口 IP = ${r.ip}`);
    else log('warn', `出口体检未通过：${r.reason || r.status}`);
  } catch (e) {
    log('warn', `首次出口体检失败：${e.message}`);
  }
});

/**
 * 用量探测：发一条最小的 "Hi" 消息，从响应里的 message_limit 事件解析用量读数。
 * 只在有完整 cookie（含 cf_clearance）时可靠；无 cookie 时尝试也失败无害。
 */
async function probeUsage(account) {
  if (!pool || !account || !account.sessionKey) return { ok: false, error: '账号无效' };
  // 冷却中的账号不发探测消息：既浪费额度，也会把冷却时间越拖越长
  if (account.name && pool.status(account.name) === 'cooling') {
    return { ok: false, skipped: true, error: '账号冷却中，跳过探测' };
  }
  // 刚被上游限流时不要发探测消息：会把冷却越拖越长
  const lastLimit = Number(pool.state.pacing?.lastLimitAt) || 0;
  if (lastLimit && Math.floor(Date.now() / 1000) - lastLimit < 120) {
    return { ok: false, skipped: true, error: '上游刚限流，跳过探测以免加重' };
  }
  const opts = account.cookieHeader ? { cookieHeader: account.cookieHeader } : {};
  let conv = null;
  try {
    conv = await cw.createConversation(account.sessionKey, account.orgUuid, opts);
    if (!conv.ok) return { ok: false, error: conv.error || '建会话失败' };
    const payload = {
      prompt: '\n\nHuman: Hi\n\nAssistant:',
      timezone: CFG.timezone,
      attachments: [],
      files: [],
      rendering_mode: 'messages',
    };
    const upstream = await cw.startCompletion(account.sessionKey, account.orgUuid, conv.uuid, payload, opts);
    const status = upstream.statusCode;
    let raw = '';
    upstream.setEncoding('utf8');
    upstream.on('data', (c) => { raw += c; });
    await new Promise((resolve) => {
      upstream.on('end', resolve);
      upstream.on('error', resolve);
      upstream.on('aborted', resolve);
      upstream.on('close', resolve);
    });
    cw.deleteConversation(account.sessionKey, account.orgUuid, conv.uuid, opts).catch(() => {});
    if (status !== 200) {
      return { ok: false, error: `探测消息 HTTP ${status}` };
    }
    const { normalizeUsagePayload } = require('./lib/usage');
    let quota = null;
    const reader = cw.createSseReader((ev) => {
      if (ev.type === 'message_limit') quota = normalizeUsagePayload(ev, 'response');
    });
    reader.feed(raw);
    reader.flush();
    if (quota) {
      pool.setQuota(account.name, quota);
      return { ok: true, quota: pool.info(account.name).quota || null };
    }
    return { ok: true, quota: null, note: '未收到用量读数（免费档有时不返回）' };
  } catch (e) {
    if (conv?.ok) cw.deleteConversation(account.sessionKey, account.orgUuid, conv.uuid, opts).catch(() => {});
    return { ok: false, error: e.message };
  }
}

/** 用浏览器当前的完整 cookie 刷新池子里账号的 cookieHeader（自动续期） */
function refreshCookiesFromBrowser() {
  const det = detectBrowserAccount();
  if (!det.ok || !det.cookieHeader) return 0;
  let updated = 0;
  for (const account of accounts) {
    if (account.sessionKey && (account.sessionKey === det.sessionKey || account.sessionKey === det.sessionKeyV3)) {
      if (account.cookieHeader !== det.cookieHeader) {
        account.cookieHeader = det.cookieHeader;
        updated++;
      }
    }
  }
  if (updated) saveAccounts(accounts);
  return updated;
}

// 启动兜底：池子为空时自动检测一次浏览器登录的账号，
// 这样 reload 或重启后无需手动点「自动检测」。
setImmediate(async () => {
  if (accounts.length > 0) return;
  try {
    const r = await performAutodetect(null);
    if (r.ok) log('ok', `启动自动检测：${r.name}（${r.email || r.org}）`);
    else log('warn', `启动自动检测未命中：${r.error || '无账号'}`);
  } catch (e) {
    log('warn', `启动自动检测异常：${e.message}`);
  }
});

// 启动预热：对已入池账号各 GET 一次 /new，建立浏览器式会话，降低风控。失败无害。
setImmediate(async () => {
  await new Promise((resolve) => setTimeout(resolve, 2000)); // 等 autodetect 先跑
  for (const a of accounts.filter((x) => !x.disabled)) {
    try {
      await cw.warmup(a.sessionKey, a.cookieHeader ? { cookieHeader: a.cookieHeader } : {});
    } catch {
      /* ignore */
    }
  }
});

async function callTool(name, args) {
  switch (name) {
    case 'scheduler_status': {
      const snap = buildSnapshot();
      return {
        content: [{ type: 'text', text: JSON.stringify(snap) }],
        structuredContent: snap,
      };
    }

    case 'scheduler_connection': {
      const snap = buildSnapshot();
      return {
        content: [{ type: 'text', text: JSON.stringify(snap.connection || { error: '代理未启动' }) }],
        structuredContent: snap.connection || { error: '代理未启动' },
      };
    }

    case 'scheduler_add_account': {
      const name = String(args.name || '').trim();
      const key = sessionKeyOf(args.session_key) || sessionKeyOf(args.sessionKey);
      if (!name) return errResult('请提供账号名');
      if (!key) return errResult('sessionKey 无效，应以 sk-ant-sid01- 开头');
      if (accounts.some((a) => a.name === name)) return errResult(`账号 "${name}" 已存在`);

      // 尝试从浏览器读完整 cookie：如果浏览器里登录的 sessionKey 与手动粘贴的一致，带上 cf_clearance 等完整 cookie
      const det = detectBrowserAccount();
      const matchCookie = det.ok && (det.sessionKey === key || det.sessionKeyV3 === key) ? det.cookieHeader : null;

      const boot = await cw.bootstrap(key, matchCookie ? { cookieHeader: matchCookie } : {}).catch((e) => ({ ok: false, error: e.message }));
      if (!boot.ok) {
        return errResult(`校验失败：${boot.error || boot.kind}（确认这个 cookie 还能在 claude.ai 正常对话）`);
      }

      const acct = {
        name,
        sessionKey: key,
        cookieHeader: matchCookie,
        orgUuid: boot.orgUuid || '',
        orgName: boot.orgName || '',
        email: boot.email || '',
        plan: boot.plan || '',
        priority: 100,
        disabled: false,
        addedAt: Math.floor(Date.now() / 1000),
        note: '',
      };
      accounts.push(acct);
      pool.state.accounts[name] = { status: 'ready' };
      saveAccounts(accounts);
      log('ok', `账号 ${name} 已添加（${boot.email || boot.orgUuid}）${matchCookie ? '（已带完整 cookie）' : ''}`);

      // 自动探测用量：发一条最小的 "Hi" 消息触发 message_limit，获取 5h/7d 读数
      let quotaResult = null;
      if (matchCookie) {
        quotaResult = await probeUsage(acct).catch(() => null);
        if (quotaResult?.ok) log('ok', `账号 ${name} 用量探测成功`);
      }

      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, email: boot.email, org: boot.orgUuid, plan: boot.plan, probed: Boolean(quotaResult?.ok) }) }],
        structuredContent: { ok: true, email: boot.email, org: boot.orgUuid, plan: boot.plan, probed: Boolean(quotaResult?.ok) },
      };
    }

    case 'scheduler_autodetect': {
      const r = await performAutodetect(args.name);
      if (!r.ok) return errResult(r.error);
      return {
        content: [{ type: 'text', text: JSON.stringify(r) }],
        structuredContent: r,
      };
    }

    case 'scheduler_open_browser': {
      const url = String(args.url || 'https://claude.ai/login').trim();
      // 只允许打开 claude.ai，避免被用来打开任意站点
      if (!/^https:\/\/claude\.ai(\/|$)/.test(url)) return errResult('只支持打开 claude.ai 页面');
      try {
        execFileSync('/usr/local/bin/cage-open', [url], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, url }) }],
          structuredContent: { ok: true, url },
        };
      } catch (e) {
        return errResult(`打开浏览器失败：${e.stderr || e.message}`);
      }
    }

    case 'scheduler_remove_account': {
      const name = String(args.name || '').trim();
      const idx = accounts.findIndex((a) => a.name === name);
      if (idx === -1) return errResult(`没有账号 "${name}"`);
      accounts.splice(idx, 1);
      delete pool.state.accounts[name];
      saveAccounts(accounts);
      log('ok', `账号 ${name} 已删除`);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } };
    }

    case 'scheduler_switch_account': {
      const name = String(args.name || '').trim();
      if (!pool.state.accounts[name]) return errResult(`没有账号 "${name}"`);
      pool.forceSwitch(name);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true, active: pool.pick() } };
    }

    case 'scheduler_set_strategy': {
      const valid = ['default', 'most-remaining', 'least-used', 'oldest', 'priority', 'round-robin'];
      const next = String(args.strategy || '').trim();
      if (!valid.includes(next)) return errResult(`不支持的策略：${next || '(空)'}`);
      const applied = pool.setStrategy(next);
      const label = (pool.constructor.STRATEGIES || []).find((s) => s.id === applied)?.label || applied;
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, strategy: applied, label }) }],
        structuredContent: { ok: true, strategy: applied, label, active: pool.pick() },
      };
    }

    case 'scheduler_set_enabled': {
      const name = String(args.name || '').trim();
      const account = accounts.find((item) => item.name === name);
      if (!account) return errResult(`没有账号 "${name}"`);
      if (typeof args.enabled !== 'boolean') return errResult('请提供 enabled 布尔值');
      account.disabled = !args.enabled;
      saveAccounts(accounts);
      pool.saveNow();
      const result = { ok: true, name, enabled: !account.disabled, active: pool.pick() };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    case 'scheduler_clear_logs': {
      if (proxy?.clearLogs) proxy.clearLogs();
      const result = { ok: true };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    case 'scheduler_usage': {
      // 手动刷新才探测（发最小 "Hi" 触发 message_limit），定时器自动刷新不探测
      const results = await refreshUsage(String(args.name || '').trim() || null, true);
      const result = { ok: results.every((item) => item.ok), results };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    case 'scheduler_probe': {
      const name = String(args.name || '').trim();
      const selected = name ? accounts.filter((account) => account.name === name) : accounts;
      if (name && !selected.length) return errResult(`没有账号 "${name}"`);

      const results = [];
      for (const account of selected) {
        const options = account.cookieHeader ? { cookieHeader: account.cookieHeader } : {};
        const r = await cw.bootstrap(account.sessionKey, options).catch((e) => ({ ok: false, error: e.message }));
        if (r.ok) {
          pool.revive(account.name);
          if (r.orgUuid) account.orgUuid = r.orgUuid;
          if (r.email) account.email = account.email;
          if (r.orgName) account.orgName = r.orgName;
          if (r.plan) account.plan = r.plan;
          results.push({ name: account.name, ok: true, plan: r.plan, email: r.email });
        } else {
          if (r.kind === 'invalid_cookie' || r.kind === 'banned') pool.noteDead(account.name, r.kind);
          results.push({ name: account.name, ok: false, error: r.error || r.kind || 'probe_failed' });
        }
      }
      saveAccounts(accounts);
      // 全部账号检查通过 → 自动复位账号熔断（消除误触发）
      const allOk = results.every((item) => item.ok);
      if (allOk && results.length) pool.resetCircuit('账号检查全部通过，自动复位');
      pool.saveNow();
      const result = { ok: allOk, results };
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }

    case 'scheduler_check_update': {
      const latest = await updater.fetchLatestRelease().catch((e) => ({ ok: false, error: e.message }));
      if (!latest.ok) return errResult(latest.error);
      const cmp = updater.compareVersions(latest.version, PLUGIN_VERSION);
      const result = {
        ok: true,
        current: PLUGIN_VERSION,
        latest: latest.version,
        hasUpdate: cmp > 0,
        name: latest.name,
        notes: (latest.notes || '').slice(0, 4000),
        publishedAt: latest.publishedAt,
        asset: latest.asset,
        repo: updater.REPO,
      };
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    case 'scheduler_apply_update': {
      const r = await updater
        .updateFromRelease(PLUGIN_VERSION, __dirname, { force: args.force === true })
        .catch((e) => ({ ok: false, error: e.message }));
      if (!r.ok) return errResult(r.error);
      if (r.upToDate) {
        return { content: [{ type: 'text', text: JSON.stringify(r) }], structuredContent: r };
      }
      log('ok', `插件已更新 ${r.from} → ${r.to}（重新加载后生效）`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ ...r, needsReload: true }) }],
        structuredContent: { ...r, needsReload: true },
      };
    }

    case 'scheduler_reset_circuit': {
      const snap = pool.resetCircuit('手动复位');
      log('ok', '账号熔断已手动复位');
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, circuit: snap }) }], structuredContent: { ok: true, circuit: snap } };
    }

    case 'scheduler_egress_status': {
      const snap = proxy?.egress?.snapshot ? proxy.egress.snapshot() : (pool?.state?.egress || { status: 'unknown' });
      return { content: [{ type: 'text', text: JSON.stringify(snap) }], structuredContent: snap };
    }

    case 'scheduler_egress_check': {
      if (!proxy?.egress) return errResult('代理未启动，无法体检出口');
      const r = await proxy.egress.check().catch((error) => ({ ok: false, error: error.message }));
      pool.save();
      const snap = proxy.egress.snapshot();
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: Boolean(r.ok), result: r, egress: snap }) }],
        structuredContent: { ok: Boolean(r.ok), result: r, egress: snap },
      };
    }

    case 'scheduler_egress_trust': {
      if (!proxy?.egress) return errResult('代理未启动');
      const snap = proxy.egress.trustCurrentEgress();
      pool.save();
      log('ok', `人工确认出口可信，基线 IP = ${snap.expectedIp || '未记录'}`);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, egress: snap }) }], structuredContent: { ok: true, egress: snap } };
    }

    case 'scheduler_revive': {
      const name = String(args.name || '').trim();
      if (!pool.state.accounts[name]) return errResult(`没有账号 "${name}"`);
      pool.revive(name);
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true } };
    }

    default:
      return null;
  }
}

function errResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/* -------------------------------------------------------------------------- */
/* MCP stdio 协议                                                             */
/* -------------------------------------------------------------------------- */

function mcpAnswer(request) {
  const method = request.method;
  if (method === 'initialize') {
    return {
      protocolVersion: request.params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'claude-scheduler', version: '0.1.0' },
    };
  }
  if (method === 'tools/list') {
    return { tools: TOOLS };
  }
  if (method === 'tools/call') {
    const name = request.params?.name;
    const args = request.params?.arguments || {};
    return callTool(name, args);
  }
  if (method === 'ping') return {};
  return null;
}

function writeReply(reply) {
  process.stdout.write(JSON.stringify(reply) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (request.id == null) return; // 通知，无需回复

  let result;
  try {
    const p = mcpAnswer(request);
    if (p && typeof p.then === 'function') {
      // 工具调用可能是异步的
      p.then(
        (res) => writeReply({ jsonrpc: '2.0', id: request.id, result: res }),
        (e) => writeReply({ jsonrpc: '2.0', id: request.id, error: { code: -32005, message: e.message } })
      );
      return;
    }
    result = p;
  } catch (e) {
    writeReply({ jsonrpc: '2.0', id: request.id, error: { code: -32005, message: e.message } });
    return;
  }

  if (result == null) {
    writeReply({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } });
  } else {
    writeReply({ jsonrpc: '2.0', id: request.id, result });
  }
});

rl.on('close', () => {
  // 进程退出
  process.exit(0);
});

process.on('SIGTERM', () => {
  try {
    pool.saveNow();
  } catch {
    /* ignore */
  }
  process.exit(0);
});
