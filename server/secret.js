import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';

let cachedSecret = null;

/** 服务端主密钥，首次启动生成并落盘，用于加密上游 API Key 与签发管理 token */
export function secret() {
  if (cachedSecret) return cachedSecret;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = path.join(DATA_DIR, 'secret.key');
  if (fs.existsSync(file)) {
    cachedSecret = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  } else {
    cachedSecret = crypto.randomBytes(32);
    fs.writeFileSync(file, cachedSecret.toString('hex'), { mode: 0o600 });
  }
  return cachedSecret;
}

export function sha256(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

/** AES-256-GCM 加密，用于上游 API Key 落库（不存明文，但控制台可解密回显） */
export function encrypt(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', secret(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url');
}

export function decrypt(payload) {
  if (!payload) return '';
  try {
    const buf = Buffer.from(payload, 'base64url');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', secret(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

export function signToken(payload, ttlMs) {
  const body = { ...payload, exp: Date.now() + ttlMs };
  const data = b64url(body);
  const sig = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  if (sig.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const body = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!body.exp || body.exp < Date.now()) return null;
    return body;
  } catch {
    return null;
  }
}

/** 生成形如 pg_live_xxx 的接入密钥 */
export function generateAppKey() {
  return `pg_${crypto.randomBytes(24).toString('hex')}`;
}

export const uid = (prefix) => `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
export const nowIso = () => new Date().toISOString();
