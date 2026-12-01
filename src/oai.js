'use strict';

/**
 * OpenAI Chat Completions ⇄ Anthropic Messages 的双向转换。
 *
 * 目的：这个网关不只服务 Claude Code。任何只认 OpenAI 协议的 agent 框架
 * （LangChain / LlamaIndex / Cline / Continue / 自研 Agent）都能通过
 *   POST /v1/chat/completions
 * 直接吃上账号池的额度。
 *
 * 转换的难点在工具调用：
 *   OpenAI    → assistant.message.tool_calls[] / role:"tool" 消息
 *   Anthropic → assistant content 里的 tool_use / user content 里的 tool_result
 */

const crypto = require('node:crypto');

function newId(prefix) {
  return prefix + crypto.randomBytes(12).toString('hex');
}

/* ========================================================================== */
/* 请求方向：OpenAI → Anthropic                                              */
/* ========================================================================== */

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content
    .map((p) => {
      if (typeof p === 'string') return p;
      if (!p || typeof p !== 'object') return '';
      if (p.type === 'text' && typeof p.text === 'string') return p.text;
      if (p.type === 'image_url') return '[图片已省略：当前后端为纯文本模式]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function convertTools(oaiTools) {
  if (!Array.isArray(oaiTools) || !oaiTools.length) return null;
  const out = [];
  for (const t of oaiTools) {
    const fn = t.type === 'function' ? t.function : t.function || t;
    if (!fn || !fn.name) continue;
    out.push({
      name: fn.name,
      description: fn.description || '',
      input_schema: fn.parameters || { type: 'object', properties: {} },
    });
  }
  return out.length ? out : null;
}

/**
 * 把 OpenAI 的 chat 请求翻译成 Anthropic Messages 请求体。
 * @returns {{body: object, stream: boolean, model: string}}
 */
function toAnthropicRequest(oai) {
  const messages = [];
  let system = '';

  for (const m of oai.messages || []) {
    const role = m.role;

    if (role === 'system' || role === 'developer') {
      const t = textOf(m.content);
      system = system ? `${system}\n\n${t}` : t;
      continue;
    }

    if (role === 'tool') {
      // OpenAI 的工具结果 → Anthropic 的 tool_result，挂在 user 消息里
      const block = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id || '',
        content: textOf(m.content),
      };
      const last = messages[messages.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        last.content.push(block);
      } else {
        messages.push({ role: 'user', content: [block] });
      }
      continue;
    }

    if (role === 'assistant') {
      const parts = [];
      const t = textOf(m.content);
      if (t) parts.push({ type: 'text', text: t });
      for (const tc of m.tool_calls || []) {
        let input = {};
        try {
          input = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          input = {};
        }
        parts.push({
          type: 'tool_use',
          id: tc.id || newId('toolu_'),
          name: tc.function?.name || 'unknown',
          input,
        });
      }
      if (parts.length === 1 && parts[0].type === 'text') {
        messages.push({ role: 'assistant', content: parts[0].text });
      } else if (parts.length) {
        messages.push({ role: 'assistant', content: parts });
      }
      continue;
    }

    // user
    const t = textOf(m.content);
    messages.push({ role: 'user', content: t });
  }

  const body = {
    model: oai.model || 'claude',
    max_tokens: oai.max_completion_tokens || oai.max_tokens || 8192,
    messages,
    stream: oai.stream === true,
  };
  if (system) body.system = system;

  const tools = convertTools(oai.tools);
  if (tools) {
    body.tools = tools;
    if (oai.tool_choice === 'required' || oai.tool_choice === 'any') body.tool_choice = { type: 'any' };
    else if (oai.tool_choice && oai.tool_choice.type === 'function') {
      body.tool_choice = { type: 'tool', name: oai.tool_choice.function?.name };
    }
  }

  if (typeof oai.temperature === 'number') body.temperature = oai.temperature;
  if (typeof oai.top_p === 'number') body.top_p = oai.top_p;
  if (Array.isArray(oai.stop)) body.stop_sequences = oai.stop;
  else if (typeof oai.stop === 'string') body.stop_sequences = [oai.stop];

  return { body, stream: body.stream, model: body.model };
}

/* ========================================================================== */
/* 响应方向：Anthropic → OpenAI                                              */
/* ========================================================================== */

const STOP_MAP = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
};

function mapFinish(stopReason, hasTools) {
  if (hasTools) return 'tool_calls';
  return STOP_MAP[stopReason] || 'stop';
}

/** 非流式：Anthropic message → OpenAI chat.completion */
function anthropicToOpenAI(msg, model, id) {
  const textParts = [];
  const toolCalls = [];
  for (const blk of msg.content || []) {
    if (blk.type === 'text') textParts.push(blk.text);
    else if (blk.type === 'tool_use') {
      toolCalls.push({
        id: blk.id || newId('call_'),
        type: 'function',
        function: { name: blk.name, arguments: JSON.stringify(blk.input || {}) },
      });
    }
  }

  const message = { role: 'assistant', content: textParts.join('') || null };
  if (toolCalls.length) message.tool_calls = toolCalls;

  return {
    id: id || newId('chatcmpl-'),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapFinish(msg.stop_reason, toolCalls.length > 0),
      },
    ],
    usage: {
      prompt_tokens: msg.usage?.input_tokens ?? 0,
      completion_tokens: msg.usage?.output_tokens ?? 0,
      total_tokens: (msg.usage?.input_tokens ?? 0) + (msg.usage?.output_tokens ?? 0),
    },
  };
}

/** 流式：拼一个 OpenAI chunk */
function openaiChunk({ id, model, delta, finishReason = null }) {
  const obj = {
    id,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: delta || {}, finish_reason: finishReason }],
  };
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function openaiDone() {
  return 'data: [DONE]\n\n';
}

/** 首帧：带 role */
function openaiRoleChunk(id, model) {
  return openaiChunk({ id, model, delta: { role: 'assistant', content: '' } });
}

/** 工具调用的 delta */
function openaiToolChunk({ id, model, index, toolId, name, argsJson }) {
  return openaiChunk({
    id,
    model,
    delta: {
      tool_calls: [
        {
          index,
          id: toolId,
          type: 'function',
          function: { name, arguments: argsJson },
        },
      ],
    },
  });
}

module.exports = {
  toAnthropicRequest,
  anthropicToOpenAI,
  openaiChunk,
  openaiRoleChunk,
  openaiToolChunk,
  openaiDone,
  mapFinish,
  newId,
};
