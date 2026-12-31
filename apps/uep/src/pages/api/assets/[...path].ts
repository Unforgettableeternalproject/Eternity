import type { APIRoute } from 'astro';

import { getApiBase, TEST_MODE_COOKIE_NAME } from '../../../lib/apiBase';

export const prerender = false;

const JWT_COOKIE = 'uep-admin-jwt';

/** 代理到 content-api，從 httpOnly cookie 取得 JWT，轉換為 Bearer token */
async function proxyToWorker(
  request: Request,
  jwt: string | undefined,
  subpath: string,
  contentApi: string
): Promise<Response> {
  const { search } = new URL(request.url);
  const target = `${contentApi}/api/assets/${subpath}${search}`;
  const headers = new Headers();
  if (jwt) headers.set('Authorization', `Bearer ${jwt}`);
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  for (const name of ['Range', 'If-None-Match', 'If-Range']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const res = await fetch(target, {
    method: request.method,
    headers,
    body: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)
      ? await request.arrayBuffer()
      : undefined,
  });

  const headersOut = new Headers();
  for (const name of [
    'Content-Type',
    'Content-Length',
    'Content-Range',
    'Accept-Ranges',
    'Cache-Control',
    'ETag',
    'Vary',
  ]) {
    const value = res.headers.get(name);
    if (value) headersOut.set(name, value);
  }

  // 304 與 HEAD 不可帶 body
  const bodyless = request.method === 'HEAD' || res.status === 304;
  return new Response(bodyless ? null : await res.arrayBuffer(), {
    status: res.status,
    headers: headersOut,
  });
}

function makeHandler(): APIRoute {
  return async ({ request, cookies, params }) => {
    const jwt = cookies.get(JWT_COOKIE)?.value;
    const contentApi = getApiBase(
      cookies.get(TEST_MODE_COOKIE_NAME)?.value ?? null
    );
    try {
      return await proxyToWorker(request, jwt, params.path!, contentApi);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Proxy error';
      return new Response(JSON.stringify({ ok: false, error: msg }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  };
}

/** DELETE /api/assets/batch, DELETE /api/assets/:key */
export const DELETE: APIRoute = makeHandler();

/** GET /api/assets/:key, HEAD /api/assets/:key */
export const GET: APIRoute = makeHandler();
export const HEAD: APIRoute = makeHandler();

/** POST /api/assets/rename */
export const POST: APIRoute = makeHandler();
