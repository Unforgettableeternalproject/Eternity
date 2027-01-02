import type { APIRoute } from 'astro';

import { getApiBase, TEST_MODE_COOKIE_NAME } from '../../../lib/apiBase';

export const prerender = false;

const JWT_COOKIE = 'uep-admin-jwt';

/**
 * 有聲書端點的同源代理：帶上管理員 JWT，本體與回應都以串流轉送，
 * 音檔不在代理端整包緩衝。
 */
function makeHandler(): APIRoute {
  return async ({ request, cookies, url }) => {
    const contentApi = getApiBase(
      cookies.get(TEST_MODE_COOKIE_NAME)?.value ?? null
    );
    const headers = new Headers();
    const jwt = cookies.get(JWT_COOKIE)?.value;
    if (jwt) headers.set('Authorization', `Bearer ${jwt}`);
    // Content-Length 要跟著本體走，Worker 端才能直接串流寫入
    for (const name of ['Content-Type', 'Content-Length', 'Range']) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const upload = request.method === 'PUT';

    try {
      const response = await fetch(
        `${contentApi}${url.pathname}${url.search}`,
        {
          method: request.method,
          headers,
          // 串流本體的請求需要 duplex（Node 的 fetch 要求）
          ...(upload ? { body: request.body, duplex: 'half' } : {}),
        }
      );
      const out = new Headers();
      for (const name of [
        'Content-Type',
        'Content-Length',
        'Content-Range',
        'Accept-Ranges',
        'Cache-Control',
        'Vary',
      ]) {
        const value = response.headers.get(name);
        if (value) out.set(name, value);
      }
      return new Response(request.method === 'HEAD' ? null : response.body, {
        status: response.status,
        headers: out,
      });
    } catch (error) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: error instanceof Error ? error.message : 'Proxy error',
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } }
      );
    }
  };
}

export const GET: APIRoute = makeHandler();
export const HEAD: APIRoute = makeHandler();
export const PUT: APIRoute = makeHandler();
