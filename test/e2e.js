'use strict';

/**
 * 端到端自测（免费账号 / claude.ai 网页接口版）。
 *
 * mock 一个 claude.ai，验证：
 *   1. 正常请求 → 走第一个账号 → Anthropic SSE 格式正确
 *   2. 账号 A 返回 429 → 透明切到 B，客户端仍拿到 200
 *   3. 账号 A 的 cookie 失效（403）→ 标记失效、切走
 *   4. 工具调用：claude.ai 吐 ```tool_call 文本 → 转成 tool_use content block
 *   5. 全部冷却 → 429 + Retry-After
 *   6. 非流式请求也能拿到正确 JSON
 *   7. 会话被清理（DELETE 被调用）
 *
 * 跑法: node test/e2e.js
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-pool-test-'));
process.env.CLAUDE_POOL_CONFIG = path.join(TMP, 'config.json');

const MOCK_PORT = 18998;
const POOL_PORT = 18788;

const SK_A = 'sk-ant-sid01-AAAAAFREEKEY-a';
const SK_B = 'sk-ant-sid01-BBBBBFREEKEY-b';
const SK_C = 'sk-ant-sid01-CCCCCFREEKEY-c';

/* ---------------------------- mock claude.ai ---------------------------- */

const mock = {
  // sessionKey -> 'ok' | 'ratelimit' | 'dead'
  behavior: {},
  // sessionKey -> 要吐的文本
  reply: {},
  // 主流程中途断开一次的标记（测「提交前切号」）
  hits: [],
  deletes: 0,
  lastPrompt: '',
};

function sessionFrom(req) {
  const cookie = String(req.headers.cookie || '');
  const m = /sessionKey=([^;]+)/.exec(cookie);
  return m ? m[1] : '';
}

const mockServer = http.createServer((req, res) => {
  const sk = sessionFrom(req);
  const url = req.url;

  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    // bootstrap
    if (url === '/api/bootstrap') {
      mock.hits.push({ path: 'bootstrap', sk });
      const b = mock.behavior[sk];
      if (b === 'dead') {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'invalid session' } }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          account: {
            email_address: sk.slice(-1) + '@example.com',
            memberships: [
              {
                organization: {
                  uuid: 'org-' + sk.slice(-1),
                  name: 'Org ' + sk.slice(-1),
                  capabilities: ['chat'],
                  billing_type: 'free',
                },
              },
            ],
          },
        })
      );
    }

    // 建会话
    if (/\/chat_conversations$/.test(url) && req.method === 'POST') {
      mock.hits.push({ path: 'create', sk });
      const b = mock.behavior[sk];
      if (b === 'ratelimit') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '600' });
        return res.end(JSON.stringify({ error: { message: 'Too many messages. Try again in 10 minutes.' } }));
      }
      if (b === 'dead') {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'account banned' } }));
      }
      let uuid = 'conv-x';
      try {
        uuid = JSON.parse(body).uuid || uuid;
      } catch {
        /* ignore */
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ uuid }));
    }

    // completion（SSE）
    if (/\/completion$/.test(url)) {
      mock.hits.push({ path: 'completion', sk });
      let prompt = '';
      try {
        prompt = JSON.parse(body).prompt || '';
      } catch {
        /* ignore */
      }
      mock.lastPrompt = prompt;

      const b = mock.behavior[sk];
      if (b === 'ratelimit') {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '900' });
        return res.end(JSON.stringify({ error: { message: 'You have reached your usage limit.' } }));
      }

      const text = mock.reply[sk] ?? '默认回复';
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });

      // 分块吐，模拟真实流
      const pieces = [];
      for (let i = 0; i < text.length; i += 7) pieces.push(text.slice(i, i + 7));
      let i = 0;
      const tick = () => {
        if (i >= pieces.length) {
          res.write(`data: ${JSON.stringify({ type: 'completion', completion: '', stop_reason: 'stop_sequence' })}\n\n`);
          return res.end();
        }
        res.write(`data: ${JSON.stringify({ type: 'completion', completion: pieces[i++] })}\n\n`);
        setTimeout(tick, 1);
      };
      return tick();
    }

    // 删除会话
    if (req.method === 'DELETE' && /chat_conversations\/.+/.test(url)) {
      mock.deletes++;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end('{}');
    }

    res.writeHead(404).end('{}');
  });
});

/* ---------------------------- 工具 ---------------------------- */

function post(port, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: p,
        headers: { 'content-type': 'application/json', ...(payload ? { 'content-length': payload.length } : {}), ...headers } },
      (res) => {
        let d = '';
        res.on('data', (x) => (d += x));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
      }
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let d = '';
      res.on('data', (x) => (d += x));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(d), raw: d }); }
        catch { resolve({ status: res.statusCode, raw: d }); }
      });
    }).on('error', reject);
  });
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗\x1b[0m ${name}  \x1b[2m${detail || ''}\x1b[0m`); }
}

/** 从 Anthropic SSE 里抠出纯文本 */
function sseText(body) {
  let out = '';
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const o = JSON.parse(line.slice(5).trim());
      if (o.type === 'content_block_delta' && o.delta?.type === 'text_delta') out += o.delta.text;
    } catch { /* ignore */ }
  }
  return out;
}
function sseToolUse(body) {
  const tools = [];
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const o = JSON.parse(line.slice(5).trim());
      if (o.type === 'content_block_start' && o.content_block?.type === 'tool_use') {
        tools.push({ name: o.content_block.name, id: o.content_block.id });
      }
    } catch { /* ignore */ }
  }
  return tools;
}

/* ---------------------------- 主流程 ---------------------------- */

(async () => {
  const cfg = {
    bind: '127.0.0.1',
    port: POOL_PORT,
    claudeBase: `http://127.0.0.1:${MOCK_PORT}`,
    defaultModel: null,
    timezone: 'Asia/Shanghai',
    defaultCooldownSec: 1800,
    maxRetries: 4,
    allSpentPolicy: 'reject',
    holdMaxMs: 0,
    minGapMs: 0,
    maxConcurrent: 8,
    accounts: [
      { name: 'free-a', sessionKey: SK_A, orgUuid: 'org-A', email: 'a@example.com', priority: 100 },
      { name: 'free-b', sessionKey: SK_B, orgUuid: 'org-B', email: 'b@example.com', priority: 100 },
      { name: 'free-c', sessionKey: SK_C, orgUuid: 'org-C', email: 'c@example.com', priority: 100 },
    ],
  };
  fs.writeFileSync(process.env.CLAUDE_POOL_CONFIG, JSON.stringify(cfg, null, 2));

  await new Promise((r) => mockServer.listen(MOCK_PORT, '127.0.0.1', r));

  const { loadConfig, loadAccounts } = require('../src/config');
  const cw = require('../src/claude-web');
  const loaded = loadConfig();
  cw.setBase(loaded.claudeBase);
  const accounts = loadAccounts(loaded);
  const { createServer } = require('../src/server');
  const { server, pool } = createServer(loaded, accounts, path.join(TMP, 'state.json'));
  await new Promise((r) => server.listen(POOL_PORT, '127.0.0.1', r));

  // 让指定账号排到轮询队首（pick 按 priority 分层、层内按 lastUsed 最久优先）
  function focus(name) {
    const now = Math.floor(Date.now() / 1000);
    for (const a of accounts) {
      const i = pool.info(a.name);
      i.lastUsed = a.name === name ? 0 : now;
    }
  }

  const msgBody = (extra = {}) => ({
    model: 'claude-sonnet-4-5',
    max_tokens: 1024,
    system: 'You are Claude Code.',
    messages: [{ role: 'user', content: '你好' }],
    stream: true,
    ...extra,
  });

  console.log('\n\x1b[1mClaude Pool · 免费账号池端到端自测\x1b[0m\n');

  /* --- 1. 正常流式 --- */
  console.log('\x1b[36m[1] 正常请求 → 流式返回\x1b[0m');
  {
    mock.reply[SK_A] = '你好，我是 Claude。';
    mock.behavior[SK_A] = 'ok';
    const r = await post(POOL_PORT, '/v1/messages', msgBody());
    check('HTTP 200', r.status === 200, `got ${r.status}`);
    check('SSE 内容类型', String(r.headers['content-type']).includes('text/event-stream'), r.headers['content-type']);
    check('标出承接账号', r.headers['x-pool-account'] === 'free-a', r.headers['x-pool-account']);
    check('有 message_start', r.body.includes('event: message_start'));
    check('有 message_stop', r.body.includes('event: message_stop'));
    check('正文还原正确', sseText(r.body) === '你好，我是 Claude。', JSON.stringify(sseText(r.body)));
    check('prompt 里带了 system', mock.lastPrompt.includes('You are Claude Code.'), mock.lastPrompt.slice(0, 80));
    check('prompt 用了 Human: 格式', mock.lastPrompt.includes('Human: 你好'), '');
  }

  /* --- 2. 429 透明切号 --- */
  console.log('\x1b[36m[2] 账号 A 撞限流 → 透明切到 B\x1b[0m');
  {
    focus('free-a');
    mock.behavior[SK_A] = 'ratelimit';
    mock.reply[SK_B] = '换号后的回复。';
    mock.behavior[SK_B] = 'ok';
    const beforeCreate = mock.hits.filter((h) => h.path === 'create').length;
    const r = await post(POOL_PORT, '/v1/messages', msgBody());
    check('客户端仍拿到 200（无感）', r.status === 200, `got ${r.status}`);
    check('由 free-b 承接', r.headers['x-pool-account'] === 'free-b', r.headers['x-pool-account']);
    check('正文来自 B', sseText(r.body) === '换号后的回复。', JSON.stringify(sseText(r.body)));
    const afterCreate = mock.hits.filter((h) => h.path === 'create').length;
    check('A 失败后确实向 B 重新发起', afterCreate - beforeCreate === 2, `create 次数 ${afterCreate - beforeCreate}`);
    check('A 的令牌没被复用到 B', mock.hits.filter((h) => h.path === 'create').at(-1).sk === SK_B, '');

    const st = (await get(POOL_PORT, '/pool/status')).json;
    const a = st.accounts.find((x) => x.name === 'free-a');
    check('A 被标记为 cooling', a.status === 'cooling', a.status);
    check('A 有解冻倒计时', a.cooldownIn > 0, String(a.cooldownIn));
  }

  /* --- 3. cookie 失效 --- */
  console.log('\x1b[36m[3] 账号 B cookie 失效 → 标记 dead 并切走\x1b[0m');
  {
    focus('free-b');
    mock.behavior[SK_B] = 'dead';
    mock.reply[SK_C] = 'C 号接手。';
    mock.behavior[SK_C] = 'ok';
    const r = await post(POOL_PORT, '/v1/messages', msgBody());
    check('客户端仍拿到 200', r.status === 200, `got ${r.status}`);
    check('由 free-c 承接', r.headers['x-pool-account'] === 'free-c', r.headers['x-pool-account']);
    const st = (await get(POOL_PORT, '/pool/status')).json;
    const b = st.accounts.find((x) => x.name === 'free-b');
    check('B 被标记为 dead', b.status === 'dead', b.status);
  }

  /* --- 4. 工具调用转换 --- */
  console.log('\x1b[36m[4] 工具调用：文本里的 tool_call → tool_use block\x1b[0m');
  {
    focus('free-c');
    mock.behavior[SK_C] = 'ok';
    mock.reply[SK_C] =
      '好的，我来看看目录。\n```tool_call\n{"name":"Bash","arguments":{"command":"ls -la"}}\n```';
    const r = await post(POOL_PORT, '/v1/messages', msgBody());
    const tools = sseToolUse(r.body);
    check('解析出 1 个 tool_use', tools.length === 1, JSON.stringify(tools));
    check('工具名是 Bash', tools[0] && tools[0].name === 'Bash', JSON.stringify(tools[0]));
    check('正文里不含 tool_call 原文', !sseText(r.body).includes('tool_call'), sseText(r.body));
    check('正文保留了解释性文字', sseText(r.body).includes('我来看看目录'), sseText(r.body));
    check('stop_reason 是 tool_use', r.body.includes('"stop_reason": "tool_use"') || r.body.includes('"stop_reason":"tool_use"'), '');
  }

  /* --- 5. 非流式 --- */
  console.log('\x1b[36m[5] 非流式请求\x1b[0m');
  {
    focus('free-c');
    mock.reply[SK_C] = '非流式回复';
    const r = await post(POOL_PORT, '/v1/messages', msgBody({ stream: false }));
    check('HTTP 200', r.status === 200, `got ${r.status}`);
    let j = null;
    try { j = JSON.parse(r.body); } catch { /* ignore */ }
    check('返回合法 JSON', !!j, r.body.slice(0, 100));
    check('content 是文本块', j && j.content?.[0]?.type === 'text', JSON.stringify(j?.content?.[0]));
    check('正文正确', j && j.content?.[0]?.text === '非流式回复', JSON.stringify(j?.content?.[0]?.text));
    check('有 usage', j && j.usage && j.usage.output_tokens > 0, JSON.stringify(j?.usage));
  }

  /* --- 6. 会话清理 --- */
  console.log('\x1b[36m[6] 用完删掉临时会话\x1b[0m');
  {
    check('DELETE 被调用过', mock.deletes > 0, String(mock.deletes));
  }

  /* --- 7. 全部耗尽 --- */
  console.log('\x1b[36m[7] 所有账号都不可用 → 429 + Retry-After\x1b[0m');
  {
    // A 还在冷却，B 已 dead，把 C 也打成 429
    mock.behavior[SK_C] = 'ratelimit';
    const r = await post(POOL_PORT, '/v1/messages', msgBody());
    check('返回 429', r.status === 429, `got ${r.status}`);
    check('带 Retry-After', !!r.headers['retry-after'], String(r.headers['retry-after']));
    check('错误类型 rate_limit_error', /rate_limit_error/.test(r.body), r.body.slice(0, 120));
  }

  /* --- 7.5 OpenAI 兼容端点 --- */
  console.log('\x1b[36m[7.5] OpenAI 兼容端点 /v1/chat/completions\x1b[0m');
  {
    // 复位：A/B 仍不可用，把 C 放出来
    mock.behavior[SK_C] = 'ok';
    pool.revive('free-c');
    pool.revive('free-a');
    mock.behavior[SK_A] = 'ok';
    focus('free-a');
    mock.reply[SK_A] = '来自 OpenAI 端点的回复';

    const r = await post(POOL_PORT, '/v1/chat/completions', {
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' },
      ],
      stream: false,
    });
    check('非流式 HTTP 200', r.status === 200, `got ${r.status}`);
    let j = null;
    try { j = JSON.parse(r.body); } catch { /* ignore */ }
    check('返回 OpenAI 结构', j && j.object === 'chat.completion', JSON.stringify(j && j.object));
    check('正文正确', j && j.choices?.[0]?.message?.content === '来自 OpenAI 端点的回复', JSON.stringify(j?.choices?.[0]?.message?.content));
    check('finish_reason=stop', j && j.choices?.[0]?.finish_reason === 'stop', String(j?.choices?.[0]?.finish_reason));
    check('有 usage 字段', j && typeof j.usage?.total_tokens === 'number', JSON.stringify(j?.usage));
    check('system 被转成 prompt 里的 system', mock.lastPrompt.includes('你是助手'), '');

    // 流式
    mock.reply[SK_A] = '流式内容';
    const rs = await post(POOL_PORT, '/v1/chat/completions', {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    check('流式 HTTP 200', rs.status === 200, `got ${rs.status}`);
    check('返回 SSE', String(rs.headers['content-type']).includes('text/event-stream'), rs.headers['content-type']);
    check('首帧带 role', rs.body.includes('"role":"assistant"'), '');
    check('有 [DONE] 结束标记', rs.body.includes('data: [DONE]'), '');
    let acc = '';
    for (const line of rs.body.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const t = line.slice(5).trim();
      if (!t || t === '[DONE]') continue;
      try {
        const o = JSON.parse(t);
        acc += o.choices?.[0]?.delta?.content || '';
      } catch { /* ignore */ }
    }
    check('流式正文拼起来正确', acc === '流式内容', JSON.stringify(acc));

    // OpenAI 工具调用
    mock.reply[SK_A] = '```tool_call\n{"name":"get_weather","arguments":{"city":"福州"}}\n```';
    const rt = await post(POOL_PORT, '/v1/chat/completions', {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: '天气' }],
      tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
      stream: false,
    });
    let jt = null;
    try { jt = JSON.parse(rt.body); } catch { /* ignore */ }
    const tc = jt?.choices?.[0]?.message?.tool_calls;
    check('OpenAI tool_calls 生成成功', Array.isArray(tc) && tc.length === 1, JSON.stringify(tc));
    check('函数名正确', tc?.[0]?.function?.name === 'get_weather', String(tc?.[0]?.function?.name));
    check('arguments 是 JSON 字符串', tc?.[0]?.function?.arguments === '{"city":"福州"}', String(tc?.[0]?.function?.arguments));
    check('finish_reason=tool_calls', jt?.choices?.[0]?.finish_reason === 'tool_calls', String(jt?.choices?.[0]?.finish_reason));
    check('工具定义进了 prompt', mock.lastPrompt.includes('get_weather'), '');
  }

  /* --- 8. 面板与健康检查 --- */
  console.log('\x1b[36m[8] 面板 / 健康检查\x1b[0m');
  {
    const p = await get(POOL_PORT, '/pool/panel');
    check('面板 200', p.status === 200, String(p.status));
    check('面板含标题', /Claude Pool/.test(p.raw || ''), '');
    const h = await get(POOL_PORT, '/pool/health');
    check('health ok', h.json && h.json.ok === true, h.raw);
    const c = await post(POOL_PORT, '/v1/messages/count_tokens', { messages: [{ role: 'user', content: 'hello world' }] });
    check('count_tokens 可用', c.status === 200 && JSON.parse(c.body).input_tokens > 0, c.body);
  }

  console.log(`\n\x1b[1m结果: \x1b[32m${pass} 通过\x1b[0m, ` + (fail ? `\x1b[31m${fail} 失败\x1b[0m` : '0 失败') + '\n');

  server.close();
  mockServer.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\x1b[31m测试崩溃:\x1b[0m', e);
  process.exit(1);
});
