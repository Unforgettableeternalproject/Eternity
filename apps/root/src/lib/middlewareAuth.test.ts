/* global TextEncoder, crypto */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { onRequest } from '../middleware';

const SECRET = 'root-middleware-test-secret';

function base64url(value: string | ArrayBuffer): string {
  return Buffer.from(value as string).toString('base64url');
}

async function signToken(role: string): Promise<string> {
  const data = `${base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${base64url(
    JSON.stringify({
      sub: 'someone',
      role,
      display_name: 'Someone',
      iat: 0,
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: 'x',
    })
  )}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(data)
  );
  return `${data}.${base64url(sig)}`;
}

async function visitAdmin(role: string) {
  const token = await signToken(role);
  const next = vi.fn(async () => new Response('admin page'));
  const redirect = vi.fn(
    (to: string) =>
      new Response(null, { status: 302, headers: { Location: to } })
  );
  const deleteCookie = vi.fn();
  const context = {
    url: new URL('https://example.com/admin'),
    cookies: {
      get: (name: string) =>
        name === 'root-admin-jwt' ? { value: token } : undefined,
      delete: deleteCookie,
    },
    locals: { runtime: { env: { JWT_SECRET: SECRET } } },
    redirect,
  };

  await onRequest(context as never, next);
  return { next, redirect, deleteCookie };
}

describe('主站 /admin 守門', () => {
  beforeEach(() => {
    vi.stubEnv('DEV', false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('admin token 放行', async () => {
    const { next, redirect } = await visitAdmin('super_admin');
    expect(next).toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('讀者 token 即使簽章有效也導回登入頁並清除 cookie', async () => {
    const { next, redirect, deleteCookie } = await visitAdmin('reader');
    expect(next).not.toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledWith(
      '/admin/login?redirect=%2Fadmin&reason=jwt-invalid'
    );
    expect(deleteCookie).toHaveBeenCalledWith('root-admin-jwt', { path: '/' });
  });
});
