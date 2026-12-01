'use strict';

/**
 * 从本机浏览器里挖出 claude.ai 的 sessionKey cookie。
 *
 * 只读用户自己的浏览器资料，用来自动填充自己的账号池，省掉手动复制粘贴。
 *
 * macOS Chrome 的做法：
 *   1. 把 Cookies 库 cp 到临时目录（Chrome 运行时会锁库）
 *   2. 用 sqlite3 查询 claude.ai 域的 sessionKey
 *   3. 密钥在钥匙串里的 "Chrome Safe Storage"
 *   4. PBKDF2(password, "saltysalt", 1003, 16, sha1) 派生 AES-128-CBC 密钥
 *   5. IV 是 16 个空格，解密后去掉 v10/v11 前缀和可能的 host hash 前缀
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/* ------------------------------ Chrome ------------------------------ */

function chromeProfiles() {
  const home = os.homedir();
  const roots = [];
  if (process.platform === 'darwin') {
    roots.push(path.join(home, 'Library/Application Support/Google/Chrome'));
    roots.push(path.join(home, 'Library/Application Support/Microsoft Edge'));
    roots.push(path.join(home, 'Library/Application Support/BraveSoftware/Brave-Browser'));
    roots.push(path.join(home, 'Library/Application Support/Chromium'));
  } else if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData/Local');
    roots.push(path.join(local, 'Google/Chrome/User Data'));
    roots.push(path.join(local, 'Microsoft/Edge/User Data'));
  } else {
    roots.push(path.join(home, '.config/google-chrome'));
    roots.push(path.join(home, '.config/chromium'));
  }

  const out = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const db = path.join(root, e.name, 'Cookies');
      if (fs.existsSync(db)) out.push({ browser: path.basename(root), profile: e.name, db });
    }
  }
  return out;
}

function getSafeStorageKey(browser) {
  const serviceName =
    browser.includes('Edge') ? 'Microsoft Edge Safe Storage'
    : browser.includes('Brave') ? 'Brave Safe Storage'
    : browser.includes('Chromium') ? 'Chromium Safe Storage'
    : 'Chrome Safe Storage';
  try {
    const pwd = run('security', ['find-generic-password', '-w', '-s', serviceName]).trim();
    if (!pwd) return null;
    return crypto.pbkdf2Sync(pwd, 'saltysalt', 1003, 16, 'sha1');
  } catch {
    return null;
  }
}

function decryptChromeValue(encBuf, key) {
  if (!key || !encBuf || encBuf.length < 4) return null;
  const prefix = encBuf.slice(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    // 老版本明文存储
    return encBuf.toString('utf8');
  }
  const iv = Buffer.alloc(16, 0x20);
  const data = encBuf.slice(3);
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
    d.setAutoPadding(true);
    let out = Buffer.concat([d.update(data), d.final()]);
    // Chrome 130+ 会在前面塞 32 字节 SHA256(host_key)
    if (out.length > 32 && !out.slice(0, 6).toString('utf8').startsWith('sk-ant')) {
      const stripped = out.slice(32);
      if (stripped.slice(0, 6).toString('utf8').startsWith('sk-ant')) out = stripped;
    }
    return out.toString('utf8');
  } catch {
    return null;
  }
}

function extractFromChrome() {
  const results = [];
  for (const p of chromeProfiles()) {
    let tmp;
    try {
      tmp = path.join(os.tmpdir(), `pool-cookies-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
      fs.copyFileSync(p.db, tmp);
      // WAL 也要一起拷，否则最近写入的 cookie 读不到
      for (const ext of ['-wal', '-shm']) {
        if (fs.existsSync(p.db + ext)) fs.copyFileSync(p.db + ext, tmp + ext);
      }

      const sql =
        "SELECT host_key, name, value, hex(encrypted_value) AS enc FROM cookies " +
        "WHERE name IN ('sessionKey','session_key') AND host_key LIKE '%claude.ai%';";
      const raw = run('sqlite3', ['-json', tmp, sql]);
      const rows = raw.trim() ? JSON.parse(raw) : [];
      const key = getSafeStorageKey(p.browser);

      for (const row of rows) {
        let val = row.value;
        if (!val && row.enc) {
          val = decryptChromeValue(Buffer.from(row.enc, 'hex'), key);
        }
        if (val && String(val).startsWith('sk-ant')) {
          results.push({
            browser: p.browser,
            profile: p.profile,
            host: row.host_key,
            sessionKey: String(val).trim(),
          });
        }
      }
    } catch {
      /* 这个 profile 读不了就跳过 */
    } finally {
      if (tmp) {
        for (const f of [tmp, tmp + '-wal', tmp + '-shm']) {
          try {
            fs.unlinkSync(f);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
  return dedupe(results);
}

/* ------------------------------ Firefox ------------------------------ */

function firefoxProfiles() {
  const home = os.homedir();
  const roots =
    process.platform === 'darwin'
      ? [path.join(home, 'Library/Application Support/Firefox/Profiles')]
      : process.platform === 'win32'
      ? [path.join(process.env.APPDATA || '', 'Mozilla/Firefox/Profiles')]
      : [path.join(home, '.mozilla/firefox')];

  const out = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const db = path.join(root, e.name, 'cookies.sqlite');
      if (fs.existsSync(db)) out.push({ browser: 'Firefox', profile: e.name, db });
    }
  }
  return out;
}

function extractFromFirefox() {
  const results = [];
  for (const p of firefoxProfiles()) {
    let tmp;
    try {
      tmp = path.join(os.tmpdir(), `pool-ff-${process.pid}-${Math.random().toString(36).slice(2)}.db`);
      fs.copyFileSync(p.db, tmp);
      const sql =
        "SELECT host, name, value FROM moz_cookies " +
        "WHERE name IN ('sessionKey','session_key') AND host LIKE '%claude.ai%';";
      const raw = run('sqlite3', ['-json', tmp, sql]);
      const rows = raw.trim() ? JSON.parse(raw) : [];
      for (const row of rows) {
        if (row.value && String(row.value).startsWith('sk-ant')) {
          results.push({
            browser: 'Firefox',
            profile: p.profile,
            host: row.host,
            sessionKey: String(row.value).trim(),
          });
        }
      }
    } catch {
      /* ignore */
    } finally {
      if (tmp) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* ignore */
        }
      }
    }
  }
  return dedupe(results);
}

/* ------------------------------ 汇总 ------------------------------ */

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const r of list) {
    if (seen.has(r.sessionKey)) continue;
    seen.add(r.sessionKey);
    out.push(r);
  }
  return out;
}

function findAll() {
  const all = [];
  for (const fn of [extractFromChrome, extractFromFirefox]) {
    try {
      all.push(...fn());
    } catch {
      /* 浏览器没装/没权限就算了 */
    }
  }
  return dedupe(all);
}

/**
 * 解析用户手工粘贴的东西。支持：
 *   sk-ant-sid01-xxxx
 *   sessionKey=sk-ant-sid01-xxxx
 *   Cookie: sessionKey=sk-ant-sid01-xxxx; other=...
 */
function parsePasted(text) {
  if (!text) return null;
  const t = String(text).trim();
  let m = /sk-ant-sid\d+-[A-Za-z0-9_\-]+/.exec(t);
  if (m) return m[0];
  m = /session_?key\s*[=:]\s*"?([^";\s]+)"?/i.exec(t);
  if (m) return m[1];
  return null;
}

module.exports = { findAll, parsePasted, extractFromChrome, extractFromFirefox, chromeProfiles, firefoxProfiles };
