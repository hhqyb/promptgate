import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, DB_FILE } from './config.js';
import { encrypt, generateAppKey, nowIso, sha256, uid } from './secret.js';

fs.mkdirSync(DATA_DIR, { recursive: true });
export const db = new DatabaseSync(DB_FILE);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'builtin',
  description TEXT DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}',
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT 'prepend',
  priority INTEGER NOT NULL DEFAULT 100,
  variables TEXT NOT NULL DEFAULT '[]',
  model_filter TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_prompts_channel ON prompts(channel_id);

CREATE TABLE IF NOT EXISTS upstreams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'openai',
  api_key_enc TEXT DEFAULT '',
  models TEXT NOT NULL DEFAULT '[]',
  default_model TEXT DEFAULT '',
  timeout_ms INTEGER NOT NULL DEFAULT 120000,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'both',
  key_hash TEXT NOT NULL,
  key_enc TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  upstream_id TEXT,
  channel_ids TEXT NOT NULL DEFAULT '[]',
  model_map TEXT NOT NULL DEFAULT '{}',
  rate_limit INTEGER NOT NULL DEFAULT 0,
  allow_client_channels INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  app_id TEXT,
  app_name TEXT,
  mode TEXT,
  model TEXT,
  status INTEGER,
  latency_ms INTEGER,
  channels TEXT DEFAULT '[]',
  injected TEXT DEFAULT '[]',
  injected_chars INTEGER DEFAULT 0,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  error TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  preview TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts);
`);

const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

function seed() {
  if (count('channels') > 0) return;
  const t = nowIso();

  const chBuiltin = uid('ch');
  const chBrand = uid('ch');
  db.prepare(
    `INSERT INTO channels (id,name,type,description,priority,enabled,config,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(
    chBuiltin,
    '基础人格通道',
    'builtin',
    '平台内置模板库，统一约束模型角色、语气与安全边界',
    10,
    1,
    '{"strict":false}',
    t,
    t
  );
  db.prepare(
    `INSERT INTO channels (id,name,type,description,priority,enabled,config,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(
    chBrand,
    '业务规则通道',
    'builtin',
    '按业务场景注入的格式与流程约束，可按模型过滤',
    20,
    1,
    '{"strict":false}',
    t,
    t
  );

  const prompts = [
    {
      channel: chBuiltin,
      name: '角色与边界',
      content:
        '你是「{{app.name}}」的专属助理，当前调用的模型是 {{model}}，今天是 {{date}}。\n' +
        '回答要求：\n1. 语言简洁、结论先行，禁止空话套话；\n2. 不确定的信息必须明说「不确定」，不得编造事实、数据或引用；\n3. 涉及医疗、法律、投资等高风险话题时，给出通用信息并提示寻求专业意见。',
      position: 'prepend',
      priority: 10,
      vars: ['app.name', 'model', 'date'],
      desc: '统一身份与安全边界',
    },
    {
      channel: chBuiltin,
      name: '回答结构',
      content:
        '输出格式约束：先给一句话结论，再用要点展开；超过 3 个要点时使用 Markdown 列表；代码必须放进带语言标注的代码块。',
      position: 'append',
      priority: 20,
      vars: [],
      desc: '控制输出结构',
    },
    {
      channel: chBrand,
      name: '客服场景话术',
      content:
        '当前业务场景：{{vars.scene}}。若用户情绪激动，先共情再解决问题；不得承诺赔付金额与时效，需引导至人工客服 {{vars.hotline}}。',
      position: 'append',
      priority: 10,
      vars: ['vars.scene', 'vars.hotline'],
      desc: '需要前端通过 pg_vars 传入 scene / hotline',
    },
  ];
  for (const p of prompts) {
    db.prepare(
      `INSERT INTO prompts (id,channel_id,name,description,content,position,priority,variables,model_filter,version,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      uid('pm'),
      p.channel,
      p.name,
      p.desc,
      p.content,
      p.position,
      p.priority,
      JSON.stringify(p.vars),
      '',
      1,
      1,
      t,
      t
    );
  }

  const upstreamId = uid('up');
  db.prepare(
    `INSERT INTO upstreams (id,name,base_url,protocol,api_key_enc,models,default_model,timeout_ms,enabled,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    upstreamId,
    'DeepSeek（示例，未填 Key 时走 Mock）',
    'https://api.deepseek.com/v1',
    'openai',
    '',
    JSON.stringify(['deepseek-chat', 'deepseek-reasoner']),
    'deepseek-chat',
    120000,
    1,
    t,
    t
  );

  const key = generateAppKey();
  db.prepare(
    `INSERT INTO apps (id,slug,name,mode,key_hash,key_enc,key_prefix,upstream_id,channel_ids,model_map,rate_limit,allow_client_channels,enabled,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    uid('app'),
    'demo',
    '演示应用',
    'both',
    sha256(key),
    encrypt(key),
    key.slice(0, 12),
    upstreamId,
    JSON.stringify([chBuiltin, chBrand]),
    '{}',
    0,
    0,
    1,
    t,
    t
  );
}

seed();

export function pruneLogs(keep = 3000) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM logs').get().n;
  if (n > keep) {
    db.exec(
      `DELETE FROM logs WHERE id IN (SELECT id FROM logs ORDER BY ts ASC LIMIT ${Number(n - keep)})`
    );
  }
}
