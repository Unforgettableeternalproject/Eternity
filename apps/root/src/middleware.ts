/* global atob, TextEncoder, crypto */
import { defineMiddleware } from 'astro:middleware';

import { isTestModeOverrideValue, TEST_MODE_COOKIE_NAME } from './lib/apiBase';

const JWT_COOKIE = 'root-admin-jwt';
const ACTIVE_COOKIE = 'root-admin-active';

// ===== JWT 驗證（與 content-api Worker auth.ts 相同邏輯） =====

interface JwtPayload {
  sub: string;
  role: string;
  display_name: string;
  iat: number;
  exp: number;
  jti: string;
}

function base64urlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(padded);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function verifyJwt(
  token: string,
  secret: string
): Promise<JwtPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [header, body, sig] = parts;
  const data = `${header}.${body}`;
  const encoder = new TextEncoder();

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      new Uint8Array(base64urlDecode(sig)) as unknown as ArrayBuffer,
      encoder.encode(data)
    );
    if (!valid) return null;

    const payload: JwtPayload = JSON.parse(
      new TextDecoder().decode(base64urlDecode(body))
    );

    if (payload.exp && payload.exp < Date.now() / 1000) return null;

    return payload;
  } catch {
    return null;
  }
}

// ===== Middleware =====

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = context.url;

  // 登出處理
  if (pathname === '/admin/logout' || pathname === '/admin/logout/') {
    context.cookies.delete(JWT_COOKIE, { path: '/' });
    context.cookies.delete(ACTIVE_COOKIE, { path: '/' });
    return context.redirect('/admin/login');
  }

  // 保護 /admin 路由，排除登入頁
  // Dev 模式：本地 Worker 無 JWT_SECRET，不需要登入（跟文件站一樣）
  if (pathname.startsWith('/admin') && !pathname.startsWith('/admin/login')) {
    if (import.meta.env.DEV) {
      // Test Mode 下 SSR proxy 需轉發真 JWT（test worker 會驗簽章、無 dev bypass），
      // 無 JWT cookie 時導去真登入；非 Test Mode 維持 dev 免登入
      const isTestModeDev = isTestModeOverrideValue(
        context.cookies.get(TEST_MODE_COOKIE_NAME)?.value
      );
      if (isTestModeDev && !context.cookies.get(JWT_COOKIE)?.value) {
        const redirect = encodeURIComponent(pathname);
        return context.redirect(`/admin/login?redirect=${redirect}`);
      }
      context.locals.user = {
        username: 'dev',
        role: 'super_admin',
        displayName: 'Developer',
      };
    } else {
      const jwtSecret =
        context.locals.runtime?.env?.JWT_SECRET || import.meta.env.JWT_SECRET;
      if (!jwtSecret) {
        console.error('[middleware] JWT_SECRET 未設定');
        const redirect = encodeURIComponent(pathname);
        return context.redirect(
          `/admin/login?redirect=${redirect}&reason=no-secret`
        );
      }

      const jwtCookie = context.cookies.get(JWT_COOKIE);
      if (!jwtCookie?.value) {
        const redirect = encodeURIComponent(pathname);
        return context.redirect(`/admin/login?redirect=${redirect}`);
      }

      const payload = await verifyJwt(jwtCookie.value, jwtSecret);
      // 安全邊界：讀者 token（role='reader'）與 admin token 共用 JWT_SECRET，
      // 僅靠 role 區分權限——admin 頁面一律拒絕 reader token（與 Worker requireJwt 一致）
      if (!payload || payload.role === 'reader') {
        console.error('[middleware] JWT 驗證失敗');
        context.cookies.delete(JWT_COOKIE, { path: '/' });
        context.cookies.delete(ACTIVE_COOKIE, { path: '/' });
        const redirect = encodeURIComponent(pathname);
        return context.redirect(
          `/admin/login?redirect=${redirect}&reason=jwt-invalid`
        );
      }

      context.locals.user = {
        username: payload.sub,
        role: payload.role,
        displayName: payload.display_name,
      };
    }
  }

  return next();
});
