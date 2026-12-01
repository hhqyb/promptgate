import fs from 'node:fs';
import { ADMIN_PASSWORD, TOKEN_TTL_MS } from './config.js';
import { db } from './db.js';
import { decrypt, encrypt, generateAppKey, nowIso, sha256, signToken, uid, verifyToken } from './secret.js';
import { injectPrompt } from './injector.js';
import { forwardChat, isMockUpstream, mockReply, modelsEndpoint, parseModels, upstreamKeyOf } from './proxy.js';

const parse = (v, fb) => {
  if (v == null) return fb;
  if (typeof v === 'object') return v;
  try {
    return JSON.parse(v);
  } catch {
    return fb;
  }
};

const json = (res, status, obj) => {
  const body = JSON.stringify(obj ?? {});
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
};
const ok = (res, data = {}) => json(res, 200, { ok: true, ...data });
const fail = (res, status, message) => json(res, status, { ok: false, error: message });

const CHANNEL_TYPES = ['builtin', 'http', 'file', 'webhook'];

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

/* ------------------------------ 鉴权 ------------------------------ */

function requireAdmin(req, res) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const payload = verifyToken(token);
  if (!payload) {
    fail(res, 401, '未登录或登录已过期');
    return false;
  }
  return true;
}

/* ------------------------------ 序列化 ------------------------------ */

const serializeChannel = (row, withPrompts = false) => {
  const channel = {
    ...row,
    config: parse(row.config, {}),
    enabled: !!row.enabled,
    prompt_count: db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE channel_id = ?').get(row.id).n,
  };
  if (withPrompts) {
    channel.prompts = db
      .prepare('SELECT * FROM prompts WHERE channel_id = ? ORDER BY priority ASC, created_at ASC')
      .all(row.id)
      .map(serializePrompt);
  }
  return channel;
};

const serializePrompt = (row) => ({
  ...row,
  enabled: !!row.enabled,
  variables: parse(row.variables, []),
});

const serializeUpstream = (row) => {
  const key = row.api_key_enc ? decrypt(row.api_key_enc) : '';
  return {
    ...row,
    api_key_enc: undefined,
    api_key_masked: key ? `${key.slice(0, 6)}••••${key.slice(-4)}` : '',
    has_key: !!key,
    models: parse(row.models, []),
    enabled: !!row.enabled,
  };
};

const serializeApp = (row) => {
  const upstream = db.prepare('SELECT name FROM upstreams WHERE id = ?').get(row.upstream_id);
  const channelIds = parse(row.channel_ids, []);
  const channels = channelIds
    .map((id) => db.prepare('SELECT id,name FROM channels WHERE id = ?').get(id))
    .filter(Boolean);
  return {
    ...row,
    key_enc: undefined,
    key: row.key_enc ? decrypt(row.key_enc) : '',
    channel_ids: channelIds,
    channel_names: channels.map((c) => c.name),
    model_map: parse(row.model_map, {}),
    upstream_name: upstream?.name || '',
    enabled: !!row.enabled,
    allow_client_channels: !!row.allow_client_channels,
  };
};

/* ------------------------------ 各模块 ------------------------------ */

const handlers = {
  /* 登录 */
  'POST /api/auth/login': (req, res, url, body) => {
    if (body?.password !== ADMIN_PASSWORD) return fail(res, 401, '口令错误');
    return ok(res, { token: signToken({ role: 'admin' }, TOKEN_TTL_MS), ttl: TOKEN_TTL_MS });
  },

  'GET /api/auth/me': (req, res) => ok(res, { role: 'admin', authed: true }),

  /* 总览 */
  'GET /api/overview': (req, res) => {
    const logs = db.prepare('SELECT * FROM logs ORDER BY ts DESC LIMIT 3000').all();
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const recent = logs.filter((l) => new Date(l.ts).getTime() > dayAgo);
    const success = logs.filter((l) => l.status === 200).length;

    const channelHits = new Map();
    for (const log of logs) {
      for (const name of parse(log.channels, [])) {
        const key = String(name).replace(/\(\d+\)$/, '');
        channelHits.set(key, (channelHits.get(key) || 0) + 1);
      }
    }

    const buckets = new Array(12).fill(0);
    const now = Date.now();
    for (const log of logs) {
      const diff = Math.floor((now - new Date(log.ts).getTime()) / 3600000);
      if (diff >= 0 && diff < 12) buckets[11 - diff] += 1;
    }

    const counts = {
      apps: db.prepare('SELECT COUNT(*) AS n FROM apps').get().n,
      channels: db.prepare('SELECT COUNT(*) AS n FROM channels WHERE enabled = 1').get().n,
      prompts: db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE enabled = 1').get().n,
      upstreams: db.prepare('SELECT COUNT(*) AS n FROM upstreams').get().n,
    };

    return ok(res, {
      stats: {
        requests: logs.length,
        requests24h: recent.length,
        successRate: logs.length ? Math.round((success / logs.length) * 1000) / 10 : 100,
        avgLatency: logs.length ? Math.round(logs.reduce((n, l) => n + (l.latency_ms || 0), 0) / logs.length) : 0,
        injectedChars: logs.reduce((n, l) => n + (l.injected_chars || 0), 0),
        tokens: logs.reduce((n, l) => n + (l.prompt_tokens || 0) + (l.completion_tokens || 0), 0),
      },
      counts,
      channelHits: [...channelHits.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      buckets,
      recent: logs.slice(0, 12).map((l) => ({ ...l, channels: parse(l.channels, []) })),
    });
  },

  /* 通道 */
  'GET /api/channels': (req, res) => {
    const rows = db.prepare('SELECT * FROM channels ORDER BY priority ASC, created_at ASC').all();
    return ok(res, { data: rows.map((r) => serializeChannel(r)) });
  },

  'POST /api/channels': (req, res, url, body) => {
    if (!body?.name) return fail(res, 400, '通道名称必填');
    const type = CHANNEL_TYPES.includes(body.type) ? body.type : 'builtin';
    const id = uid('ch');
    const t = nowIso();
    db.prepare(
      `INSERT INTO channels (id,name,type,description,priority,enabled,config,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      body.name,
      type,
      body.description || '',
      Number(body.priority) || 100,
      body.enabled === false ? 0 : 1,
      JSON.stringify(body.config || {}),
      t,
      t
    );
    return ok(res, { data: serializeChannel(db.prepare('SELECT * FROM channels WHERE id = ?').get(id)) });
  },

  /* 提示词 */
  'GET /api/prompts': (req, res, url) => {
    const channelId = url.searchParams.get('channel_id');
    const rows = channelId
      ? db.prepare('SELECT * FROM prompts WHERE channel_id = ? ORDER BY priority ASC').all(channelId)
      : db.prepare('SELECT * FROM prompts ORDER BY channel_id, priority ASC').all();
    const channels = db.prepare('SELECT id,name FROM channels').all();
    const map = new Map(channels.map((c) => [c.id, c.name]));
    return ok(res, { data: rows.map((r) => ({ ...serializePrompt(r), channel_name: map.get(r.channel_id) || '已删除通道' })) });
  },

  'POST /api/prompts': (req, res, url, body) => {
    if (!body?.channel_id || !body?.name) return fail(res, 400, '所属通道与名称必填');
    const id = uid('pm');
    const t = nowIso();
    db.prepare(
      `INSERT INTO prompts (id,channel_id,name,description,content,position,priority,variables,model_filter,version,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      body.channel_id,
      body.name,
      body.description || '',
      body.content || '',
      body.position === 'prepend' ? 'prepend' : 'append',
      Number(body.priority) || 100,
      JSON.stringify(body.variables || []),
      body.model_filter || '',
      1,
      body.enabled === false ? 0 : 1,
      t,
      t
    );
    return ok(res, { data: serializePrompt(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id)) });
  },

  'POST /api/prompts/preview': (req, res, url, body) => {
    if (!body?.content && !body?.prompt_id) return fail(res, 400, '缺少提示词内容');
    const row = body.prompt_id ? db.prepare('SELECT * FROM prompts WHERE id = ?').get(body.prompt_id) : null;
    const content = body.content ?? row?.content ?? '';
    const messages = body.messages || [{ role: 'user', content: '示例问题' }];
    const app = body.app_id ? db.prepare('SELECT * FROM apps WHERE id = ?').get(body.app_id) : null;
    const channel = row ? db.prepare('SELECT * FROM channels WHERE id = ?').get(row.channel_id) : null;
    const channelIds = body.channel_ids || (channel ? [channel.id] : []);
    const channels = channelIds
      .map((id) => db.prepare('SELECT * FROM channels WHERE id = ?').get(id))
      .filter(Boolean)
      .map((c) => ({ ...c, config: parse(c.config, {}) }));

    return { __async: true, run: async () => {      const result = await injectPrompt({
        app: app ? { name: app.name, slug: app.slug, id: app.id } : { name: '预览应用', slug: 'preview' },
        channels,
        model: body.model || 'deepseek-chat',
        messages,
        vars: body.vars || {},
        req: { ip: '127.0.0.1' },
      });
      return ok(res, { messages: result.messages, injected: result.injected, warnings: result.warnings });
    }};
  },

  /* 上游 */
  'GET /api/upstreams': (req, res) => {
    const rows = db.prepare('SELECT * FROM upstreams ORDER BY created_at ASC').all();
    return ok(res, { data: rows.map(serializeUpstream) });
  },

  /* 拉取上游可用模型：填写 Base URL 与 Key 后，直接从 /models 取列表 */
  'POST /api/upstreams/models': (req, res, url, body) => {
    return {
      __async: true,
      run: async () => {
        const baseUrl = (body?.base_url || '').trim();
        if (!baseUrl) return fail(res, 400, '请先填写 Base URL');
        const protocol = body?.protocol === 'anthropic' ? 'anthropic' : 'openai';

        let apiKey = (body?.api_key || '').trim();
        if (!apiKey && body?.upstream_id) {
          const row = db.prepare('SELECT * FROM upstreams WHERE id = ?').get(body.upstream_id);
          if (row) apiKey = upstreamKeyOf(row);
        }
        if (!apiKey) return fail(res, 400, '请先填写 API Key');

        const headers =
          protocol === 'anthropic'
            ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', Accept: 'application/json' }
            : { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' };

        const primary = modelsEndpoint({ base_url: baseUrl, protocol });
        const candidates = [primary];
        // 兼容 one-api / new-api 这类把 /models 挂在根路径的网关
        if (/\/v1\/models$/.test(primary)) candidates.push(primary.replace(/\/v1\/models$/, '/models'));

        const attempt = async (target) => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 15000);
          try {
            const r = await fetch(target, { headers, signal: ctrl.signal });
            const text = await r.text();
            return { status: r.status, text };
          } finally {
            clearTimeout(timer);
          }
        };

        try {
          let last = null;
          for (const target of candidates) {
            const out = await attempt(target);
            last = { ...out, target };
            if (out.status === 404 && candidates.indexOf(target) === 0) continue;
            break;
          }
          if (last.status === 401 || last.status === 403) {
            return fail(res, 400, `密钥被上游拒绝（HTTP ${last.status}），请检查 API Key 是否正确`);
          }
          if (last.status >= 400) {
            return fail(res, 400, `上游返回 HTTP ${last.status}：${last.text.slice(0, 200)}`);
          }
          let data;
          try {
            data = JSON.parse(last.text);
          } catch {
            return fail(res, 400, '上游返回的不是 JSON，该地址可能不是 OpenAI 兼容接口');
          }
          const models = parseModels(data);
          if (!models.length) return fail(res, 400, '上游未返回任何模型');
          return ok(res, { models, endpoint: last.target });
        } catch (err) {
          if (err.name === 'AbortError') return fail(res, 400, '拉取超时（15s），请检查网络或 Base URL');
          let host = baseUrl;
          try {
            host = new URL(baseUrl).host;
          } catch {
            /* 保留原文 */
          }
          return fail(res, 400, `无法连接 ${host}（${err.cause?.code || err.message}）`);
        }
      },
    };
  },

  'POST /api/upstreams': (req, res, url, body) => {
    if (!body?.name || !body?.base_url) return fail(res, 400, '名称与 Base URL 必填');
    const id = uid('up');
    const t = nowIso();
    db.prepare(
      `INSERT INTO upstreams (id,name,base_url,protocol,api_key_enc,models,default_model,timeout_ms,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      body.name,
      body.base_url,
      body.protocol || 'openai',
      body.api_key ? encrypt(body.api_key) : '',
      JSON.stringify(body.models || []),
      body.default_model || '',
      Number(body.timeout_ms) || 120000,
      body.enabled === false ? 0 : 1,
      t,
      t
    );
    return ok(res, { data: serializeUpstream(db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id)) });
  },

  /* 接入点 */
  'GET /api/apps': (req, res) => {
    const rows = db.prepare('SELECT * FROM apps ORDER BY created_at ASC').all();
    return ok(res, { data: rows.map(serializeApp) });
  },

  'POST /api/apps': (req, res, url, body) => {
    if (!body?.name || !body?.slug) return fail(res, 400, '名称与 slug 必填');
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(body.slug)) return fail(res, 400, 'slug 只能包含小写字母、数字与短横线');
    if (db.prepare('SELECT id FROM apps WHERE slug = ?').get(body.slug)) return fail(res, 409, 'slug 已存在');
    const id = uid('app');
    const key = generateAppKey();
    const t = nowIso();
    db.prepare(
      `INSERT INTO apps (id,slug,name,mode,key_hash,key_enc,key_prefix,upstream_id,channel_ids,model_map,rate_limit,allow_client_channels,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      id,
      body.slug,
      body.name,
      ['relay', 'passthrough', 'both'].includes(body.mode) ? body.mode : 'both',
      sha256(key),
      encrypt(key),
      key.slice(0, 12),
      body.upstream_id || null,
      JSON.stringify(body.channel_ids || []),
      JSON.stringify(body.model_map || {}),
      Number(body.rate_limit) || 0,
      body.allow_client_channels ? 1 : 0,
      body.enabled === false ? 0 : 1,
      t,
      t
    );
    return ok(res, { data: serializeApp(db.prepare('SELECT * FROM apps WHERE id = ?').get(id)), key });
  },

  /* 日志 */
  'GET /api/logs': (req, res, url) => {
    const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
    const status = url.searchParams.get('status');
    let rows = db.prepare('SELECT * FROM logs ORDER BY ts DESC LIMIT 500').all();
    if (status === 'error') rows = rows.filter((r) => r.status !== 200);
    if (status === 'ok') rows = rows.filter((r) => r.status === 200);
    const appId = url.searchParams.get('app_id');
    if (appId) rows = rows.filter((r) => r.app_id === appId);
    return ok(res, {
      data: rows.slice(0, limit).map((r) => ({
        ...r,
        channels: parse(r.channels, []),
        injected: parse(r.injected, []),
      })),
    });
  },

  /* 调试台 */
  'POST /api/playground': (req, res, url, body) => {
    return {
      __async: true,
      run: async () => {
        const app = db.prepare('SELECT * FROM apps WHERE id = ?').get(body.app_id);
        if (!app) return fail(res, 404, '接入点不存在');
        const upstream = app.upstream_id
          ? db.prepare('SELECT * FROM upstreams WHERE id = ?').get(app.upstream_id)
          : db.prepare('SELECT * FROM upstreams WHERE enabled = 1').get();
        const modelMap = parse(app.model_map, {});
        const rawModel = body.model || upstream?.default_model || 'mock-model';
        const model = modelMap[rawModel] || rawModel;

        const channelIds = body.channel_ids?.length ? body.channel_ids : parse(app.channel_ids, []);
        const channels = channelIds
          .map((id) => db.prepare('SELECT * FROM channels WHERE id = ? AND enabled = 1').get(id))
          .filter(Boolean)
          .map((c) => ({ ...c, config: parse(c.config, {}) }));

        const messages = body.messages?.length ? body.messages : [{ role: 'user', content: '你好，介绍一下你自己' }];
        const injection = await injectPrompt({
          app: { name: app.name, slug: app.slug, id: app.id },
          channels,
          model,
          messages,
          vars: body.vars || {},
          req: { ip: '127.0.0.1' },
          strategy: body.strategy === 'replace' ? 'replace' : 'merge',
        });

        const payload = { messages: injection.messages, model, injected: injection.injected, warnings: injection.warnings, channels: injection.channels };

        if (body.call === false) return ok(res, payload);

        const key = body.api_key || (upstream ? upstreamKeyOf(upstream) : '');
        if (!key || isMockUpstream(upstream, key)) {
          const mock = mockReply({ model, messages: injection.messages, injected: injection.injected, appName: app.name });
          return ok(res, { ...payload, response: mock, mock: true });
        }
        const out = await forwardChat({ upstream, apiKey: key, model, messages: injection.messages, payload: { messages: injection.messages, model } });
        if (out.error) return ok(res, { ...payload, error: out.error });
        return ok(res, { ...payload, response: out.json, mock: false });
      },
    };
  },
};

/* 带 :id 的路由 */
function matchDynamic(method, pathname) {
  const rules = [
    ['PUT', /^\/api\/channels\/([\w-]+)$/, 'channel:update'],
    ['DELETE', /^\/api\/channels\/([\w-]+)$/, 'channel:delete'],
    ['PUT', /^\/api\/prompts\/([\w-]+)$/, 'prompt:update'],
    ['DELETE', /^\/api\/prompts\/([\w-]+)$/, 'prompt:delete'],
    ['POST', /^\/api\/prompts\/([\w-]+)\/duplicate$/, 'prompt:duplicate'],
    ['PUT', /^\/api\/upstreams\/([\w-]+)$/, 'upstream:update'],
    ['DELETE', /^\/api\/upstreams\/([\w-]+)$/, 'upstream:delete'],
    ['POST', /^\/api\/upstreams\/([\w-]+)\/test$/, 'upstream:test'],
    ['PUT', /^\/api\/apps\/([\w-]+)$/, 'app:update'],
    ['DELETE', /^\/api\/apps\/([\w-]+)$/, 'app:delete'],
    ['POST', /^\/api\/apps\/([\w-]+)\/rotate$/, 'app:rotate'],
    ['GET', /^\/api\/apps\/([\w-]+)\/secret$/, 'app:secret'],
    ['DELETE', /^\/api\/logs$/, 'logs:clear'],
  ];
  for (const [m, re, action] of rules) {
    if (m !== method) continue;
    const hit = pathname.match(re);
    if (hit) return { action, id: hit[1] };
  }
  return null;
}

const dynamicHandlers = {
  'channel:update': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM channels WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '通道不存在');
    db.prepare(
      `UPDATE channels SET name=?, type=?, description=?, priority=?, enabled=?, config=?, updated_at=? WHERE id=?`
    ).run(
      body.name ?? row.name,
      body.type ?? row.type,
      body.description ?? row.description,
      body.priority ?? row.priority,
      body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0,
      JSON.stringify(body.config ?? parse(row.config, {})),
      nowIso(),
      id
    );
    return ok(res, { data: serializeChannel(db.prepare('SELECT * FROM channels WHERE id = ?').get(id)) });
  },

  'channel:delete': (req, res, url, body, id) => {
    const n = db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE channel_id = ?').get(id).n;
    db.prepare('DELETE FROM prompts WHERE channel_id = ?').run(id);
    db.prepare('DELETE FROM channels WHERE id = ?').run(id);
    return ok(res, { deletedPrompts: n });
  },

  'prompt:update': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '提示词不存在');
    const contentChanged = body.content !== undefined && body.content !== row.content;
    db.prepare(
      `UPDATE prompts SET name=?, description=?, content=?, position=?, priority=?, variables=?, model_filter=?, enabled=?, version=?, updated_at=? WHERE id=?`
    ).run(
      body.name ?? row.name,
      body.description ?? row.description,
      body.content ?? row.content,
      body.position ?? row.position,
      body.priority ?? row.priority,
      JSON.stringify(body.variables ?? parse(row.variables, [])),
      body.model_filter ?? row.model_filter,
      body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0,
      contentChanged ? row.version + 1 : row.version,
      nowIso(),
      id
    );
    return ok(res, { data: serializePrompt(db.prepare('SELECT * FROM prompts WHERE id = ?').get(id)) });
  },

  'prompt:delete': (req, res, url, body, id) => {
    db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
    return ok(res);
  },

  'prompt:duplicate': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '提示词不存在');
    const nid = uid('pm');
    const t = nowIso();
    db.prepare(
      `INSERT INTO prompts (id,channel_id,name,description,content,position,priority,variables,model_filter,version,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(nid, row.channel_id, `${row.name} 副本`, row.description, row.content, row.position, row.priority, row.variables, row.model_filter, 1, row.enabled, t, t);
    return ok(res, { data: serializePrompt(db.prepare('SELECT * FROM prompts WHERE id = ?').get(nid)) });
  },

  'upstream:update': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '上游不存在');
    const keyEnc = body.api_key ? encrypt(body.api_key) : row.api_key_enc;
    db.prepare(
      `UPDATE upstreams SET name=?, base_url=?, protocol=?, api_key_enc=?, models=?, default_model=?, timeout_ms=?, enabled=?, updated_at=? WHERE id=?`
    ).run(
      body.name ?? row.name,
      body.base_url ?? row.base_url,
      body.protocol ?? row.protocol,
      keyEnc,
      JSON.stringify(body.models ?? parse(row.models, [])),
      body.default_model ?? row.default_model,
      body.timeout_ms ?? row.timeout_ms,
      body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0,
      nowIso(),
      id
    );
    return ok(res, { data: serializeUpstream(db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id)) });
  },

  'upstream:delete': (req, res, url, body, id) => {
    db.prepare('DELETE FROM upstreams WHERE id = ?').run(id);
    return ok(res);
  },

  'upstream:test': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM upstreams WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '上游不存在');
    return {
      __async: true,
      run: async () => {
        const key = upstreamKeyOf(row);
        const model = row.default_model || parse(row.models, [])[0] || 'deepseek-chat';
        if (!key || isMockUpstream(row, key)) {
          return ok(res, { mock: true, message: '该上游未配置 API Key，请求将走内置 Mock 回复' });
        }
        const out = await forwardChat({
          upstream: row,
          apiKey: key,
          model,
          messages: [{ role: 'user', content: 'ping，请只回复 pong' }],
          payload: { messages: [], model, max_tokens: 16 },
        });
        if (out.error) return ok(res, { ok: false, error: out.error });
        return ok(res, { ok: true, latencyNote: '连通正常', sample: out.json?.choices?.[0]?.message?.content?.slice(0, 200) || '' });
      },
    };
  },

  'app:update': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM apps WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '接入点不存在');
    db.prepare(
      `UPDATE apps SET name=?, mode=?, upstream_id=?, channel_ids=?, model_map=?, rate_limit=?, allow_client_channels=?, enabled=?, updated_at=? WHERE id=?`
    ).run(
      body.name ?? row.name,
      ['relay', 'passthrough', 'both'].includes(body.mode) ? body.mode : row.mode,
      body.upstream_id ?? row.upstream_id,
      JSON.stringify(body.channel_ids ?? parse(row.channel_ids, [])),
      JSON.stringify(body.model_map ?? parse(row.model_map, {})),
      body.rate_limit ?? row.rate_limit,
      body.allow_client_channels === undefined ? row.allow_client_channels : body.allow_client_channels ? 1 : 0,
      body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0,
      nowIso(),
      id
    );
    return ok(res, { data: serializeApp(db.prepare('SELECT * FROM apps WHERE id = ?').get(id)) });
  },

  'app:delete': (req, res, url, body, id) => {
    db.prepare('DELETE FROM apps WHERE id = ?').run(id);
    return ok(res);
  },

  'app:rotate': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM apps WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '接入点不存在');
    const key = generateAppKey();
    db.prepare('UPDATE apps SET key_hash=?, key_enc=?, key_prefix=?, updated_at=? WHERE id=?').run(
      sha256(key),
      encrypt(key),
      key.slice(0, 12),
      nowIso(),
      id
    );
    return ok(res, { key });
  },

  'app:secret': (req, res, url, body, id) => {
    const row = db.prepare('SELECT * FROM apps WHERE id = ?').get(id);
    if (!row) return fail(res, 404, '接入点不存在');
    return ok(res, { key: decrypt(row.key_enc) });
  },

  'logs:clear': (req, res) => {
    db.exec('DELETE FROM logs');
    return ok(res);
  },
};

/* ------------------------------ 入口 ------------------------------ */

export async function handleApi(req, res, url, body) {
  const { pathname } = url;
  if (!pathname.startsWith('/api/')) return false;

  const isPublic = pathname === '/api/auth/login' || pathname === '/api/health';
  if (!isPublic && !requireAdmin(req, res)) return true;

  if (pathname === '/api/health') {
    json(res, 200, { ok: true, service: 'promptgate', version: VERSION, time: nowIso() });
    return true;
  }

  const key = `${req.method} ${pathname}`;
  const handler = handlers[key];
  if (handler) {
    const result = handler(req, res, url, body);
    if (result && result.__async) {
      try {
        await result.run();
      } catch (err) {
        fail(res, 500, err.message);
      }
    }
    return true;
  }

  const dyn = matchDynamic(req.method, pathname);
  if (dyn) {
    const fn = dynamicHandlers[dyn.action];
    try {
      const result = fn(req, res, url, body, dyn.id);
      if (result && result.__async) await result.run();
    } catch (err) {
      fail(res, 500, err.message);
    }
    return true;
  }

  fail(res, 404, `接口不存在：${key}`);
  return true;
}
