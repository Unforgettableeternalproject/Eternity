/**
 * 有聲書音檔網址的短效簽章（`?nt=`）。
 *
 * `<audio src>` 帶不了 header，限制開啟時由已驗證身分的端點簽出綁定單一
 * 頁面的網址。格式為 `{到期秒數}.{HMAC}`，子金鑰由 JWT_SECRET 以專屬用途
 * 前綴衍生。簽章只代替讀者身分；頁面本身的狀態在每次讀取時重新判定。
 */

import type { Env } from './types';

const PURPOSE = 'eternity:narration-token:v1';
/** 要蓋得過最長一節的播放與中途暫停 */
export const NARRATION_TOKEN_TTL_SECONDS = 3 * 60 * 60;
const TOKEN_PATTERN = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/;

async function hmacKey(raw: BufferSource): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/** 缺 secret 時只有本機開發可用固定值；其餘回 null，不簽也不收 */
async function tokenKey(env: Env): Promise<CryptoKey | null> {
  const secret =
    env.JWT_SECRET ||
    (env.ETERNITY_DEV === 'true' ? 'uep-dev-jwt-secret' : null);
  if (!secret) return null;
  const encoder = new TextEncoder();
  const root = await hmacKey(encoder.encode(secret));
  return hmacKey(
    await crypto.subtle.sign('HMAC', root, encoder.encode(PURPOSE))
  );
}

const message = (pageId: string, expires: number) =>
  new TextEncoder().encode(`${expires}\n${pageId}`);

export async function issueNarrationToken(
  env: Env,
  pageId: string,
  nowMs: number = Date.now()
): Promise<{ token: string; expiresAt: number } | null> {
  const key = await tokenKey(env);
  if (!key) return null;
  const expires = Math.floor(nowMs / 1000) + NARRATION_TOKEN_TTL_SECONDS;
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, message(pageId, expires))
  );
  const b64 = btoa(String.fromCharCode(...signature))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return { token: `${expires}.${b64}`, expiresAt: expires * 1000 };
}

export async function verifyNarrationToken(
  env: Env,
  pageId: string,
  token: string | null,
  nowMs: number = Date.now()
): Promise<boolean> {
  const match = token ? TOKEN_PATTERN.exec(token) : null;
  if (!match) return false;
  const expires = Number(match[1]);
  const now = nowMs / 1000;
  if (expires <= now || expires > now + NARRATION_TOKEN_TTL_SECONDS) {
    return false;
  }
  const key = await tokenKey(env);
  if (!key) return false;
  const signature = Uint8Array.from(
    atob(match[2].replace(/-/g, '+').replace(/_/g, '/')),
    (c) => c.charCodeAt(0)
  );
  return crypto.subtle.verify('HMAC', key, signature, message(pageId, expires));
}
