'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJsonAtomic, readText, log } = require('./util');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_CONFIG_PATH = path.join(ROOT, 'config.json');

const DEFAULT_CONFIG = {
  bind: '127.0.0.1',
  port: 8787,

  // claude.ai 网页接口，不是 api.anthropic.com
  claudeBase: 'https://claude.ai',

  // 免费档没有模型选择权也没关系，留 null 让服务端自己挑
  defaultModel: null,
  timezone: 'Asia/Shanghai',

  // 429 之后默认冷却多久（免费档 5 小时窗口，但 429 往往更早恢复）
  defaultCooldownSec: 1800,

  maxRetries: 4,

  // 请求头画像。deploy 时会按 guest 环境自动填，一般不用手改。
  userAgent: null,
  acceptLanguage: null,

  // 网关自身的 API key。留 null 表示不校验（只监听 127.0.0.1 时够用）；
  // 想给局域网其他 agent 用，务必设一个。
  apiKey: null,

  // 全部账号冷却时：hold 挂起等最早解冻，reject 直接 429
  allSpentPolicy: 'hold',
  holdMaxMs: 300000,

  // ---- 防封相关（默认保守）----
  // 同一账号两次请求之间的最小间隔，避免高频画像
  minGapMs: 3000,
  // 同时在途的请求上限，压住并发尖峰
  maxConcurrent: 2,

  accounts: [],
};

function configPath() {
  return process.env.CLAUDE_POOL_CONFIG
    ? path.resolve(process.env.CLAUDE_POOL_CONFIG)
    : DEFAULT_CONFIG_PATH;
}

function statePath() {
  return path.join(path.dirname(configPath()), 'state.json');
}

function normalizeAccount(a) {
  return {
    name: String(a.name || '').trim(),
    sessionKey: a.sessionKey || a.session_key || null,
    orgUuid: a.orgUuid || a.org_uuid || null,
    orgName: a.orgName || a.org_name || '',
    email: a.email || '',
    plan: a.plan || '',
    priority: Number.isFinite(a.priority) ? a.priority : 100,
    disabled: Boolean(a.disabled),
    note: a.note || '',
  };
}

function loadConfig() {
  const file = configPath();
  if (!fs.existsSync(file)) {
    throw new Error(`找不到配置文件 ${file}\n先运行: node bin/claude-pool.js init`);
  }
  const raw = readJson(file, null);
  const cfg = { ...DEFAULT_CONFIG, ...raw };
  cfg.accounts = (raw.accounts || []).map(normalizeAccount);
  return cfg;
}

function saveConfig(cfg) {
  const { accounts, ...rest } = cfg;
  writeJsonAtomic(configPath(), {
    ...rest,
    accounts: accounts.map((a) => {
      const { _session, ...keep } = a;
      return keep;
    }),
  });
}

/**
 * sessionKey 解析顺序：
 *   1. 配置里的 sessionKey
 *   2. 环境变量 CLAUDE_POOL_SESSION_<NAME>
 *   3. tokenFile 指向的文件（一行纯文本）
 */
function resolveSession(account) {
  if (account.sessionKey) return account.sessionKey.trim();
  const envKey = `CLAUDE_POOL_SESSION_${account.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  if (process.env[envKey]) return process.env[envKey].trim();
  if (account.tokenFile) {
    const p = path.isAbsolute(account.tokenFile)
      ? account.tokenFile
      : path.join(path.dirname(configPath()), account.tokenFile);
    const t = readText(p);
    if (t) return t;
  }
  return null;
}

function loadAccounts(cfg) {
  const out = [];
  for (const a of cfg.accounts) {
    const sessionKey = resolveSession(a);
    if (!sessionKey) {
      log('warn', `账号 "${a.name}" 没有 sessionKey，已跳过`);
      continue;
    }
    if (!a.orgUuid) {
      log('warn', `账号 "${a.name}" 还没有 orgUuid，先跑一次 probe 补齐`);
    }
    out.push({ ...a, _session: sessionKey, sessionKey });
  }
  return out;
}

module.exports = {
  ROOT,
  DEFAULT_CONFIG,
  DEFAULT_CONFIG_PATH,
  configPath,
  statePath,
  loadConfig,
  saveConfig,
  normalizeAccount,
  resolveSession,
  loadAccounts,
};
