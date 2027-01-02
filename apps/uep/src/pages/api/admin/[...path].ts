import type { APIRoute } from 'astro';

import { getApiBase, TEST_MODE_COOKIE_NAME } from '../../../lib/apiBase';

export const prerender = false;

const JWT_COOKIE = 'uep-admin-jwt';

/** 只轉送這些子路徑；權限由 Worker 驗證管理員 JWT */
const ALLOWED = new Set([
  'visibility',
  'public-refs/backfill',
  'guest-restriction',
  'concepts-visibility',
]);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CAMPAIGN_ACTIONS =
  'preview|test|confirm|send-next|pause|resume|cancel|retry|delete';
/** 通知信端點：固定的幾條路徑，加上帶 campaign id 的形狀 */
const MAIL_PATH = new RegExp(
  `^mail/(?:candidates|overview|subscribers|suppressions(?:/remove)?|campaigns(?:/${UUID}(?:/(?:${CAMPAIGN_ACTIONS}))?)?)$`
);

const isAllowed = (path: string) => ALLOWED.has(path) || MAIL_PATH.test(path);

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    },
  });

/**
 * 後台端點的同源 proxy：把 httpOnly cookie 裡的管理員 JWT 轉成
 * Bearer。不帶任何環境裡的權杖。
 */
const handler: APIRoute = async ({ request, cookies, params, url }) => {
  if (!params.path || !isAllowed(params.path)) {
    return json({ ok: false, error: 'Not found' }, 404);
  }
  // 寫入請求只收本站自己發出的 JSON：跨站表單帶得上 cookie，但帶不出這兩項
  if (request.method !== 'GET') {
    if (request.headers.get('Origin') !== url.origin) {
      return json({ ok: false, error: '不接受其他網站發出的請求' }, 403);
    }
    const type = request.headers.get('Content-Type') ?? '';
    if (type.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json({ ok: false, error: '請求內容必須是 JSON' }, 415);
    }
  }
  const contentApi = getApiBase(
    cookies.get(TEST_MODE_COOKIE_NAME)?.value ?? null
  );
  const headers = new Headers();
  const jwt = cookies.get(JWT_COOKIE)?.value;
  if (jwt) headers.set('Authorization', `Bearer ${jwt}`);
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);

  try {
    const response = await fetch(
      `${contentApi}/api/admin/${params.path}${url.search}`,
      {
        method: request.method,
        headers,
        body: ['POST', 'PUT'].includes(request.method)
          ? await request.arrayBuffer()
          : undefined,
      }
    );
    return new Response(await response.text(), {
      status: response.status,
      headers: {
        'Content-Type':
          response.headers.get('Content-Type') || 'application/json',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (error) {
    return json(
      {
        ok: false,
        error: error instanceof Error ? error.message : 'Proxy error',
      },
      502
    );
  }
};

export const GET = handler;
export const PUT = handler;
export const POST = handler;
