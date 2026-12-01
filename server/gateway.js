import { db, pruneLogs } from './db.js';
import { decrypt, nowIso, sha256, uid } from './secret.js';
import { injectPrompt } from './injector.js';
import { forwardChat, isMockUpstream, mockReply, mockStream } from './proxy.js';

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
