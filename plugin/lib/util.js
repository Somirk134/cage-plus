'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** Unix 秒（与 anthropic-ratelimit-*-reset 同单位） */
function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function clamp01(n) {
  if (typeof n !== 'number' || Number.isNaN(n)) return null;
  if (n > 1 && n <= 100) return n / 100; // 有的端点返回百分数
  return Math.min(1, Math.max(0, n));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new Error(`${file} 解析失败: ${e.message}`);
  }
}

/** 先写临时文件再 rename，崩溃也不会留下半个文件 */
function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

function ts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m',
};

function useColor() {
  return process.stdout.isTTY && !process.env.NO_COLOR;
}

function c(color, s) {
  if (!useColor()) return String(s);
  return `${COLORS[color] || ''}${s}${COLORS.reset}`;
}

function log(level, msg, extra) {
  const tag = {
    info: c('cyan', 'INFO'),
    warn: c('yellow', 'WARN'),
    error: c('red', 'ERR '),
    switch: c('magenta', 'SWCH'),
    ok: c('green', 'OK  '),
  }[level] || level;
  const tail = extra ? ' ' + c('dim', typeof extra === 'string' ? extra : JSON.stringify(extra)) : '';
  process.stderr.write(`${c('dim', ts())} ${tag} ${msg}${tail}\n`);
}

/** 把秒数说成人话 */
function humanDuration(sec) {
  if (sec == null || !Number.isFinite(sec)) return '-';
  if (sec <= 0) return '现在';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}天${h}小时`;
  if (h > 0) return `${h}小时${m}分`;
  if (m > 0) return `${m}分${Math.floor(sec % 60)}秒`;
  return `${Math.floor(sec)}秒`;
}

function pct(n) {
  if (n == null) return '  -  ';
  return String(Math.round(n * 100)).padStart(3) + '%';
}

function padEnd(s, n) {
  s = String(s);
  // 中文按 2 宽度算
  let w = 0;
  for (const ch of s) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return s + ' '.repeat(Math.max(0, n - w));
}

function padStart(s, n) {
  s = String(s);
  return ' '.repeat(Math.max(0, n - s.length)) + s;
}

function maskToken(t) {
  if (!t) return '(空)';
  const s = String(t);
  if (s.length <= 18) return s.slice(0, 6) + '...';
  return `${s.slice(0, 12)}...${s.slice(-4)}`;
}


/**
 * 把原始错误翻译成可读的中文说明（供日志/前端展示）。
 * 原始值仍保留在 error 字段，便于排查；errorText 只用于展示。
 */
function friendlyError(raw) {
  if (!raw) return '';
  const t = String(raw);
  const low = t.toLowerCase();

  // 网络 / 出口类
  if (/enotfound|eai_again|getaddrinfo/.test(low)) return '域名解析失败（网络出口异常）';
  if (/econnrefused|connection refused/.test(low)) return '连接被拒绝（出口不通）';
  if (/econnreset|socket hang up|connection reset/.test(low)) return '连接被重置';
  if (/etimedout|timed out|timeout|超时/.test(low)) return '连接超时';
  if (/network|unreachable|ehostunreach/.test(low)) return '网络不可达';
  if (/certificate|tls|ssl/.test(low)) return 'TLS 握手失败';

  // 调度 / 守卫
  if (t === 'circuit_open') return '账号熔断中（疑似封禁，已暂停调度）';
  if (t === 'egress_blocked') return '出口熔断中（已停止请求以防 IP 泄漏）';
  if (t === 'no_available_accounts') return '没有可用账号';
  if (t === 'client_closed') return '客户端提前断开';
  if (t === 'upstream_incomplete') return '上游响应不完整（流中断）';
  if (t === 'upstream_closed' || t === 'upstream_aborted') return '上游连接中断';
  if (t === 'invalid_json') return '请求体不是合法 JSON';

  // 账号 / 上游
  if (t === 'rate_limited') return '账号额度限流';
  if (t === 'invalid_cookie') return '登录凭据失效（需重新登录）';
  if (t === 'banned') return '账号疑似被封禁';
  if (t === 'bad_request') return '请求被上游拒绝（400）';
  if (t === 'overloaded') return '上游繁忙（503/529）';
  if (/missing sessionkey|no sessionkey|401/.test(low)) return '未登录或凭据失效';

  // HTTP 状态
  const m = /^upstream_http_(\d+)$/.exec(t);
  if (m) return `上游返回 HTTP ${m[1]}`;

  // 已经包含中文的直接返回
  if (/[\u4e00-\u9fff]/.test(t)) return t;

  // 兜底：截断原文
  return t.length > 80 ? t.slice(0, 80) + '…' : t;
}

module.exports = {
  nowSec,
  clamp01,
  sleep,
  readJson,
  writeJsonAtomic,
  readText,
  log,
  c,
  humanDuration,
  pct,
  padEnd,
  padStart,
  maskToken,
  ts,
  friendlyError,
};
