/**
 * `GET`／`HEAD /api/assets/:key`。
 *
 * 訪客限制關閉時維持長效公開快取。開啟時，只有公開引用的檔案可匿名讀取；
 * 其他需要 media token 或管理端身分。拒絕回應不區分檔案是否存在，
 * 且在碰 R2 之前就決定。
 *
 * 有聲書前綴的檔案不由這個端點提供，任何身分與開關狀態皆然。
 */

import { requireJwtOrApiToken } from './auth';
import { verifyMediaToken } from './media-token';
import { isNarrationKey } from './narration-keys';
import { isRevocationReady } from './public-refs';
import { loginRequiredResponse, readGuestRestriction } from './viewer-access';
import { resolveAncestors, type VisibilityNode } from './visibility';
import type { Env } from './types';

/**
 * 引用這個檔案的頁面裡，是否至少一個沒有被祖先鎖定或排除。放行紀錄只在
 * 資料變動時收回該頁本身的列，祖先的條件在讀取時判定。
 */
async function hasOpenRef(db: D1Database, key: string): Promise<boolean> {
  const [owners, chain] = await db.batch([
    db
      .prepare('SELECT owner_id FROM public_asset_refs WHERE asset_key = ?')
      .bind(key),
    db
      .prepare(
        `WITH RECURSIVE chain(id, parent_id, status, deleted_at, metadata) AS (
           SELECT id, parent_id, status, deleted_at, metadata FROM pages
           WHERE id IN (SELECT owner_id FROM public_asset_refs WHERE asset_key = ?)
           UNION
           SELECT p.id, p.parent_id, p.status, p.deleted_at, p.metadata
           FROM pages p JOIN chain c ON p.id = c.parent_id
         )
         SELECT * FROM chain`
      )
      .bind(key),
  ]);
  const nodes = chain.results as unknown as VisibilityNode[];
  const cascade = resolveAncestors(nodes);
  return (owners.results as unknown as { owner_id: string }[]).some(
    ({ owner_id }) => {
      const state = cascade.get(owner_id);
      // 站台首頁不是頁面列，沒有祖先
      return !state || (!state.excluded && !state.locked);
    }
  );
}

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
    return (await hasOpenRef(env.CONTENT_DB, key)) ? 'public' : null;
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

/** R2 物件轉回應；有處理 Range 時回 206 與 `Content-Range` */
function bodyResponse(
  obj: R2ObjectBody,
  headers: Headers,
  ranged: boolean
): Response {
  // R2 有處理 Range 時會在 obj.range 回傳實際範圍
  if (ranged && obj.range) {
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

/**
 * 以固定標頭送出單一物件（GET／HEAD，支援 Range）。不做任何授權判定。
 * 物件不存在回 null。
 */
export async function rangeResponse(
  bucket: R2Bucket,
  key: string,
  request: Request,
  init: Record<string, string>
): Promise<Response | null> {
  const headers = new Headers(init);
  headers.set('Accept-Ranges', 'bytes');
  if (request.method === 'HEAD') {
    const head = await bucket.head(key);
    if (!head) return null;
    headers.set('Content-Length', String(head.size));
    return new Response(null, { headers });
  }
  const ranged = request.headers.has('Range');
  let obj: R2ObjectBody | null;
  try {
    obj = await bucket.get(
      key,
      ranged ? { range: request.headers } : undefined
    );
  } catch (error) {
    // R2 對超出檔案大小的範圍丟例外
    const head = ranged ? await bucket.head(key) : null;
    if (!head) throw error;
    headers.set('Content-Range', `bytes */${head.size}`);
    return new Response(null, { status: 416, headers });
  }
  return obj ? bodyResponse(obj, headers, ranged) : null;
}

export async function serveAsset(
  request: Request,
  env: Env,
  url: URL,
  /** null＝路徑無法解碼 */
  key: string | null,
  cors: Record<string, string>
): Promise<Response> {
  // 排在所有放行判定之前
  if (key !== null && isNarrationKey(key)) return notFound('private', cors);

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
  return bodyResponse(obj, baseHeaders(obj, grant, cors), !!rangeHeader);
}
