'use strict';

/**
 * 上下文压缩：解决「切号后完整历史反复投喂、上下文越滚越长」的问题。
 *
 * 思路（参考 claude-code-router / claude2api 等开源反代的通用做法，并结合
 * 免费账号额度紧的特点）：
 *   1. 每个请求进来先估算 messages 的 token 数；
 *   2. 超过阈值时，把「早期消息」压缩成一段摘要，只保留摘要 + 最近 N 条；
 *   3. 摘要结果按会话指纹缓存，避免每次切号都重新摘要；
 *   4. 摘要调用失败时降级为滑动窗口截断（丢弃最早消息），保证请求不因摘要失败而挂掉。
 *
 * 这样无论请求落到哪个账号、是否发生切号，投喂的都是「摘要 + 最近窗口」的短上下文，
 * 单账号不会被一条无限增长的历史迅速榨干。
 */

const { estimateTokens, flattenContent, systemToText } = require('./transform');

const DEFAULT_OPTIONS = {
  enabled: true,
  maxContextTokens: 16000, // 免费档上下文窗口保守上限
  summarizeThreshold: 0.6, // 超过 maxContextTokens * 阈值就压缩
  keepRecentMessages: 6,   // 压缩后保留的最近消息条数（不含 system）
  minMessagesToCompress: 12, // 少于这个条数不压缩，避免刚开头就摘要
  maxSummaryInputTokens: 8000, // 交给摘要模型的早期历史上限，超了再截断
  summaryCacheSize: 64,    // 内存缓存摘要数量
};

function sha1(text) {
  return require('node:crypto').createHash('sha1').update(text).digest('hex').slice(0, 20);
}

class ContextCompressor {
  constructor(options = {}, summarizeFn = null) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.summarizeFn = summarizeFn; // async (text) => string|null，由 proxy 注入
    this.cache = new Map();
  }

  /** 会话指纹：system + 前 4 条消息的稳定哈希，用于跨请求复用摘要 */
  fingerprint(body) {
    const sys = systemToText(body.system);
    const head = (body.messages || []).slice(0, 4).map((m) => `${m.role}:${flattenContent(m.content).slice(0, 200)}`).join('\n');
    return sha1(`${sys}\n${head}`);
  }

  /** 是否应该压缩 */
  shouldCompress(messages) {
    if (!this.options.enabled) return false;
    if (!Array.isArray(messages) || messages.length < this.options.minMessagesToCompress) return false;
    const tokens = estimateTokens(JSON.stringify(messages));
    return tokens > this.options.maxContextTokens * this.options.summarizeThreshold;
  }

  /**
   * 压缩一个 Anthropic body（不修改原对象）。
   * @returns {Promise<{body, compressed: boolean, dropped: number}>}
   */
  async compress(body) {
    const messages = body.messages || [];
    if (!this.shouldCompress(messages)) {
      return { body, compressed: false, dropped: 0 };
    }

    const keep = Math.max(2, this.options.keepRecentMessages);
    const recent = messages.slice(-keep);
    const early = messages.slice(0, messages.length - keep);

    // 只压缩早期消息；system 已经在 body.system 里，不重复压缩
    const earlyText = early.map((m) => `${m.role === 'assistant' ? 'Assistant' : 'Human'}: ${flattenContent(m.content)}`).join('\n\n');

    // 尝试用缓存摘要
    const key = this.fingerprint(body);
    let summary = this.cache.get(key) || null;

    if (!summary && this.summarizeFn && earlyText.length > 200) {
      const input = earlyText.length > this.options.maxSummaryInputTokens * 4
        ? earlyText.slice(-this.options.maxSummaryInputTokens * 4)
        : earlyText;
      try {
        summary = await this.summarizeFn(input);
      } catch {
        summary = null;
      }
      if (summary && typeof summary === 'string' && summary.trim()) {
        this.cache.set(key, summary.trim());
        if (this.cache.size > this.options.summaryCacheSize) {
          const first = this.cache.keys().next().value;
          this.cache.delete(first);
        }
      } else {
        summary = null;
      }
    }

    const newMessages = [];
    if (summary) {
      newMessages.push({
        role: 'user',
        content: `<conversation_summary>\n${summary}\n</conversation_summary>\n\n以下是最近对话：`,
      });
    }
    newMessages.push(...recent);

    return {
      body: { ...body, messages: newMessages },
      compressed: true,
      dropped: early.length,
      summarized: Boolean(summary),
    };
  }

  /** 纯滑动窗口降级：不生成摘要，只丢弃最早消息（供关闭摘要或摘要失败时用） */
  truncate(body) {
    const messages = body.messages || [];
    if (messages.length <= this.options.keepRecentMessages) return { body, compressed: false, dropped: 0 };
    const keep = Math.max(2, this.options.keepRecentMessages);
    return {
      body: { ...body, messages: messages.slice(-keep) },
      compressed: true,
      dropped: messages.length - keep,
      summarized: false,
    };
  }

  reset() {
    this.cache.clear();
  }
}

module.exports = { ContextCompressor, DEFAULT_OPTIONS };
