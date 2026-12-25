import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { HOST, PORT, PUBLIC_DIR, ADMIN_PASSWORD } from './config.js';
import { db } from './db.js';
import { handleApi } from './api.js';
import { handleChat, handleResponses, listModels, openaiError } from './gateway.js';
import { decrypt } from './secret.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const MAX_BODY = 12 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({ __raw: raw });
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, X-Upstream-Key, X-PG-Key, X-PG-Vars, X-PG-Channels, X-PG-Upstream, OpenAI-Beta, Originator, Session_Id, Conversation_Id, X-Client-Request-Id'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-PG-App, X-PG-Mode, X-PG-Model, X-PG-Injected, X-PG-Injected-Chars, X-PG-Channels, openai-model, x-request-id, x-reasoning-included'
  );

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }

  // 本网关不提供 Responses WebSocket 传输（零依赖，无 WS 服务端）。
  // 按 Codex CLI 的约定返回 426：客户端会据此禁用 WebSocket，并在本次会话内自动改用 HTTP SSE 的 POST /responses。
  if (String(req.headers.upgrade || '').toLowerCase() === 'websocket') {
    const body = JSON.stringify({
      error: {
        message: '该网关不支持 Responses WebSocket 传输，请改用 HTTP SSE（POST /v1/responses）',
        type: 'invalid_request_error',
        code: 'websocket_not_supported',
      },
    });
    res.writeHead(426, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      Connection: 'close',
    });
    res.end(body);
    return;
  }

  try {
    /* ---------- 管理 API ---------- */
    if (pathname.startsWith('/api/')) {
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readBody(req) : {};
      await handleApi(req, res, url, body);
      return;
    }

    /* ---------- 中转模式：平台签发 key ---------- */
    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      const body = await readBody(req);
      if (body.__raw) return openaiError(res, 400, '请求体不是合法 JSON');
      await handleChat({ mode: 'relay', body, req, res });
      return;
    }
    if (pathname === '/v1/models' && req.method === 'GET') {
      return listModels(req, res, 'relay');
    }
    if (pathname === '/v1/responses' || pathname === '/v1/responses/compact') {
      if (req.method !== 'POST') return openaiError(res, 405, '请使用 POST');
      const body = await readBody(req);
      if (body.__raw) return openaiError(res, 400, '请求体不是合法 JSON');
      await handleResponses({ mode: 'relay', body, req, res, compact: pathname.endsWith('/compact') });
      return;
    }

    /* ---------- Key 透传模式：/pt/:slug/v1/chat/completions | responses | responses/compact ---------- */
    const pt = pathname.match(/^\/pt\/([\w-]+)\/v1\/(chat\/completions|responses(?:\/compact)?|models)$/);
    if (pt) {
      const [, slug, tail] = pt;
      if (tail === 'models') return listModels(req, res, 'passthrough', slug);
      if (req.method !== 'POST') return openaiError(res, 405, '请使用 POST');
      const body = await readBody(req);
      if (body.__raw) return openaiError(res, 400, '请求体不是合法 JSON');
      if (tail === 'responses' || tail === 'responses/compact') {
        await handleResponses({ mode: 'passthrough', slug, body, req, res, compact: tail === 'responses/compact' });
        return;
      }
      await handleChat({ mode: 'passthrough', slug, body, req, res });
      return;
    }

    /* ---------- 静态资源 ---------- */
    if (req.method === 'GET') return serveStatic(req, res, pathname);

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
  } catch (err) {
    console.error('[error]', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: err.message, type: 'internal_error' } }));
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  const demo = db.prepare('SELECT * FROM apps ORDER BY created_at ASC LIMIT 1').get();
  const demoKey = demo ? decrypt(demo.key_enc) : '';
  const line = '─'.repeat(58);
  console.log(`\n\x1b[36m${line}\x1b[0m`);
  console.log('  \x1b[1mPromptGate\x1b[0m · 大模型提示词注入网关');
  console.log(`\x1b[36m${line}\x1b[0m`);
  console.log(`  控制台      http://${HOST}:${PORT}`);
  console.log(`  登录口令    ${ADMIN_PASSWORD}`);
  if (demo) {
    console.log(`  演示接入点  ${demo.slug}（${demo.name}）`);
    console.log(`  平台密钥    ${demoKey}`);
  }
  console.log('');
  console.log('  \x1b[2m# 中转模式（平台密钥）\x1b[0m');
  console.log(`  curl http://${HOST}:${PORT}/v1/chat/completions \\`);
  console.log(`    -H "Authorization: Bearer ${demoKey || 'pg_xxx'}" \\`);
  console.log('    -H "Content-Type: application/json" \\');
  console.log('    -d \'{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}\'');
  console.log('');
  console.log('  \x1b[2m# Key 透传模式（自带上游密钥）\x1b[0m');
  console.log(`  curl http://${HOST}:${PORT}/pt/demo/v1/chat/completions \\`);
  console.log('    -H "Authorization: Bearer sk-你的上游Key" \\');
  console.log('    -H "Content-Type: application/json" \\');
  console.log('    -d \'{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}\'');
  console.log(`\x1b[36m${line}\x1b[0m\n`);
});
