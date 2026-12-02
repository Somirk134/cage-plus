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
};
