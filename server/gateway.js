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

/**
 * 把 Responses 请求体拆成「等价 messages」供注入引擎复用，并保留可回写的 input。
 * 注入只改 system（对应 Responses 的 instructions），所以 input 里的非 system 项保持原样。
 */
function responsesToParts(body) {
  const sysParts = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) sysParts.push(body.instructions);
  else if (Array.isArray(body.instructions)) {
    const t = textOf(body.instructions);
    if (t.trim()) sysParts.push(t);
  }

  const messages = [];
  let input = body.input;
  if (typeof input === 'string') {
    if (input) messages.push({ role: 'user', content: input });
  } else if (input && !Array.isArray(input)) {
    input = [input];
  }
  if (Array.isArray(input)) {
    const clean = [];
    for (const item of input) {
      if (item && typeof item === 'object' && (item.role === 'system' || item.role === 'developer')) {
        const t = textOf(item.content);
        if (t) sysParts.push(t);
        continue;
      }
      clean.push(item);
      if (item && typeof item === 'object') {
        if (item.role) messages.push({ role: item.role, content: item.content ?? item.text ?? '' });
        else if (item.type === 'function_call_output') {
          messages.push({ role: 'tool', content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? '') });
        }
      }
    }
    input = clean;
  }
  if (sysParts.length) messages.unshift({ role: 'system', content: sysParts.join('\n\n') });
  return { messages, input };
}

/**
 * POST /v1/responses 或 /pt/:slug/v1/responses
 * 提示词注入后原样转发到上游 /responses；协议为 anthropic 的上游不支持。
 */
export async function handleResponses({ mode, slug, body, req, res }) {
  const started = Date.now();
  const ip = req.socket.remoteAddress || '';
  const auth = req.headers.authorization || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';

  let app = null;
  let apiKey = '';
  if (mode === 'relay') {
    app = findAppByKey(bearer) || findAppByKey(req.headers['x-pg-key']);
    if (!app) {
      return openaiError(res, 401, '无效的平台密钥。中转模式请使用控制台签发的 pg_ 开头密钥作为 Bearer Token。', 'authentication_error', 'invalid_api_key');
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

  const hasInput = typeof body?.input === 'string' ? body.input.length > 0 : Array.isArray(body?.input) && body.input.length > 0;
  if (!hasInput) return openaiError(res, 400, 'input 不能为空', 'invalid_request_error', 'input_required');

  const upstream = resolveUpstream(app, req.headers['x-pg-upstream']);
  if (upstream?.protocol === 'anthropic') {
    return openaiError(res, 400, '该上游协议为 anthropic，不支持 Responses API，请改用 /v1/chat/completions', 'invalid_request_error', 'protocol_unsupported');
  }
  const rawModel = body.model || upstream?.default_model || 'mock-model';
  const modelMap = parseJson(app.model_map, {});
  const model = modelMap[rawModel] || rawModel;

  const parts = responsesToParts({ ...body, model });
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
    messages: parts.messages,
    vars,
    req: { ip },
    strategy,
  });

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

  const injectedSystem = injection.messages.find((m) => m.role === 'system')?.content || '';
  const payload = { ...body, model, input: parts.input };
  if (injectedSystem) payload.instructions = injectedSystem;
  else delete payload.instructions;
  delete payload.pg_vars;
  delete payload.pg_channels;
  delete payload.pg_strategy;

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
    const text = `【Mock 上游 · ${model}】Responses API 已接收；注入 ${injection.injected.length} 条（${injection.injectedChars} 字符）。配置真实上游 Key 后可获得模型输出。`;
    if (wantStream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', ...headers });
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: `resp_mock_${Date.now()}`, object: 'response', model, status: 'completed', output: [] } })}\n\n`);
      res.end();
    } else {
      json(res, 200, {
        id: `resp_mock_${Date.now()}`,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        model,
        status: 'completed',
        output: [{ type: 'message', id: `msg_mock_${Date.now()}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }],
        promptgate: { mock: true },
      }, headers);
    }
    writeLog({ ...meta, status: 200, latency_ms: Date.now() - started });
    return;
  }

  const out = await forwardResponses({ upstream, apiKey: upstreamKey, payload });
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
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { message: `流中断：${err.message}` } })}\n\n`);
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
    prompt_tokens: usage?.input_tokens || 0,
    completion_tokens: usage?.output_tokens || 0,
  });
  json(res, 200, out.json, headers);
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
