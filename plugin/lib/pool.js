'use strict';

/**
 * 账号池调度（免费账号版）。
 *
 * 与订阅版的根本差异：免费档拿不到精确额度响应头，唯一的额度信号是
 * 429（或者 claude.ai 在 200 里塞的限流文案）。所以调度不是"按用量百分比
 * 提前切"，而是"撞墙后冷却 + 冷却到期自动回归"。
 *
 * 状态机（每个账号）：
 *   ready      可用
 *   cooling    429 后冷却中，到点自动回到 ready
 *   dead       cookie 失效/封禁，需要人工重新登录
 *   disabled   配置里手动停用
 */

const { nowSec, writeJsonAtomic, log } = require('./util');

class Pool {
  constructor(cfg, accounts, stateFile) {
    this.cfg = cfg;
    this.accounts = accounts;
    this.stateFile = stateFile;
    this.state = {
      cursor: 0,
      accounts: {},
      events: [],
      stats: { requests: 0, switches: 0, rateLimited: 0, dead: 0, rejects: 0 },
    };
    for (const a of accounts) this.state.accounts[a.name] = { status: 'ready' };
    this._saveTimer = null;
  }

  /* ------------------------------ 状态持久化 ------------------------------ */

  restore(saved) {
    if (!saved) return;
    if (saved.accounts) {
      for (const [name, info] of Object.entries(saved.accounts)) {
        if (this.state.accounts[name]) this.state.accounts[name] = info;
      }
    }
    if (typeof saved.cursor === 'number') this.state.cursor = saved.cursor;
    if (Array.isArray(saved.events)) this.state.events = saved.events.slice(-200);
    if (saved.stats) Object.assign(this.state.stats, saved.stats);
  }

  save() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flush();
    }, 200);
    this._saveTimer.unref?.();
  }

  saveNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._flush();
  }

  _flush() {
    try {
      writeJsonAtomic(this.stateFile, this.state);
    } catch (e) {
      log('error', '写 state.json 失败', e.message);
    }
  }

  /* ------------------------------ 读取 ------------------------------ */

  info(name) {
    return this.state.accounts[name] || (this.state.accounts[name] = { status: 'ready' });
  }

  account(name) {
    return this.accounts.find((a) => a.name === name) || null;
  }

  /** 冷却是否已经到点 */
  _expired(name) {
    const i = this.info(name);
    if (i.status !== 'cooling') return true;
    return !i.cooldownUntil || i.cooldownUntil <= nowSec();
  }

  status(name) {
    const a = this.account(name);
    if (!a || a.disabled) return 'disabled';
    const i = this.info(name);
    if (i.status === 'dead') return 'dead';
    if (i.status === 'cooling') return this._expired(name) ? 'ready' : 'cooling';
    return 'ready';
  }

  usable(name) {
    return this.status(name) === 'ready';
  }

  /** 所有账号里最近一次解冻还要多久 */
  reliefIn() {
    const now = nowSec();
    const waits = this.accounts
      .map((a) => this.info(a.name))
      .filter((i) => i.status === 'cooling' && i.cooldownUntil && i.cooldownUntil > now)
      .map((i) => i.cooldownUntil - now);
    if (!waits.length) return null;
    return Math.min(...waits);
  }

  /* ------------------------------ 选号 ------------------------------ */

  /**
   * 选一个可用账号。
   * 排序：先按 priority 分层，层内用 lastUsed 最久没用过的（轮询），
   * 这样同一优先级的多个号会被均匀用掉，而不是逮着一个烧。
   */
  pick(opts = {}) {
    const { exclude = null } = opts;
    const candidates = this.accounts
      .filter((a) => !a.disabled)
      .filter((a) => !exclude || !exclude.has(a.name))
      .filter((a) => this.usable(a.name));

    if (candidates.length) {
      candidates.sort((x, y) => {
        const px = x.priority ?? 100;
        const py = y.priority ?? 100;
        if (px !== py) return px - py;
        const lx = this.info(x.name).lastUsed || 0;
        const ly = this.info(y.name).lastUsed || 0;
        return lx - ly;
      });
      return candidates[0].name;
    }

    // 全都不可用：退而求其次，挑最快解冻的（用于 hold 策略）
    const fallback = this.accounts
      .filter((a) => !a.disabled && !(exclude && exclude.has(a.name)))
      .filter((a) => this.status(a.name) !== 'dead');
    if (!fallback.length) return null;
    fallback.sort((x, y) => {
      const ax = this.info(x.name).cooldownUntil || Number.POSITIVE_INFINITY;
      const ay = this.info(y.name).cooldownUntil || Number.POSITIVE_INFINITY;
      return ax - ay;
    });
    return fallback[0].name;
  }

  /* ------------------------------ 反馈 ------------------------------ */

  noteOk(name) {
    const i = this.info(name);
    i.status = 'ready';
    i.cooldownUntil = 0;
    i.lastUsed = nowSec();
    i.lastOk = nowSec();
    i.failStreak = 0;
    i.error = null;
    this.save();
  }

  /** 429：进入冷却 */
  noteRateLimited(name, cooldownSec, reason) {
    const i = this.info(name);
    i.status = 'cooling';
    i.cooldownUntil = nowSec() + cooldownSec;
    i.lastUsed = nowSec();
    i.lastError = Date.now();
    i.error = reason || 'rate_limited';
    i.failStreak = (i.failStreak || 0) + 1;
    this.state.stats.rateLimited++;
    this._event('rate_limited', name, `冷却 ${Math.round(cooldownSec / 60)} 分钟`);
    log('warn', `${name} 撞额度限制，冷却 ${Math.round(cooldownSec / 60)} 分钟`);
    this.save();
  }

  /** cookie 失效或封禁：标记 dead，必须人工处理 */
  noteDead(name, reason) {
    const i = this.info(name);
    i.status = 'dead';
    i.error = reason || 'invalid_cookie';
    i.lastError = Date.now();
    this.state.stats.dead++;
    this._event('dead', name, reason || 'cookie 失效');
    log('error', `${name} 凭据失效（${reason || 'invalid_cookie'}），需要重新登录导 cookie`);
    this.save();
  }

  /** 一次换号记账 */
  noteSwitch(from, to, reason) {
    this.state.stats.switches++;
    this._event('switch', `${from} → ${to}`, reason);
    log('switch', `${from} → ${to}  (${reason})`);
    this.save();
  }

  _event(type, target, reason) {
    this.state.events.push({
      ts: new Date().toISOString(),
      type,
      target,
      reason: reason || '',
    });
    if (this.state.events.length > 200) this.state.events = this.state.events.slice(-200);
  }

  forceSwitch(name) {
    if (!this.state.accounts[name]) throw new Error(`未知账号 ${name}`);
    this.state.cursor = this.accounts.findIndex((a) => a.name === name);
    this._event('manual', name, '手动');
    this.save();
  }

  /** 手动解除冷却/失效标记 */
  revive(name) {
    const i = this.info(name);
    i.status = 'ready';
    i.cooldownUntil = 0;
    i.error = null;
    this.save();
  }

  /* ------------------------------ 快照 ------------------------------ */

  snapshot() {
    const now = nowSec();
    return {
      active: this.pick() || '(无可用账号)',
      reliefIn: this.reliefIn(),
      stats: this.state.stats,
      allSpentPolicy: this.cfg.allSpentPolicy,
      accounts: this.accounts.map((a) => {
        const st = this.status(a.name);
        const i = this.info(a.name);
        return {
          name: a.name,
          priority: a.priority ?? 100,
          disabled: Boolean(a.disabled),
          note: a.note || '',
          orgUuid: a.orgUuid || null,
          orgName: a.orgName || '',
          email: a.email || '',
          status: st,
          cooldownIn: st === 'cooling' && i.cooldownUntil ? Math.max(0, i.cooldownUntil - now) : null,
          lastUsed: i.lastUsed || null,
          lastOk: i.lastOk || null,
          error: i.error || null,
          failStreak: i.failStreak || 0,
        };
      }),
      events: this.state.events.slice(-30).reverse(),
    };
  }
}

module.exports = { Pool };
