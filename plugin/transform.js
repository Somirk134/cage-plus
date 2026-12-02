'use strict';

/**
 * Anthropic Messages API ⇄ claude.ai 网页接口 的双向转换。
 *
 * 关键差异：
 *   - claude.ai 的 completion 接口只接受一整段 **字符串 prompt**，不接受 messages 数组
 *   - 工具调用没有原生支持，只能靠在 prompt 里约定协议 + 解析输出
 *   - 返回是 SSE，每行 {"type":"completion","completion":"增量文本"}
 *
 * 所以这里做两件事：
 *   1. toWebPayload()  把 Anthropic 请求拍平成 claude.ai 的 prompt
 *   2. WebStreamParser 把 claude.ai 的 SSE 增量还原成 Anthropic 的 SSE 事件流
 */

const TOOL_PROTOCOL = `When you need to call a tool, output ONLY a fenced block in exactly this form and nothing else:

\`\`\`tool_call
{"name": "<tool_name>", "arguments": {<json arguments>}}
\`\`\`

You may emit several such blocks in one reply, one after another. Do not wrap them in prose.
After receiving tool results, continue the task.`;

/** 把 Anthropic 的 content（字符串或 block 数组）拍平成纯文本 */
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      parts.push(String(b));
      continue;
    }
    switch (b.type) {
      case 'text':
        parts.push(b.text || '');
        break;
      case 'thinking':
        break; // 推理块不带进 prompt
      case 'tool_use':
        parts.push(
          `<tool_use id="${b.id || ''}" name="${b.name || ''}">\n` +
            JSON.stringify(b.input ?? {}) +
            `\n</tool_use>`
        );
        break;
      case 'tool_result': {
        const inner = flattenContent(b.content);
        parts.push(
          `<tool_result id="${b.tool_use_id || ''}">\n${inner}\n</tool_result>`
        );
        break;
      }
      case 'image':
        parts.push('[图片已省略：claude.ai 网页接口在纯文本模式下不接收图片]');
        break;
      default:
        if (typeof b.text === 'string') parts.push(b.text);
        break;
    }
  }
  return parts.join('\n');
}

function systemToText(system) {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((s) => (typeof s === 'string' ? s : s && s.text ? s.text : ''))
      .filter(Boolean)
      .join('\n\n');
  }
  return String(system);
}

/** 把工具定义压成紧凑的说明文本（节省 prompt 长度） */
function toolsToText(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const slim = tools.map((t) => ({
    name: t.name,
    description: (t.description || '').slice(0, 400),
    input_schema: t.input_schema,
  }));
  return (
    `<available_tools>\n` +
    `你有以下工具。需要调用时，按下方协议输出 tool_call 块。\n\n` +
    JSON.stringify(slim) +
    `\n</available_tools>`
  );
}

/**
 * Anthropic 请求体 → claude.ai completion 载荷
 * @returns {{payload: object, model: string}}
 */
function toWebPayload(body, opts = {}) {
  const { timezone = 'Asia/Shanghai', defaultModel = null } = opts;
  const parts = [];

  const sys = systemToText(body.system);
  if (sys.trim()) parts.push(`<system>\n${sys}\n</system>`);

  const toolsTxt = toolsToText(body.tools);
  if (toolsTxt) {
    parts.push(toolsTxt);
    parts.push(TOOL_PROTOCOL);
  }

  for (const m of body.messages || []) {
    const text = flattenContent(m.content);
    if (m.role === 'assistant') {
      parts.push(`\n\nAssistant: ${text}`);
    } else {
      parts.push(`\n\nHuman: ${text}`);
    }
  }
  parts.push('\n\nAssistant:');

  const prompt = parts.join('');

  const payload = {
    prompt,
    timezone,
    attachments: [],
    files: [],
    rendering_mode: 'messages',
  };

  // 免费档能用的模型有限；传一个免费档认识的模型名，或者干脆不传让服务端选
  const clientModel = body.model || '';
  const mapped = opts.modelMap?.[body.model] ?? null;
  const model = mapped ?? defaultModel;
  if (model) payload.model = model;

  if (body.max_tokens) {
    payload.max_tokens_to_sample = Math.min(body.max_tokens, 32000);
  }

  // model 字段用于日志记录：优先显示映射后的模型，否则显示客户端原始请求的模型
  return { payload, model: model || clientModel || '(服务端默认)', clientModel: clientModel || null };
}

/* -------------------------------------------------------------------------- */
/* 响应方向：claude.ai SSE → Anthropic SSE                                     */
/* -------------------------------------------------------------------------- */

/** 从一个不断增长的文本里抠出完整的 ```tool_call 块；解析失败的块保留原文供降级为正文 */
function extractToolCalls(text) {
  const calls = [];
  const failedBlocks = [];
  const re = /```tool_call\s*([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].trim();
    let parsed = false;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj.name === 'string') {
        calls.push({
          name: obj.name,
          input: obj.arguments ?? obj.input ?? {},
        });
        parsed = true;
      }
    } catch {
      /* 下面尝试补右括号 */
    }
    if (!parsed) {
      // JSON 坏了就试着补一个右括号（模型常把最后一个 } 截断）
      try {
        const fixed = JSON.parse(raw + '}');
        if (fixed && typeof fixed.name === 'string') {
          calls.push({ name: fixed.name, input: fixed.arguments ?? {} });
          parsed = true;
        }
      } catch {
        /* 补括号也失败 */
      }
    }
    if (!parsed) {
      // 解析失败：保留原始块，降级为正文，避免工具调用内容丢失
      failedBlocks.push(raw);
    }
  }
  return { calls, failedBlocks };
}

/**
 * 流式转换器。
 *
 * 难点：claude.ai 是纯文本流，工具调用藏在文本里。如果原样把 ```tool_call 发给
 * Claude Code，它会当成普通文本显示。
 * 做法：边流边发文本，一旦发现 ```tool_call 开头就进入"扣留"状态，把该块吞掉，
 *       流结束时再以 tool_use content block 的形式补发。
 */
class WebStreamParser {
  constructor() {
    this.pending = '';      // 尚未决定归属的尾巴
    this.holding = false;   // 正在吞一个 tool_call 块
    this.openEnd = 0;       // 围栏开头在 pending 里的结束位置
    this.toolText = '';     // 完整原始文本，结束时用来兜底解析
    this.finished = false;
  }

  /** 尾部有多少字符是 "```tool_call" 的前缀（跨块切断时先扣住） */
  static fenceTail(buf) {
    const FENCE = '```tool_call';
    for (let n = Math.min(buf.length, FENCE.length - 1); n > 0; n--) {
      if (FENCE.startsWith(buf.slice(-n))) return n;
    }
    return 0;
  }

  /** 喂一段增量，返回可以立刻发给客户端的正文 */
  push(chunk) {
    if (!chunk) return '';
    this.toolText += chunk;
    let out = '';
    let input = chunk;

    for (;;) {
      if (this.holding) {
        this.pending += input;
        input = '';
        const close = this.pending.indexOf('```', this.openEnd);
        if (close === -1) break;              // 还没闭合，继续扣着
        const after = this.pending.slice(close + 3);
        this.pending = '';
        this.holding = false;
        input = after;                        // 块之后的内容继续当正文处理
        continue;
      }

      this.pending += input;
      input = '';

      const idx = this.pending.indexOf('```tool_call');
      if (idx !== -1) {
        out += this.pending.slice(0, idx);
        // 已发出的前缀必须从缓冲里摘掉，否则未闭合时会在 finish() 重复吐出
        this.pending = this.pending.slice(idx);
        this.openEnd = '```tool_call'.length;
        this.holding = true;
        continue;
      }

      const hold = WebStreamParser.fenceTail(this.pending);
      if (hold > 0) {
        out += this.pending.slice(0, -hold);
        this.pending = this.pending.slice(-hold);
        break;
      }

      out += this.pending;
      this.pending = '';
      break;
    }
    return out;
  }

  /** 流结束：吐出残余正文 + 解析出的工具调用 */
  finish() {
    if (this.finished) return { text: '', toolCalls: [] };
    this.finished = true;

    const { calls, failedBlocks } = extractToolCalls(this.toolText);
    let text = '';
    if (this.pending) {
      // 没闭合的围栏不是有效工具调用，当正文发出去
      text += this.pending;
      this.pending = '';
    }
    // 解析失败的工具调用块降级为正文，避免内容丢失（agent 至少能看到模型原始输出）
    for (const block of failedBlocks) {
      text += (text ? '\n\n' : '') + block;
    }
    this.holding = false;
    return { text, toolCalls: calls };
  }
}

/** 生成 Anthropic SSE 事件 */
function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function messageStart(id, model, inputTokens = 0) {
  return {
    type: 'message_start',
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  };
}

/** 粗略估算 token：英文 ~4 字符，中文 ~1.5 字符 */
function estimateTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const rest = text.length - cjk;
  return Math.max(1, Math.round(cjk / 1.5 + rest / 4));
}

module.exports = {
  toWebPayload,
  WebStreamParser,
  flattenContent,
  systemToText,
  toolsToText,
  extractToolCalls,
  sse,
  messageStart,
  estimateTokens,
  TOOL_PROTOCOL,
};
