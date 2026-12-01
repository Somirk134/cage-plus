'use strict';

/**
 * Claude-Cage 集成。
 *
 * Cage 在宿主机上有一份账号注册表：
 *   ~/.claude-cage/claude-accounts.json
 * 里面有 email、organization（= 本调度器需要的 orgUuid）、登录状态。
 *
 * 但真正的凭据（claude.ai 的 sessionKey）存在 guest 里：
 *   ~/.config/Claude/Cookies        （Claude Desktop 的 Chromium cookie 库）
 * 是 v11 加密的，密钥在 guest 的 gnome-keyring 里。
 *
 * 所以本模块分两层：
 *   1. 注册表 → 100% 可靠，直接拿 email / orgUuid / 状态
 *   2. guest cookie → 尽力而为，能解就解，解不开就明确告诉用户手动补一次
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const CAGE_CLI_CANDIDATES = [
  '/Applications/Cage.app/Contents/Resources/cage',
  '/usr/local/bin/cage',
  '/opt/homebrew/bin/cage',
];

function findCageCli() {
  for (const p of CAGE_CLI_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function registryPath() {
  return process.env.CLAUDE_CAGE_ACCOUNTS
    ? path.resolve(process.env.CLAUDE_CAGE_ACCOUNTS)
    : path.join(os.homedir(), '.claude-cage', 'claude-accounts.json');
}

/** 读 Cage 的账号注册表（宿主机侧，无凭据） */
function readRegistry() {
  const p = registryPath();
  if (!fs.existsSync(p)) {
    return { ok: false, error: `找不到 Cage 注册表 ${p}`, accounts: [] };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return { ok: false, error: `Cage 注册表解析失败: ${e.message}`, accounts: [] };
  }
  const accounts = (raw.accounts || []).map((a) => ({
    id: a.id,
    number: a.number,
    label: a.label || '',
    email: a.email || '',
    orgUuid: a.organization || '',
    status: a.status || 'unknown',
    enabled: a.enabled !== false,
    codeUnlinked: Boolean(a.code_unlinked),
    desktopStatus: a.desktop_status || '',
    usageCheckedAt: a.usage_checked_at || null,
  }));
  return { ok: true, accounts, scheduling: raw.scheduling || null, path: p };
}

function cageRun(script, { timeoutMs = 60000 } = {}) {
  const cli = findCageCli();
  if (!cli) throw new Error('找不到 cage 命令（Cage 没装或路径不同）');
  const out = execFileSync(cli, ['run', 'bash', '-lc', script], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out;
}

const GUEST_COOKIE_PY = `
import sqlite3, os, glob, shutil, tempfile, base64, json
out = []
for p in glob.glob(os.path.expanduser("~/.config/Claude/Cookies")):
    tmp = tempfile.mktemp()
    try:
        shutil.copy(p, tmp)
        con = sqlite3.connect(tmp)
        for host, name, enc in con.execute(
            "SELECT host_key,name,encrypted_value FROM cookies WHERE host_key LIKE '%claude.ai%'"):
            out.append({"host": host, "name": name, "enc": base64.b64encode(enc).decode()})
        con.close()
    except Exception as e:
        out.append({"error": str(e)})
    finally:
        try: os.unlink(tmp)
        except Exception: pass
print("@@POOL@@" + json.dumps(out))
`;

/** 从 guest 的 cookie 库里取出加密块（不解密） */
function readGuestCookies() {
  let raw;
  try {
    raw = cageRun(`printf '%s' '${Buffer.from(GUEST_COOKIE_PY, 'utf8').toString('base64')}' | base64 -d | python3 -`);
  } catch (e) {
    return { ok: false, error: `cage run 失败: ${e.message}`, cookies: [] };
  }
  const line = raw.split('\n').find((l) => l.startsWith('@@POOL@@'));
  if (!line) return { ok: false, error: 'guest 没有返回 cookie 数据', cookies: [] };
  let arr;
  try {
    arr = JSON.parse(line.slice(8));
  } catch (e) {
    return { ok: false, error: `cookie 数据解析失败: ${e.message}`, cookies: [] };
  }
  const err = arr.find((x) => x.error);
  if (err) return { ok: false, error: `guest 读取 cookie 失败: ${err.error}`, cookies: [] };
  return { ok: true, cookies: arr };
}

/* ------------------------------ 解密 ------------------------------ */

function pkcs7Strip(buf) {
  if (!buf.length) return buf;
  const pad = buf[buf.length - 1];
  if (pad > 0 && pad <= 16 && buf.length >= pad) return buf.slice(0, -pad);
  return buf;
}

function aesDecrypt(blob, key) {
  const iv = Buffer.alloc(16, 0x20);
  const d = crypto.createDecipheriv('aes-128-cbc', key, iv);
  d.setAutoPadding(false);
  return pkcs7Strip(Buffer.concat([d.update(blob.slice(3)), d.final()]));
}

/** Linux Chromium 在“无系统密钥环”时会退回的固定密码 */
function fallbackKeys() {
  const out = [];
  for (const [pwd, salt, iter, algo] of [
    ['peanuts', 'saltysalt', 1, 'sha1'],
    ['peanuts', 'saltysalt', 1003, 'sha1'],
    ['peanuts', 'saltysalt', 1, 'sha256'],
    ['', 'saltysalt', 1, 'sha1'],
  ]) {
    out.push({ label: `pbkdf2("${pwd}",${iter},${algo})`, key: crypto.pbkdf2Sync(pwd, salt, iter, 16, algo) });
  }
  if (process.env.CLAUDE_POOL_COOKIE_KEY) {
    try {
      out.push({ label: 'CLAUDE_POOL_COOKIE_KEY', key: Buffer.from(process.env.CLAUDE_POOL_COOKIE_KEY, 'hex') });
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** 尝试把一个 cookie 解成字符串；返回 {value, label} 或 null */
function decryptCookie(encB64, candidates) {
  let blob;
  try {
    blob = Buffer.from(encB64, 'base64');
  } catch {
    return null;
  }
  if (blob.length < 4) return null;
  const version = blob.slice(0, 3).toString('latin1');
  if (version !== 'v10' && version !== 'v11') {
    // 未加密
    return { value: blob.toString('utf8'), label: 'plaintext' };
  }
  for (const c of candidates) {
    let out;
    try {
      out = aesDecrypt(blob, c.key);
    } catch {
      continue;
    }
    // 新版会带 32 字节 SHA256(host) 前缀
    for (const cand of [out, out.length > 32 ? out.slice(32) : null]) {
      if (!cand) continue;
      const s = cand.toString('utf8');
      if (/^[\x20-\x7e]{8,}$/.test(s)) return { value: s, label: c.label };
    }
  }
  return null;
}

/**
 * 尝试从 guest 里解出 claude.ai 的 sessionKey。
 * @returns {{ok, sessionKey?, orgUuid?, error?, how?}}
 */
function extractSessionKey() {
  const got = readGuestCookies();
  if (!got.ok) return { ok: false, error: got.error };

  const want = ['sessionKey', 'sessionKeyV3', 'lastActiveOrg'];
  const found = {};
  const candidates = fallbackKeys();
  const encrypted = [];

  for (const c of got.cookies) {
    if (!want.includes(c.name)) continue;
    const plain = decryptCookie(c.enc, candidates);
    if (plain) {
      found[c.name] = plain.value;
    } else {
      encrypted.push(c.name);
    }
  }

  if (found.sessionKey || found.sessionKeyV3) {
    return {
      ok: true,
      sessionKey: found.sessionKey || found.sessionKeyV3,
      orgUuid: found.lastActiveOrg || null,
      how: 'guest cookie 解密成功',
    };
  }

  return {
    ok: false,
    error: encrypted.length
      ? `cookie 是 v11 加密的，密钥在 guest 的 gnome-keyring 里，宿主机拿不到（涉及 ${encrypted.join(', ')}）`
      : 'guest 里没找到 claude.ai 的 sessionKey（可能没登录过）',
    encrypted,
    cookiesPresent: got.cookies.map((c) => c.name),
  };
}

module.exports = {
  findCageCli,
  registryPath,
  readRegistry,
  readGuestCookies,
  extractSessionKey,
  decryptCookie,
  cageRun,
};
