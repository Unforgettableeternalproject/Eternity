/**
 * 資產讀取用的 media token（`?mt=`）。
 *
 * `<img>`、`<audio>` 帶不了 header，讀者與管理端改用網址參數證明身分。
 * 格式為 `{到期秒數}.{HMAC}`，子金鑰由 JWT_SECRET 以專屬用途前綴衍生，
 * 因此不能拿去當 JWT 或其他簽章用。
 *
 * 簽出後不可撤銷、不綁使用者也不綁資產：拿到網址的人在到期前（最長約
 * 24 小時）可讀取任何資產。
 *
 * 到期時間取整到 12 小時的邊界，同一時段簽出的網址完全相同，
 * 剩餘效期介於 12 到 24 小時。
 */

import { requireJwtOrApiToken } from './auth';
import type { Env } from './types';

type SecretEnv = Pick<Env, 'JWT_SECRET' | 'ETERNITY_DEV'>;

const PURPOSE = 'eternity:media-token:v1';
const SLOT_SECONDS = 12 * 60 * 60;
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

/**
 * 由 JWT_SECRET 以用途前綴衍生 HMAC 子金鑰。缺 secret 時只有本機開發可用
 * 固定值；其餘回 null，不簽也不收。
 */
export async function purposeKey(
  env: SecretEnv,
  purpose: string
): Promise<CryptoKey | null> {
  const secret =
    env.JWT_SECRET ||
    (env.ETERNITY_DEV === 'true' ? 'uep-dev-jwt-secret' : null);
  if (!secret) return null;
  const encoder = new TextEncoder();
  const root = await hmacKey(encoder.encode(secret));
  return hmacKey(
    await crypto.subtle.sign('HMAC', root, encoder.encode(purpose))
  );
}

export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(value.replace(/-/g, '+').replace(/_/g, '/')),
    (c) => c.charCodeAt(0)
  );
}

export async function issueMediaToken(
  env: SecretEnv,
  nowMs: number = Date.now()
): Promise<string | null> {
  const key = await purposeKey(env, PURPOSE);
  if (!key) return null;
  const expires = (Math.floor(nowMs / 1000 / SLOT_SECONDS) + 2) * SLOT_SECONDS;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(String(expires))
    )
  );
  return `${expires}.${base64Url(signature)}`;
}

export async function verifyMediaToken(
  env: Env,
  token: string | null,
  nowMs: number = Date.now()
): Promise<boolean> {
  const match = token ? TOKEN_PATTERN.exec(token) : null;
  if (!match) return false;
  const expires = Number(match[1]);
  const now = nowMs / 1000;
  if (
    expires % SLOT_SECONDS !== 0 ||
    expires <= now ||
    expires > now + 2 * SLOT_SECONDS
  ) {
    return false;
  }
  const key = await purposeKey(env, PURPOSE);
  if (!key) return false;
  const signature = fromBase64Url(match[2]);
  return crypto.subtle.verify(
    'HMAC',
    key,
    signature,
    new TextEncoder().encode(match[1])
  );
}

/** 簽進登入類回應的欄位；簽不出來就不帶，不影響登入本身 */
export async function mediaTokenField(
  env: SecretEnv
): Promise<{ mediaToken?: string }> {
  const mediaToken = await issueMediaToken(env);
  return mediaToken ? { mediaToken } : {};
}

/** `GET /api/media-token`：只發給非瀏覽器的授權服務 */
export async function handleServiceMediaToken(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  const respond = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        ...cors,
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
      },
    });
  const payload = await requireJwtOrApiToken(request, env);
  if (payload?.jti !== 'api-token' && payload?.jti !== 'lobby-token') {
    return respond({ ok: false, error: 'Unauthorized' }, 401);
  }
  const data = await mediaTokenField(env);
  return data.mediaToken
    ? respond({ ok: true, data }, 200)
    : respond({ ok: false, error: '服務暫時無法使用' }, 503);
}
