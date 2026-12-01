import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';

const truncate = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s);

export function buildScope({ app, model, messages, vars, req }) {
  const now = new Date();
  const lastUser = [...(messages || [])].reverse().find((m) => m.role === 'user');
  return {
    model,
    date: now.toISOString().slice(0, 10),
    time: now.toISOString().slice(11, 19),
    timestamp: String(now.getTime()),
    app: { name: app?.name || '', slug: app?.slug || '', id: app?.id || '' },
    vars: vars || {},
    message_count: String(messages?.length || 0),
    last_user_message: truncate(textOf(lastUser?.content), 500) || '',
    client_ip: req?.ip || '',
  };
}

export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  }
  return String(content);
}

const getPath = (obj, dotted) =>
  dotted.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);

/** 变量渲染：{{model}} / {{vars.scene}}，未知变量原样保留并记入 warnings */
export function render(text, scope, warnings) {
  return String(text || '').replace(/\{\{\s*([\w.$-]+)\s*\}\}/g, (raw, key) => {
    const val = getPath(scope, key);
    if (val === undefined || val === null || val === '') {
      if (warnings) warnings.add(key);
      return raw;
    }
    return typeof val === 'object' ? JSON.stringify(val) : String(val);
  });
}

function normalize(list, origin) {
  return (Array.isArray(list) ? list : [list])
    .filter((p) => p && (typeof p === 'string' || p.content))
    .map((p, i) => {
      const item = typeof p === 'string' ? { content: p } : p;
      return {
        name: item.name || `${origin} #${i + 1}`,
        content: String(item.content || ''),
        position: ['prepend', 'append'].includes(item.position) ? item.position : 'append',
        priority: Number.isFinite(item.priority) ? item.priority : 100,
        origin,
      };
    });
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------- 通道解析器 ------------------------------- */

const resolvers = {
  /** 内置模板库：从 SQLite 读取该通道下启用的提示词 */
  async builtin(channel, ctx) {
    const rows = db
      .prepare(
        'SELECT * FROM prompts WHERE channel_id = ? AND enabled = 1 ORDER BY priority ASC, created_at ASC'
      )
      .all(channel.id);
    return rows.map((r) => ({
      name: r.name,
      content: r.content,
      position: r.position,
      priority: r.priority,
      model_filter: r.model_filter || '',
      origin: 'builtin',
      id: r.id,
    }));
  },

  /** 远程 HTTP：从远端接口拉取提示词，支持鉴权头与 JSON 路径提取 */
  async http(channel, ctx) {
    const cfg = channel.config || {};
    if (!cfg.url) throw new Error('通道未配置 url');
    const res = await fetchWithTimeout(
      cfg.url,
      {
        method: cfg.method || 'GET',
        headers: { Accept: 'application/json, text/plain;q=0.9', ...(cfg.headers || {}) },
      },
      Number(cfg.timeout_ms) || 5000
    );
    if (!res.ok) throw new Error(`上游返回 ${res.status}`);
    const raw = await res.text();
    let payload = raw;
    if ((res.headers.get('content-type') || '').includes('json')) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = raw;
      }
    }
    if (cfg.json_path) {
      payload = getPath(payload, cfg.json_path);
    }
    if (Array.isArray(payload) || (payload && typeof payload === 'object' && payload.content)) {
      return normalize(payload, channel.name);
    }
    const text = String(payload ?? '');
    const parts = cfg.split ? text.split(cfg.split) : [text];
    return normalize(
      parts.map((p, i) => ({ content: p.trim(), name: `${channel.name} #${i + 1}` })),
      channel.name
    );
  },

  /** 本地文件 / 目录：适合 GitOps 方式维护提示词 */
  async file(channel, ctx) {
    const cfg = channel.config || {};
    if (!cfg.path) throw new Error('通道未配置 path');
    const target = path.resolve(cfg.path);
    const stat = fs.statSync(target);
    if (stat.isFile()) {
      return normalize({ name: path.basename(target), content: fs.readFileSync(target, 'utf8') }, channel.name);
    }
    const exts = (cfg.extensions || '.md,.txt,.prompt').split(',').map((e) => e.trim().replace(/^\.?/, '.'));
    const files = fs
      .readdirSync(target)
      .filter((f) => exts.some((e) => f.toLowerCase().endsWith(e)))
      .sort();
    return files.map((f) => ({
      name: path.basename(f, path.extname(f)),
      content: fs.readFileSync(path.join(target, f), 'utf8'),
      position: cfg.position === 'prepend' ? 'prepend' : 'append',
      priority: Number(cfg.priority) || 100,
      origin: channel.name,
    }));
  },

  /** Webhook 动态决策：把请求上下文抛给外部服务，由外部返回要注入的提示词 */
  async webhook(channel, ctx) {
    const cfg = channel.config || {};
    if (!cfg.url) throw new Error('通道未配置 url');
    const res = await fetchWithTimeout(
      cfg.url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cfg.headers || {}) },
        body: JSON.stringify({
          app: { id: ctx.app?.id, slug: ctx.app?.slug, name: ctx.app?.name },
          model: ctx.model,
          messages: ctx.messages,
          vars: ctx.vars || {},
        }),
      },
      Number(cfg.timeout_ms) || 5000
    );
    if (!res.ok) throw new Error(`Webhook 返回 ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data) ? data : data.prompts || [data];
    return normalize(list, channel.name);
  },
};

/**
 * 收集单个通道的提示词。任何通道异常都不会中断请求（除非 config.strict = true）。
 */
export async function collectChannel(channel, ctx) {
  const fn = resolvers[channel.type];
  if (!fn) return { prompts: [], error: `未知通道类型 ${channel.type}` };
  try {
    const prompts = await fn(channel, ctx);
    return { prompts };
  } catch (err) {
    if (channel.config?.strict) throw err;
    return { prompts: [], error: err.message };
  }
}

/**
 * 按优先级依次解析所有启用通道，做变量渲染与模型过滤。
 */
export async function resolveChannels(channels, ctx) {
  const warnings = new Set();
  const ordered = [...channels].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const collected = [];
  const report = [];

  for (const channel of ordered) {
    const { prompts, error } = await collectChannel(channel, ctx);
    const kept = [];
    for (const p of prompts) {
      if (p.model_filter) {
        const filters = p.model_filter.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
        if (filters.length && !filters.some((f) => String(ctx.model || '').toLowerCase().includes(f))) continue;
      }
      kept.push({ ...p, content: render(p.content, ctx.scope, warnings), channel: channel.name });
    }
    collected.push(...kept);
    report.push({
      id: channel.id,
      name: channel.name,
      type: channel.type,
      priority: channel.priority,
      count: kept.length,
      error: error || null,
    });
  }

  return { prompts: collected, report, warnings: [...warnings] };
}
