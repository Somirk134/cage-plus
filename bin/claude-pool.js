#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const { c, padEnd, padStart, humanDuration, maskToken } = require('../src/util');
const {
  configPath,
  statePath,
  loadConfig,
  saveConfig,
  normalizeAccount,
  loadAccounts,
  DEFAULT_CONFIG,
} = require('../src/config');
const cw = require('../src/claude-web');
const cookies = require('../src/cookies');
const cage = require('../src/cage');
const deployer = require('../src/cage-deploy');

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const rest = argv.slice(1);

function flag(name, def = null) {
  const i = rest.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = rest[i + 1];
  if (v == null || v.startsWith('--')) return true;
  return v;
}
function hasFlag(name) {
  return rest.includes(`--${name}`);
}
function positional() {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) {
      const v = rest[i + 1];
      if (v != null && !v.startsWith('--')) i++;
      continue;
    }
    out.push(rest[i]);
  }
  return out;
}

function ensureConfig() {
  const file = configPath();
  if (!fs.existsSync(file)) {
    console.error(c('red', `没有配置文件: ${file}`));
    console.error(`先运行: ${c('cyan', 'node bin/claude-pool.js init')}`);
    process.exit(1);
  }
  return loadConfig();
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

/* -------------------------------------------------------------------------- */

function cmdInit() {
  const file = configPath();
  if (fs.existsSync(file) && !hasFlag('force')) {
    console.log(c('yellow', `配置已存在: ${file}`) + c('dim', '  (加 --force 覆盖)'));
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  saveConfig({ ...DEFAULT_CONFIG });
  console.log(c('green', '已创建 ') + file);
  console.log(c('dim', '下一步: ') + 'node bin/claude-pool.js add <账号名>');
}

/* -------------------------------------------------------------------------- */

async function cmdAdd() {
  const name = positional()[0];
  if (!name) {
    console.error('用法: claude-pool add <账号名> [--session-key sk-ant-sid01-...] [--priority 100] [--note 备注]');
    process.exit(1);
  }
  const cfg = ensureConfig();
  if (cfg.accounts.some((a) => a.name === name)) {
    console.error(c('red', `账号 "${name}" 已存在`));
    process.exit(1);
  }

  let raw = flag('session-key');
  if (raw === true || !raw) {
    console.log(c('dim', '从 claude.ai 复制 cookie：浏览器 F12 → Application → Cookies → claude.ai → sessionKey'));
    console.log(c('dim', '整行粘贴也行，形如 sessionKey=sk-ant-sid01-xxxx'));
    raw = await ask('sessionKey: ');
  }

  const sessionKey = cookies.parsePasted(raw);
  if (!sessionKey) {
    console.error(c('red', '没解析出 sessionKey（应该以 sk-ant-sid 开头）'));
    process.exit(1);
  }

  // 立刻验一次，顺便拿 org uuid
  process.stdout.write(c('dim', '校验中... '));
  const boot = await cw.bootstrap(sessionKey).catch((e) => ({ ok: false, error: e.message }));
  if (!boot.ok) {
    console.log(c('red', '失败'));
    console.error(c('red', `  ${boot.error || boot.kind}`));
    console.error(c('dim', '  确认这个 cookie 在浏览器里还能正常和 Claude 对话'));
    process.exit(1);
  }
  console.log(c('green', 'OK'));

  const acct = normalizeAccount({
    name,
    sessionKey,
    orgUuid: boot.orgUuid,
    orgName: boot.orgName,
    email: boot.email,
    plan: boot.plan,
    priority: Number(flag('priority', 100)),
    note: flag('note', '') || '',
  });

  cfg.accounts.push(acct);
  saveConfig(cfg);

  console.log(c('green', `已添加账号 ${name}`));
  console.log(
    c('dim', `  邮箱 ${boot.email || '(未知)'}  组织 ${boot.orgName || boot.orgUuid}  档位 ${boot.plan || 'free'}`)
  );
}

/* -------------------------------------------------------------------------- */

async function cmdImport() {
  const cfg = ensureConfig();
  process.stdout.write(c('dim', '扫描本机浏览器 cookie... '));
  const found = cookies.findAll();
  console.log(found.length ? c('green', `${found.length} 个`) : c('yellow', '0 个'));

  if (!found.length) {
    console.log('');
    console.log(c('yellow', '没有从浏览器里读到 claude.ai 的 sessionKey。'));
    console.log(c('dim', 'macOS 上 Chrome 的资料目录受系统权限保护，需要给终端「完全磁盘访问权限」才能自动读。'));
    console.log('');
    console.log(c('bold', '手动方式（30 秒）：'));
    console.log('  1. 浏览器登录 claude.ai，按 F12');
    console.log('  2. Application / 存储 → Cookies → https://claude.ai');
    console.log('  3. 找到 sessionKey，复制它的值（sk-ant-sid01-... 开头）');
    console.log('  4. 回到终端：' + c('cyan', 'node bin/claude-pool.js add work'));
    console.log(c('dim', '     粘贴后回车即可'));
    console.log('');
    console.log(c('dim', '每个免费账号都要在浏览器里单独登录一次，拿各自的 sessionKey。'));
    return;
  }

  const existing = new Set(cfg.accounts.map((a) => a.sessionKey));
  let added = 0;

  for (const f of found) {
    if (existing.has(f.sessionKey)) {
      console.log(c('dim', `跳过 ${f.browser}/${f.profile} — 已存在`));
      continue;
    }
    process.stdout.write(c('dim', `校验 ${f.browser}/${f.profile}... `));
    const boot = await cw.bootstrap(f.sessionKey).catch((e) => ({ ok: false, error: e.message }));
    if (!boot.ok) {
      console.log(c('red', `失败 (${boot.kind || boot.error})`));
      continue;
    }
    console.log(c('green', 'OK'));

    const base = `${f.browser}-${f.profile}`.replace(/[^\w-]+/g, '-');
    let name = boot.email ? boot.email.split('@')[0] : base;
    let n = 2;
    while (cfg.accounts.some((a) => a.name === name)) name = `${boot.email ? boot.email.split('@')[0] : base}-${n++}`;

    cfg.accounts.push(
      normalizeAccount({
        name,
        sessionKey: f.sessionKey,
        orgUuid: boot.orgUuid,
        orgName: boot.orgName,
        email: boot.email,
        plan: boot.plan,
        priority: 100,
        note: `${f.browser}/${f.profile}`,
      })
    );
    existing.add(f.sessionKey);
    added++;
    console.log(c('green', `  + ${name}`) + c('dim', `  ${boot.email || ''} ${boot.plan || 'free'}`));
  }

  if (added) {
    saveConfig(cfg);
    console.log(c('green', `\n导入完成，共 ${cfg.accounts.length} 个账号`));
  } else {
    console.log(c('yellow', '没有新增账号'));
  }
}

/* -------------------------------------------------------------------------- */

/** 从 Claude-Cage 读取账号信息并同步进池子 */
async function cmdCage() {
  const cfg = ensureConfig();
  const reg = cage.readRegistry();
  if (!reg.ok) {
    console.error(c('red', reg.error));
    console.error(c('dim', '确认 Cage 装过并至少登录过一个账号'));
    process.exit(1);
  }
  if (!reg.accounts.length) {
    console.error(c('yellow', 'Cage 里还没有账号。先在 Cage 面板「Claude 账号管理」添加'));
    process.exit(1);
  }

  console.log('');
  console.log(c('bold', '  Cage 里的账号') + c('dim', '  ' + reg.path));
  console.log('');

  const W = { n: 4, email: 30, org: 40, st: 12 };
  for (const a of reg.accounts) {
    const stColor = a.status === 'signed_out' ? 'red' : 'green';
    console.log(
      padEnd(`#${a.number}`, W.n) +
        padEnd(a.email || a.label || a.id, W.email) +
        padEnd(a.orgUuid || '(无 org)', W.org) +
        c(stColor, a.status) +
        (a.codeUnlinked ? c('dim', '  Code 未关联') : '')
    );
  }

  // 尝试解出 sessionKey
  console.log('');
  process.stdout.write(c('dim', '尝试从 Cage guest 读取 claude.ai 登录凭据... '));
  const sk = cage.extractSessionKey();
  if (sk.ok) {
    console.log(c('green', '成功') + c('dim', `  (${sk.how})`));
  } else {
    console.log(c('yellow', '读不到'));
    console.log(c('dim', '  ' + sk.error));
  }
  console.log('');

  // 同步元数据到池子
  let added = 0;
  let updated = 0;
  for (const a of reg.accounts) {
    const name = (a.email ? a.email.split('@')[0] : `cage-${a.number}`).replace(/[^\w.-]/g, '-');
    const existing = cfg.accounts.find((x) => x.name === name || x.email === a.email);
    const patch = {
      orgUuid: a.orgUuid || existing?.orgUuid || '',
      orgName: existing?.orgName || 'Cage',
      email: a.email || existing?.email || '',
      note: existing?.note || `Cage #${a.number}`,
    };
    if (sk.ok && sk.sessionKey) patch.sessionKey = sk.sessionKey;

    if (existing) {
      Object.assign(existing, patch);
      updated++;
    } else {
      cfg.accounts.push(
        normalizeAccount({
          name,
          sessionKey: patch.sessionKey || '',
          priority: 100,
          ...patch,
        })
      );
      added++;
    }
  }
  saveConfig(cfg);

  console.log(
    c('green', `  已同步: 新增 ${added} 个, 更新 ${updated} 个`) + c('dim', `  共 ${cfg.accounts.length} 个`)
  );

  const noKey = cfg.accounts.filter((a) => !a.sessionKey);
  if (noKey.length) {
    console.log('');
    console.log(c('yellow', '  这些账号还缺 sessionKey（Cage 的 cookie 是 v11 加密，宿主机解不开）：'));
    for (const a of noKey) console.log(c('dim', `    - ${a.name}  (${a.email || '?'})`));
    console.log('');
    console.log(c('bold', '  补一次即可，之后一直有效：'));
    console.log(c('dim', '  1. 在 Cage 浏览器里打开 claude.ai 并确认已登录（账号面板的「打开账号浏览器」）'));
    console.log(c('dim', '  2. F12 → Application → Cookies → https://claude.ai → 复制 sessionKey 的值'));
    console.log(c('dim', `  3. node bin/claude-pool.js setkey <账号名>`));
    console.log('');
    console.log(c('dim', '  注：orgUuid / 邮箱已经从 Cage 自动填好了，不用管。'));
  }
  console.log('');
}

/** 给已有账号补 sessionKey */
async function cmdSetKey() {
  const name = positional()[0];
  if (!name) {
    console.error('用法: claude-pool setkey <账号名> [--session-key sk-ant-sid01-...]');
    process.exit(1);
  }
  const cfg = ensureConfig();
  const acct = cfg.accounts.find((a) => a.name === name);
  if (!acct) {
    console.error(c('red', `没有账号 ${name}`));
    process.exit(1);
  }
  let raw = flag('session-key');
  if (raw === true || !raw) raw = await ask('sessionKey: ');
  const sessionKey = cookies.parsePasted(raw);
  if (!sessionKey) {
    console.error(c('red', '没解析出 sessionKey（应该以 sk-ant-sid01- 开头）'));
    process.exit(1);
  }
  process.stdout.write(c('dim', '校验中... '));
  const boot = await cw.bootstrap(sessionKey).catch((e) => ({ ok: false, error: e.message }));
  if (!boot.ok) {
    console.log(c('red', '失败'));
    console.error(c('red', `  ${boot.error || boot.kind}`));
    process.exit(1);
  }
  console.log(c('green', 'OK'));
  acct.sessionKey = sessionKey;
  acct.orgUuid = boot.orgUuid || acct.orgUuid;
  acct.orgName = boot.orgName || acct.orgName;
  acct.email = boot.email || acct.email;
  acct.plan = boot.plan || acct.plan;
  saveConfig(cfg);
  console.log(c('green', `${name} 的 sessionKey 已更新`) + c('dim', `  ${boot.email || ''} ${boot.plan || ''}`));
}

/** 把调度器部署进 Cage，所有流量从 Cage 出去 */
async function cmdDeploy() {
  const cfg = ensureConfig();
  const accounts = cfg.accounts.filter((a) => a.sessionKey);
  if (!accounts.length) {
    console.error(c('red', '没有带 sessionKey 的账号，先 add / setkey'));
    process.exit(1);
  }

  console.log('');
  console.log(c('bold', '  部署到 Cage 环境'));
  console.log('');

  // 先看一眼出口差异，让用户明白为什么要这么做
  const eg = deployer.egressReport();
  if (eg.host || eg.guest) {
    console.log(c('dim', `  宿主机出口  ${eg.host || '未知'}`));
    console.log(c('dim', `  Cage 出口   ${eg.guest || '未知'}`));
    if (eg.same === false) {
      console.log(c('yellow', '  ↑ 两者不同：账号在 Cage 里登录，请求就必须从 Cage 出去'));
    }
    console.log('');
  }

  const r = deployer.deploy(cfg, { port: Number(flag('port', cfg.port)) });
  for (const step of r.steps) console.log(c('green', '  ✓ ') + step);

  if (!r.ok) {
    console.log('');
    console.error(c('red', '  部署失败: ') + r.error);
    process.exit(1);
  }

  const port = r.port;
  cfg.deployedToCage = true;
  saveConfig(cfg);

  console.log('');
  console.log(c('bold', '  部署完成'));
  console.log('');
  console.log(`  接口地址   ${c('cyan', `http://127.0.0.1:${port}`)}`);
  console.log(`  管理面板   ${c('cyan', `http://127.0.0.1:${port}/pool/panel`)}`);
  console.log(c('dim', `  全部请求经 Cage 出口 ${r.guestInfo.egressIp} 发出，宿主机不再产生外部流量`));
  console.log('');
  console.log(c('dim', '  注意：Lima 的端口转发在 Cage 重启后可能变化，重连后跑一次 status 确认'));
  console.log('');
}

/** 看 guest 里的运行状态 */
async function cmdRemote() {
  const cfg = ensureConfig();
  const port = Number(flag('port', cfg.port));
  const r = deployer.remoteStatus(port);
  if (!r.ok) {
    console.error(c('red', `读不到 guest 内的状态: ${r.error}`));
    console.error(c('dim', '可能没部署过，或者 Cage 没启动。跑 node bin/claude-pool.js deploy'));
    process.exit(1);
  }
  const d = r.json;
  console.log('');
  console.log(c('bold', '  Cage 内运行状态'));
  console.log('');
  console.log(c('dim', '  优先账号: ') + (d.active || '(无)') + c('dim', '   最近解冻: ') + humanDuration(d.reliefIn));
  console.log(c('dim', '  切号/请求/限流/失效: ') + [d.stats.switches, d.stats.requests, d.stats.rateLimited, d.stats.dead].join('/'));
  console.log('');
  for (const a of d.accounts) {
    const label = { ready: '可用', cooling: '冷却中', dead: '凭据失效', disabled: '已停用' }[a.status] || a.status;
    const color = { ready: 'green', cooling: 'yellow', dead: 'red', disabled: 'dim' }[a.status];
    console.log(
      '  ' + padEnd(a.name, 18) + c(color, padEnd(label, 10)) +
        (a.status === 'cooling' ? c('dim', humanDuration(a.cooldownIn) + '后解冻') : '')
    );
  }
  console.log('');
}

/** 停掉 guest 里的进程 */
async function cmdStopRemote() {
  const r = deployer.stop();
  console.log(r.ok ? c('green', '已停止 Cage 内的调度器') : c('red', r.error));
}

/** 看 guest 日志 */
async function cmdLogs() {
  const n = Number(flag('lines', 40));
  console.log(deployer.logs(n));
}

function cmdRemove() {
  const name = positional()[0];
  if (!name) process.exit(1);
  const cfg = ensureConfig();
  const before = cfg.accounts.length;
  cfg.accounts = cfg.accounts.filter((a) => a.name !== name);
  if (cfg.accounts.length === before) {
    console.error(c('red', `没有账号 ${name}`));
    process.exit(1);
  }
  saveConfig(cfg);
  console.log(c('green', `已删除 ${name}`));
}

/* -------------------------------------------------------------------------- */

async function cmdStatus() {
  const cfg = ensureConfig();
  const accounts = loadAccounts(cfg);
  const { Pool } = require('../src/pool');
  const { readJson } = require('../src/util');

  const sf = statePath();
  const pool = new Pool(cfg, accounts, sf);
  pool.restore(readJson(sf, null));
  const snap = pool.snapshot();

  const cell = (t, w, align = 'l', color = null) => {
    const p = align === 'r' ? padStart(t, w) : padEnd(t, w);
    return color ? c(color, p) : p;
  };

  console.log('');
  console.log(c('bold', '  Claude Pool') + c('dim', `  ${accounts.length} 个免费账号`));
  console.log('');

  const W = { name: 20, st: 10, dur: 14 };
  console.log(
    c(
      'dim',
      cell('账号', W.name) + cell('状态', W.st) + cell('解冻倒计时', W.dur) + cell('上次成功', W.dur) + '邮箱'
    )
  );
  console.log(c('dim', '─'.repeat(86)));

  for (const a of snap.accounts) {
    const label = { ready: '可用', cooling: '冷却中', dead: '凭据失效', disabled: '已停用' }[a.status] || a.status;
    const color = { ready: 'green', cooling: 'yellow', dead: 'red', disabled: 'dim' }[a.status] || null;
    console.log(
      cell(a.name, W.name, 'l', 'cyan') +
        cell(label, W.st, 'l', color) +
        cell(a.status === 'cooling' ? humanDuration(a.cooldownIn) : '-', W.dur) +
        cell(a.lastOk ? humanDuration(Math.floor(Date.now() / 1000) - a.lastOk) + '前' : '从未', W.dur) +
        c('dim', a.email || '')
    );
  }

  console.log('');
  console.log(
    c('dim', '  切号/请求/限流/失效: ') +
      `${snap.stats.switches}/${snap.stats.requests}/${snap.stats.rateLimited}/${snap.stats.dead}` +
      c('dim', '   优先账号: ') +
      (snap.active || '(无)')
  );
  if (snap.events.length) {
    console.log('');
    console.log(c('dim', '  最近事件:'));
    for (const e of snap.events.slice(0, 6)) {
      console.log(
        c('dim', '    ' + new Date(e.ts).toLocaleString('zh-CN')) +
          `  ${e.type.padEnd(12)} ${c('magenta', e.target || '')} ${c('dim', e.reason || '')}`
      );
    }
  }
  console.log('');
}

/* -------------------------------------------------------------------------- */

async function cmdProbe() {
  const cfg = ensureConfig();
  const accounts = loadAccounts(cfg);
  const { Pool } = require('../src/pool');
  const { readJson, writeJsonAtomic } = require('../src/util');

  const sf = statePath();
  const pool = new Pool(cfg, accounts, sf);
  pool.restore(readJson(sf, null));

  console.log(c('dim', `检查 ${accounts.length} 个账号的 cookie...\n`));
  let ok = 0;
  let changed = false;

  for (const a of accounts) {
    const r = await cw.bootstrap(a.sessionKey).catch((e) => ({ ok: false, error: e.message }));
    if (r.ok) {
      ok++;
      pool.revive(a.name);
      // 顺手补上缺失的 orgUuid
      const cfgAcct = cfg.accounts.find((x) => x.name === a.name);
      if (cfgAcct && (!cfgAcct.orgUuid || cfgAcct.orgUuid !== r.orgUuid)) {
        cfgAcct.orgUuid = r.orgUuid;
        cfgAcct.orgName = r.orgName || cfgAcct.orgName;
        cfgAcct.email = r.email || cfgAcct.email;
        cfgAcct.plan = r.plan || cfgAcct.plan;
        changed = true;
      }
      console.log(
        c('green', '  ✓ ') +
          padEnd(a.name, 18) +
          padEnd(r.email || '', 28) +
          c('dim', `${r.orgName || ''} · ${r.plan || 'free'}`)
      );
    } else {
      if (r.kind === 'invalid_cookie' || r.kind === 'banned') pool.noteDead(a.name, r.kind);
      console.log(
        c('red', '  ✗ ') + padEnd(a.name, 18) + c('red', `${r.kind || ''}`) + c('dim', ` ${String(r.error || '').slice(0, 70)}`)
      );
    }
  }

  if (changed) saveConfig(cfg);
  pool.saveNow();
  console.log('');
  console.log(ok ? c('green', `  ${ok}/${accounts.length} 可用`) : c('red', '  全部不可用'));
}

/* -------------------------------------------------------------------------- */

async function cmdStart() {
  const cfg = ensureConfig();
  const accounts = loadAccounts(cfg);
  if (!accounts.length) {
    console.error(c('red', '没有可用账号。先 add 或 import'));
    process.exit(1);
  }

  // 护栏：账号是从 Cage 里登录的，就必须在 Cage 里发请求。
  // 否则请求从本机真实 IP 出去，和登录地不一致 —— 这是最容易触发风控的形态。
  if (cfg.deployedToCage && !hasFlag('force')) {
    console.error(c('red', '  这个配置已经部署在 Cage 里了。'));
    console.error(c('dim', '  在宿主机直接 start 会让请求从本机 IP 发出，与登录地不一致。'));
    console.error('');
    console.error('  看 Cage 内的状态: ' + c('cyan', 'node bin/claude-pool.js remote'));
    console.error('  重新部署:        ' + c('cyan', 'node bin/claude-pool.js deploy'));
    console.error('  确实要在宿主机跑: ' + c('cyan', '加 --force') + c('dim', '（会有出口 IP 不一致的风险）'));
    process.exit(1);
  }

  if (!cfg.deployedToCage) {
    console.log('');
    console.log(c('yellow', '  注意：正在宿主机启动，请求会从本机真实 IP 发出。'));
    console.log(c('dim', '  如果账号是在 Claude-Cage 里登录的，请改用: node bin/claude-pool.js deploy'));
    console.log('');
  }
  const missing = accounts.filter((a) => !a.orgUuid);
  if (missing.length) {
    console.error(c('yellow', `这些账号还缺 orgUuid: ${missing.map((a) => a.name).join(', ')}`));
    console.error(c('dim', '先跑一次: node bin/claude-pool.js probe'));
    process.exit(1);
  }

  cw.setBase(cfg.claudeBase);

  const { createServer } = require('../src/server');
  const { readJson } = require('../src/util');
  const sf = statePath();
  const { server, pool } = createServer(cfg, accounts, sf);
  pool.restore(readJson(sf, null));

  const port = Number(process.env.PORT || cfg.port);
  const host = process.env.HOST || cfg.bind;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
  console.log('');
  console.log(c('bold', '  Claude Pool 已启动（免费账号池）'));
  console.log('');
  console.log(`  代理地址   ${c('cyan', base)}`);
  console.log(`  管理面板   ${c('cyan', base + '/pool/panel')}`);
  console.log(`  账号数     ${accounts.length}`);
  console.log('');
  console.log(c('dim', '  接入 Claude Code:'));
  console.log(c('dim', `    export ANTHROPIC_BASE_URL=${base}`));
  console.log(c('dim', '    export ANTHROPIC_AUTH_TOKEN=pool'));
  console.log(c('dim', '    claude'));
  console.log('');

  const shutdown = () => {
    pool.saveNow();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/* -------------------------------------------------------------------------- */

function cmdEnv() {
  const cfg = ensureConfig();
  const port = Number(process.env.PORT || cfg.port);
  const host = cfg.bind === '0.0.0.0' ? '127.0.0.1' : cfg.bind;
  console.log(`export ANTHROPIC_BASE_URL=http://${host}:${port}`);
  console.log('export ANTHROPIC_AUTH_TOKEN=pool');
}

async function cmdRevive() {
  const name = positional()[0];
  if (!name) {
    console.error('用法: claude-pool revive <账号名>');
    process.exit(1);
  }
  const cfg = ensureConfig();
  const { Pool } = require('../src/pool');
  const { readJson } = require('../src/util');
  const sf = statePath();
  const pool = new Pool(cfg, loadAccounts(cfg), sf);
  pool.restore(readJson(sf, null));
  pool.revive(name);
  pool.saveNow();
  console.log(c('green', `${name} 已标记为可用`));
}

function cmdHelp() {
  console.log(`
${c('bold', 'claude-pool')} — Claude 免费账号池调度器

${c('bold', '命令')}
  init [--force]                  创建配置文件
  add <名称>                       添加账号（交互式粘贴 sessionKey）
      [--session-key <key>] [--priority N] [--note 备注]
  import                          从本机浏览器自动扫 cookie
  cage                            从 Claude-Cage 同步账号（邮箱/orgUuid/状态）
  setkey <名称>                    给账号补 sessionKey（Cage 用户通常只需这一步）
  remove <名称>                    删除账号
  list / status                   查看账号状态与冷却情况
  probe                           检查所有 cookie 是否还有效
  revive <名称>                    手动解除冷却/失效标记
  deploy                          部署进 Cage，所有流量从 Cage 出口发出 ★推荐
  remote                          查看 Cage 内的运行状态
  logs [--lines N]                看 Cage 内的日志
  stop-remote                     停止 Cage 内的调度器
  start                           在宿主机直接启动（仅调试用，流量走本机 IP）
  env                             打印接入环境变量

${c('bold', '快速开始')}
  ${c('dim', '# 1. 每个免费账号在浏览器里登录 claude.ai，各导一次 sessionKey')}
  node bin/claude-pool.js init
  node bin/claude-pool.js add free1
  node bin/claude-pool.js add free2

  ${c('dim', '# 2. 部署进 Cage（流量从 Cage 出口走，推荐）')}
  node bin/claude-pool.js deploy

  ${c('dim', '# 3. 接入 Claude Code')}
  export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
  export ANTHROPIC_AUTH_TOKEN=pool
  claude

${c('bold', '怎么拿 sessionKey')}
  浏览器登录 claude.ai → F12 → Application → Cookies → https://claude.ai
  → 找到 ${c('cyan', 'sessionKey')} → 复制值（sk-ant-sid01-... 开头）

${c('bold', '注意')}
  免费档没有精确额度接口，调度靠 429 后冷却 + 到期自动回归。
  撞到上限时当前请求会透明切到下一个账号重试。
`);
}

/* -------------------------------------------------------------------------- */

(async () => {
  try {
    switch (cmd) {
      case 'init': return cmdInit();
      case 'add': return await cmdAdd();
      case 'import': return await cmdImport();
      case 'cage': return await cmdCage();
      case 'deploy': return await cmdDeploy();
      case 'remote': case 'rstatus': return await cmdRemote();
      case 'stop-remote': return await cmdStopRemote();
      case 'logs': return await cmdLogs();
      case 'setkey': return await cmdSetKey();
      case 'remove': case 'rm': return cmdRemove();
      case 'list': case 'status': return await cmdStatus();
      case 'probe': case 'doctor': return await cmdProbe();
      case 'start': case 'serve': return await cmdStart();
      case 'revive': return await cmdRevive();
      case 'env': return cmdEnv();
      case 'help': case '--help': case '-h': return cmdHelp();
      default:
        console.error(c('red', `未知命令: ${cmd}`));
        cmdHelp();
        process.exit(1);
    }
  } catch (e) {
    console.error(c('red', `错误: ${e.message}`));
    if (process.env.DEBUG) console.error(e.stack);
    process.exit(1);
  }
})();
