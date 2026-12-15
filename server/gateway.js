import { db, pruneLogs } from './db.js';
import { decrypt, nowIso, sha256, uid } from './secret.js';
import { injectPrompt } from './injector.js';
import { forwardChat, forwardResponses, isMockUpstream, mockReply, mockStream } from './proxy.js';
import { textOf } from './channels.js';

/* ------------------------------- 工具函数 ------------------------------- */

const json = (res, status, obj, extraHeaders = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
};

export const openaiError = (res, status, message, type = 'invalid_request_error', code = null) =>
  json(res, status, { error: { message, type, code, param: null } });

const parseJson = (value, fallback) => {
  if (value == null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
};

function rateLimitHit(app) {
  const limit = Number(app.rate_limit) || 0;
  if (!limit) return false;
  const bucket = rateLimit.buckets.get(app.id) || [];
  const now = Date.now();
  const fresh = bucket.filter((t) => now - t < 60_000);
  if (fresh.length >= limit) {
    rateLimit.buckets.set(app.id, fresh);
    return true;
  }
  fresh.push(now);
  rateLimit.buckets.set(app.id, fresh);
  return false;
}
const rateLimit = { buckets: new Map() };

function writeLog(entry) {
  db.prepare(
    `INSERT INTO logs (id,ts,app_id,app_name,mode,model,status,latency_ms,channels,injected,injected_chars,prompt_tokens,completion_tokens,error,ip,preview)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    uid('lg'),
    entry.ts || nowIso(),
    entry.app_id || '',
    entry.app_name || '',
    entry.mode || '',
    entry.model || '',
    entry.status || 0,
    entry.latency_ms || 0,
    JSON.stringify(entry.channels || []),
    JSON.stringify(entry.injected || []),
    entry.injected_chars || 0,
    entry.prompt_tokens || 0,
    entry.completion_tokens || 0,
    entry.error || '',
    entry.ip || '',
    entry.preview || ''
  );
  pruneLogs();
}

function channelsOf(app, requested) {
  const ids = parseJson(app.channel_ids, []);
  let use = ids;
  if (app.allow_client_channels && Array.isArray(requested) && requested.length) {
    use = requested;
  }
  if (!use.length) return [];
  const rows = db.prepare('SELECT * FROM channels WHERE enabled = 1').all();
  const map = new Map(rows.map((r) => [r.id, r]));
  return use
    .map((idOrName) => map.get(idOrName) || rows.find((r) => r.name === idOrName))
    .filter(Boolean)
    .map((r) => ({ ...r, config: parseJson(r.config, {}) }));
}

function resolveUpstream(app, hint) {
  const rows = db.prepare('SELECT * FROM upstreams WHERE enabled = 1').all();
  if (hint) {
    const found = rows.find((r) => r.id === hint || r.name === hint);
    if (found) return found;
  }
  if (app?.upstream_id) {
    const own = rows.find((r) => r.id === app.upstream_id);
    if (own) return own;
  }
  return rows[0] || null;
}

function findAppByKey(rawKey) {
  if (!rawKey || !rawKey.startsWith('pg_')) return null;
  return db.prepare('SELECT * FROM apps WHERE key_hash = ? AND enabled = 1').get(sha256(rawKey)) || null;
}

function pickKey(req, body) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return (
    req.headers['x-upstream-key'] ||
    body?.upstream_key ||
    (bearer && !bearer.startsWith('pg_') ? bearer : '') ||
    ''
  );
}

/* ------------------------------- 主处理流程 ------------------------------- */

/**
 * @param {'relay'|'passthrough'} mode
 * @param {object} opts { slug, body, req, res }
 */
export async function handleChat({ mode, slug, body, req, res }) {
  const started = Date.now();
  const ip = req.socket.remoteAddress || '';
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  let app = null;
  let apiKey = '';

  if (mode === 'relay') {
    app = findAppByKey(bearer) || findAppByKey(req.headers['x-pg-key']);
    if (!app) {
      return openaiError(
        res,
        401,
        '无效的平台密钥。中转模式请使用控制台签发的 pg_ 开头密钥作为 Bearer Token。',
        'authentication_error',
        'invalid_api_key'
      );
    }
    if (!['relay', 'both'].includes(app.mode)) {
      return openaiError(res, 403, '该接入点未开启中转模式', 'permission_error', 'mode_disabled');
    }
    apiKey = req.headers['x-upstream-key'] || '';
  } else {
    app = db.prepare('SELECT * FROM apps WHERE slug = ? AND enabled = 1').get(slug);
    if (!app) return openaiError(res, 404, `接入点 ${slug} 不存在或已停用`, 'invalid_request_error', 'app_not_found');
    if (!['passthrough', 'both'].includes(app.mode)) {
      return openaiError(res, 403, '该接入点未开启透传模式', 'permission_error', 'mode_disabled');
    }
    apiKey = pickKey(req, body);
  }

  if (rateLimitHit(app)) {
    return openaiError(res, 429, '请求过于频繁，已触发接入点限流', 'rate_limit_error', 'rate_limited');
  }

  const messages = Array.isArray(body?.messages) ? body.messages : null;
  if (!messages || !messages.length) {
    return openaiError(res, 400, 'messages 不能为空', 'invalid_request_error', 'messages_required');
  }

  const upstream = resolveUpstream(app, req.headers['x-pg-upstream']);
  const rawModel = body.model || upstream?.default_model || 'mock-model';
  const modelMap = parseJson(app.model_map, {});
  const model = modelMap[rawModel] || rawModel;

  const vars = {
    ...parseJson(req.headers['x-pg-vars'], {}),
    ...parseJson(body?.pg_vars, {}),
  };
  const strategy = body?.pg_strategy === 'replace' ? 'replace' : 'merge';
  const clientChannels = parseJson(body?.pg_channels ?? req.headers['x-pg-channels'], []);
  const channels = channelsOf(app, clientChannels);

  const injection = await injectPrompt({
    app,
    channels,
    model,
    messages,
    vars,
    req: { ip },
    strategy,
  });

  // 透传模式必须由客户端提供 key；没有 key 且上游也未配置时才走 Mock
  const upstreamKey = apiKey || (upstream ? decrypt(upstream.api_key_enc || '') : '');
  const useMock = !upstreamKey || isMockUpstream(upstream, upstreamKey);

  if (mode === 'passthrough' && !apiKey && !useMock && upstream?.protocol !== 'mock') {
    return openaiError(
      res,
      401,
      '透传模式需要在 Authorization: Bearer <上游Key> 或 X-Upstream-Key 中携带上游密钥',
      'authentication_error',
      'upstream_key_required'
    );
  }

  const meta = {
    app_id: app.id,
    app_name: app.name,
    mode,
    model,
    ip,
    channels: injection.channels.map((c) => `${c.name}(${c.count})`),
    injected: injection.injected.map((i) => ({ name: i.name, channel: i.channel, chars: i.chars })),
    injected_chars: injection.injectedChars,
    preview: String(injection.messages.find((m) => m.role === 'user')?.content ?? '').slice(0, 200),
  };

  const headers = {
    'X-PG-App': app.slug,
    'X-PG-Mode': mode,
    'X-PG-Model': model,
    'X-PG-Injected': String(injection.injected.length),
    'X-PG-Injected-Chars': String(injection.injectedChars),
    'X-PG-Channels': encodeURIComponent(injection.channels.map((c) => c.name).join(',')),
  };

  const wantStream = !!body.stream;

  if (useMock) {
    const result = mockReply({ model, messages: injection.messages, injected: injection.injected, appName: app.name });
    result.usage.total_tokens = result.usage.prompt_tokens + result.usage.completion_tokens;
    if (wantStream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...headers });
      for await (const chunk of mockStream(result)) res.write(chunk);
      res.end();
    } else {
      json(res, 200, result, headers);
    }
    writeLog({ ...meta, status: 200, latency_ms: Date.now() - started, prompt_tokens: result.usage.prompt_tokens, completion_tokens: result.usage.completion_tokens });
    return;
  }

  const out = await forwardChat({ upstream, apiKey: upstreamKey, model, messages: injection.messages, payload: { ...body, stream: wantStream } });

  if (out.stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...headers,
    });
    try {
      for await (const chunk of out.stream) res.write(chunk);
    } catch (err) {
      res.write(`data: ${JSON.stringify({ error: { message: `流中断：${err.message}` } })}\n\n`);
    }
    res.end();
    writeLog({ ...meta, status: 200, latency_ms: Date.now() - started });
    return;
  }

  if (out.error) {
    writeLog({ ...meta, status: out.status, latency_ms: Date.now() - started, error: out.error });
    return openaiError(res, out.status >= 400 ? out.status : 502, out.error, 'upstream_error');
  }

  const usage = out.json?.usage;
  writeLog({
    ...meta,
    status: 200,
    latency_ms: Date.now() - started,
    prompt_tokens: usage?.prompt_tokens || 0,
    completion_tokens: usage?.completion_tokens || 0,
  });
  json(res, 200, out.json, headers);
}

/* --------------------------- Responses API 支持 --------------------------- */

/*
 * Responses API 与 Chat Completions 的语义差异（按 OpenAI 官方文档 / Codex CLI 行为）：
 *  - `instructions` 是插入上下文的 system/developer 消息，且与 previous_response_id 连用时不会继承上一轮。
 *  - `input` 是 string 或 Item 数组；数组里除 user/assistant 消息外，还包含 reasoning、function_call、
 *    function_call_output、custom_tool_call(_output)、additional_tools、compaction 等非消息项。
 *  - Codex CLI 把基础指令放在 input 的首条 developer 消息（不是 instructions）；并且用 store:false + stream:true。
 *  - 远程压缩：旧版 `POST /v1/responses/compact`；新版在 /v1/responses 的 input 里带 `compaction_trigger`。
 * 因此这里只做两件事：
 *  1) 只按注入规则改写 system 层（instructions，以及 input 前导的 developer/system 项）；
 *     其余 input 项（reasoning/工具调用/压缩态/encrypted_content 等）逐项原样保留，不重排、不合并、不改 role。
 *  2) 原样透传上游响应与响应头；压缩请求（compact 端点或 compaction_trigger）不做注入。
 */

const RESP_SYSTEM_ROLES = new Set(['system', 'developer']);
const RESP_PREFIX_TYPES = new Set(['additional_tools', 'compaction', 'context_compaction']);

const emptyInjection = () => ({
  channels: [],
  injected: [],
  injectedChars: 0,
  warnings: [],
  prependBlock: '',
  appendBlock: '',
  injectedBlock: '',
});

/** 只读提取 input 里的消息，用于变量渲染（last_user_message 等），不回写 */
function collectResponseMessages(input) {
  const messages = [];
  if (typeof input === 'string') {
    if (input) messages.push({ role: 'user', content: input });
    return messages;
  }
  if (!Array.isArray(input)) return messages;
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.role === 'string' && (item.type === 'message' || item.type === undefined)) {
      messages.push({ role: item.role, content: item.content ?? '' });
    } else if (item.type === 'message' && typeof item.role === 'string') {
      messages.push({ role: item.role, content: item.content ?? '' });
    } else if (/function_call_output$|custom_tool_call_output$|local_shell_call_output$/.test(String(item.type || ''))) {
      const out = item.output;
      messages.push({ role: 'tool', content: typeof out === 'string' ? out : textOf(out) });
    }
  }
  return messages;
}

/** instructions 可以是 string 或 EasyInputMessage/Item 数组 */
function responseInstructionsText(instructions) {
  if (typeof instructions === 'string') return instructions;
  if (!Array.isArray(instructions)) return '';
  return instructions
    .map((it) => {
      if (typeof it === 'string') return it;
      if (it && typeof it === 'object') return textOf(it.content ?? it.text ?? '');
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function hasInstructions(instructions) {
  if (instructions == null) return false;
  if (typeof instructions === 'string') return instructions.trim() !== '';
  if (Array.isArray(instructions)) return instructions.length > 0;
  return String(instructions).trim() !== '';
}

/** 生成一条标准 developer 消息项（不使用 system role：Codex/ChatGPT 计划预览接口明确拒绝显式 system 项） */
function developerItem(text) {
  return { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] };
}

function isResponseSystemItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (RESP_SYSTEM_ROLES.has(item.role)) return true;
  return RESP_PREFIX_TYPES.has(item.type);
}

/** 透传 Codex/OpenAI 客户端里对语义有意义的头（鉴权头由网关注入，不在此列） */
function clientResponsesHeaders(reqHeaders) {
  const allow = new Set(['openai-beta', 'originator', 'session_id', 'conversation_id', 'x-client-request-id']);
  const out = {};
  for (const [key, value] of Object.entries(reqHeaders || {})) {
    const k = key.toLowerCase();
    if (allow.has(k) || k.startsWith('x-codex-')) out[k] = value;
  }
  return out;
}

function hasCompactionTrigger(body) {
  return (
    Array.isArray(body?.input) &&
    body.input.some((it) => it && typeof it === 'object' && it.type === 'compaction_trigger')
  );
}

/**
 * 将注入结果写回 Responses 请求体，保持原始结构语义：
 *  - prepend 提示词排在所有原始 system/developer 指导之前；
 *  - append 提示词排在原始 instructions 与前导 developer 消息（Codex 基础指令所在位置）之后；
 *  - 不动任何非 system 层的 input 项；原 instructions 的类型（string / 数组）保持不变。
 */
function applyResponsesInjection({ body, injection, strategy }) {
  const prepend = injection.prependBlock || '';
  const append = injection.appendBlock || '';
  const injectedBlock = injection.injectedBlock || '';
  const payload = { ...body };

  if (strategy === 'replace') {
    if (injectedBlock) payload.instructions = injectedBlock;
    else delete payload.instructions;
    if (Array.isArray(body.input)) {
      const kept = body.input.filter(
        (it) => !(it && typeof it === 'object' && RESP_SYSTEM_ROLES.has(it.role) && (it.type === 'message' || it.type === undefined))
      );
      if (kept.length !== body.input.length) payload.input = kept;
    }
    return payload;
  }

  if (!prepend && !append) return payload;

  const origInstr = body.instructions;
  const instrPresent = hasInstructions(origInstr);

  // input 数组：前导 system/developer 块（Codex 的 base_instructions 就在这里）
  let inputItems = Array.isArray(body.input) ? [...body.input] : null;
  let prefixLen = 0;
  if (inputItems) {
    while (prefixLen < inputItems.length && isResponseSystemItem(inputItems[prefixLen])) prefixLen += 1;
  }
  const hasPrefix = prefixLen > 0;

  if (!instrPresent && !hasPrefix) {
    // 完全没有原始 system：prepend + append 合并成顶层 instructions（标准注入位）
    payload.instructions = [prepend, append].filter(Boolean).join('\n\n');
    return payload;
  }

  if (instrPresent) {
    if (typeof origInstr === 'string') {
      const parts = [prepend, origInstr];
      // 没有前导 developer 项时，append 直接接在 instructions 之后
      if (append && !hasPrefix) parts.push(append);
      payload.instructions = parts.filter(Boolean).join('\n\n');
    } else if (Array.isArray(origInstr)) {
      const arr = [...origInstr];
      if (prepend) arr.unshift(developerItem(prepend));
      if (append && !hasPrefix) arr.push(developerItem(append));
      payload.instructions = arr;
    } else {
      const parts = [prepend, responseInstructionsText(origInstr)];
      if (append && !hasPrefix) parts.push(append);
      payload.instructions = parts.filter(Boolean).join('\n\n');
    }
  } else {
    delete payload.instructions;
  }

  const needPrependInInput = !instrPresent && !!prepend;
  const needAppendInInput = !!append && hasPrefix;

  if (needPrependInInput || needAppendInInput) {
    if (!inputItems) {
      // input 为 string 时等价转换成一条 user 消息项，仅在有注入需要时发生
      inputItems = typeof body.input === 'string' && body.input ? [{ role: 'user', content: body.input }] : [];
    }
    let insertAt = hasPrefix ? prefixLen : 0;
    if (needPrependInInput) {
      inputItems.unshift(developerItem(prepend));
      if (hasPrefix) insertAt += 1;
    }
    if (needAppendInInput) {
      inputItems.splice(insertAt, 0, developerItem(append));
    }
    payload.input = inputItems;
  }

  return payload;
}

/** 从上游响应头中挑出可透传的字段（去掉逐跳头、编码/长度类以及网关自己的 CORS/内容类型） */
function passUpstreamHeaders(src) {
  const out = {};
  if (!src || typeof src.forEach !== 'function') return out;
  const skip = new Set([
    'content-length',
    'content-encoding',
    'transfer-encoding',
    'connection',
    'keep-alive',
    'te',
    'trailer',
    'upgrade',
    'content-type',
    'set-cookie',
  ]);
  src.forEach((value, key) => {
    const k = String(key).toLowerCase();
    if (skip.has(k) || k.startsWith('access-control-')) return;
    out[k] = value;
  });
  return out;
}

/** 用完整 Response 对象合成 Codex 可解析的 SSE（response.created → output_item.done → response.completed） */
function emitSseResponse(res, response, headers) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...headers,
  });
  res.flushHeaders?.();
  const created = { ...response, status: 'in_progress', output: [], completed_at: null, usage: null };
  res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: created })}\n\n`);
  (Array.isArray(response.output) ? response.output : []).forEach((item, output_index) => {
    res.write(
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index, item })}\n\n`
    );
  });
  res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

/** 构造符合 Responses API schema 的标准 response 对象（Mock 与 SSE 合成都用） */
function buildResponseObject({ model, text, mock = false }) {
  const now = Math.floor(Date.now() / 1000);
  const msgId = `msg_${mock ? 'mock_' : ''}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const inputTokens = 8;
  const outputTokens = Math.max(1, Math.ceil(text.length / 1.7));
  return {
    id: `resp_${mock ? 'mock_' : ''}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    object: 'response',
    created_at: now,
    status: 'completed',
    background: false,
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    max_tool_calls: null,
    model,
    output: [
      {
        type: 'message',
        id: msgId,
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    ],
    parallel_tool_calls: true,
    previous_response_id: null,
    prompt_cache_key: null,
    prompt_cache_retention: null,
    reasoning: { effort: null, summary: null },
    safety_identifier: null,
    service_tier: 'default',
    store: false,
    temperature: 1.0,
    text: { format: { type: 'text' } },
    tool_choice: 'auto',
    tools: [],
    top_logprobs: 0,
    top_p: 1.0,
    truncation: 'disabled',
    usage: {
      input_tokens: inputTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: outputTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: inputTokens + outputTokens,
    },
    metadata: {},
  };
}

/**
 * POST /v1/responses | /v1/responses/compact | /pt/:slug/v1/responses[/compact]
 * opts.compact: 走 /responses/compact（旧版 Codex 远程压缩，一元请求）
 */
export async function handleResponses({ mode, slug, body, req, res, compact = false }) {
  const started = Date.now();
  const ip = req.socket.remoteAddress || '';
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  let app = null;
  let apiKey = '';
  if (mode === 'relay') {
    app = findAppByKey(bearer) || findAppByKey(req.headers['x-pg-key']);
    if (!app) {
      return openaiError(
        res,
        401,
        '无效的平台密钥。中转模式请使用控制台签发的 pg_ 开头密钥作为 Bearer Token。',
        'authentication_error',
        'invalid_api_key'
      );
    }
    if (!['relay', 'both'].includes(app.mode)) {
      return openaiError(res, 403, '该接入点未开启中转模式', 'permission_error', 'mode_disabled');
    }
    apiKey = req.headers['x-upstream-key'] || '';
  } else {
    app = db.prepare('SELECT * FROM apps WHERE slug = ? AND enabled = 1').get(slug);
    if (!app) return openaiError(res, 404, `接入点 ${slug} 不存在或已停用`, 'invalid_request_error', 'app_not_found');
    if (!['passthrough', 'both'].includes(app.mode)) {
      return openaiError(res, 403, '该接入点未开启透传模式', 'permission_error', 'mode_disabled');
    }
    apiKey = pickKey(req, body);
  }

  if (rateLimitHit(app)) {
    return openaiError(res, 429, '请求过于频繁，已触发接入点限流', 'rate_limit_error', 'rate_limited');
  }

  // Responses 语义下 input 可与 previous_response_id / conversation / prompt 搭配；仅在三者都没有时判空
  const hasInput =
    typeof body?.input === 'string'
      ? body.input.length > 0
      : Array.isArray(body?.input)
        ? body.input.length > 0
        : body?.input != null;
  const hasContinuation = !!body?.previous_response_id || !!body?.conversation || !!body?.prompt;
  if (!hasInput && !hasContinuation) {
    return openaiError(res, 400, 'input 不能为空', 'invalid_request_error', 'input_required');
  }

  const upstream = resolveUpstream(app, req.headers['x-pg-upstream']);
  if (upstream?.protocol === 'anthropic') {
    return openaiError(res, 400, '该上游协议为 anthropic，不支持 Responses API，请改用 /v1/chat/completions', 'invalid_request_error', 'protocol_unsupported');
  }
  const rawModel = body.model || upstream?.default_model || 'mock-model';
  const modelMap = parseJson(app.model_map, {});
  const model = modelMap[rawModel] || rawModel;

  // 压缩请求不注入：旧版 compact 端点，以及新版 input 内携带 compaction_trigger 的请求
  const skipInjection = compact || hasCompactionTrigger(body);
  const vars = {
    ...parseJson(req.headers['x-pg-vars'], {}),
    ...parseJson(body?.pg_vars, {}),
  };
  const strategy = body?.pg_strategy === 'replace' ? 'replace' : 'merge';
  const clientChannels = parseJson(body?.pg_channels ?? req.headers['x-pg-channels'], []);
  const channels = channelsOf(app, clientChannels);

  let injection = emptyInjection();
  if (!skipInjection) {
    const viewMessages = collectResponseMessages(body.input);
    const instrText = responseInstructionsText(body.instructions);
    const pseudoMessages = [
      ...(instrText ? [{ role: 'system', content: instrText }] : []),
      ...viewMessages,
    ];
    injection = await injectPrompt({
      app,
      channels,
      model,
      messages: pseudoMessages,
      vars,
      req: { ip },
      strategy,
    });
  }

  // 无论是否注入，都要剥离网关私有字段；其余字段原样保留
  const payload = compact
    ? { ...body, model }
    : applyResponsesInjection({ body: { ...body, model }, injection, strategy });
  delete payload.pg_vars;
  delete payload.pg_channels;
  delete payload.pg_strategy;
  delete payload.upstream_key;

  const upstreamKey = apiKey || (upstream ? decrypt(upstream.api_key_enc || '') : '');
  const useMock = !upstreamKey || isMockUpstream(upstream, upstreamKey);
  if (mode === 'passthrough' && !apiKey && !useMock && upstream?.protocol !== 'mock') {
    return openaiError(
      res,
      401,
      '透传模式需要在 Authorization: Bearer <上游Key> 或 X-Upstream-Key 中携带上游密钥',
      'authentication_error',
      'upstream_key_required'
    );
  }

  const meta = {
    app_id: app.id,
    app_name: app.name,
    mode,
    model,
    ip,
    channels: injection.channels.map((c) => `${c.name}(${c.count})`),
    injected: injection.injected.map((i) => ({ name: i.name, channel: i.channel, chars: i.chars })),
    injected_chars: injection.injectedChars,
    preview: String([...collectResponseMessages(body.input)].reverse().find((m) => m.role === 'user')?.content ?? '').slice(0, 200),
  };
  const pgHeaders = {
    'X-PG-App': app.slug,
    'X-PG-Mode': mode,
    'X-PG-Model': model,
    'X-PG-Injected': String(injection.injected.length),
    'X-PG-Injected-Chars': String(injection.injectedChars),
    'X-PG-Channels': encodeURIComponent(injection.channels.map((c) => c.name).join(',')),
  };
  const wantStream = !!body.stream && !compact;

  if (useMock) {
    const text = compact
      ? '【Mock 上游】压缩请求已接收；配置真实上游 Key 后由上游处理。'
      : `【Mock 上游 · ${model}】Responses API 已接收；注入 ${injection.injected.length} 条（${injection.injectedChars} 字符）。配置真实上游 Key 后可获得模型输出。`;
    const response = buildResponseObject({ model, text, mock: true });
    if (wantStream) {
      emitSseResponse(res, response, pgHeaders);
    } else {
      json(res, 200, response, pgHeaders);
    }
    writeLog({
      ...meta,
      status: 200,
      latency_ms: Date.now() - started,
      prompt_tokens: response.usage.input_tokens,
      completion_tokens: response.usage.output_tokens,
    });
    return;
  }

  const out = await forwardResponses({
    upstream,
    apiKey: upstreamKey,
    payload,
    compact,
    extraHeaders: clientResponsesHeaders(req.headers),
  });
  const upstreamHeaders = passUpstreamHeaders(out.headers);

  if (out.stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...upstreamHeaders,
      ...pgHeaders,
    });
    res.flushHeaders?.();
    try {
      for await (const chunk of out.stream) res.write(chunk);
    } catch (err) {
      res.write(
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'server_error', message: `流中断：${err.message}` } })}\n\n`
      );
    }
    res.end();
    writeLog({ ...meta, status: 200, latency_ms: Date.now() - started });
    return;
  }

  if (out.error) {
    writeLog({ ...meta, status: out.status, latency_ms: Date.now() - started, error: out.error });
    return openaiError(res, out.status >= 400 ? out.status : 502, out.error, 'upstream_error');
  }

  const usage = out.json?.usage;
  const usageLog = {
    ...meta,
    status: 200,
    latency_ms: Date.now() - started,
    prompt_tokens: usage?.input_tokens || 0,
    completion_tokens: usage?.output_tokens || 0,
  };

  // 客户端要 SSE，但上游忽略了 stream 直接返回完整 JSON：合成标准 SSE 事件序列
  if (wantStream && out.json && Array.isArray(out.json.output)) {
    emitSseResponse(res, out.json, { ...upstreamHeaders, ...pgHeaders });
    writeLog(usageLog);
    return;
  }

  json(res, 200, out.json, { ...upstreamHeaders, ...pgHeaders });
  writeLog(usageLog);
}

/** GET /v1/models：返回接入点可用模型 */
export function listModels(req, res, mode, slug) {
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const app = mode === 'relay' ? findAppByKey(bearer) : db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug);
  const upstream = app ? resolveUpstream(app) : null;
  const models = parseJson(upstream?.models, []);
  json(res, 200, {
    object: 'list',
    data: models.map((id) => ({ id, object: 'model', created: 1700000000, owned_by: upstream?.name || 'promptgate' })),
  });
}
