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

const { log, sleep, nowSec, humanDuration, readJson, writeJsonAtomic } = require('./lib/util');
const cw = require('./lib/claude-web');
const { Pool } = require('./lib/pool');
const { createServer } = require('./lib/proxy');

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

const CFG = {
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
  minGapMs: 3000,
  maxConcurrent: 2,
  apiKey: null,
};

/* -------------------------------------------------------------------------- */
/* 账号持久化                                                                */
/* -------------------------------------------------------------------------- */

function loadAccounts() {
  const raw = readJson(ACCOUNTS_FILE, { accounts: [] });
  return (raw.accounts || []).filter((a) => a && a.name && a.sessionKey);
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
      const inst = createServer(CFG, accounts, STATE_FILE);
      const server = inst.server;
      // 同步绑定，捕获端口占用
      server.listen(candidate, '0.0.0.0');
      pool = inst.pool;
      pool.restore(readJson(STATE_FILE, null));
      proxy = { server, port: candidate };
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
      },
      required: ['name', 'session_key'],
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
    name: 'scheduler_probe',
    description: '重新校验所有账号的 cookie 是否还有效，并刷新组织信息。',
    inputSchema: { type: 'object', properties: {} },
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
    return { accounts: [], proxy: { running: false, error: proxyError || '代理未启动' }, connection: null, stats: { requests: 0, switches: 0, rateLimited: 0, dead: 0, rejects: 0 } };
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
  return { ...snap, proxy: proxy ? { port: proxy.port, running: true, error: null } : { running: false, error: proxyError }, connection };
}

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
      const key = sessionKeyOf(args.session_key);
      if (!name) return errResult('请提供账号名');
      if (!key) return errResult('sessionKey 无效，应以 sk-ant-sid01- 开头');
      if (accounts.some((a) => a.name === name)) return errResult(`账号 "${name}" 已存在`);

      const boot = await cw.bootstrap(key).catch((e) => ({ ok: false, error: e.message }));
      if (!boot.ok) {
        return errResult(`校验失败：${boot.error || boot.kind}（确认这个 cookie 还能在 claude.ai 正常对话）`);
      }

      const acct = {
        name,
        sessionKey: key,
        orgUuid: boot.orgUuid || '',
        orgName: boot.orgName || '',
        email: boot.email || '',
        plan: boot.plan || '',
        priority: 100,
        disabled: false,
        note: '',
      };
      accounts.push(acct);
      pool.state.accounts[name] = { status: 'ready' };
      saveAccounts(accounts);
      log('ok', `账号 ${name} 已添加（${boot.email || boot.orgUuid}）`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, email: boot.email, org: boot.orgUuid }) }],
        structuredContent: { ok: true, email: boot.email, org: boot.orgUuid },
      };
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
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: { ok: true, active: name } };
    }

    case 'scheduler_probe': {
      const results = [];
      for (const a of accounts) {
        const r = await cw.bootstrap(a.sessionKey).catch((e) => ({ ok: false, error: e.message }));
        if (r.ok) {
          pool.revive(a.name);
          if (r.orgUuid) a.orgUuid = r.orgUuid;
          if (r.email) a.email = r.email;
          if (r.orgName) a.orgName = r.orgName;
          if (r.plan) a.plan = r.plan;
          results.push({ name: a.name, ok: true, plan: r.plan, email: r.email });
        } else {
          if (r.kind === 'invalid_cookie' || r.kind === 'banned') pool.noteDead(a.name, r.kind);
          results.push({ name: a.name, ok: false, error: r.error || r.kind });
        }
      }
      saveAccounts(accounts);
      pool.saveNow();
      return {
        content: [{ type: 'text', text: JSON.stringify(results) }],
        structuredContent: { ok: true, results },
      };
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
