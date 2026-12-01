import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const DATA_DIR = process.env.PG_DATA_DIR || path.join(ROOT, 'data');
export const DB_FILE = path.join(DATA_DIR, 'promptgate.db');

export const PORT = Number(process.env.PORT || 8787);
export const HOST = process.env.HOST || '127.0.0.1';

/** 控制台登录口令，生产环境请用 PG_ADMIN_PASSWORD 覆盖 */
export const ADMIN_PASSWORD = process.env.PG_ADMIN_PASSWORD || 'admin123';

/** 管理端 token 有效期 */
export const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

/** 日志保留条数 */
export const LOG_KEEP = Number(process.env.PG_LOG_KEEP || 3000);
