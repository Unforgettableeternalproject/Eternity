/**
 * webhook 測試共用：Worker env、讀者註冊、事件簽章。
 * 需要調整環境判斷或讀者身分的取得方式時只改本檔。
 */
import { env } from 'cloudflare:workers';

import { signJwt } from '../auth';
import worker from '../index';
import type { Env } from '../types';
import { handleSubscriptionRoutes } from '../uep-subscription';

const baseEnv = env as unknown as Env;

export const makeEnv = (overrides: Partial<Env> = {}): Env => ({
  ...baseEnv,
  ...overrides,
});

/** 指定環境種類的 Worker env */
export const envFor = (kind: 'production' | 'test' | 'dev'): Env =>
  makeEnv({
    ETERNITY_TEST_ENV: kind === 'test' ? 'true' : undefined,
    ETERNITY_DEV: kind === 'dev' ? 'true' : undefined,
  });

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

export const fetchWorker = (
  path: string,
  init: RequestInit = {},
  workerEnv: Env = makeEnv()
) =>
  worker.fetch(
    new Request(`https://api.example.com${path}`, init),
    workerEnv,
    ctx
  );

let sequence = 0;

/** 經註冊端點建立讀者，回傳其 id 與 token */
export async function registerReader(): Promise<{ id: number; token: string }> {
  const username = `hook-reader-${++sequence}`;
  const res = await fetchWorker('/api/uep/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'test-password-123' }),
  });
  const json = (await res.json()) as { data: { token: string } };
  const row = await baseEnv.CONTENT_DB.prepare(
    'SELECT id FROM uep_users WHERE username = ?'
  )
    .bind(username)
    .first<{ id: number }>();
  return { id: row!.id, token: json.data.token };
}

/** 以讀者身分呼叫訂閱端點；寄信以假寄信器接住 */
export async function readerSubscription(
  token: string,
  method: 'GET' | 'POST',
  email?: string
) {
  const request = new Request('https://api.example.com/api/uep/subscription', {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: email ? JSON.stringify({ email }) : undefined,
  });
  const res = await handleSubscriptionRoutes(
    '/api/uep/subscription',
    method,
    request,
    makeEnv(),
    {},
    { send: async () => true }
  );
  return {
    status: res!.status,
    body: (await res!.json()) as { data?: { status: string } },
  };
}

/** 後台端點用的管理員 token */
export function adminToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: 'admin',
      role: 'super_admin',
      display_name: 'admin',
      iat: now,
      exp: now + 600,
      jti: 'jti-hook-admin',
    },
    baseEnv.JWT_SECRET!
  );
}

/** 依 Svix 手動驗章規格獨立算出簽章標頭 */
export async function signedHeaders(
  body: string,
  {
    secret = baseEnv.RESEND_WEBHOOK_SECRET!,
    id = 'msg_test',
    timestamp = Math.floor(Date.now() / 1000),
  }: { secret?: string; id?: string; timestamp?: number } = {}
): Promise<Record<string, string>> {
  const raw = Uint8Array.from(atob(secret.replace(/^whsec_/, '')), (c) =>
    c.charCodeAt(0)
  );
  const key = await crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`)
  );
  return {
    'svix-id': id,
    'svix-timestamp': String(timestamp),
    'svix-signature': `v1,${btoa(String.fromCharCode(...new Uint8Array(digest)))}`,
  };
}
