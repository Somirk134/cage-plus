'use strict';

const http = require('node:http');
const { URL } = require('node:url');

const { log, sleep, nowSec, humanDuration, writeJsonAtomic, friendlyError } = require('./util');
const cw = require('./claude-web');
const { toWebPayload, WebStreamParser, sse, messageStart, estimateTokens, systemToText, flattenContent } = require('./transform');
const { Pool } = require('./pool');
const { normalizeUsagePayload } = require('./usage');
const { ContextCompressor } = require('./context');
const { EgressGuard } = require('./egress');
const oai = require('./oai');

const MAX_BODY = 64 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (ch) => {
      size += ch.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(ch);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('client_closed')));
    req.on('close', () => {
      if (!req.complete) reject(new Error('client_closed'));
    });
  });
}

function sendJson(res, status, obj, extraHeaders) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...(extraHeaders || {}) });
  res.end(body);
}

function readRawStream(upstream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    upstream.on('data', (c) => chunks.push(c));
    upstream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    upstream.on('error', reject);
    upstream.on('aborted', () => reject(new Error('upstream_aborted')));
    upstream.on('close', () => {
      if (!upstream.readableEnded) reject(new Error('upstream_closed'));
    });
  });
}

/* -------------------------------------------------------------------------- */

function createServer(cfg, accounts, stateFile, accountsFile = null) {
  // 让上游看到的 UA / 语言和账号登录环境一致
  cw.setHeaderProfile({ userAgent: cfg.userAgent, acceptLanguage: cfg.acceptLanguage });

  const pool = new Pool(cfg, accounts, stateFile);
  const recent = pool.state.recent;

  // 出口守卫：防止请求绕过代理直连、泄漏真实 IP（fail closed）
  const egress = new EgressGuard(cfg.egress || {}, pool.state.egress || {});
  // 让守卫状态的变更直接反映到持久化状态（否则快照读到旧值）
  pool.state.egress = egress.state;
  function noteEgressFailure(reason) {
    const status = egress.noteNetworkFailure(typeof reason === 'string' ? reason : String(reason || 'unknown'));
    if (status === 'tripped') log('error', `出口守卫熔断：${egress.state.reason}`);
    pool.save();
  }

  // 完整 cookie（含 Cloudflare cf_clearance）—— 只带 sessionKey 会被 Cloudflare 拦
  const cookieOpts = (acc) => (acc && acc.cookieHeader ? { cookieHeader: acc.cookieHeader } : {});

  // ---- 上下文压缩：切号时不把完整历史重复投喂给下一个账号 ----
  // 摘要调用走独立的轻量 completion，失败静默降级为滑动窗口，绝不阻塞主请求。
  let summarizing = false;
  async function summarizeForCompression(text) {
    const account = pool.pick();
    if (!account) return null;
    const acc = pool.account(account);
    if (!acc) return null;
    let conv = null;
    try {
      conv = await cw.createConversation(acc.sessionKey, acc.orgUuid, cookieOpts(acc));
      if (!conv.ok) return null;
      const prompt =
        '请把下面的对话历史压缩成一段简洁的摘要，保留：任务目标、关键决策、已完成的步骤、' +
        '重要结论和待办事项。只输出摘要本身，不要任何解释或前缀。\n\n' +
        '<history>\n' + text + '\n</history>';
      const payload = {
        prompt: `\n\nHuman: ${prompt}\n\nAssistant:`,
        timezone: cfg.timezone,
        attachments: [],
        files: [],
        rendering_mode: 'messages',
      };
      const upstream = await cw.startCompletion(acc.sessionKey, acc.orgUuid, conv.uuid, payload, cookieOpts(acc));
      const raw = await readRawStream(upstream).catch(() => '');
      let out = '';
      const reader = cw.createSseReader((ev) => {
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') out += ev.delta.text || '';
        else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') out += ev.content_block.text || '';
        else if (typeof ev.completion === 'string') out += ev.completion;
      });
      reader.feed(raw);
      reader.flush();
      return out.trim() || null;
    } catch {
      return null;
    } finally {
      if (conv?.ok) cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc)).catch(() => {});
    }
  }

  const compressor = new ContextCompressor(cfg.context || {}, summarizeForCompression);

  function updateQuota(name, value, source = 'response') {
    let payload = value;
    if (typeof value === 'string') {
      try { payload = JSON.parse(value); } catch { return; }
    }
    pool.setQuota(name, normalizeUsagePayload(payload, source));
  }

  function cooldownFor(name, headers, text) {
    const kind = cw.rateLimitKind(text);
    // 只有「配额真正耗尽」才按 5h 窗口的 resetsAt 长时间冷却；
    // 突发限流（Rate limited. Please try again later.）只用几十秒退避，
    // 否则明明只用了 9% 也会被挂起一小时。
    if (kind === 'quota') {
      const raw = pool.info(name).quota?.fiveHour?.resetsAt;
      const reset = typeof raw === 'number' ? (raw > 1e12 ? raw / 1000 : raw) : Date.parse(raw || '') / 1000;
      const wait = reset - nowSec();
      if (Number.isFinite(wait) && wait > 0) return Math.max(1, Math.min(Math.ceil(wait), 6 * 3600));
    }
    return cw.cooldownFromResponse(headers, text, cfg.defaultCooldownSec);
  }

  /* ---------------- 防封节流：同账号最小间隔 + 全局并发上限 ---------------- */
  const minGapMs = Math.max(0, cfg.minGapMs ?? 3000);
  const maxConcurrent = Math.max(1, cfg.maxConcurrent ?? 2);
  const lastHit = new Map(); // 账号名 -> 上次发请求的时间戳
  let inFlight = 0;
  const waiters = [];

  async function acquireSlot() {
    if (inFlight < maxConcurrent) {
      inFlight++;
      return;
    }
    await new Promise((resolve) => waiters.push(resolve));
    inFlight++;
  }

  function releaseSlot() {
    inFlight = Math.max(0, inFlight - 1);
    const next = waiters.shift();
    if (next) next();
  }

  // 自适应全局限速：
  // 所有账号共用同一出口 IP，claude.ai 的短时限流是 IP 级的，只做"同账号间隔"没意义。
  // 这里维护一个全局间隔：撞 429 就翻倍（最多 120s），成功就逐步回落（最低 5s），
  // 自动收敛到当前账号/IP 能承受的可持续频率。
  const MIN_GAP_MS = Math.max(1000, cfg.globalMinGapMs ?? 5000);
  const MAX_GAP_MS = Math.max(MIN_GAP_MS, cfg.globalMaxGapMs ?? 120000);
  let adaptiveGapMs = Math.max(MIN_GAP_MS, Math.min(MAX_GAP_MS, Number(pool.state.pacing?.gapMs) || MIN_GAP_MS));
  let lastGlobalHit = 0;

  function slowdownOnRateLimit() {
    const prev = adaptiveGapMs;
    adaptiveGapMs = Math.min(MAX_GAP_MS, Math.round(adaptiveGapMs * 2));
    if (adaptiveGapMs !== prev) log('warn', `上游限流：全局间隔 ${Math.round(prev / 1000)}s → ${Math.round(adaptiveGapMs / 1000)}s`);
    pool.state.pacing = { gapMs: adaptiveGapMs, lastLimitAt: nowSec() };
    pool.save();
  }
  function speedupOnSuccess() {
    if (adaptiveGapMs > MIN_GAP_MS) {
      adaptiveGapMs = Math.max(MIN_GAP_MS, Math.round(adaptiveGapMs * 0.8));
      pool.state.pacing = { gapMs: adaptiveGapMs, lastLimitAt: pool.state.pacing?.lastLimitAt || 0 };
      pool.save();
    }
  }

  async function honorGlobalGap() {
    const wait = lastGlobalHit + adaptiveGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastGlobalHit = Date.now();
  }

  /** 保证同一账号两次请求至少隔 minGapMs */
  async function honorGap(name) {
    const prev = lastHit.get(name) || 0;
    const wait = prev + minGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastHit.set(name, Date.now());
  }

  function record(rec) {
    const ts = nowSec();
    const count = (value) => Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0;
    const entry = {
      ...rec,
      ts,
      tsIso: new Date(ts * 1000).toISOString(),
      account: rec.account || null,
      path: rec.path || '/v1/messages',
      status: ['success', 'error', 'rate_limited'].includes(rec.status) ? rec.status : 'error',
      durationMs: Math.max(0, rec.durationMs || 0),
      usage: { input_tokens: count(rec.usage?.input_tokens), output_tokens: count(rec.usage?.output_tokens) },
      usageEstimated: rec.usageEstimated !== false,
      model: rec.model || null,
      error: rec.error ? String(rec.error).slice(0, 1000) : null,
      errorText: rec.error ? friendlyError(rec.error) : null,
    };
    recent.push(entry);
    if (recent.length > 300) recent.splice(0, recent.length - 300);
    if (entry.account) pool.noteUsage(entry.account, entry);
    pool.save();
    return entry;
  }

  function getRecent(limit = 300) {
    const count = Math.max(0, Math.min(300, Math.floor(Number(limit) || 0)));
    return count ? recent.slice(-count).reverse() : [];
  }

  function clearLogs() {
    recent.splice(0, recent.length);
    pool.state.events.splice(0, pool.state.events.length);
    pool.saveNow();
  }

  function requestLog(req, res, path) {
    const startedAt = Date.now();
    let current = null;
    let done = false;
    let recorded = false;
    let model = null;
    let meta = null;
    const finishAttempt = (status, error, extra = {}) => {
      if (!current) return;
      const { startedAt: attemptStartedAt, ...attempt } = current;
      current = null;
      recorded = true;
      record({
        ...attempt,
        ...extra,
        meta,
        path,
        status,
        error,
        durationMs: Date.now() - attemptStartedAt,
      });
    };
    const finish = (status, error, extra = {}) => {
      if (done) return;
      done = true;
      if (current) finishAttempt(status, error, extra);
      else if (!recorded) record({ path, model, meta, status, error, ...extra, durationMs: Date.now() - startedAt });
    };
    const close = () => {
      if (!done && !res.writableFinished) finish('error', 'client_closed');
    };
    req.once('aborted', close);
    res.once('close', close);
    return {
      get done() { return done; },
      setModel(value) { model = value || null; },
      setMeta(value) { meta = value || null; },
      begin(account) {
        if (done) return false;
        current = { account, model, startedAt: Date.now(), usage: { input_tokens: 0, output_tokens: 0 } };
        return true;
      },
      setUsage(usage, estimated = true) {
        if (current) { current.usage = usage; current.usageEstimated = estimated; }
      },
      failAttempt(error, extra = {}) { finishAttempt('error', error, extra); },
      finishAttempt,
      finish,
    };
  }

  /**
   * 核心：一次 /v1/messages 请求，跨账号重试直到成功。
   */
  async function handleMessages(req, res, bodyBuf, format = 'anthropic', request) {
    await acquireSlot();
    try {
      if (request.done) return;
      return await handleMessagesInner(req, res, bodyBuf, format, request);
    } catch (error) {
      request.finish('error', error.message);
      throw error;
    } finally {
      releaseSlot();
    }
  }

  async function handleMessagesInner(req, res, bodyBuf, format = 'anthropic', request) {
    let body;
    try {
      body = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      request.finish('error', 'invalid_json', { httpStatus: 400 });
      return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: '请求体不是合法 JSON' } });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      request.finish('error', 'invalid_request_body', { httpStatus: 400 });
      return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: '请求体必须是 JSON 对象' } });
    }

    // ---- 上下文压缩：避免完整历史反复投喂、切号时重复消耗 ----
    let effectiveBody = body;
    let compressionInfo = null;
    if (Array.isArray(body.messages)) {
      try {
        const result = await compressor.compress(body);
        if (result.compressed) {
          effectiveBody = result.body;
          compressionInfo = {
            compressed: true,
            droppedMessages: result.dropped,
            summarized: result.summarized,
          };
        }
      } catch (e) {
        log('warn', `上下文压缩失败，改用原始请求：${e.message}`);
        effectiveBody = body;
      }
    }

    const { payload, model } = toWebPayload(effectiveBody, { timezone: cfg.timezone, defaultModel: cfg.defaultModel });
    request.setModel(model || payload.model);
    if (compressionInfo) request.setMeta(compressionInfo);
    const wantStream = effectiveBody.stream === true;
    const msgId = 'msg_' + require('node:crypto').randomBytes(12).toString('hex');
    const tried = new Set();

    // 会话亲和键：system + 前 3 条消息前缀的哈希，把同一会话钉在同一账号，保住 prompt cache
    const stickyKey = require('node:crypto')
      .createHash('sha1')
      .update(`${systemToText(body.system)}\n${(body.messages || []).slice(0, 3).map((m) => `${m.role}:${flattenContent(m.content).slice(0, 80)}`).join('\n')}`)
      .digest('hex')
      .slice(0, 16);

    // 出口守卫（fail closed）：出口不可信时绝不发上游请求，宁可不可用也不泄漏真实 IP
    if (egress.dueForCheck()) {
      try { await egress.check(); } catch { /* 探测失败由 failStreak 处理 */ }
      pool.save();
    }
    const egressState = egress.allowsRequest();
    if (!egressState.allowed) {
      pool.state.stats.rejects++;
      request.finish('error', 'egress_blocked', { httpStatus: 503 });
      return sendJson(res, 503, {
        type: 'error',
        error: {
          type: 'egress_blocked',
          message: `claude-pool: 出口不可信，已停止上游请求以防真实 IP 泄漏（${egressState.reason || egressState.status}）`,
        },
      }, { 'retry-after': '30' });
    }

    // 熔断检查：疑似封禁异常触发的熔断打开时，暂停所有调度，防止连坐
    const circuit = pool.circuitAllows();
    if (!circuit.allowed) {
      pool.state.stats.rejects++;
      request.finish('error', 'circuit_open', { httpStatus: 503 });
      return sendJson(res, 503, {
        type: 'error',
        error: {
          type: 'circuit_open',
          message: `claude-pool: 检测到账号疑似封禁，已熔断暂停调度 ${humanDuration(circuit.retryIn || 60)}，保护其余账号`,
        },
      }, { 'retry-after': String(circuit.retryIn || 60) });
    }

    let account = pool.pick({ sticky: stickyKey });
    if (!account) {
      pool.state.stats.rejects++;
      request.finish('rate_limited', 'no_available_accounts', { httpStatus: 429 });
      const relief = pool.reliefIn();
      return sendJson(
        res,
        429,
        {
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: `claude-pool: 没有可用账号${relief ? `，最近一个约 ${humanDuration(relief)} 后解冻` : '，请检查账号状态'}`,
          },
        },
        { 'retry-after': String(relief || 60) }
      );
    }

    let heldMs = 0;
    let burstRetries = 0;

    for (let attempt = 0; attempt <= cfg.maxRetries + 2; attempt++) {
      tried.add(account);
      const acc = pool.account(account);
      if (!acc) break;

      // 会话亲和：把 stickyKey 绑定到当前尝试的账号，成功则保持，撞线则解除
      pool.bindSticky(stickyKey, account);

      await honorGlobalGap();
      await honorGap(account);
      if (request.done || !request.begin(account)) return;
      pool.state.stats.requests++;
      pool.info(account).lastUsed = nowSec();

      // ---- 建临时会话 ----
      let conv;
      try {
        conv = await cw.createConversation(acc.sessionKey, acc.orgUuid, cookieOpts(acc));
      } catch (e) {
        log('error', `${account} 建会话失败: ${e.message}`);
        conv = { ok: false, kind: 'unknown', status: 0, error: e.message };
      }

      if (request.done) {
        if (conv.ok) cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        return;
      }
      if (!conv.ok) {
        updateQuota(account, conv.error);
        request.finishAttempt(conv.kind === 'rate_limited' ? 'rate_limited' : 'error', conv.error || conv.kind || 'create_failed', { httpStatus: conv.status || 0 });
        if (conv.kind === 'rate_limited') {
          const limitKind = cw.rateLimitKind(conv.error);
          const waitSec = cooldownFor(account, {}, conv.error);
          if (limitKind === 'burst') {
            slowdownOnRateLimit();
            if (burstRetries < 1) {
              burstRetries++;
              log('warn', `${account} 建会话突发限流，按全局间隔退避后重试一次`);
              tried.delete(account);
              continue;
            }
            pool.state.stats.rejects++;
            request.finish('rate_limited', 'burst_rate_limited', { httpStatus: 429 });
            return sendJson(res, 429, {
              type: 'error',
              error: { type: 'rate_limit_error', message: 'claude-pool: 上游短时限流（同一出口 IP 共享），已自动退避仍受限，请稍后重试' },
            }, { 'retry-after': '30' });
          }
          pool.unbindSticky(stickyKey, account);
          pool.noteRateLimited(account, waitSec, 'rate_limited');
        } else if (conv.kind === 'invalid_cookie' || conv.kind === 'banned') {
          // 疑似封禁/凭据失效：标记 dead + 触发熔断观察，防连坐
          pool.unbindSticky(stickyKey, account);
          pool.noteDead(account, conv.kind);
          pool.noteAnomaly(account, conv.kind);
        } else if (conv.kind === 'overloaded') {
          pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
        } else if (conv.kind === 'bad_request') {
          // 400：请求级拒绝，纳入熔断观察（可能是账号被限制）
          pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
          pool.noteAnomaly(account, conv.kind);
        } else {
          // unknown（DNS/连接/超时等环境类错误）：不扣账号健康分、不计账号熔断，
          // 交给出口守卫判定（连续异常则 fail closed，防真实 IP 泄漏）。
          noteEgressFailure(conv.error || conv.kind || 'unknown');
        }

        const next = pool.pick({ exclude: tried });
        if (next && attempt < cfg.maxRetries) {
          pool.noteSwitch(account, next, conv.kind || 'create_failed');
          account = next;
          continue;
        }
        // 没有别的号了
        const relief = pool.reliefIn();
        if (cfg.allSpentPolicy === 'hold' && relief && heldMs + relief * 1000 <= (cfg.holdMaxMs || 0)) {
          log('warn', `全部账号不可用，挂起 ${humanDuration(relief)} 等解冻`);
          await sleep(relief * 1000);
          heldMs += relief * 1000;
          tried.clear();
          const again = pool.pick();
          if (again) {
            account = again;
            continue;
          }
        }
        pool.state.stats.rejects++;
        request.finish(conv.kind === 'rate_limited' ? 'rate_limited' : 'error', conv.error || conv.kind || 'create_failed');
        return sendJson(res, 429, {
          type: 'error',
          error: { type: 'rate_limit_error', message: `claude-pool: 所有账号当前都不可用（${conv.kind || 'error'}），请稍后重试` },
        }, { 'retry-after': String(relief || 60) });
      }

      // ---- 发 completion ----
      let upstream;
      try {
        upstream = await cw.startCompletion(acc.sessionKey, acc.orgUuid, conv.uuid, payload, cookieOpts(acc));
      } catch (e) {
        log('error', `${account} completion 失败: ${e.message}`);
        request.finishAttempt('error', e.message, { httpStatus: 502 });
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        const next = pool.pick({ exclude: tried });
        if (next && attempt < cfg.maxRetries) {
          account = next;
          continue;
        }
        request.finish('error', e.message);
        return sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: `上游连接失败: ${e.message}` } });
      }

      if (request.done) {
        upstream.destroy();
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        return;
      }
      const status = upstream.statusCode;

      if (status === 429 || status === 401 || status === 403 || status === 503 || status === 529) {
        const errText = await readRawStream(upstream).catch((error) => error.message);
        updateQuota(account, errText);
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        const kind = cw.classifyError(status, errText);
        request.finishAttempt(kind === 'rate_limited' ? 'rate_limited' : 'error', errText || kind, { httpStatus: status });
        if (request.done) return;

        if (kind === 'rate_limited') {
          const limitKind = cw.rateLimitKind(errText);
          const waitSec = cooldownFor(account, upstream.headers, errText);
          if (limitKind === 'burst') {
            // 突发限流（IP 级）：指数退避重试同一账号，不标冷却、不换号。
            // 换号只会把限流扩散到所有账号，造成"全部额度用完"的假象。
            slowdownOnRateLimit();
            if (burstRetries < 1) {
              burstRetries++;
              log('warn', `${account} 突发限流，按全局间隔退避后重试一次`);
              tried.delete(account);
              continue;
            }
            pool.state.stats.rejects++;
            request.finish('rate_limited', 'burst_rate_limited', { httpStatus: 429 });
            return sendJson(res, 429, {
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: 'claude-pool: 上游短时限流（同一出口 IP 共享），已自动退避 8 秒仍受限，请稍后重试',
              },
            }, { 'retry-after': '30' });
          }
          // 真正的额度耗尽：长冷却 + 换号
          pool.unbindSticky(stickyKey, account);
          pool.noteRateLimited(account, waitSec, 'rate_limited');
        } else if (kind === 'invalid_cookie' || kind === 'banned') {
          // 疑似封禁/凭据失效：标记 dead + 触发熔断观察，防连坐
          pool.unbindSticky(stickyKey, account);
          pool.noteDead(account, kind);
          pool.noteAnomaly(account, kind);
        } else if (kind === 'overloaded') {
          pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
        } else if (kind === 'bad_request') {
          // 400：请求级拒绝，纳入账号熔断观察（可能是账号被限制）
          pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
          pool.noteAnomaly(account, kind);
        } else {
          // unknown：网络/环境类错误，不扣账号健康分、不计账号熔断，
          // 由出口守卫单独判定是否 fail closed（防真实 IP 泄漏）。
          noteEgressFailure(kind);
        }

        const next = pool.pick({ exclude: tried });
        if (next && attempt < cfg.maxRetries) {
          pool.noteSwitch(account, next, kind);
          account = next;
          continue;
        }

        const relief = pool.reliefIn();
        if (cfg.allSpentPolicy === 'hold' && relief && heldMs + relief * 1000 <= (cfg.holdMaxMs || 0)) {
          log('warn', `全部账号限流，挂起 ${humanDuration(relief)} 等解冻`);
          await sleep(relief * 1000);
          heldMs += relief * 1000;
          tried.clear();
          const again = pool.pick();
          if (again) {
            account = again;
            continue;
          }
        }

        pool.state.stats.rejects++;
        request.finish(kind === 'rate_limited' ? 'rate_limited' : 'error', errText || kind);
        return sendJson(res, 429, {
          type: 'error',
          error: { type: 'rate_limit_error', message: `claude-pool: 所有账号当前都被限流（${kind}），请稍后重试` },
        }, { 'retry-after': String(relief || 60) });
      }

      if (status !== 200) {
        const errText = await readRawStream(upstream).catch((error) => error.message);
        updateQuota(account, errText);
        request.finishAttempt('error', errText || `upstream_http_${status}`, { httpStatus: status });
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        if (request.done) return;
        pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
        const next = pool.pick({ exclude: tried });
        if (next && attempt < cfg.maxRetries) {
          account = next;
          continue;
        }
        request.finish('error', errText || `upstream_http_${status}`);
        return sendJson(res, 502, {
          type: 'error',
          error: { type: 'api_error', message: `上游 ${status}: ${errText.slice(0, 300)}` },
        });
      }

      // HTTP 200 只表示流已建立；正常完成并写完响应后才记成功。
      request.setUsage({ input_tokens: estimateTokens(payload.prompt), output_tokens: 0 });
      return await relayStream(res, upstream, { account, acc, conv, body, msgId, wantStream, payload, format, request, stickyKey });
    }

    request.finish('error', 'retries_exhausted', { httpStatus: 503 });
    return sendJson(res, 503, { type: 'error', error: { type: 'api_error', message: 'claude-pool: 重试次数用尽' } });
  }

  /** 把 claude.ai 的文本流翻译成 Anthropic SSE */
  function relayStream(res, upstream, ctx) {
    const { account, acc, conv, body, msgId, wantStream, payload, request, stickyKey } = ctx;
    const format = ctx.format || 'anthropic';
    const oaiId = format === 'openai' ? oai.newId('chatcmpl-') : null;
    return new Promise((resolve) => {
      const parser = new WebStreamParser();
      let inputTokens = estimateTokens(payload.prompt);
      let outTokens = 0;
      let rawOutput = '';
      let actualInput = false;
      let actualOutput = false;
      let outText = '';
      let stopReason = 'end_turn';
      let sawTerminal = false;
      let upstreamFinished = false;
      let settled = false;
      const updateUsage = () => request.setUsage({ input_tokens: inputTokens, output_tokens: outTokens }, !(actualInput && actualOutput));

      const finish = (status, error = null) => {
        if (settled) return;
        settled = true;
        updateUsage();
        if (status === 'success') {
          pool.noteOk(account);
          // 半开试探成功 → 熔断恢复
          pool.noteCircuitSuccess();
          speedupOnSuccess();
        }
        request.finish(status, error, { httpStatus: status === 'rate_limited' ? 429 : status === 'success' ? 200 : 502 });
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        resolve();
      };
      const emit = (event, data) => {
        if (settled || res.writableEnded || res.destroyed) return;
        if (format === 'openai') {
          if (event === 'text') res.write(oai.openaiChunk({ id: oaiId, model: body.model, delta: { content: data } }));
          else if (event === 'error') res.write(`data: ${JSON.stringify(data)}\n\n`);
          return;
        }
        res.write(sse(event, data));
      };
      const writeText = (text) => {
        if (!text) return;
        if (format === 'openai') emit('text', text);
        else emit('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
      };
      const fail = (error, status = 'error') => {
        if (settled) return;
        const message = String(error || 'upstream_error');
        log('error', `流中断 (${account}): ${message}`);
        if (status === 'rate_limited') { pool.unbindSticky(stickyKey, account); pool.noteRateLimited(account, cooldownFor(account, upstream.headers, message), message); }
        if (wantStream) {
          emit('error', { type: 'error', error: { type: status === 'rate_limited' ? 'rate_limit_error' : 'api_error', message } });
          finish(status, message);
          if (!res.writableEnded && !res.destroyed) res.end();
        } else {
          finish(status, message);
          sendJson(res, status === 'rate_limited' ? 429 : 502, { type: 'error', error: { type: status === 'rate_limited' ? 'rate_limit_error' : 'api_error', message } });
        }
        upstream.destroy();
      };

      res.once('finish', () => {
        if (upstreamFinished) finish('success');
      });
      res.once('error', (error) => fail(error.message));
      res.once('close', () => {
        if (!settled && !res.writableFinished) {
          finish('error', 'client_closed');
          upstream.destroy();
        }
      });

      if (wantStream) {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-pool-account': account,
        });
        if (format === 'openai') res.write(oai.openaiRoleChunk(oaiId, body.model));
        else {
          emit('message_start', messageStart(msgId, body.model || 'claude', inputTokens));
          emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        }
      }

      const reader = cw.createSseReader((ev) => {
        if (settled) return;
        if (ev.type === 'message_limit') updateQuota(account, ev, 'response');
        const usage = ev.message?.usage || ev.usage;
        if (usage && Number.isFinite(usage.input_tokens) && ev.type !== 'message_start') { inputTokens = Math.max(0, usage.input_tokens); actualInput = true; }
        if (usage && Number.isFinite(usage.output_tokens) && ev.type !== 'message_start') { outTokens = Math.max(0, usage.output_tokens); actualOutput = true; }
        updateUsage();
        if (ev.type === 'error' || ev.error || ev.type === 'rate_limited') {
          updateQuota(account, ev, 'response');
          const message = typeof ev.error === 'string' ? ev.error : ev.error?.message || ev.message || ev.type;
          const kind = cw.classifyError(ev.type === 'rate_limited' || /rate_limit|usage_limit/.test(ev.error?.type || '') ? 429 : 200, JSON.stringify(ev));
          fail(message, kind === 'rate_limited' ? 'rate_limited' : 'error');
          return;
        }
        const sr = ev.stop_reason || ev.delta?.stop_reason || ev.message_delta?.delta?.stop_reason;
        if (sr) { stopReason = mapStopReason(sr); sawTerminal = true; }
        if (ev.type === 'message_stop' || ev.type === 'message_stop_event') sawTerminal = true;
        let delta = '';
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') delta = ev.delta.text || '';
        else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') delta = ev.content_block.text || '';
        else if (typeof ev.completion === 'string') delta = ev.completion;
        if (!delta) return;
        rawOutput += delta;
        if (!actualOutput) outTokens = estimateTokens(rawOutput);
        updateUsage();
        const text = parser.push(delta);
        if (text) { outText += text; if (wantStream) writeText(text); }
      });
      upstream.setEncoding('utf8');
      upstream.on('data', (chunk) => {
        if (settled) return;
        try { reader.feed(chunk); } catch (error) { fail(error.message); }
      });
      upstream.once('error', (error) => fail(error.message));
      upstream.once('aborted', () => fail('upstream_aborted'));
      upstream.once('close', () => {
        if (!settled && !upstreamFinished) fail('upstream_closed');
      });
      upstream.once('end', () => {
        if (settled) return;
        try {
          reader.feed('\n');
          reader.flush();
          if (settled) return;
          if (!sawTerminal) return fail('upstream_incomplete');
          const { text, toolCalls } = parser.finish();
          if (text) { outText += text; if (wantStream) writeText(text); }
          const extraBlocks = toolCalls.map((call) => ({
            type: 'tool_use',
            id: 'toolu_' + require('node:crypto').randomBytes(10).toString('hex'),
            name: call.name,
            input: call.input,
          }));
          if (extraBlocks.length) stopReason = 'tool_use';
          upstreamFinished = true;
          if (wantStream) {
            if (format === 'openai') {
              extraBlocks.forEach((block, index) => res.write(oai.openaiToolChunk({ id: oaiId, model: body.model, index, toolId: block.id, name: block.name, argsJson: JSON.stringify(block.input || {}) })));
              res.write(oai.openaiChunk({ id: oaiId, model: body.model, delta: {}, finishReason: oai.mapFinish(stopReason, extraBlocks.length > 0) }));
              res.write(oai.openaiDone());
            } else {
              emit('content_block_stop', { type: 'content_block_stop', index: 0 });
              extraBlocks.forEach((block, index) => {
                const i = index + 1;
                emit('content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
                emit('content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
                emit('content_block_stop', { type: 'content_block_stop', index: i });
              });
              emit('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outTokens } });
              emit('message_stop', { type: 'message_stop' });
            }
            res.end();
          } else {
            const content = [];
            if (outText.trim() || !extraBlocks.length) content.push({ type: 'text', text: outText });
            content.push(...extraBlocks);
            const message = { id: msgId, type: 'message', role: 'assistant', model: body.model || 'claude', content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: outTokens } };
            sendJson(res, 200, format === 'openai' ? oai.anthropicToOpenAI(message, body.model, oaiId) : message, { 'x-pool-account': account });
          }
        } catch (error) {
          fail(error.message);
        }
      });
    });
  }

  function mapStopReason(r) {
    switch (r) {
      case 'stop_sequence':
      case 'stop':
        return 'end_turn';
      case 'max_tokens':
        return 'max_tokens';
      case 'tool_use':
        return 'tool_use';
      default:
        return 'end_turn';
    }
  }

  /* ------------------------------------------------------------------------ */

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const path = url.pathname;
    const request = req.method === 'POST' && (path === '/v1/messages' || path === '/v1/chat/completions')
      ? requestLog(req, res, path) : null;

    try {
      if (path === '/pool/status') {
        return sendJson(res, 200, { ...pool.snapshot(), version: cfg.version || null, pacing: { gapMs: adaptiveGapMs, minMs: MIN_GAP_MS, maxMs: MAX_GAP_MS }, egress: egress.snapshot(), recent: getRecent() });
      }
      if (path === '/pool/health') {
        return sendJson(res, 200, { ok: true, accounts: accounts.length });
      }
      if (path === '/pool/revive' && req.method === 'POST') {
        const b = await readBody(req);
        const { name } = JSON.parse(b.toString('utf8') || '{}');
        if (name) pool.revive(name);
        return sendJson(res, 200, { ok: true });
      }
      if (path === '/pool/egress' && req.method === 'GET') {
        return sendJson(res, 200, egress.snapshot());
      }
      if (path === '/pool/egress/check' && req.method === 'POST') {
        const r = await egress.check().catch((error) => ({ ok: false, error: error.message }));
        pool.save();
        return sendJson(res, 200, { ok: Boolean(r.ok), result: r, egress: egress.snapshot() });
      }
      if (path === '/pool/egress/trust' && req.method === 'POST') {
        const snap = egress.trustCurrentEgress();
        pool.save();
        return sendJson(res, 200, { ok: true, egress: snap });
      }
      if (path === '/pool/probe' && req.method === 'POST') {
        const results = [];
        for (const a of accounts) {
          const r = await cw.bootstrap(a.sessionKey, cookieOpts(a)).catch((e) => ({ ok: false, error: e.message }));
          if (r.ok) {
            pool.revive(a.name);
            if (r.orgUuid) a.orgUuid = r.orgUuid;
            if (r.email) a.email = r.email;
            if (r.orgName) a.orgName = r.orgName;
            if (r.plan) a.plan = r.plan;
            results.push({ name: a.name, ok: true, plan: r.plan, org: r.orgName, email: r.email });
          } else {
            if (r.kind === 'invalid_cookie' || r.kind === 'banned') pool.noteDead(a.name, r.kind);
            results.push({ name: a.name, ok: false, error: r.error || r.kind });
          }
        }
        if (accountsFile) {
          try { writeJsonAtomic(accountsFile, { accounts }); } catch { /* 保存失败不影响返回 */ }
        }
        // 全部通过 → 自动复位账号熔断（消除误触发）
        if (results.length && results.every((r) => r.ok)) pool.resetCircuit('账号检查全部通过，自动复位');
        return sendJson(res, 200, { ok: true, results, circuit: pool.circuitSnapshot() });
      }
      if (path === '/favicon.ico' || path === '/robots.txt') {
        res.writeHead(204).end();
        return;
      }

      // ---- 可选鉴权：配了 apiKey 就校验 ----
      if (cfg.apiKey) {
        const given =
          String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
          String(req.headers['x-api-key'] || '');
        const isAdmin = path.startsWith('/pool/status') || path === '/pool/panel';
        if (!isAdmin && given !== cfg.apiKey) {
          request?.finish('error', 'authentication_error', { httpStatus: 401 });
          return sendJson(res, 401, {
            error: { type: 'authentication_error', message: 'claude-pool: API key 不对（配置里的 apiKey）' },
          });
        }
      }

      // ---- OpenAI 兼容端点：给任意 agent 框架用 ----
      if (path === '/v1/chat/completions' && req.method === 'POST') {
        const raw = await readBody(req);
        let oaiBody;
        try {
          oaiBody = JSON.parse(raw.toString('utf8'));
        } catch {
          request.finish('error', 'invalid_json', { httpStatus: 400 });
          return sendJson(res, 400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } });
        }
        const { body: anthropicBody } = oai.toAnthropicRequest(oaiBody);
        return await handleMessages(req, res, Buffer.from(JSON.stringify(anthropicBody)), 'openai', request);
      }

      // Anthropic 兼容端点
      if (path === '/v1/messages' && req.method === 'POST') {
        const body = await readBody(req);
        return await handleMessages(req, res, body, 'anthropic', request);
      }
      if (path === '/v1/messages/count_tokens' && req.method === 'POST') {
        const body = await readBody(req);
        let j = {};
        try {
          j = JSON.parse(body.toString('utf8'));
        } catch {
          /* ignore */
        }
        const txt = JSON.stringify(j.messages || '') + JSON.stringify(j.system || '');
        return sendJson(res, 200, { input_tokens: estimateTokens(txt) });
      }
      if (path === '/v1/models') {
        const id = cfg.defaultModel || 'claude-sonnet-4-5';
        return sendJson(res, 200, {
          object: 'list',
          data: [
            { id, object: 'model', type: 'model', owned_by: 'claude-pool' },
            { id: 'claude-3-5-sonnet', object: 'model', type: 'model', owned_by: 'claude-pool' },
          ],
        });
      }

      return sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: `未知路径 ${path}` } });
    } catch (e) {
      request?.finish('error', e.message, { httpStatus: 500 });
      log('error', `${req.method} ${path} 异常`, e.message);
      if (!res.headersSent) {
        sendJson(res, 500, { type: 'error', error: { type: 'api_error', message: e.message } });
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    }
  });

  server.keepAliveTimeout = 120000;
  return { server, pool, recent, getRecent, clearLogs, egress };
}

module.exports = { createServer };
