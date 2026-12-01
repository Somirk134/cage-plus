'use strict';

const http = require('node:http');
const { URL } = require('node:url');

const { log, sleep, nowSec, humanDuration } = require('./util');
const cw = require('./claude-web');
const { toWebPayload, WebStreamParser, sse, messageStart, estimateTokens } = require('./transform');
const { Pool } = require('./pool');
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
  });
}

function sendJson(res, status, obj, extraHeaders) {
  if (res.writableEnded) return;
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
  });
}

/* -------------------------------------------------------------------------- */

function createServer(cfg, accounts, stateFile) {
  // 让上游看到的 UA / 语言和账号登录环境一致
  cw.setHeaderProfile({ userAgent: cfg.userAgent, acceptLanguage: cfg.acceptLanguage });

  const pool = new Pool(cfg, accounts, stateFile);
  const recent = [];

  // 完整 cookie（含 Cloudflare cf_clearance）—— 只带 sessionKey 会被 Cloudflare 拦
  const cookieOpts = (acc) => (acc && acc.cookieHeader ? { cookieHeader: acc.cookieHeader } : {});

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

  /** 保证同一账号两次请求至少隔 minGapMs */
  async function honorGap(name) {
    const prev = lastHit.get(name) || 0;
    const wait = prev + minGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastHit.set(name, Date.now());
  }

  function record(rec) {
    recent.push(rec);
    if (recent.length > 300) recent.shift();
  }

  /**
   * 核心：一次 /v1/messages 请求，跨账号重试直到成功。
   */
  async function handleMessages(req, res, bodyBuf, format = 'anthropic') {
    await acquireSlot();
    try {
      return await handleMessagesInner(req, res, bodyBuf, format);
    } finally {
      releaseSlot();
    }
  }

  async function handleMessagesInner(req, res, bodyBuf, format = 'anthropic') {
    let body;
    try {
      body = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: '请求体不是合法 JSON' } });
    }

    const wantStream = body.stream === true;
    const msgId = 'msg_' + require('node:crypto').randomBytes(12).toString('hex');
    const startedAt = Date.now();
    const tried = new Set();

    let account = pool.pick();
    if (!account) {
      pool.state.stats.rejects++;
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

    for (let attempt = 0; attempt <= cfg.maxRetries + 2; attempt++) {
      tried.add(account);
      const acc = pool.account(account);
      if (!acc) break;

      await honorGap(account);
      pool.state.stats.requests++;
      const { payload } = toWebPayload(body, {
        timezone: cfg.timezone,
        defaultModel: cfg.defaultModel,
      });

      // ---- 建临时会话 ----
      let conv;
      try {
        conv = await cw.createConversation(acc.sessionKey, acc.orgUuid, cookieOpts(acc));
      } catch (e) {
        log('error', `${account} 建会话失败: ${e.message}`);
        conv = { ok: false, kind: 'unknown', status: 0, error: e.message };
      }

      if (!conv.ok) {
        if (conv.kind === 'rate_limited') {
          pool.noteRateLimited(account, cw.cooldownFromResponse({}, conv.error, cfg.defaultCooldownSec), 'rate_limited');
        } else if (conv.kind === 'invalid_cookie' || conv.kind === 'banned') {
          pool.noteDead(account, conv.kind);
        } else {
          pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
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
        return sendJson(res, 429, {
          type: 'error',
          error: { type: 'rate_limit_error', message: `claude-pool: 所有账号都不可用 (${conv.kind || 'error'})` },
        }, { 'retry-after': String(relief || 60) });
      }

      // ---- 发 completion ----
      let upstream;
      try {
        upstream = await cw.startCompletion(acc.sessionKey, acc.orgUuid, conv.uuid, payload, cookieOpts(acc));
      } catch (e) {
        log('error', `${account} completion 失败: ${e.message}`);
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        const next = pool.pick({ exclude: tried });
        if (next && attempt < cfg.maxRetries) {
          account = next;
          continue;
        }
        return sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: `上游连接失败: ${e.message}` } });
      }

      const status = upstream.statusCode;

      if (status === 429 || status === 401 || status === 403 || status === 503 || status === 529) {
        const errText = await readRawStream(upstream).catch(() => '');
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        const kind = cw.classifyError(status, errText);

        if (kind === 'rate_limited') {
          pool.noteRateLimited(account, cw.cooldownFromResponse(upstream.headers, errText, cfg.defaultCooldownSec), 'rate_limited');
        } else if (kind === 'invalid_cookie' || kind === 'banned') {
          pool.noteDead(account, kind);
        } else {
          pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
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
        record({ ts: new Date().toISOString(), account, path: '/v1/messages', status, ms: Date.now() - startedAt, error: kind });
        return sendJson(res, 429, {
          type: 'error',
          error: { type: 'rate_limit_error', message: `claude-pool: 所有账号额度都用完了（${kind}）` },
        }, { 'retry-after': String(relief || 60) });
      }

      if (status !== 200) {
        const errText = await readRawStream(upstream).catch(() => '');
        cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
        pool.info(account).failStreak = (pool.info(account).failStreak || 0) + 1;
        const next = pool.pick({ exclude: tried });
        if (next && attempt < cfg.maxRetries) {
          account = next;
          continue;
        }
        return sendJson(res, 502, {
          type: 'error',
          error: { type: 'api_error', message: `上游 ${status}: ${errText.slice(0, 300)}` },
        });
      }

      // ---- 成功：开始转换 SSE ----
      pool.noteOk(account);
      return relayStream(res, upstream, { account, acc, conv, body, msgId, wantStream, startedAt, payload, format });
    }

    return sendJson(res, 503, { type: 'error', error: { type: 'api_error', message: 'claude-pool: 重试次数用尽' } });
  }

  /** 把 claude.ai 的文本流翻译成 Anthropic SSE */
  function relayStream(res, upstream, ctx) {
    const { account, acc, conv, body, msgId, wantStream, startedAt, payload } = ctx;
    const format = ctx.format || 'anthropic';
    const oaiId = ctx.oaiId || (format === 'openai' ? oai.newId('chatcmpl-') : null);
    const parser = new WebStreamParser();
    const inputTokens = estimateTokens(payload.prompt);
    let outText = '';
    let outTokens = 0;
    let stopReason = 'end_turn';
    let blockIndex = 0;
    let closed = false;

    const emit = (event, data) => {
      if (res.writableEnded) return;
      if (format === 'openai') {
        if (event === 'text') res.write(oai.openaiChunk({ id: oaiId, model: body.model, delta: { content: data } }));
        return;
      }
      res.write(sse(event, data));
    };

    /** 统一的正文出口：两种格式各写各的 */
    const writeText = (text) => {
      if (!text) return;
      if (format === 'openai') emit('text', text);
      else
        emit('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'text_delta', text },
        });
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      cw.deleteConversation(acc.sessionKey, acc.orgUuid, conv.uuid, cookieOpts(acc));
      record({
        ts: new Date().toISOString(),
        account,
        path: '/v1/messages',
        status: 200,
        ms: Date.now() - startedAt,
        usage: { input_tokens: inputTokens, output_tokens: outTokens },
        model: body.model,
      });
      pool.save();
    };

    if (wantStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-pool-account': account,
      });
      if (format === 'openai') {
        res.write(oai.openaiRoleChunk(oaiId, body.model));
      } else {
        emit('message_start', messageStart(msgId, body.model || 'claude', inputTokens));
        emit('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      }
    }

    const reader = cw.createSseReader((ev) => {
      // claude.ai 现在返回 Anthropic 原生 SSE（content_block_delta.delta.text），
      // 旧版本返回 {"completion":"text"}。两种都兼容。
      let delta = '';
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
        delta = ev.delta.text || '';
      } else if (ev.type === 'completion' && typeof ev.completion === 'string') {
        delta = ev.completion;
      } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') {
        delta = ev.content_block.text || '';
      } else if (typeof ev.completion === 'string') {
        delta = ev.completion;
      }

      // stop_reason 兼容两种格式
      const sr = ev.stop_reason || ev.delta?.stop_reason || (ev.message_delta?.delta?.stop_reason);
      if (sr) stopReason = mapStopReason(sr);

      if (!delta) return;
      outTokens += estimateTokens(delta);
      const emitText = parser.push(delta);
      if (emitText) {
        outText += emitText;
        if (wantStream) writeText(emitText);
      }
    });

    upstream.setEncoding('utf8');
    upstream.on('data', (chunk) => reader.feed(chunk));

    upstream.on('end', () => {
      reader.flush();
      const { text, toolCalls } = parser.finish();

      if (text) {
        outText += text;
        if (wantStream) writeText(text);
      }

      // 工具调用作为额外 content block 补发
      const extraBlocks = [];
      for (const call of toolCalls) {
        extraBlocks.push({
          type: 'tool_use',
          id: 'toolu_' + require('node:crypto').randomBytes(10).toString('hex'),
          name: call.name,
          input: call.input,
        });
      }

      if (toolCalls.length) stopReason = 'tool_use';

      if (wantStream) {
        if (format === 'openai') {
          extraBlocks.forEach((blk, i) => {
            res.write(
              oai.openaiToolChunk({
                id: oaiId,
                model: body.model,
                index: i,
                toolId: blk.id,
                name: blk.name,
                argsJson: JSON.stringify(blk.input || {}),
              })
            );
            outText += JSON.stringify(blk);
          });
          res.write(
            oai.openaiChunk({
              id: oaiId,
              model: body.model,
              delta: {},
              finishReason: oai.mapFinish(stopReason, extraBlocks.length > 0),
            })
          );
          res.write(oai.openaiDone());
        } else {
          emit('content_block_stop', { type: 'content_block_stop', index: blockIndex });
          let idx = blockIndex + 1;
          for (const blk of extraBlocks) {
            emit('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: blk.id, name: blk.name, input: {} } });
            emit('content_block_delta', {
              type: 'content_block_delta',
              index: idx,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify(blk.input) },
            });
            emit('content_block_stop', { type: 'content_block_stop', index: idx });
            outText += JSON.stringify(blk);
            idx++;
          }
          emit('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: stopReason, stop_sequence: null },
            usage: { output_tokens: outTokens },
          });
          emit('message_stop', { type: 'message_stop' });
        }
        res.end();
      } else {
        const content = [];
        if (outText.trim() || !extraBlocks.length) content.push({ type: 'text', text: outText });
        for (const blk of extraBlocks) content.push(blk);
        const anthropicMsg = {
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: body.model || 'claude',
          content,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: outTokens },
        };
        if (format === 'openai') {
          sendJson(res, 200, oai.anthropicToOpenAI(anthropicMsg, body.model, oaiId), {
            'x-pool-account': account,
          });
        } else {
          sendJson(res, 200, anthropicMsg, { 'x-pool-account': account });
        }
      }
      cleanup();
    });

    upstream.on('error', (e) => {
      log('error', `流中断 (${account}): ${e.message}`);
      if (wantStream) {
        emit('error', { type: 'error', error: { type: 'api_error', message: `上游流中断: ${e.message}` } });
        if (!res.writableEnded) res.end();
      } else {
        sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: `上游流中断: ${e.message}` } });
      }
      cleanup();
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        try {
          upstream.destroy();
        } catch {
          /* ignore */
        }
        cleanup();
      }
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

    try {
      if (path === '/pool/status') {
        return sendJson(res, 200, { ...pool.snapshot(), recent: recent.slice(-40).reverse() });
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
      if (path === '/pool/probe' && req.method === 'POST') {
        const results = [];
        for (const a of accounts) {
          const r = await cw.bootstrap(a.sessionKey, cookieOpts(a)).catch((e) => ({ ok: false, error: e.message }));
          if (r.ok) {
            pool.revive(a.name);
            results.push({ name: a.name, ok: true, plan: r.plan, org: r.orgName, email: r.email });
          } else {
            if (r.kind === 'invalid_cookie' || r.kind === 'banned') pool.noteDead(a.name, r.kind);
            results.push({ name: a.name, ok: false, error: r.error || r.kind });
          }
        }
        return sendJson(res, 200, { ok: true, results });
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
          return sendJson(res, 400, { error: { message: '请求体不是合法 JSON', type: 'invalid_request_error' } });
        }
        const { body: anthropicBody } = oai.toAnthropicRequest(oaiBody);
        return await handleMessages(req, res, Buffer.from(JSON.stringify(anthropicBody)), 'openai');
      }

      // Anthropic 兼容端点
      if (path === '/v1/messages' && req.method === 'POST') {
        const body = await readBody(req);
        return await handleMessages(req, res, body);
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
  return { server, pool, recent };
}

module.exports = { createServer };
