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

const WINDOW_5H = 5 * 3600;
const WINDOW_7D = 7 * 24 * 3600;
const tokenCount = (value) => Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0;

class Pool {
  constructor(cfg, accounts, stateFile) {
    this.cfg = cfg;
    this.accounts = accounts;
    this.stateFile = stateFile;
    this.state = {
      cursor: 0,
      manualSelection: null,
      strategy: 'default',
      accounts: {},
      events: [],
      recent: [],
      usageEvents: [],
      circuit: { status: 'closed', openedAt: 0, anomalyCount: 0, windowStart: 0, anomalyAccounts: [] },
      egress: { status: 'unknown', lastIp: null, expectedIp: null, lastCheckAt: 0, failStreak: 0, trippedAt: 0, reason: null, history: [] },
      pacing: { gapMs: null, lastLimitAt: 0 },
      stats: { requests: 0, switches: 0, rateLimited: 0, dead: 0, rejects: 0 },
    };
    this.sticky = new Map(); // stickyKey -> accountName，同一会话钉在同一账号，保 prompt cache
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
    if (Number.isInteger(saved.cursor)) this.state.cursor = saved.cursor;
    if (typeof saved.manualSelection === 'string' && this.account(saved.manualSelection)) {
      this.state.manualSelection = saved.manualSelection;
    }
    if (typeof saved.strategy === 'string') this.state.strategy = saved.strategy;
    if (Array.isArray(saved.events)) this.state.events = saved.events.slice(-200);
    if (Array.isArray(saved.recent)) this.state.recent.splice(0, this.state.recent.length, ...saved.recent.slice(-300));
    if (Array.isArray(saved.usageEvents)) {
      this.state.usageEvents = saved.usageEvents.filter((event) =>
        event && typeof event.account === 'string' && Number.isFinite(event.ts) && event.ts > nowSec() - WINDOW_7D
      ).map((event) => ({
        ts: event.ts,
        account: event.account,
        status: event.status,
        input_tokens: tokenCount(event.input_tokens),
        output_tokens: tokenCount(event.output_tokens),
        estimated: event.estimated !== false,
      }));
    }
    if (saved.stats) Object.assign(this.state.stats, saved.stats);
    if (saved.circuit && typeof saved.circuit === 'object') {
      this.state.circuit = { ...this.state.circuit, ...saved.circuit };
      this.state.circuit.anomalyAccounts = Array.isArray(saved.circuit.anomalyAccounts) ? saved.circuit.anomalyAccounts.slice() : [];
    }
    if (saved.pacing && typeof saved.pacing === 'object') this.state.pacing = { ...this.state.pacing, ...saved.pacing };
    if (saved.egress && typeof saved.egress === 'object') {
      this.state.egress = { ...this.state.egress, ...saved.egress };
      if (!Array.isArray(this.state.egress.history)) this.state.egress.history = [];
    }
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

  /** 可用调度策略列表（供前端展示/校验） */
  static get STRATEGIES() {
    return [
      { id: 'default', label: '默认（健康度）', desc: '综合优先级、剩余量、成功率，自动挑最稳的账号' },
      { id: 'most-remaining', label: '优先剩余量多', desc: '5h 用量最低的账号优先，尽量用额度充裕的号' },
      { id: 'least-used', label: '优先用得最少', desc: '近 5h 请求次数最少的账号优先，均衡消耗' },
      { id: 'oldest', label: '按导入时间', desc: '最早导入的账号先用，按顺序消耗' },
      { id: 'priority', label: '按优先级', desc: '仅按优先级数字，越小越优先' },
      { id: 'round-robin', label: '严格轮询', desc: '最久未使用的账号优先，均匀轮转' },
    ];
  }

  setStrategy(id) {
    const valid = Pool.STRATEGIES.map((s) => s.id);
    const next = valid.includes(id) ? id : 'default';
    if (this.state.strategy !== next) {
      this.state.strategy = next;
      this._event('strategy', next, '切换调度策略');
      this.save();
    }
    return this.state.strategy;
  }

  strategy() {
    return this.state.strategy || 'default';
  }

  /**
   * 按当前策略排序候选账号。
   * @returns {Array} 已排序的账号数组（最优在前）
   */
  rankCandidates(candidates) {
    const strategy = this.strategy();
    const list = candidates.slice();
    const lastUsed = (n) => this.info(n).lastUsed || 0;
    const priority = (a) => a.priority ?? 100;
    const addedAt = (a) => a.addedAt || 0;
    const used5h = (n) => {
      const u = this.usage(n);
      return u.window5h?.observedRequests ?? 0;
    };
    const remainingPct = (n) => {
      const pct = this.fiveHourPercent(n);
      return pct == null ? -1 : pct; // 无读数排最前（视为最充裕）
    };

    switch (strategy) {
      case 'most-remaining':
        list.sort((x, y) => {
          const rx = remainingPct(x.name);
          const ry = remainingPct(y.name);
          if (rx !== ry) return rx - ry;
          return lastUsed(x.name) - lastUsed(y.name);
        });
        break;
      case 'least-used':
        list.sort((x, y) => {
          const ux = used5h(x.name);
          const uy = used5h(y.name);
          if (ux !== uy) return ux - uy;
          return lastUsed(x.name) - lastUsed(y.name);
        });
        break;
      case 'oldest':
        list.sort((x, y) => {
          const ax = addedAt(x);
          const ay = addedAt(y);
          if (ax !== ay) return ax - ay;
          return priority(x) - priority(y);
        });
        break;
      case 'priority':
        list.sort((x, y) => {
          const px = priority(x);
          const py = priority(y);
          if (px !== py) return px - py;
          return lastUsed(x.name) - lastUsed(y.name);
        });
        break;
      case 'round-robin':
        list.sort((x, y) => lastUsed(x.name) - lastUsed(y.name));
        break;
      default: {
        // default：健康度优先，其次优先级（数字小优先），最后轮询
        list.sort((x, y) => {
          const sx = this.healthScore(x.name);
          const sy = this.healthScore(y.name);
          if (sx !== sy) return sy - sx;
          const px = priority(x);
          const py = priority(y);
          if (px !== py) return px - py;
          return lastUsed(x.name) - lastUsed(y.name);
        });
      }
    }
    return list;
  }

  /**
   * 选一个可用账号。
   * 优先级：手动指定 > 会话亲和 > 当前策略排序。
   */
  pick(opts = {}) {
    const { exclude = null, sticky = null } = opts;
    const candidates = this.accounts
      .filter((a) => !a.disabled)
      .filter((a) => !exclude || !exclude.has(a.name))
      .filter((a) => this.usable(a.name));

    if (candidates.length) {
      // 默认 cursor=0 不是手动选择；仅 forceSwitch 设置的显式选择优先。
      const manual = this.state.manualSelection;
      if (manual) {
        const selected = candidates.find((a) => a.name === manual);
        if (selected) return selected.name;
      }
      // 会话亲和：相同上下文优先命中同一账号，保住 prompt cache，减少重复 token
      if (sticky) {
        const bound = this.sticky.get(sticky);
        if (bound) {
          const hit = candidates.find((a) => a.name === bound);
          if (hit) return hit.name;
        }
      }
      const ranked = this.rankCandidates(candidates);
      return ranked[0].name;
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

  /* ------------------------------ 熔断器 ------------------------------ */

  /**
   * 账号异常熔断：区分「正常限流(429)」和「疑似封禁(401/403/400 等)」。
   * 正常限流只冷却单账号；封禁类异常在时间窗口内累积到阈值后触发全局熔断，
   * 暂停所有调度，避免「一个号被封 → 调度器继续用其他号发同样高风险请求 → 连坐全封」。
   */
  circuitConfig() {
    return {
      windowSec: this.cfg.circuitWindowSec ?? 600,
      threshold: this.cfg.circuitThreshold ?? 2,
      openSec: this.cfg.circuitOpenSec ?? 900,
    };
  }

  /** 熔断是否打开（含 half-open 判定）。open 期内快速失败，到期后半开允许试探。 */
  circuitAllows() {
    const c = this.state.circuit;
    if (c.status === 'open') {
      const { openSec } = this.circuitConfig();
      if (nowSec() - c.openedAt >= openSec) {
        c.status = 'half_open';
        this.save();
        return { allowed: true, status: 'half_open' };
      }
      return { allowed: false, status: 'open', retryIn: c.openedAt + openSec - nowSec() };
    }
    return { allowed: true, status: c.status };
  }

  /** 半开试探成功：熔断恢复 */
  noteCircuitSuccess() {
    const c = this.state.circuit;
    if (c.status !== 'closed') {
      c.status = 'closed';
      c.anomalyCount = 0;
      c.windowStart = 0;
      c.anomalyAccounts = [];
      this._event('circuit', '恢复', '试探成功，熔断关闭');
      this.save();
    }
  }

  /** 记录一次封禁类异常，累积到阈值则触发熔断。返回是否触发了熔断。 */
  noteAnomaly(name, reason) {
    const c = this.state.circuit;
    const { windowSec, threshold } = this.circuitConfig();
    const now = nowSec();
    // 滑窗：超窗则重置计数
    if (!c.windowStart || now - c.windowStart > windowSec) {
      c.windowStart = now;
      c.anomalyCount = 0;
      c.anomalyAccounts = [];
    }
    // 同一账号在窗口内只算一次（避免单账号反复失败误触发）
    if (!c.anomalyAccounts.includes(name)) {
      c.anomalyAccounts.push(name);
      c.anomalyCount = c.anomalyAccounts.length;
    }
    this._event('anomaly', name, reason || 'suspected_ban');
    if (c.anomalyCount >= threshold && c.status === 'closed') {
      c.status = 'open';
      c.openedAt = now;
      const { openSec } = this.circuitConfig();
      log('error', `检测到 ${c.anomalyCount} 个账号疑似封禁，熔断 ${Math.round(openSec / 60)} 分钟，暂停调度防止连坐`);
      this._event('circuit', '熔断', `${c.anomalyCount} 个账号异常，暂停 ${Math.round(openSec / 60)} 分钟`);
      this.save();
      return true;
    }
    this.save();
    return false;
  }

  /** 手动/自动复位账号熔断（清空异常窗口与计数） */
  resetCircuit(reason = '手动复位') {
    const c = this.state.circuit;
    const wasOpen = c.status !== 'closed';
    c.status = 'closed';
    c.openedAt = 0;
    c.anomalyCount = 0;
    c.windowStart = 0;
    c.anomalyAccounts = [];
    if (wasOpen) this._event('circuit', '复位', reason);
    this.save();
    return this.circuitSnapshot();
  }

  /** 熔断状态快照（供前端展示） */
  circuitSnapshot() {
    const c = this.state.circuit;
    const { openSec } = this.circuitConfig();
    return {
      status: c.status,
      anomalyCount: c.anomalyCount,
      anomalyAccounts: c.anomalyAccounts.slice(),
      openedAt: c.openedAt || null,
      retryIn: c.status === 'open' ? Math.max(0, c.openedAt + openSec - nowSec()) : null,
    };
  }

  /**
   * 账号健康度（0-100），完全由可解释的账号级信号计算：
   *   - 5h 上游用量（越高越不健康）
   *   - 近 5h 限流率
   *   - 连续失败次数（仅账号级错误，网络错误不计）
   *   - 冷却 / 失效状态
   * 优先级不参与健康度计算（它是独立的调度偏好）。
   * @returns {{score:number, grade:string, gradeText:string, factors:Array<{label:string,delta:number}>}}
   */
  healthDetail(name) {
    const a = this.account(name);
    if (!a) return { score: 0, grade: 'unknown', gradeText: '未知', factors: [] };
    const i = this.info(name);
    const st = this.status(name);

    if (st === 'dead') {
      return { score: 0, grade: 'bad', gradeText: '不可用', factors: [{ label: '凭据失效', delta: -100 }] };
    }
    if (a.disabled) {
      return { score: 0, grade: 'off', gradeText: '已停用', factors: [{ label: '账号已停用', delta: -100 }] };
    }

    let score = 100;
    const factors = [];

    // 1) 上游 5h 用量
    const pct = this.fiveHourPercent(name);
    if (pct != null) {
      let delta = 0;
      if (pct >= 95) delta = -45;
      else if (pct >= 80) delta = -25;
      else if (pct >= 60) delta = -10;
      else if (pct >= 40) delta = -3;
      if (delta) {
        score += delta;
        factors.push({ label: `5h 已用 ${Math.round(pct)}%`, delta });
      }
    }

    // 2) 近 5h 限流率（至少 3 次请求才有统计意义）
    const usage = this.usage(name);
    const total = usage.window5h.observedRequests || 0;
    const limited = usage.window5h.rateLimited || 0;
    if (total >= 3) {
      const rate = limited / total;
      if (rate > 0.5) {
        score -= 30;
        factors.push({ label: `近 5h 限流率 ${Math.round(rate * 100)}%`, delta: -30 });
      } else if (rate > 0.2) {
        score -= 12;
        factors.push({ label: `近 5h 限流率 ${Math.round(rate * 100)}%`, delta: -12 });
      }
    }

    // 3) 连续失败（只统计账号级失败，网络错误不会累加）
    const streak = i.failStreak || 0;
    if (streak > 0) {
      const delta = -Math.min(streak * 10, 30);
      score += delta;
      factors.push({ label: `连续失败 ${streak} 次`, delta });
    }

    // 4) 冷却中
    if (st === 'cooling') {
      const sec = i.cooldownUntil ? Math.max(0, i.cooldownUntil - nowSec()) : 0;
      score -= 25;
      factors.push({ label: `冷却中（剩 ${Math.round(sec / 60)} 分）`, delta: -25 });
    }

    score = Math.max(0, Math.min(100, Math.round(score)));
    const grade = score >= 85 ? 'good' : score >= 60 ? 'fair' : 'poor';
    const gradeText = score >= 85 ? '健康' : score >= 60 ? '一般' : '较差';
    return { score, grade, gradeText, factors };
  }

  /** 兼容旧调用：只返回分数 */
  healthScore(name) {
    return this.healthDetail(name).score;
  }

  /** 上游 5h 用量百分比（没有读数返回 null） */
  fiveHourPercent(name) {
    const i = this.info(name);
    const v = i.quota?.fiveHour?.utilizationPercent ?? i.quota?.five_hour?.utilizationPercent ?? null;
    if (v == null || !Number.isFinite(Number(v))) return null;
    return Math.max(0, Math.min(100, Number(v)));
  }

  /* ------------------------------ 本地观测用量 ------------------------------ */

  noteUsage(name, record) {
    if (!this.account(name)) return;
    const i = this.info(name);
    i.requestCount = (i.requestCount || 0) + 1;
    if (record.status === 'rate_limited') i.limitedCount = (i.limitedCount || 0) + 1;
    this.state.usageEvents.push({
      ts: Number.isFinite(record.ts) ? record.ts : nowSec(),
      account: name,
      status: record.status,
      input_tokens: tokenCount(record.usage?.input_tokens),
      output_tokens: tokenCount(record.usage?.output_tokens),
      estimated: record.usageEstimated !== false,
    });
    this._pruneUsage();
    this.save();
  }

  _pruneUsage(now = nowSec()) {
    this.state.usageEvents = this.state.usageEvents.filter((event) => event.ts > now - WINDOW_7D);
  }

  usage(name, now = nowSec()) {
    const events = this.state.usageEvents.filter((event) => event.account === name && event.ts <= now);
    const window = (seconds) => {
      const observed = events.filter((event) => event.ts > now - seconds);
      const totals = { observedRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, rateLimited: 0 };
      for (const event of observed) {
        totals.observedRequests++;
        totals.inputTokens += event.input_tokens;
        totals.outputTokens += event.output_tokens;
        if (event.status === 'rate_limited') totals.rateLimited++;
      }
      totals.totalTokens = totals.inputTokens + totals.outputTokens;
      const oldest = observed.reduce((earliest, event) => Math.min(earliest, event.ts), Number.POSITIVE_INFINITY);
      return { totals, resetAt: observed.length ? oldest + seconds : null };
    };
    const short = window(WINDOW_5H);
    const long = window(WINDOW_7D);
    return {
      window5h: short.totals,
      window7d: long.totals,
      observedOnly: true,
      resetAt5h: short.resetAt,
      resetAt7d: long.resetAt,
    };
  }

  /** 上游返回的用量读数；与本地 observed usage 分开保存。 */
  setQuota(name, quota) {
    if (!this.account(name) || !quota || typeof quota !== 'object') return;

    const keys = ['fiveHour', 'sevenDay'].filter((key) => quota[key] && typeof quota[key] === 'object');
    if (!keys.length) return;

    const info = this.info(name);
    const previous = info.quota || {};
    const observedAt = quota.observedAt ?? nowSec();
    const next = { ...previous };

    for (const key of keys) {
      const reading = quota[key];
      next[key] = {
        ...reading,
        source: reading.source ?? quota.source ?? null,
        observedAt: reading.observedAt ?? observedAt,
      };
    }

    next.source = quota.source ?? previous.source ?? null;
    next.observedAt = observedAt;
    info.quota = next;
    this.save();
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
    if (!this.account(name)) throw new Error(`未知账号 ${name}`);
    this.state.cursor = this.accounts.findIndex((a) => a.name === name);
    this.state.manualSelection = name;
    this._event('manual', name, '手动');
    this.save();
  }

  /** 会话亲和：把 stickyKey 绑定到账号（同一会话优先复用同一账号） */
  bindSticky(stickyKey, name) {
    if (!stickyKey || !this.account(name)) return;
    if (this.sticky.size > 256) {
      const first = this.sticky.keys().next().value;
      this.sticky.delete(first);
    }
    this.sticky.set(stickyKey, name);
  }

  /** 撞线/失效后解除绑定，让下一个账号接管该会话 */
  unbindSticky(stickyKey, name) {
    if (this.sticky.get(stickyKey) === name) this.sticky.delete(stickyKey);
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
    this._pruneUsage(now);
    const active = this.pick();
    return {
      active: active || '(无可用账号)',
      reliefIn: this.reliefIn(),
      stats: this.state.stats,
      allSpentPolicy: this.cfg.allSpentPolicy,
      strategy: this.strategy(),
      strategies: Pool.STRATEGIES,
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
          plan: a.plan || '',
          addedAt: a.addedAt || null,
          status: st,
          active: a.name === active,
          healthScore: this.healthScore(a.name),
          health: this.healthDetail(a.name),
          fiveHourPercent: this.fiveHourPercent(a.name),
          requestCount: i.requestCount || 0,
          limitedCount: i.limitedCount || 0,
          usage: this.usage(a.name, now),
          quota: i.quota || null,
          cooldownIn: st === 'cooling' && i.cooldownUntil ? Math.max(0, i.cooldownUntil - now) : null,
          lastUsed: i.lastUsed || null,
          lastOk: i.lastOk || null,
          error: i.error || null,
          failStreak: i.failStreak || 0,
        };
      }),
      events: this.state.events.slice(-30).reverse(),
      circuit: this.circuitSnapshot(),
      egress: this.state.egress,
    };
  }
}

module.exports = { Pool };
