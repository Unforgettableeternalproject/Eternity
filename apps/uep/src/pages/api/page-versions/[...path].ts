import type { APIRoute } from 'astro';

import { getApiBase, TEST_MODE_COOKIE_NAME } from '../../../lib/apiBase';

export const prerender = false;

const JWT_COOKIE = 'uep-admin-jwt';

/**
 * 頁面版本紀錄 SSR proxy — 代理到 content-api 的 `/api/page-versions/*`。
 *
 * 版本快照可能含草稿或鎖定內容，全段僅 admin 可讀寫；admin JWT 是 httpOnly
 * cookie，瀏覽器端讀不到，必須由 server 端轉發。
 *
 * ⚠️ rest 參數會匹配零段，`/api/page-versions` 本身（列表 GET／建立 POST）
 * 也走這裡，此時 `params.path` 為 undefined。
 */

/** 逐段重新編碼路徑，保住 `/` 的路徑語意。 */
function encodeSubpath(path: string | undefined): string {
  if (!path) return '';
  return path.split('/').map(encodeURIComponent).join('/');
}

/** 路徑含 `.` 或 `..` 段（params.path 已解碼，`%2e%2e` 也會落在這裡） */
function hasDotSegment(path: string | undefined): boolean {
  if (!path) return false;
  return path.split('/').some((seg) => seg === '.' || seg === '..');
}

function makeHandler(): APIRoute {
  return async ({ request, cookies, params, url }) => {
    const contentApi = getApiBase(
      cookies.get(TEST_MODE_COOKIE_NAME)?.value ?? null
    );
    // `.`／`..` 段會讓 fetch 的 URL 正規化跳出 /api/page-versions 前綴
    if (hasDotSegment(params.path)) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Invalid path' }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const subpath = encodeSubpath(params.path);
    const target = `${contentApi}/api/page-versions${subpath ? `/${subpath}` : ''}${url.search}`;
    const headers = new Headers();
    const jwt = cookies.get(JWT_COOKIE)?.value;
    if (jwt) headers.set('Authorization', `Bearer ${jwt}`);
    const contentType = request.headers.get('Content-Type');
    if (contentType) headers.set('Content-Type', contentType);

    try {
      const response = await fetch(target, {
        method: request.method,
        headers,
        body: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)
          ? await request.arrayBuffer()
          : undefined,
      });
      return new Response(await response.text(), {
        status: response.status,
        headers: {
          'Content-Type':
            response.headers.get('Content-Type') || 'application/json',
          'Cache-Control': 'private, no-store',
        },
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

/** GET /api/page-versions, /api/page-versions/:id */
export const GET: APIRoute = makeHandler();

/** POST /api/page-versions, /api/page-versions/:id/restore */
export const POST: APIRoute = makeHandler();

/** PATCH /api/page-versions/:id */
export const PATCH: APIRoute = makeHandler();
