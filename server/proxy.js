import { decrypt } from './secret.js';
import { textOf } from './channels.js';

export function normalizeBase(base) {
  return String(base || '').trim().replace(/\/+$/, '');
}

export function endpointFor(upstream) {
  const base = normalizeBase(upstream.base_url);
  if (upstream.protocol === 'anthropic') {
    if (/\/(v1\/)?messages$/.test(base)) return base;
    if (/\/v1$/.test(base)) return `${base}/messages`;
    return `${base}/v1/messages`;
  }
  if (/\/chat\/completions$/.test(base)) return base;
  return `${base}/chat/completions`;
}

export function upstreamKeyOf(upstream) {
  return upstream?.api_key_enc ? decrypt(upstream.api_key_enc) : '';
}

/** 模型列表接口地址（用于自动拉取可用模型） */
export function modelsEndpoint(upstream) {
  const base = normalizeBase(upstream.base_url);
  if (upstream.protocol === 'anthropic') {
    if (/\/models$/.test(base)) return base;
    if (/\/v1$/.test(base)) return `${base}/models`;
    return `${base}/v1/models`;
  }
  if (/\/models$/.test(base)) return base;
  return `${base}/models`;
}

/** 解析各家 /models 响应，统一成字符串数组 */
export function parseModels(data) {
  const list = Array.isArray(data) ? data : data?.data || data?.models || [];
  return [...new Set(list.map((m) => (typeof m === 'string' ? m : m?.id || m?.name)).filter(Boolean))];
}

/** 该上游是否应走内置 Mock（未配置 Key 或显式声明 mock） */
export function isMockUpstream(upstream, key) {
  if (!upstream) return true;
  if (upstream.protocol === 'mock') return true;
  return !key;
}

function toAnthropicBody(upstream, model, messages, payload) {
  const system = messages
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => textOf(m.content))
    .join('\n\n');
  const rest = messages
    .filter((m) => m.role !== 'system' && m.role !== 'developer')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: textOf(m.content) }));
  return {
    model,
    max_tokens: payload.max_tokens || payload.max_completion_tokens || 1024,
    temperature: payload.temperature,
    top_p: payload.top_p,
    stream: !!payload.stream,
    ...(system ? { system } : {}),
    messages: rest.length ? rest : [{ role: 'user', content: '' }],
  };
}

function fromAnthropicResponse(data, model) {
  const text = (data.content || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('');
  return {
    id: data.id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: data.stop_reason || 'stop' }],
    usage: {
      prompt_tokens: data.usage?.input_tokens || 0,
      completion_tokens: data.usage?.output_tokens || 0,
      total_tokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0),
    },
  };
}

/**
 * 转发一次对话补全。返回 { status, json?, stream?, raw? }
 */
export async function forwardChat({ upstream, apiKey, model, messages, payload = {} }) {
  const url = endpointFor(upstream);
  const isAnthropic = upstream.protocol === 'anthropic';
  const stream = !!payload.stream;

  const headers = { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' };
  let body;
  if (isAnthropic) {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
    body = toAnthropicBody(upstream, model, messages, payload);
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
    body = { ...payload, model, messages, stream };
    delete body.pg_vars;
    delete body.pg_channels;
    delete body.pg_strategy;
  }

  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), Number(upstream.timeout_ms) || 120000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });

    if (stream && res.ok && res.body) {
      return { status: res.status, stream: res.body, protocol: upstream.protocol };
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      return { status: res.status, error: data?.error?.message || text.slice(0, 400) || `上游 ${res.status}` };
    }
    if (isAnthropic) data = fromAnthropicResponse(data, model);
    return { status: res.status, json: data };
  } catch (err) {
    return { status: 502, error: err.name === 'AbortError' ? '上游请求超时' : `上游连接失败：${err.message}` };
  } finally {
    clearTimeout(timeout);
  }
}

/** Responses API 端点：/v1/responses 或 /v1/responses/compact */
export function responsesEndpoint(upstream, compact = false) {
  const base = normalizeBase(upstream.base_url);
  if (/\/responses\/compact$/.test(base)) return compact ? base : base.replace(/\/compact$/, '');
  if (/\/responses$/.test(base)) return compact ? `${base}/compact` : base;
  if (/\/v1$/.test(base)) return `${base}/responses${compact ? '/compact' : ''}`;
  return `${base}/v1/responses${compact ? '/compact' : ''}`;
}

/**
 * 转发 Responses API 请求。请求体由调用方构造，这里不改任何字段；
 * 同时返回上游响应头（Codex 依赖 openai-model / x-reasoning-included / x-codex-* 等头）。
 * 仅当上游确实返回 text/event-stream 时才走流式，避免上游忽略 stream=true 时把 JSON 当 SSE 转发。
 */
export async function forwardResponses({ upstream, apiKey, payload, compact = false, extraHeaders = {} }) {
  const url = responsesEndpoint(upstream, compact);
  const stream = !!payload.stream && !compact;
  const headers = {
    ...extraHeaders,
    'Content-Type': 'application/json',
    Accept: stream ? 'text/event-stream' : 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), Number(upstream.timeout_ms) || 120000);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal });
    const upstreamHeaders = res.headers;
    const contentType = upstreamHeaders.get('content-type') || '';
    if (stream && res.ok && res.body && /text\/event-stream/i.test(contentType)) {
      return { status: res.status, stream: res.body, headers: upstreamHeaders };
    }
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      return {
        status: res.status,
        headers: upstreamHeaders,
        error: data?.error?.message || text.slice(0, 400) || `上游 ${res.status}`,
      };
    }
    return { status: res.status, json: data, headers: upstreamHeaders };
  } catch (err) {
    return { status: 502, error: err.name === 'AbortError' ? '上游请求超时' : `上游连接失败：${err.message}` };
  } finally {
    clearTimeout(timeout);
  }
}

/** 内置 Mock 上游：没有 Key 时也能完整跑通注入链路 */
export function mockReply({ model, messages, injected = [], appName = '' }) {
  const system = messages.find((m) => m.role === 'system');
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lines = [
    `【Mock 上游 · ${model}】已接收 ${messages.length} 条消息。`,
    '',
    `· 应用：${appName || '未知'}`,
    `· 注入提示词：${injected.length ? injected.map((i) => `${i.channel}/${i.name}`).join('、') : '无'}`,
    `· 注入字符数：${system ? system.content.length : 0}`,
    `· 最终 system 提示词首行：${system ? system.content.split('\n')[0].slice(0, 120) : '（无）'}`,
    '',
    `你的问题是：「${(lastUser ? textOf(lastUser.content) : '').slice(0, 120)}」`,
    '',
    '这是一条 Mock 回复：提示词注入链路已经生效，配置真实上游 API Key 后即可获得模型真实输出。',
  ];
  const content = lines.join('\n');
  return {
    id: `chatcmpl-mock-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: messages.reduce((n, m) => n + Math.ceil(textOf(m.content).length / 1.7), 0),
      completion_tokens: Math.ceil(content.length / 1.7),
      total_tokens:
        messages.reduce((n, m) => n + Math.ceil(textOf(m.content).length / 1.7), 0) + Math.ceil(content.length / 1.7),
    },
    promptgate: { mock: true },
  };
}

/** 把 Mock 回复包装成 SSE 流，方便前端按流式方式调试 */
export async function* mockStream(result) {
  const content = result.choices[0].message.content;
  const step = 18;
  for (let i = 0; i < content.length; i += step) {
    const chunk = {
      id: result.id,
      object: 'chat.completion.chunk',
      created: result.created,
      model: result.model,
      choices: [{ index: 0, delta: { content: content.slice(i, i + step) }, finish_reason: null }],
    };
    yield `data: ${JSON.stringify(chunk)}\n\n`;
  }
  yield `data: ${JSON.stringify({
    id: result.id,
    object: 'chat.completion.chunk',
    created: result.created,
    model: result.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: result.usage,
  })}\n\n`;
  yield 'data: [DONE]\n\n';
}
