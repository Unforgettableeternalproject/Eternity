/**
 * `GET`／`HEAD /api/assets/:key`。
 *
 * 訪客限制關閉時維持長效公開快取。開啟時，只有公開引用的檔案可匿名讀取；
 * 其他需要 media token 或管理端身分。拒絕回應不區分檔案是否存在，
 * 且在碰 R2 之前就決定。
 */

import { requireJwtOrApiToken } from './auth';
import { verifyMediaToken } from './media-token';
import { isRevocationReady } from './public-refs';
import { loginRequiredResponse, readGuestRestriction } from './viewer-access';
import type { Env } from './types';

/** 放行依據；`open` 代表限制關閉，`unknown` 代表讀不到開關狀態 */
type Grant = 'open' | 'unknown' | 'public' | 'private';

const CACHE_CONTROL: Record<Grant, string> = {
  open: 'public, max-age=31536000, immutable',
  unknown: 'no-store',
  public: 'public, max-age=300',
  private: 'private, max-age=3600',
};

async function resolveGrant(
  request: Request,
  env: Env,
  url: URL,
  key: string | null
): Promise<Grant | null> {
  const restricted = await readGuestRestriction(env.CONTENT_DB);
  if (restricted === false) return 'open';
  // 無法得知開關狀態時放行：資產 key 要先從內容取得，而內容端點在同一情況下
  // 已經擋下；反過來若資產也擋，一次 D1 暫時錯誤就會讓全站圖片與音檔失效
  // （包括開關根本沒開的情況）。這種回應不可進快取。
  if (restricted === null) return 'unknown';
  if (await verifyMediaToken(env, url.searchParams.get('mt'))) {
    return 'private';
  }
  if (await requireJwtOrApiToken(request, env)) return 'private';
  if (key === null) return null;
  // 收回機制不完整時，現有的放行紀錄不可信
  if (!(await isRevocationReady(env.CONTENT_DB))) return null;
  try {
    const ref = await env.CONTENT_DB.prepare(
      'SELECT 1 AS ok FROM public_asset_refs WHERE asset_key = ? LIMIT 1'
    )
      .bind(key)
      .first<{ ok: number }>();
    return ref ? 'public' : null;
  } catch (error) {
    console.error('查詢公開資產引用失敗，視為非公開：', error);
    return null;
  }
}

/** 限制開啟時的放行才帶 ETag 與條件請求 */
const isRestricted = (grant: Grant) =>
  grant === 'public' || grant === 'private';

function notFound(grant: Grant, cors: Record<string, string>): Response {
  return new Response(JSON.stringify({ ok: false, error: 'Not found' }), {
    status: 404,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      ...(grant === 'open'
        ? {}
        : {
            'Cache-Control':
              grant === 'unknown' ? 'no-store' : 'private, no-store',
          }),
    },
  });
}

function baseHeaders(
  obj: R2Object,
  grant: Grant,
  cors: Record<string, string>
): Headers {
  const headers = new Headers(cors);
  headers.set(
    'Content-Type',
    obj.httpMetadata?.contentType || 'application/octet-stream'
  );
  headers.set('Cache-Control', CACHE_CONTROL[grant]);
  headers.set('Accept-Ranges', 'bytes');
  if (isRestricted(grant)) headers.set('ETag', obj.httpEtag);
  return headers;
}

function matchesEtag(request: Request, etag: string): boolean {
  const header = request.headers.get('If-None-Match');
  if (!header) return false;
  return header
    .split(',')
    .map((value) => value.trim().replace(/^W\//, ''))
    .some((value) => value === '*' || value === etag);
}

export async function serveAsset(
  request: Request,
  env: Env,
  url: URL,
  /** null＝路徑無法解碼 */
  key: string | null,
  cors: Record<string, string>
): Promise<Response> {
  const grant = await resolveGrant(request, env, url, key);
  if (!grant) return loginRequiredResponse(cors);
  if (key === null) return notFound(grant, cors);

  // HEAD，或需要比對 ETag 時，先只讀物件資訊
  if (
    request.method === 'HEAD' ||
    (isRestricted(grant) && request.headers.has('If-None-Match'))
  ) {
    const head = await env.ASSETS_BUCKET.head(key);
    if (!head) return notFound(grant, cors);
    const headers = baseHeaders(head, grant, cors);
    if (isRestricted(grant) && matchesEtag(request, head.httpEtag)) {
      return new Response(null, { status: 304, headers });
    }
    if (request.method === 'HEAD') {
      headers.set('Content-Length', String(head.size));
      return new Response(null, { headers });
    }
  }

  // 解析 Range header 以支援音訊 seek（瀏覽器 <audio> 需要 206 Partial Content）
  const rangeHeader = request.headers.get('Range');
  const obj = await env.ASSETS_BUCKET.get(
    key,
    rangeHeader ? { range: request.headers } : undefined
  );
  if (!obj) return notFound(grant, cors);
  const headers = baseHeaders(obj, grant, cors);
  // R2 有處理 Range 時會在 obj.range 回傳實際範圍
  if (rangeHeader && obj.range) {
    const r = obj.range;
    const offset = 'offset' in r ? (r.offset ?? 0) : 0;
    const length = 'length' in r ? r.length : undefined;
    const suffix = 'suffix' in r ? r.suffix : undefined;
    let start: number;
    let end: number;
    if (suffix != null) {
      start = obj.size - suffix;
      end = obj.size - 1;
    } else if (length != null) {
      start = offset;
      end = offset + length - 1;
    } else {
      start = offset;
      end = obj.size - 1;
    }
    headers.set('Content-Length', String(end - start + 1));
    headers.set('Content-Range', `bytes ${start}-${end}/${obj.size}`);
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set('Content-Length', String(obj.size));
  return new Response(obj.body, { headers });
}
