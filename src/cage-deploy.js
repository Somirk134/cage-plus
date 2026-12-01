'use strict';

/**
 * 把调度器部署进 Claude-Cage 的 guest 里运行。
 *
 * 为什么必须这样：
 *   账号是在 Cage 里、经过 Cage 代理（台湾出口）登录的。
 *   如果调度器跑在宿主机，请求就从用户真实 IP 发出去 —— 登录地和请求地不一致，
 *   这是最容易被判异常的形态。
 *
 * 部署后：
 *   所有 claude.ai 请求都从 guest 发出，走 Cage 的代理链、Cage 的 DNS、Cage 的时区。
 *   宿主机只连 guest 的本地端口（Lima 自动转发），自身不产生任何外部流量。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const GUEST_DIR = '.claude-pool';
const PIDFILE = `~/${GUEST_DIR}/pool.pid`;
const ROOT = path.resolve(__dirname, '..');

/* -------------------------------------------------------------------------- */

function cageCli() {
  for (const p of [
    '/Applications/Cage.app/Contents/Resources/cage',
    '/usr/local/bin/cage',
    '/opt/homebrew/bin/cage',
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 在 guest 里执行一段 shell */
function guest(script, { timeout = 120000 } = {}) {
  const cli = cageCli();
  if (!cli) throw new Error('找不到 cage 命令');
  return execFileSync(cli, ['run', 'bash', '-lc', script], {
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Cage 在跑吗 */
function cageReady() {
  try {
    const out = guest('echo @@READY@@', { timeout: 30000 });
    return out.includes('@@READY@@');
  } catch (e) {
    return false;
  }
}

/* -------------------------------------------------------------------------- */

/** 收集 guest 的环境特征，用来让请求头和登录环境保持一致 */
function guestInfo() {
  const script = `
echo "@@TZ@@"$(cat /etc/timezone 2>/dev/null || date +%Z)
echo "@@LOCALE@@"$(echo $LANG)
echo "@@NODE@@"$(node -v 2>/dev/null || echo none)
echo "@@OS@@"$(. /etc/os-release 2>/dev/null && echo $PRETTY_NAME)
echo "@@IP@@"$(curl -s -m 12 https://api.ipify.org 2>/dev/null || echo unknown)
`;
  let raw;
  try {
    raw = guest(script, { timeout: 60000 });
  } catch (e) {
    return { ok: false, error: e.message };
  }
  const pick = (tag) => {
    const m = new RegExp(`@@${tag}@@([^\\n]*)`).exec(raw);
    return m ? m[1].trim() : '';
  };
  return {
    ok: true,
    timezone: pick('TZ'),
    locale: pick('LOCALE'),
    node: pick('NODE'),
    os: pick('OS'),
    egressIp: pick('IP'),
  };
}

/** 从 locale 推一个像样的 Accept-Language，比如 zh_TW.UTF-8 → zh-TW,zh;q=0.9 */
function acceptLanguageFromLocale(locale) {
  if (!locale) return 'zh-TW,zh;q=0.9,en;q=0.8';
  const base = String(locale).split('.')[0].replace('_', '-');
  const lang = base.split('-')[0];
  if (!lang) return 'zh-TW,zh;q=0.9,en;q=0.8';
  return `${base},${lang};q=0.9,en;q=0.8`;
}

/** Linux 环境该用的 UA（guest 是 Debian，别用 macOS 的 UA 露馅） */
function linuxUA() {
  return (
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  );
}

/* -------------------------------------------------------------------------- */

/** 把项目打包成 base64（只带运行需要的文件） */
function bundle() {
  const tmp = path.join(os.tmpdir(), `pool-bundle-${process.pid}-${Date.now()}.tar.gz`);
  const files = ['bin', 'src', 'package.json'];
  try {
    execFileSync('tar', ['czf', tmp, '-C', ROOT, ...files.filter((f) => fs.existsSync(path.join(ROOT, f)))], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return fs.readFileSync(tmp).toString('base64');
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/* -------------------------------------------------------------------------- */

/**
 * 部署并启动。
 * @param {object} cfg  宿主机上的配置（含 accounts）
 * @param {object} opts {port, restart, quiet}
 */
function deploy(cfg, opts = {}) {
  const port = Number(opts.port || process.env.PORT || cfg.port || 8787);
  const steps = [];
  const log = (s) => steps.push(s);

  if (!cageReady()) {
    return { ok: false, steps, error: 'Cage 环境没在运行。先启动 Cage（cage up 或在应用里点启动）' };
  }
  log('Cage 环境在线');

  const info = guestInfo();
  if (!info.ok) return { ok: false, steps, error: `读取 guest 信息失败: ${info.error}` };
  if (!info.node || info.node === 'none') {
    return { ok: false, steps, error: 'guest 里没有 node，无法运行调度器' };
  }
  log(`guest: ${info.os || 'unknown'} · node ${info.node} · 出口 ${info.egressIp} · 时区 ${info.timezone}`);

  // ---- 1. 推代码 ----
  const b64 = bundle();
  const pushScript = `
set -e
mkdir -p ~/${GUEST_DIR}
rm -rf ~/${GUEST_DIR}/bin ~/${GUEST_DIR}/src ~/${GUEST_DIR}/package.json
echo '${b64}' | base64 -d > /tmp/pool-bundle.tgz
tar xzf /tmp/pool-bundle.tgz -C ~/${GUEST_DIR}
rm -f /tmp/pool-bundle.tgz
echo "@@PUSHED@@"$(ls ~/${GUEST_DIR}/src | wc -l)
`;
  let pushed;
  try {
    pushed = guest(pushScript, { timeout: 180000 });
  } catch (e) {
    return { ok: false, steps, error: `推送代码失败: ${e.message}` };
  }
  if (!pushed.includes('@@PUSHED@@')) {
    return { ok: false, steps, error: '推送代码后校验失败' };
  }
  log('代码已推送');

  // ---- 2. 生成 guest 侧配置（时区/语言对齐登录环境）----
  const guestCfg = {
    ...cfg,
    bind: '0.0.0.0', // 让宿主机能通过 Lima 转发访问
    port,
    // 这两个字段决定请求头画像，必须和登录环境一致
    timezone: cfg.timezoneOverride || info.timezone || cfg.timezone || 'Asia/Taipei',
    acceptLanguage: cfg.acceptLanguage || acceptLanguageFromLocale(info.locale),
    userAgent: cfg.userAgent || linuxUA(),
    // 调度器在 guest 内跑，不需要再套一层
    deployedToCage: true,
  };
  delete guestCfg.timezoneOverride;

  const cfgB64 = Buffer.from(JSON.stringify(guestCfg, null, 2)).toString('base64');
  const writeCfg = `
set -e
mkdir -p ~/${GUEST_DIR}
umask 077
echo '${cfgB64}' | base64 -d > ~/${GUEST_DIR}/config.json
chmod 600 ~/${GUEST_DIR}/config.json
echo "@@CFG@@ok"
`;
  try {
    const r = guest(writeCfg, { timeout: 60000 });
    if (!r.includes('@@CFG@@ok')) return { ok: false, steps, error: '写配置失败' };
  } catch (e) {
    return { ok: false, steps, error: `写配置失败: ${e.message}` };
  }
  log(`配置已写入（时区 ${guestCfg.timezone}，UA 用 Linux，语言 ${guestCfg.acceptLanguage}）`);

  // ---- 3. 重启进程 ----
  const accounts = guestCfg.accounts || [];
  // 用 pidfile 管进程，不靠 pkill -f：
  // 脚本自身的命令行里就含有 "claude-pool.js start"，任何 -f 模式都会匹配到自己。
  const startScript = `
cd ~/${GUEST_DIR}
if [ -f ${PIDFILE} ]; then
  OLD=$(cat ${PIDFILE} 2>/dev/null)
  if [ -n "$OLD" ]; then kill "$OLD" 2>/dev/null || true; sleep 1; kill -9 "$OLD" 2>/dev/null || true; fi
  rm -f ${PIDFILE}
fi
: > ~/${GUEST_DIR}/pool.log
export CLAUDE_POOL_CONFIG=~/${GUEST_DIR}/config.json
nohup env PORT=${port} HOST=0.0.0.0 node bin/claude-pool.js start \
  >> ~/${GUEST_DIR}/pool.log 2>&1 < /dev/null &
echo $! > ${PIDFILE}
for i in $(seq 1 40); do
  if curl -s -m 2 -o /dev/null http://127.0.0.1:${port}/pool/health 2>/dev/null; then
    echo "@@UP@@ pid=$(cat ${PIDFILE})"
    exit 0
  fi
  sleep 0.5
done
echo "@@FAIL@@"
tail -30 ~/${GUEST_DIR}/pool.log
exit 1
`;

  let started;
  try {
    started = guest(startScript, { timeout: 120000 });
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '');
    return { ok: false, steps, error: `启动失败:\n${out.slice(-800)}` };
  }
  if (!started.includes('@@UP@@')) {
    return { ok: false, steps, error: `进程起来后健康检查不通过:\n${started.slice(-800)}` };
  }
  log(`调度器已在 guest 内启动，监听 0.0.0.0:${port}（${accounts.length} 个账号）`);

  return {
    ok: true,
    steps,
    port,
    guestInfo: info,
    guestConfig: guestCfg,
  };
}

/* -------------------------------------------------------------------------- */

function stop() {
  try {
    guest(
      `P=${PIDFILE}; if [ -f $P ]; then kill $(cat $P) 2>/dev/null || true; sleep 1; kill -9 $(cat $P) 2>/dev/null || true; rm -f $P; echo @@STOPPED@@; else echo @@NO_PID@@; fi`,
      { timeout: 30000 }
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 看 guest 里的运行状态 */
function remoteStatus(port = 8787) {
  try {
    const out = guest(`curl -s -m 5 http://127.0.0.1:${port}/pool/status`, { timeout: 30000 });
    return { ok: true, json: JSON.parse(out) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 拿 guest 日志尾巴 */
function logs(lines = 40) {
  try {
    return guest(`tail -n ${lines} ~/${GUEST_DIR}/pool.log`, { timeout: 30000 });
  } catch (e) {
    return `读取日志失败: ${e.message}`;
  }
}

/* -------------------------------------------------------------------------- */

/**
 * 跑一次对比：宿主机出口 vs guest 出口。
 * 用来确认调度器的请求确实从 Cage 的代理出去。
 */
function egressReport() {
  const out = { host: null, guest: null };
  try {
    const r = spawnSync('curl', ['-s', '-m', '12', 'https://api.ipify.org'], { encoding: 'utf8' });
    out.host = (r.stdout || '').trim() || null;
  } catch {
    /* ignore */
  }
  try {
    const r = guest('curl -s -m 12 https://api.ipify.org', { timeout: 40000 });
    out.guest = r.trim() || null;
  } catch {
    /* ignore */
  }
  out.same = out.host && out.guest ? out.host === out.guest : null;
  return out;
}

module.exports = {
  GUEST_DIR,
  cageCli,
  cageReady,
  guest,
  guestInfo,
  bundle,
  deploy,
  stop,
  remoteStatus,
  logs,
  egressReport,
  acceptLanguageFromLocale,
  linuxUA,
};
