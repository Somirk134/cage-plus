'use strict';

/**
 * claude.ai 网页接口客户端。
 *
 * 免费账号没有 API key，也没有 setup-token，唯一的凭据是浏览器的
 * sessionKey cookie（形如 sk-ant-sid01-...）。
 *
 * 用到的接口（与 clewdr / claude2api 等实现一致）：
 *   GET    /api/bootstrap                                          → 拿组织 uuid
 *   POST   /api/organizations/{org}/chat_conversations             → 建临时会话
 *   POST   /api/organizations/{org}/chat_conversations/{id}/completion  → SSE 流
 *   DELETE /api/organizations/{org}/chat_conversations/{id}        → 清理
 */

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { URL } = require('node:url');
const { spawn, spawnSync } = require('node:child_process');
const { PassThrough } = require('node:stream');

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 网页版 claude.ai 客户端指纹头（参考 claude2api 等反代的 headers 集合）
const WEB_CLIENT_SHA = '882d9a7d43eced6a100e636e1dfdebc55764bd78';
const WEB_CLIENT_VERSION = '1.0.0';

/** 用 sessionKey 确定性生成一个稳定 uuid5，保证同账号每次请求的设备/匿名 id 一致 */
function stableUuid(seed) {
  const crypto = require('node:crypto');
  const h = crypto.createHash('sha1').update(String(seed || 'claude-web')).digest();
  h[6] = (h[6] & 0x0f) | 0x50; // version 5
  h[8] = (h[8] & 0x3f) | 0x80; // variant
  const hex = h.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const HARDCODED_BASE = 'https://claude.ai';

// 可在运行时改（测试指向 mock，或走自建反代）
let DEFAULT_BASE = HARDCODED_BASE;

// 请求头画像。部署进 Cage 后会被设成 guest 的 UA/语言，
// 保证和账号登录时的环境一致，别露馅。
let HEADER_PROFILE = {
  userAgent: CHROME_UA,
  acceptLanguage: 'en-US,en;q=0.9',
};

function setBase(base) {
  DEFAULT_BASE = base || HARDCODED_BASE;
}

function setHeaderProfile({ userAgent, acceptLanguage } = {}) {
  if (userAgent) HEADER_PROFILE.userAgent = userAgent;
  if (acceptLanguage) HEADER_PROFILE.acceptLanguage = acceptLanguage;
}

function baseHeaders(sessionKey, extra = {}) {
  const { cookieHeader, ...rest } = extra || {};
  const cookie = cookieHeader || `sessionKey=${sessionKey}`;
  const seed = sessionKey || cookie;
  const deviceId = stableUuid(seed);
  return {
    'user-agent': HEADER_PROFILE.userAgent,
    'accept-language': HEADER_PROFILE.acceptLanguage,
    accept: '*/*',
    'content-type': 'application/json',
    origin: DEFAULT_BASE,
    referer: `${DEFAULT_BASE}/new`,
    cookie,
    'accept-encoding': 'identity',
    // 网页版客户端指纹头，让请求看起来像 claude.ai 网页前端发出的
    'anthropic-client-platform': 'web_claude_ai',
    'anthropic-client-version': WEB_CLIENT_VERSION,
    'anthropic-client-sha': WEB_CLIENT_SHA,
    'anthropic-anonymous-id': `claudeai.v1.${deviceId}`,
    'anthropic-device-id': deviceId,
    ...rest,
  };
}

/* -------------------------------------------------------------------------- */
/* TLS 指纹 sidecar：curl_cffi 模拟 Chrome 指纹，降低 Cloudflare 风控          */
/* -------------------------------------------------------------------------- */

const SIDECAR_PATH = path.join(__dirname, 'tls_sidecar.py');
let sidecarChecked = false;
let sidecarAvailable = false;

function checkSidecar() {
  if (sidecarChecked) return sidecarAvailable;
  sidecarChecked = true;
  try {
    const r = spawnSync('python3', ['-c', 'import curl_cffi'], { timeout: 15000, encoding: 'utf8' });
    sidecarAvailable = r.status === 0;
  } catch {
    sidecarAvailable = false;
  }
  return sidecarAvailable;
}

/** 非流式 sidecar 请求：返回 {status, headers, body} */
function sidecarOnce(opts) {
  return new Promise((resolve, reject) => {
    const py = spawn('python3', [SIDECAR_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    py.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    py.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    py.on('error', reject);
    py.on('close', (code) => {
      if (code !== 0) return reject(new Error(`sidecar 失败(${code}): ${stderr.slice(0, 300)}`));
      try {
        const r = JSON.parse(stdout);
        if (r.error) return reject(new Error(r.error));
        resolve({ status: r.status, headers: r.headers || {}, body: r.body || '' });
      } catch (e) {
        reject(e);
      }
    });
    py.stdin.write(JSON.stringify(opts));
    py.stdin.end();
  });
}

/** 流式 sidecar 请求：返回模拟 IncomingMessage 的对象 */
function sidecarStream(opts) {
  return new Promise((resolve, reject) => {
    const py = spawn('python3', [SIDECAR_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    let headerStr = '';
    let headerDone = false;
    let resolved = false;
    const bodyStream = new PassThrough();

    py.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    py.on('error', reject);

    py.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (!headerDone) {
        headerStr += text;
        const nl = headerStr.indexOf('\n');
        if (nl === -1) return;
        const line = headerStr.slice(0, nl).trim();
        const rest = headerStr.slice(nl + 1);
        headerDone = true;
        let header;
        try { header = JSON.parse(line); } catch (e) { reject(e); py.kill(); return; }
        if (header.error) { reject(new Error(header.error)); py.kill(); return; }
        resolved = true;
        resolve({
          statusCode: header.status,
          headers: header.headers || {},
          setEncoding(enc) { bodyStream.setEncoding(enc); },
          on(ev, cb) { bodyStream.on(ev, cb); },
          once(ev, cb) { bodyStream.once(ev, cb); },
          destroy() { py.kill(); bodyStream.destroy(); },
        });
        if (rest) bodyStream.write(rest);
      } else {
        bodyStream.write(text);
      }
    });

    py.stdout.on('end', () => { bodyStream.end(); });
    py.on('close', (code) => {
      if (!resolved) {
        reject(new Error(`sidecar 退出 ${code}: ${stderr.slice(0, 300)}`));
      } else {
        bodyStream.end();
      }
    });

    py.stdin.write(JSON.stringify(opts));
    py.stdin.end();
  });
}

/**
 * 发一个请求，返回 {status, headers, body}（body 为字符串）
 * 流式场景用 requestStream()。优先走 TLS 指纹 sidecar，失败回退 Node 原生。
 */
function requestOnce(opts) {
  const { base = DEFAULT_BASE, method = 'GET', path: reqPath, sessionKey, body, timeoutMs = 60000, extraHeaders, cookieHeader } = opts;
  const u = new URL(reqPath, base);
  const isHttps = u.protocol === 'https:';
  const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

  const headers = baseHeaders(sessionKey, { ...(extraHeaders || {}), cookieHeader });
  if (payload) headers['content-length'] = payload.length;

  if (isHttps && checkSidecar()) {
    return sidecarOnce({
      method,
      url: u.toString(),
      headers,
      body: payload ? payload.toString('utf8') : null,
      timeout: Math.max(10, Math.ceil(timeoutMs / 1000)),
    }).catch(() => nodeRequestOnce({ u, isHttps, method, headers, payload, timeoutMs }));
  }
  return nodeRequestOnce({ u, isHttps, method, headers, payload, timeoutMs });
}

function nodeRequestOnce({ u, isHttps, method, headers, payload, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = (isHttps ? https : http).request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        method,
        path: u.pathname + u.search,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        );
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`超时 ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** 流式请求，返回上游流（IncomingMessage 或 sidecar 包装对象），调用方自己消费 SSE */
function requestStream(opts) {
  const { base = DEFAULT_BASE, method = 'POST', path: reqPath, sessionKey, body, timeoutMs = 300000, extraHeaders, cookieHeader } = opts;
  const u = new URL(reqPath, base);
  const isHttps = u.protocol === 'https:';
  const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));

  const headers = baseHeaders(sessionKey, {
    ...(extraHeaders || {}),
    accept: 'text/event-stream',
    cookieHeader,
  });
  if (payload) headers['content-length'] = payload.length;

  if (isHttps && checkSidecar()) {
    return sidecarStream({
      method,
      url: u.toString(),
      headers,
      body: payload ? payload.toString('utf8') : null,
      timeout: Math.max(10, Math.ceil(timeoutMs / 1000)),
      stream: true,
    }).catch(() => nodeRequestStream({ u, isHttps, method, headers, payload, timeoutMs }));
  }
  return nodeRequestStream({ u, isHttps, method, headers, payload, timeoutMs });
}

function nodeRequestStream({ u, isHttps, method, headers, payload, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const req = (isHttps ? https : http).request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        method,
        path: u.pathname + u.search,
        headers,
        timeout: timeoutMs,
      },
      resolve
    );
    req.on('timeout', () => req.destroy(new Error(`流式超时 ${timeoutMs}ms`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/* -------------------------------------------------------------------------- */
/* 错误归类                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 把 HTTP 状态 + 响应体翻译成调度器能用的信号。
 * @returns {'rate_limited'|'invalid_cookie'|'banned'|'overloaded'|'bad_request'|'unknown'}
 */
function classifyError(status, bodyText) {
  const t = (bodyText || '').toLowerCase();

  if (status === 429) return 'rate_limited';
  if (status === 401) return 'invalid_cookie';
  if (status === 403) {
    if (/banned|suspended|violat|blocked|deactivat|disabled|terminat/.test(t)) return 'banned';
    return 'invalid_cookie';
  }
  if (status === 400) return 'bad_request';
  if (status === 529 || status === 503) return 'overloaded';
  // claude.ai 有时候 200 里塞错误
  if (/rate limit|usage limit|out of messages|message limit/.test(t)) return 'rate_limited';
  if (/banned|suspended|violat|deactivat|terminat/.test(t)) return 'banned';
  return 'unknown';
}

/**
 * 区分两类 429：
 *  - quota：真正的额度耗尽（会提示 message limit / usage limit / out of messages 等），
 *           应该按 upstream 给的 resetsAt 长时间冷却。
 *  - burst：短时突发限流（"Rate limited. Please try again later." / too many requests），
 *           只需要短退避（几十秒），用 resetsAt 会把账号白白挂起一小时。
 */
function rateLimitKind(bodyText) {
  const t = (bodyText || '').toLowerCase();
  if (/message limit|usage limit|out of messages|reached your|you've hit|free plan limit|limit reached|over limit/.test(t)) {
    return 'quota';
  }
  return 'burst';
}

/** 限流后冷却时长：quota 用 resetsAt/兜底长冷却，burst 只做短退避 */
function cooldownFromResponse(headers, bodyText, fallbackSec = 1800) {
  const kind = rateLimitKind(bodyText);
  const ra = headers?.['retry-after'];
  if (ra) {
    const n = Number(ra);
    if (Number.isFinite(n) && n > 0) return Math.min(n, kind === 'burst' ? 300 : 6 * 3600);
    const d = Date.parse(ra);
    if (!Number.isNaN(d)) {
      const sec = Math.max(1, Math.floor((d - Date.now()) / 1000));
      return Math.min(sec, kind === 'burst' ? 300 : 6 * 3600);
    }
  }
  const m = /(?:try again|retry|reset)[^0-9]{0,20}(\d+)\s*(second|minute|hour)/i.exec(bodyText || '');
  if (m) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    const mult = unit.startsWith('sec') ? 1 : unit.startsWith('min') ? 60 : 3600;
    return Math.min(n * mult, kind === 'burst' ? 300 : 6 * 3600);
  }
  // burst 默认 60 秒退避；quota 用调用方给的兜底（默认 30 分钟）
  if (kind === 'burst') return Math.min(fallbackSec, 60);
  return fallbackSec;
}

/* -------------------------------------------------------------------------- */
/* 主要接口                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 预热：GET claude.ai/new 建立浏览器式会话（带导航类请求头），
 * 让 Cookie Jar 与网页前端一致，降低被风控识别的概率。失败无害。
 */
async function warmup(sessionKey, opts = {}) {
  try {
    await requestOnce({
      ...opts,
      method: 'GET',
      path: '/new',
      sessionKey,
      timeoutMs: 20000,
      extraHeaders: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'sec-fetch-dest': 'document',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-site': 'same-origin',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
        priority: 'u=0, i',
      },
    });
  } catch {
    /* 预热失败无所谓 */
  }
}

/**
 * 用 sessionKey 换出组织信息。这一步同时验证 cookie 是否有效。
 * @returns {{orgUuid, orgName, plan: string, capabilities: string[]}}
 */
async function bootstrap(sessionKey, opts = {}) {
  const res = await requestOnce({ ...opts, method: 'GET', path: '/api/bootstrap', sessionKey });

  if (res.status !== 200) {
    return {
      ok: false,
      kind: classifyError(res.status, res.body),
      status: res.status,
      error: res.body.slice(0, 300),
    };
  }

  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    return { ok: false, kind: 'unknown', status: res.status, error: 'bootstrap 返回不是 JSON' };
  }

  if (!data.account) {
    return { ok: false, kind: 'invalid_cookie', status: 200, error: 'bootstrap 里没有 account，cookie 可能已失效' };
  }

  const memberships = data.account.memberships || [];
  // 优先找有 chat 能力的组织
  const withChat = memberships.find((m) =>
    (m.organization?.capabilities || []).includes('chat')
  );
  const pick = withChat || memberships[0];

  if (!pick || !pick.organization?.uuid) {
    return { ok: false, kind: 'unknown', status: 200, error: '找不到可用组织' };
  }

  const org = pick.organization;
  return {
    ok: true,
    orgUuid: org.uuid,
    orgName: org.name || '',
    plan: normalizePlan(org.billing_type || org.plan || pick.organization?.subscription?.plan),
    capabilities: org.capabilities || [],
    email: data.account.email_address || '',
    memberships: memberships.length,
  };
}

/** 归一化套餐名：免费账号的 billing_type 是 "none"，统一显示为 free */
function normalizePlan(raw) {
  const p = String(raw || '').toLowerCase().trim();
  if (!p || p === 'none' || p === 'free' || p === 'free_tier' || p === 'freemium') return 'free';
  if (p === 'standard') return 'standard';
  if (p === 'pro' || p === 'professional') return 'pro';
  if (p === 'max' || p === 'business' || p === 'enterprise') return 'max';
  return String(raw);
}

/** Read-only quota lookup. Free accounts may legitimately return null windows. */
async function getUsage(sessionKey, orgUuid, opts = {}) {
  const res = await requestOnce({
    ...opts,
    method: 'GET',
    path: `/api/organizations/${encodeURIComponent(orgUuid)}/usage`,
    sessionKey,
    timeoutMs: opts.timeoutMs || 20000,
  });
  if (res.status !== 200) {
    return { ok: false, status: res.status, kind: classifyError(res.status, res.body), error: `用量接口返回 HTTP ${res.status}` };
  }
  try {
    const { normalizeUsagePayload } = require('./usage');
    const quota = normalizeUsagePayload(JSON.parse(res.body), 'api');
    if (!quota) return { ok: false, status: 200, kind: 'invalid_response', error: '用量接口返回了非预期的数据格式' };
    return { ok: true, status: 200, quota };
  } catch {
    return { ok: false, status: 200, kind: 'invalid_response', error: '用量接口返回不是 JSON' };
  }
}

/** 建一个临时会话，返回 chat uuid */
async function createConversation(sessionKey, orgUuid, opts = {}) {
  const uuid = cryptoRandomUUID();
  const res = await requestOnce({
    ...opts,
    method: 'POST',
    path: `/api/organizations/${orgUuid}/chat_conversations`,
    sessionKey,
    body: { uuid, name: '' },
  });

  if (res.status === 200 || res.status === 201) {
    let serverUuid = uuid;
    try {
      const j = JSON.parse(res.body);
      if (j.uuid) serverUuid = j.uuid;
    } catch {
      /* 有些版本返回空体，用本地生成的 uuid 也行 */
    }
    return { ok: true, uuid: serverUuid };
  }

  return {
    ok: false,
    kind: classifyError(res.status, res.body),
    status: res.status,
    error: res.body.slice(0, 400),
  };
}

/** 发 completion 请求，返回上游 SSE 流 */
function startCompletion(sessionKey, orgUuid, chatUuid, payload, opts = {}) {
  return requestStream({
    ...opts,
    method: 'POST',
    path: `/api/organizations/${orgUuid}/chat_conversations/${chatUuid}/completion`,
    sessionKey,
    body: payload,
    timeoutMs: 600000,
  });
}

/** 完事后删掉临时会话，免得账号里堆一堆垃圾会话 */
async function deleteConversation(sessionKey, orgUuid, chatUuid, opts = {}) {
  try {
    await requestOnce({
      ...opts,
      method: 'DELETE',
      path: `/api/organizations/${orgUuid}/chat_conversations/${chatUuid}`,
      sessionKey,
      timeoutMs: 15000,
    });
  } catch {
    /* 清理失败无所谓 */
  }
}

/** 逐行解析 SSE */
function createSseReader(onEvent) {
  let buf = '';
  return {
    feed(chunk) {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === '[DONE]') continue;
        let obj;
        try {
          obj = JSON.parse(raw);
        } catch {
          continue;
        }
        onEvent(obj);
      }
      if (buf.length > 1 << 20) buf = '';
    },
    flush() {
      buf = '';
    },
  };
}

function cryptoRandomUUID() {
  return require('node:crypto').randomUUID();
}

module.exports = {
  bootstrap,
  warmup,
  getUsage,
  createConversation,
  startCompletion,
  deleteConversation,
  classifyError,
  cooldownFromResponse,
  rateLimitKind,
  createSseReader,
  requestOnce,
  CHROME_UA,
  setBase,
  setHeaderProfile,
  get base() {
    return DEFAULT_BASE;
  },
};
