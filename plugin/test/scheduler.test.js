'use strict';

const assert = require('node:assert');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const { ContextCompressor } = require('../lib/context');
const { Pool } = require('../lib/pool');
const { normalizeUsagePayload } = require('../lib/usage');
const { estimateTokens, toWebPayload } = require('../lib/transform');
const { nowSec } = require('../lib/util');

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push({ name, error: e });
    console.log(`  ✗ ${name}\n    ${e.message}`);
  }
}

function tempStateFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-test-'));
  return path.join(dir, 'state.json');
}

function makePool(accounts, stateFile) {
  const cfg = {
    defaultCooldownSec: 1800,
    maxRetries: 4,
    allSpentPolicy: 'hold',
    holdMaxMs: 300000,
    minGapMs: 0,
    maxConcurrent: 2,
  };
  const pool = new Pool(cfg, accounts, stateFile);
  return pool;
}

function makeAccount(name, extra = {}) {
  return {
    name,
    sessionKey: `sk-ant-sid01-${name}`,
    orgUuid: `org-${name}`,
    email: `${name}@test.com`,
    priority: 100,
    disabled: false,
    note: '',
    ...extra,
  };
}

console.log('\n=== usage.js: normalizeUsagePayload ===');
test('解析 GET /usage 百分比格式', () => {
  const r = normalizeUsagePayload({
    five_hour: { utilization: 21, resets_at: '2026-09-15T07:00:00Z' },
    seven_day: { utilization: 29, resets_at: '2026-09-19T09:00:00Z' },
  }, 'api');
  assert.ok(r.fiveHour, 'fiveHour 应存在');
  assert.strictEqual(r.fiveHour.utilizationPercent, 21);
  assert.strictEqual(r.fiveHour.resetsAt, Math.floor(Date.parse('2026-09-15T07:00:00Z') / 1000));
  assert.strictEqual(r.sevenDay.utilizationPercent, 29);
  assert.strictEqual(r.source, 'api');
});

test('解析 message_limit.windows 分数格式', () => {
  const r = normalizeUsagePayload({
    message_limit: {
      windows: { '5h': { status: 'within_limit', resets_at: 1791943200, utilization: 0.74 }, '7d': { utilization: 0.37 } },
      resolved: { limit: { kind: 'session', percent: 74, resets_at: '2026-10-14T02:00:00+00:00' } },
    },
  }, 'response');
  assert.strictEqual(r.fiveHour.utilizationPercent, 74); // 0.74 → 74%
  assert.strictEqual(r.fiveHour.resetsAt, 1791943200);
  assert.strictEqual(r.sevenDay.utilizationPercent, 37);
  assert.strictEqual(r.source, 'response');
});

test('null 窗口 → 无读数（不当作 0）', () => {
  const r = normalizeUsagePayload({ five_hour: null, seven_day: null }, 'api');
  assert.strictEqual(r.fiveHour, null);
  assert.strictEqual(r.sevenDay, null);
  assert.strictEqual(r.hasReadings, false);
});

test('resolved.limit.percent 已是百分数（不乘 100）', () => {
  const r = normalizeUsagePayload({ message_limit: { resolved: { limit: { percent: 74, resets_at: '2026-10-14T02:00:00+00:00' } } } }, 'response');
  assert.strictEqual(r.fiveHour.utilizationPercent, 74);
});

console.log('\n=== context.js: ContextCompressor ===');
test('shouldCompress：消息少时不压缩', () => {
  const c = new ContextCompressor();
  const messages = Array.from({ length: 5 }, (_, i) => ({ role: 'user', content: `消息 ${i}` }));
  assert.strictEqual(c.shouldCompress(messages), false);
});

test('shouldCompress：token 超阈值时压缩', () => {
  const c = new ContextCompressor({ maxContextTokens: 1000, summarizeThreshold: 0.5, minMessagesToCompress: 10 });
  const messages = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `这是一条很长的测试消息内容用于撑大 token 数量 ${i} `.repeat(20) }));
  assert.strictEqual(c.shouldCompress(messages), true);
});

test('compress：摘要成功时保留最近 N 条 + 摘要', async () => {
  const c = new ContextCompressor({ keepRecentMessages: 4, minMessagesToCompress: 8, maxContextTokens: 500, summarizeThreshold: 0.5 }, async () => '这是摘要内容');
  const messages = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `消息内容 ${i} `.repeat(30) }));
  const r = await c.compress({ messages });
  assert.strictEqual(r.compressed, true);
  assert.strictEqual(r.summarized, true);
  assert.strictEqual(r.dropped, 16);
  // 摘要(1条) + 最近4条
  assert.strictEqual(r.body.messages.length, 5);
  assert.ok(r.body.messages[0].content.includes('conversation_summary'));
  assert.ok(r.body.messages[0].content.includes('这是摘要内容'));
});

test('compress：摘要失败降级为 null，不阻塞（返回 compressed 但无摘要）', async () => {
  const c = new ContextCompressor({ keepRecentMessages: 4, minMessagesToCompress: 8, maxContextTokens: 500, summarizeThreshold: 0.5 }, async () => null);
  const messages = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `消息 ${i} `.repeat(30) }));
  const r = await c.compress({ messages });
  assert.strictEqual(r.compressed, true);
  assert.strictEqual(r.summarized, false);
  // 降级：只保留最近 4 条（滑动窗口）
  assert.strictEqual(r.body.messages.length, 4);
});

test('compress：摘要函数抛异常时不崩溃', async () => {
  const c = new ContextCompressor({ keepRecentMessages: 4, minMessagesToCompress: 8, maxContextTokens: 500, summarizeThreshold: 0.5 }, async () => { throw new Error('boom'); });
  const messages = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: `消息 ${i} `.repeat(30) }));
  const r = await c.compress({ messages });
  assert.strictEqual(r.compressed, true);
  assert.strictEqual(r.summarized, false);
});

test('truncate：纯滑动窗口降级', () => {
  const c = new ContextCompressor({ keepRecentMessages: 3 });
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: 'user', content: `消息 ${i}` }));
  const r = c.truncate({ messages });
  assert.strictEqual(r.compressed, true);
  assert.strictEqual(r.body.messages.length, 3);
  assert.strictEqual(r.dropped, 7);
});

test('compress：不同会话指纹各自缓存摘要', async () => {
  let calls = 0;
  const c = new ContextCompressor({ keepRecentMessages: 3, minMessagesToCompress: 6, maxContextTokens: 300, summarizeThreshold: 0.5 }, async () => { calls++; return '摘要'; });
  const mk = (head) => ({
    system: head,
    messages: Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `内容 ${i} `.repeat(20) })),
  });
  await c.compress(mk('会话A'));
  await c.compress(mk('会话A'));
  await c.compress(mk('会话B'));
  assert.strictEqual(calls, 2); // A 缓存命中，B 新摘要
});

console.log('\n=== pool.js: 健康度评分与选号 ===');
test('healthScore：用量越高分数越低', () => {
  const sf = tempStateFile();
  const pool = makePool([
    makeAccount('low'),
    makeAccount('high'),
  ], sf);
  pool.setQuota('low', { fiveHour: { utilizationPercent: 20 }, sevenDay: { utilizationPercent: 10 } });
  pool.setQuota('high', { fiveHour: { utilizationPercent: 95 }, sevenDay: { utilizationPercent: 50 } });
  assert.ok(pool.healthScore('low') > pool.healthScore('high'), '低用量账号分数应更高');
});

test('healthScore：连续失败降权', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.info('a').failStreak = 5;
  pool.info('b').failStreak = 0;
  assert.ok(pool.healthScore('b') > pool.healthScore('a'), '无失败的账号分数应更高');
});

test('pick：优先选健康度高的账号（用量低）', () => {
  const sf = tempStateFile();
  const pool = makePool([
    makeAccount('a', { priority: 100 }),
    makeAccount('b', { priority: 100 }),
  ], sf);
  pool.setQuota('a', { fiveHour: { utilizationPercent: 90 } });
  pool.setQuota('b', { fiveHour: { utilizationPercent: 10 } });
  assert.strictEqual(pool.pick(), 'b');
});

test('pick：手动选择优先于健康度排序', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.setQuota('a', { fiveHour: { utilizationPercent: 10 } });
  pool.setQuota('b', { fiveHour: { utilizationPercent: 90 } });
  pool.forceSwitch('b');
  assert.strictEqual(pool.pick(), 'b');
});

test('pick：排除指定账号', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  const exclude = new Set(['a']);
  assert.strictEqual(pool.pick({ exclude }), 'b');
});

test('pick：disabled 账号不参与', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a', { disabled: true }), makeAccount('b')], sf);
  assert.strictEqual(pool.pick(), 'b');
});

test('pick：全部冷却时返回最快解冻的', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  const now = Math.floor(Date.now() / 1000);
  pool.info('a').status = 'cooling'; pool.info('a').cooldownUntil = now + 3600;
  pool.info('b').status = 'cooling'; pool.info('b').cooldownUntil = now + 1800;
  assert.strictEqual(pool.pick(), 'b');
});

test('setQuota：null 窗口保留旧读数、独立保存来源与时间', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a')], sf);
  pool.setQuota('a', { fiveHour: { utilizationPercent: 50, source: 'response', observedAt: 1000 } });
  // 第二次只更新 sevenDay，fiveHour 为 null 应保留旧读数
  pool.setQuota('a', { fiveHour: null, sevenDay: { utilizationPercent: 80, source: 'api', observedAt: 2000 } });
  const q = pool.info('a').quota;
  assert.strictEqual(q.fiveHour.utilizationPercent, 50, 'fiveHour 应保留旧值');
  assert.strictEqual(q.fiveHour.source, 'response');
  assert.strictEqual(q.sevenDay.utilizationPercent, 80);
  assert.strictEqual(q.sevenDay.source, 'api');
  assert.strictEqual(q.sevenDay.observedAt, 2000);
});

test('usage：本地观测窗口统计请求与 token', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a')], sf);
  const now = Math.floor(Date.now() / 1000);
  pool.noteUsage('a', { ts: now - 100, status: 'success', usage: { input_tokens: 10, output_tokens: 5 } });
  pool.noteUsage('a', { ts: now - 50, status: 'rate_limited', usage: { input_tokens: 20, output_tokens: 0 } });
  const u = pool.usage('a', now);
  assert.strictEqual(u.window5h.observedRequests, 2);
  assert.strictEqual(u.window5h.inputTokens, 30);
  assert.strictEqual(u.window5h.outputTokens, 5);
  assert.strictEqual(u.window5h.totalTokens, 35);
  assert.strictEqual(u.window5h.rateLimited, 1);
});

test('snapshot：返回 plan、healthScore、active、quota、usage', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a', { plan: 'free' })], sf);
  pool.setQuota('a', { fiveHour: { utilizationPercent: 30 } });
  const snap = pool.snapshot();
  const acct = snap.accounts[0];
  assert.strictEqual(acct.plan, 'free');
  assert.ok('healthScore' in acct);
  assert.ok(acct.quota.fiveHour);
  assert.ok(acct.usage.window5h);
  assert.strictEqual(acct.active, true);
});

test('sticky：相同 stickyKey 命中绑定账号（会话亲和）', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.bindSticky('session-1', 'b');
  assert.strictEqual(pool.pick({ sticky: 'session-1' }), 'b');
});

test('sticky：绑定账号不可用（撞线冷却）时落到其它账号', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  const now = Math.floor(Date.now() / 1000);
  pool.bindSticky('session-1', 'b');
  pool.info('b').status = 'cooling'; pool.info('b').cooldownUntil = now + 3600;
  assert.strictEqual(pool.pick({ sticky: 'session-1' }), 'a');
});

test('sticky：unbind 后按健康度重新选号', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.bindSticky('session-1', 'b');
  pool.unbindSticky('session-1', 'b');
  assert.strictEqual(pool.pick({ sticky: 'session-1' }) !== null, true);
  // 无 sticky 绑定时，健康度相同（都是100），按 lastUsed 轮询（都0），稳定选第一个 a
  assert.strictEqual(pool.pick({ sticky: 'session-1' }), 'a');
});

test('sticky：manualSelection 优先于 sticky', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.bindSticky('session-1', 'b');
  pool.forceSwitch('a');
  assert.strictEqual(pool.pick({ sticky: 'session-1' }), 'a');
});

console.log('\n=== pool.js: 熔断器 ===');
test('circuitAllows：初始 closed 允许调度', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a')], sf);
  const r = pool.circuitAllows();
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.status, 'closed');
});

test('noteAnomaly：单个账号异常不触发熔断', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  const tripped = pool.noteAnomaly('a', 'banned');
  assert.strictEqual(tripped, false, '单账号异常不应触发熔断');
  assert.strictEqual(pool.circuitAllows().allowed, true);
});

test('noteAnomaly：窗口内 2 个不同账号异常触发熔断', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b'), makeAccount('c')], sf);
  const cfg = { ...pool.cfg, circuitThreshold: 2, circuitWindowSec: 600, circuitOpenSec: 900 };
  pool.cfg = cfg;
  pool.noteAnomaly('a', 'banned');
  const tripped = pool.noteAnomaly('b', 'invalid_cookie');
  assert.strictEqual(tripped, true, '2 个账号异常应触发熔断');
  assert.strictEqual(pool.circuitAllows().allowed, false, '熔断打开后禁止调度');
  assert.strictEqual(pool.circuitAllows().status, 'open');
});

test('noteAnomaly：同一账号窗口内只算一次', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.cfg = { ...pool.cfg, circuitThreshold: 2 };
  pool.noteAnomaly('a', 'banned');
  pool.noteAnomaly('a', 'banned'); // 同账号重复
  const tripped = pool.noteAnomaly('a', 'banned');
  assert.strictEqual(tripped, false, '同账号重复异常不触发熔断');
});

test('熔断到期后进入半开，试探成功恢复 closed', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.cfg = { ...pool.cfg, circuitThreshold: 2, circuitWindowSec: 600, circuitOpenSec: 1 };
  pool.noteAnomaly('a', 'banned');
  pool.noteAnomaly('b', 'invalid_cookie');
  assert.strictEqual(pool.circuitAllows().allowed, false);
  // openSec=1，1 秒后到期进入 half_open
  pool.state.circuit.openedAt = nowSec() - 2;
  const half = pool.circuitAllows();
  assert.strictEqual(half.allowed, true);
  assert.strictEqual(half.status, 'half_open');
  pool.noteCircuitSuccess();
  assert.strictEqual(pool.circuitAllows().status, 'closed');
});

test('circuitSnapshot：暴露熔断状态与异常账号', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.noteAnomaly('a', 'banned');
  const snap = pool.circuitSnapshot();
  assert.strictEqual(snap.anomalyCount, 1);
  assert.deepStrictEqual(snap.anomalyAccounts, ['a']);
  assert.strictEqual(snap.status, 'closed');
});

test('熔断持久化：restore 后状态保留', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.cfg = { ...pool.cfg, circuitThreshold: 2 };
  pool.noteAnomaly('a', 'banned');
  pool.noteAnomaly('b', 'banned');
  pool.saveNow();
  const pool2 = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool2.restore(JSON.parse(fs.readFileSync(sf, 'utf8')));
  assert.strictEqual(pool2.circuitAllows().allowed, false, '熔断状态应持久化');
  assert.strictEqual(pool2.state.circuit.anomalyAccounts.length, 2);
});

test('snapshot 包含 circuit 字段', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a')], sf);
  const snap = pool.snapshot();
  assert.ok(snap.circuit, 'snapshot 应包含 circuit');
  assert.strictEqual(snap.circuit.status, 'closed');
});

console.log('\n=== pool.js: 调度策略 ===');
test('setStrategy：非法值回落到 default', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a')], sf);
  assert.strictEqual(pool.setStrategy('nonsense'), 'default');
  assert.strictEqual(pool.setStrategy('most-remaining'), 'most-remaining');
  assert.strictEqual(pool.strategy(), 'most-remaining');
});

test('策略 most-remaining：剩余量多的优先', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.setStrategy('most-remaining');
  pool.setQuota('a', { fiveHour: { utilizationPercent: 90 } });
  pool.setQuota('b', { fiveHour: { utilizationPercent: 5 } });
  assert.strictEqual(pool.pick(), 'b', '用量低的应优先');
});

test('策略 least-used：用得少的优先', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.setStrategy('least-used');
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < 5; i++) pool.noteUsage('a', { ts: now - i, status: 'success', usage: { input_tokens: 1, output_tokens: 1 } });
  assert.strictEqual(pool.pick(), 'b', '请求少的应优先');
});

test('策略 oldest：导入时间早的优先', () => {
  const sf = tempStateFile();
  const pool = makePool([
    makeAccount('new', { addedAt: 2000 }),
    makeAccount('old', { addedAt: 1000 }),
  ], sf);
  pool.setStrategy('oldest');
  assert.strictEqual(pool.pick(), 'old');
});

test('策略 priority：优先级数字小的优先', () => {
  const sf = tempStateFile();
  const pool = makePool([
    makeAccount('low', { priority: 200 }),
    makeAccount('high', { priority: 10 }),
  ], sf);
  pool.setStrategy('priority');
  assert.strictEqual(pool.pick(), 'high');
});

test('策略 round-robin：最久未用的优先', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.setStrategy('round-robin');
  pool.info('a').lastUsed = 2000;
  pool.info('b').lastUsed = 1000;
  assert.strictEqual(pool.pick(), 'b');
});

test('策略持久化：restore 后保留', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a')], sf);
  pool.setStrategy('round-robin');
  pool.saveNow();
  const pool2 = makePool([makeAccount('a')], sf);
  pool2.restore(JSON.parse(fs.readFileSync(sf, 'utf8')));
  assert.strictEqual(pool2.strategy(), 'round-robin');
});

test('snapshot 暴露 strategy / strategies / addedAt / fiveHourPercent', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a', { addedAt: 1234 })], sf);
  pool.setStrategy('least-used');
  pool.setQuota('a', { fiveHour: { utilizationPercent: 42 } });
  const snap = pool.snapshot();
  assert.strictEqual(snap.strategy, 'least-used');
  assert.ok(Array.isArray(snap.strategies) && snap.strategies.length >= 5);
  assert.strictEqual(snap.accounts[0].addedAt, 1234);
  assert.strictEqual(snap.accounts[0].fiveHourPercent, 42);
});

test('manualSelection 优先于所有策略', () => {
  const sf = tempStateFile();
  const pool = makePool([makeAccount('a'), makeAccount('b')], sf);
  pool.setStrategy('most-remaining');
  pool.setQuota('a', { fiveHour: { utilizationPercent: 95 } });
  pool.setQuota('b', { fiveHour: { utilizationPercent: 1 } });
  pool.forceSwitch('a');
  assert.strictEqual(pool.pick(), 'a', '手动指定应优先');
});

console.log('\n=== transform.js: 回归 ===');
test('toWebPayload：基本转换', () => {
  const { payload } = toWebPayload({ messages: [{ role: 'user', content: '你好' }] }, {});
  assert.ok(payload.prompt.includes('Human: 你好'));
  assert.ok(payload.prompt.endsWith('Assistant:'));
});

test('estimateTokens：非空文本返回正数', () => {
  assert.ok(estimateTokens('hello world') > 0);
  assert.ok(estimateTokens('你好世界') > 0);
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed) {
  process.exitCode = 1;
}
