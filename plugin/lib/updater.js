'use strict';

/**
 * 通过 Gitee Release 更新插件。
 *
 * 流程：查最新 release → 找 tar.gz 资产 → 下载 → 解包覆盖插件目录 → 提示重新加载。
 * 仅覆盖代码文件（server.js / lib / view / plugin.json / i18n.json / icon.svg），
 * 不会碰用户数据（accounts.json / state.json 在 ~/.local/share/cage-scheduler）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const REPO = process.env.CLAUDE_SCHEDULER_REPO || 'lancemorii-git/cage-plus';
const API_BASE = 'https://gitee.com/api/v5';
const MAX_REDIRECTS = 5;

function httpGet(url, { timeoutMs = 20000, redirects = 0, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return reject(e);
    }
    if (u.protocol !== 'https:') return reject(new Error('只支持 https'));
    const req = https.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 443,
        method: 'GET',
        path: u.pathname + u.search,
        headers: {
          'user-agent': 'cage-scheduler-updater/1.0',
          accept: 'application/json, application/octet-stream, */*',
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects < MAX_REDIRECTS) {
          res.resume();
          const next = new URL(res.headers.location, u).toString();
          return resolve(httpGet(next, { timeoutMs, redirects: redirects + 1, headers }));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`超时 ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
  });
}

/** 语义化版本比较：a>b 返回 1，相等 0，a<b 返回 -1 */
function compareVersions(a, b) {
  const norm = (v) => String(v || '').replace(/^v/i, '').split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pa = norm(a);
  const pb = norm(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x > y ? 1 : -1;
    } else {
      const sx = String(x);
      const sy = String(y);
      if (sx !== sy) return sx > sy ? 1 : -1;
    }
  }
  return 0;
}

/** 查最新 release（仓库公开，无需 token） */
async function fetchLatestRelease() {
  const res = await httpGet(`${API_BASE}/repos/${REPO}/releases/latest`);
  if (res.status === 404) return { ok: false, error: '仓库还没有发布任何 Release', status: 404 };
  if (res.status !== 200) return { ok: false, error: `查询 Release 失败：HTTP ${res.status}`, status: res.status };
  let data;
  try {
    data = JSON.parse(res.body.toString('utf8'));
  } catch {
    return { ok: false, error: 'Release 接口返回不是 JSON' };
  }
  const tag = data.tag_name || data.name || '';
  const version = String(tag).replace(/^v/i, '');
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const asset =
    assets.find((a) => /claude-scheduler.*\.tar\.gz$/i.test(a.name || '')) ||
    assets.find((a) => /\.tar\.gz$/i.test(a.name || '')) ||
    assets[0] ||
    null;
  return {
    ok: true,
    tag,
    version,
    name: data.name || tag,
    notes: data.body || '',
    publishedAt: data.created_at || data.published_at || null,
    assets: assets.map((a) => ({ name: a.name, size: a.size, url: a.browser_download_url })),
    asset: asset ? { name: asset.name, size: asset.size, url: asset.browser_download_url } : null,
  };
}

/** 下载文件到本地路径 */
async function downloadTo(url, destPath) {
  const res = await httpGet(url, { timeoutMs: 120000 });
  if (res.status !== 200) throw new Error(`下载失败：HTTP ${res.status}`);
  const buf = res.body;
  if (!buf || buf.length < 1024) throw new Error(`下载内容过小（${buf ? buf.length : 0} 字节），可能不是有效包`);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return buf.length;
}

/** 解包并把代码文件覆盖到插件目录（保留用户数据） */
function extractInto(targetDir, tarballPath) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cage-sched-update-'));
  try {
    execFileSync('tar', ['-xzf', tarballPath, '-C', tmp], { timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    // 包内可能有一层顶级目录，自动下探
    let root = tmp;
    const entries = fs.readdirSync(tmp);
    if (entries.length === 1 && fs.statSync(path.join(tmp, entries[0])).isDirectory()) {
      root = path.join(tmp, entries[0]);
    }
    const REQUIRED = ['server.js', 'plugin.json'];
    for (const f of REQUIRED) {
      if (!fs.existsSync(path.join(root, f))) throw new Error(`更新包缺少必要文件 ${f}`);
    }
    const COPY = ['server.js', 'plugin.json', 'i18n.json', 'icon.svg'];
    const COPY_DIRS = ['lib', 'view'];
    for (const f of COPY) {
      const src = path.join(root, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(targetDir, f));
    }
    for (const d of COPY_DIRS) {
      const src = path.join(root, d);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(targetDir, d);
      fs.mkdirSync(dest, { recursive: true });
      for (const name of fs.readdirSync(src)) {
        const s = path.join(src, name);
        if (fs.statSync(s).isDirectory()) continue;
        fs.copyFileSync(s, path.join(dest, name));
      }
    }
    // 读新版版本号
    let version = null;
    try {
      version = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8')).version || null;
    } catch {
      /* ignore */
    }
    return { version };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 完整更新流程。
 * @param {string} currentVersion 当前版本
 * @param {string} targetDir 插件安装目录（server.js 所在目录）
 * @param {object} opts { dryRun }
 */
async function updateFromRelease(currentVersion, targetDir, opts = {}) {
  const latest = await fetchLatestRelease();
  if (!latest.ok) return { ok: false, error: latest.error };
  if (!latest.asset) return { ok: false, error: '最新 Release 没有可下载的 tar.gz 资产' };

  const cmp = compareVersions(latest.version, currentVersion);
  if (cmp <= 0 && !opts.force) {
    return { ok: true, upToDate: true, current: currentVersion, latest: latest.version };
  }

  if (opts.dryRun) {
    return { ok: true, dryRun: true, current: currentVersion, latest: latest.version, asset: latest.asset };
  }

  const tmpFile = path.join(os.tmpdir(), `cage-scheduler-${latest.version}.tar.gz`);
  const size = await downloadTo(latest.asset.url, tmpFile);
  const { version } = extractInto(targetDir, tmpFile);
  try {
    fs.unlinkSync(tmpFile);
  } catch {
    /* ignore */
  }
  return {
    ok: true,
    updated: true,
    from: currentVersion,
    to: version || latest.version,
    bytes: size,
    notes: latest.notes,
  };
}

module.exports = { fetchLatestRelease, updateFromRelease, compareVersions, REPO };
