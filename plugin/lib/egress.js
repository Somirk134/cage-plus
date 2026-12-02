'use strict';

/**
 * 出口守卫（Egress Guard）—— 防止真实 IP 泄漏。
 *
 * 背景：本插件跑在隔离环境内，所有外网流量本应经代理出口。但一旦代理路由/DNS 异常，
 * 请求可能退化为直连，从而暴露真实 IP。这里做「失败关闭（fail closed）」：
 *   1. 定期探测出口 IP（多个 IP 回显服务，全部经同一路由）；
 *   2. 记录健康基线；IP 变化或连续探测失败 → 判定出口不可信；
 *   3. 出口不可信时，反向代理拒绝发起上游请求（返回 503），宁可不可用也不泄漏 IP。
 */

const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');

const ECHO_ENDPOINTS = [
  'https://api.ipify.org?format=json',
  'https://ifconfig.me/ip',
  'https://icanhazip.com/',
];

function fetchText(target, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(target);
    } catch (e) {
      return reject(e);
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        method: 'GET',
        path: u.pathname + u.search,
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          accept: 'application/json, text/plain, */*',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          resolve(Buffer.concat(chunks).toString('utf8').trim());
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error(`超时 ${timeoutMs}ms`)));
    req.on('error', reject);
    req.end();
  });
}

function parseIp(text) {
  if (!text) return null;
  try {
    const j = JSON.parse(text);
    if (j && typeof j.ip === 'string') return j.ip.trim();
  } catch {
    /* 不是 JSON，按纯文本处理 */
  }
  const m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(text) || /([0-9a-f:]{6,})/i.exec(text);
  return m ? m[1] : null;
}

class EgressGuard {
  /**
   * @param {object} cfg   { enabled, expectedIp, checkIntervalMs, failThreshold, timeoutMs }
   * @param {object} state 持久化状态对象（由 Pool.state.egress 提供）
   */
  constructor(cfg = {}, state = {}) {
    this.cfg = {
      enabled: cfg.enabled !== false,
      expectedIp: cfg.expectedIp || null,
      checkIntervalMs: cfg.checkIntervalMs ?? 60000,
      failThreshold: cfg.failThreshold ?? 3,
      timeoutMs: cfg.timeoutMs ?? 8000,
    };
    this.state = {
      status: 'unknown',
      lastIp: null,
      expectedIp: this.cfg.expectedIp || null,
      lastCheckAt: 0,
      failStreak: 0,
      trippedAt: 0,
      reason: null,
      ...state,
    };
    if (!Array.isArray(this.state.history)) this.state.history = [];
    this._inflight = null;
  }

  /** 单次出口 IP 探测：依次尝试多个回显服务，任一成功即返回 */
  async probeIp() {
    const errors = [];
    for (const endpoint of ECHO_ENDPOINTS) {
      try {
        const text = await fetchText(endpoint, this.cfg.timeoutMs);
        const ip = parseIp(text);
        if (ip) return { ok: true, ip, source: endpoint };
        errors.push(`${endpoint}: 无法解析 IP`);
      } catch (e) {
        errors.push(`${endpoint}: ${e.message}`);
      }
    }
    return { ok: false, error: errors.join('; ') };
  }

  /**
   * 执行一次出口体检，更新状态。
   * @returns {Promise<{ok:boolean, ip?:string, status:string, reason?:string}>}
   */
  async check() {
    if (this._inflight) return this._inflight;
    this._inflight = (async () => {
      const now = Math.floor(Date.now() / 1000);
      const result = await this.probeIp();
      this.state.lastCheckAt = now;

      if (!result.ok) {
        this.state.failStreak = (this.state.failStreak || 0) + 1;
        this.state.reason = `出口探测失败：${result.error}`;
        if (this.state.failStreak >= this.cfg.failThreshold) {
          this.state.status = 'tripped';
          this.state.trippedAt = now;
          this.state.reason = `连续 ${this.state.failStreak} 次出口探测失败，已停止上游请求以防 IP 泄漏`;
        }
        return { ok: false, status: this.state.status, reason: this.state.reason };
      }

      const ip = result.ip;
      // 首次成功：学习基线（若未显式配置）
      if (!this.state.expectedIp) {
        this.state.expectedIp = ip;
      }
      const expected = this.cfg.expectedIp || this.state.expectedIp;

      if (expected && ip !== expected) {
        // IP 变化：可能是路由切换（也可能泄漏），立即熔断等待人工确认
        this.state.status = 'tripped';
        this.state.trippedAt = now;
        this.state.failStreak = this.state.failStreak + 1;
        this.state.lastIp = ip;
        this.state.reason = `出口 IP 发生变化（期望 ${expected}，实际 ${ip}），已停止上游请求以防真实 IP 泄漏`;
        this._pushHistory(now, ip, 'mismatch');
        return { ok: false, status: this.state.status, reason: this.state.reason };
      }

      // 正常
      this.state.status = 'ok';
      this.state.failStreak = 0;
      this.state.lastIp = ip;
      this.state.reason = null;
      this.state.trippedAt = 0;
      this._pushHistory(now, ip, 'ok');
      return { ok: true, ip, status: 'ok' };
    })();
    try {
      return await this._inflight;
    } finally {
      this._inflight = null;
    }
  }

  _pushHistory(ts, ip, kind) {
    this.state.history.push({ ts, ip, kind });
    if (this.state.history.length > 50) this.state.history = this.state.history.slice(-50);
  }

  /**
   * 记录一次"上游网络错误"（DNS 失败/连接拒绝/超时）。
   * 连续多次说明出口链路不可信 → 熔断（fail closed）。
   */
  noteNetworkFailure(reason) {
    const now = Math.floor(Date.now() / 1000);
    this.state.failStreak = (this.state.failStreak || 0) + 1;
    this.state.reason = `上游网络异常：${reason || 'unknown'}`;
    if (this.state.failStreak >= this.cfg.failThreshold) {
      this.state.status = 'tripped';
      this.state.trippedAt = now;
      this.state.reason = `连续 ${this.state.failStreak} 次网络异常（${reason}），已停止上游请求以防 IP 泄漏`;
    }
    return this.state.status;
  }

  /** 请求放行判定（fail closed：只要不可信就拒绝） */
  allowsRequest() {
    if (!this.cfg.enabled) return { allowed: true, status: 'disabled' };
    if (this.state.status === 'tripped') {
      return { allowed: false, status: 'tripped', reason: this.state.reason };
    }
    // unknown（尚未体检过）也拒绝：宁可先做一次体检再放行
    if (this.state.status === 'unknown') {
      return { allowed: false, status: 'unknown', reason: '出口尚未完成体检' };
    }
    return { allowed: true, status: this.state.status };
  }

  /** 是否该做下一次体检 */
  dueForCheck(now = Math.floor(Date.now() / 1000)) {
    if (!this.cfg.enabled) return false;
    return now - (this.state.lastCheckAt || 0) >= Math.floor(this.cfg.checkIntervalMs / 1000);
  }

  /** 人工确认当前出口可信（解除熔断，并把当前 IP 设为新基线） */
  trustCurrentEgress() {
    this.state.status = 'ok';
    this.state.failStreak = 0;
    this.state.trippedAt = 0;
    this.state.reason = null;
    if (this.state.lastIp) this.state.expectedIp = this.state.lastIp;
    return this.snapshot();
  }

  /** 设置期望出口 IP（空值表示重新学习基线） */
  setExpectedIp(ip) {
    this.cfg.expectedIp = ip || null;
    this.state.expectedIp = ip || null;
    if (ip) {
      // 配置了新基线后重新体检，决定是否放行
      this.state.status = 'unknown';
      this.state.failStreak = 0;
      this.state.trippedAt = 0;
      this.state.reason = null;
    }
    return this.snapshot();
  }

  snapshot() {
    return {
      enabled: this.cfg.enabled,
      status: this.state.status,
      lastIp: this.state.lastIp,
      expectedIp: this.cfg.expectedIp || this.state.expectedIp,
      lastCheckAt: this.state.lastCheckAt || null,
      failStreak: this.state.failStreak || 0,
      trippedAt: this.state.trippedAt || null,
      reason: this.state.reason || null,
      history: (this.state.history || []).slice(-10).reverse(),
      checkIntervalMs: this.cfg.checkIntervalMs,
      failThreshold: this.cfg.failThreshold,
    };
  }
}

module.exports = { EgressGuard, parseIp, ECHO_ENDPOINTS };
