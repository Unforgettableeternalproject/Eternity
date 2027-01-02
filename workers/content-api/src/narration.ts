/**
 * 有聲書端點 `/api/narration/*`。
 *
 * 讀者端：
 * - GET link/:area/:slug      可播放的音檔路徑與長度
 * - GET manifest/:area/:slug  對照檔
 * - GET audio/:area/:slug     音檔（支援 Range；`?nt=` 代替讀者身分）
 *
 * 能不能讀與單頁內容端點同一套判定。不可讀、沒掛音檔、檔案不存在共用同一個
 * 回應。
 *
 * 管理端：
 * - PUT audio|manifest/:area/:slug  上傳單一檔案，回傳 key；掛到頁面走存檔
 * - GET status/:area/:slug          目前指標與內文是否已變更
 * - GET|PUT object/:key             以 key 讀寫物件（內容同步用）
 */

import { rangeResponse } from './asset-serving';
import { requireJwtOrApiToken } from './auth';
import {
  isWellFormedNarrationKey,
  narrationDir,
  parsePageNarration,
} from './narration-keys';
import { issueNarrationToken, verifyNarrationToken } from './narration-token';
import { readFullPageRow } from './page-read';
import { computeContentOnlyHash } from './page-versions';
import {
  canonicalizePagePath,
  isNarratablePage,
  MANIFEST_LIMITS,
  parseNarrationManifest,
} from './shared-rules';
import type { Env, PageRow } from './types';
import {
  loginRequiredResponse,
  resolveAccess,
  type ViewerAccess,
} from './viewer-access';

/** 單一音檔上限；低於平台的請求本體上限 */
export const MAX_AUDIO_BYTES = 90 * 1024 * 1024;
/** 對照檔上限（位元組）；字元數上限另由驗證器把關 */
export const MAX_MANIFEST_BYTES = MANIFEST_LIMITS.rawLength * 3;

const PRIVATE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization',
};

function reply(
  body: unknown,
  status: number,
  cors: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      ...PRIVATE_HEADERS,
    },
  });
}

const failure = (error: string, status: number, cors: Record<string, string>) =>
  reply({ ok: false, error }, status, cors);

/** 讀者端的拒絕回應：與單頁內容端點在同一模式下對不存在頁面的回應一致 */
function denied(
  access: Pick<ViewerAccess, 'restricted'>,
  cors: Record<string, string>
): Response {
  return access.restricted
    ? loginRequiredResponse(cors)
    : failure('Page not found', 404, cors);
}

async function readerNarration(
  env: Env,
  area: string,
  slug: string,
  access: Pick<ViewerAccess, 'privileged' | 'restricted'>
) {
  const row = await readFullPageRow(env.CONTENT_DB, area, slug, access);
  if (!row) return null;
  const meta = JSON.parse(row.metadata || '{}') as Record<string, unknown>;
  return parsePageNarration(meta.narration, row.id);
}

async function serveReader(
  kind: 'link' | 'manifest' | 'audio',
  area: string,
  slug: string,
  request: Request,
  env: Env,
  url: URL,
  cors: Record<string, string>
): Promise<Response> {
  const id = `${area}/${slug}`;
  let access = await resolveAccess(request, env, url);
  if (
    kind === 'audio' &&
    access.restricted &&
    (await verifyNarrationToken(env, id, url.searchParams.get('nt')))
  ) {
    access = { ...access, privileged: false, restricted: false };
  }
  const narration = await readerNarration(env, area, slug, access);
  if (!narration) return denied(access, cors);

  if (kind === 'link') {
    const path = `/api/narration/audio/${id}`;
    // 有身分的讀者才需要簽章；訪客與限制關閉時直接讀得到
    const signed =
      access.label && access.label !== 'guest'
        ? await issueNarrationToken(env, id)
        : null;
    return reply(
      {
        ok: true,
        data: {
          audioUrl: signed ? `${path}?nt=${signed.token}` : path,
          expiresAt: signed?.expiresAt ?? null,
          durationMs: narration.durationMs,
        },
      },
      200,
      cors
    );
  }

  const response = await rangeResponse(
    env.ASSETS_BUCKET,
    kind === 'audio' ? narration.audioKey : narration.manifestKey,
    request,
    {
      ...cors,
      ...PRIVATE_HEADERS,
      'Content-Type': kind === 'audio' ? 'audio/mpeg' : 'application/json',
    }
  );
  return response ?? denied(access, cors);
}

/** 邊讀邊算，超過上限立即中止並回 null */
export async function readLimited(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<ArrayBuffer | null> {
  const reader = body.getReader();
  let size = 0;
  let exceeded = false;
  const limited = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) return controller.close();
      size += value.byteLength;
      if (size <= maxBytes) return controller.enqueue(value);
      exceeded = true;
      await reader.cancel();
      // 正常收尾、由旗標丟棄結果；以錯誤中止會留下未處理的 rejection
      controller.close();
    },
  });
  const buffer = await new Response(limited).arrayBuffer();
  return exceeded ? null : buffer;
}

/** 對照檔原文；超過上限回 null */
async function readManifestText(request: Request): Promise<string | null> {
  if (Number(request.headers.get('Content-Length')) > MAX_MANIFEST_BYTES) {
    return null;
  }
  if (!request.body) return '';
  const buffer = await readLimited(request.body, MAX_MANIFEST_BYTES);
  return buffer && new TextDecoder().decode(buffer);
}

/** 有 Content-Length 時直接串流寫入；沒有時只能整包緩衝 */
async function storeBody(
  bucket: R2Bucket,
  key: string,
  request: Request,
  contentType: string,
  maxBytes: number
): Promise<'ok' | 'empty' | 'too-large'> {
  const length = Number(request.headers.get('Content-Length') ?? NaN);
  if (length > maxBytes) return 'too-large';
  if (!request.body || length === 0) return 'empty';
  const body = Number.isFinite(length)
    ? request.body
    : await readLimited(request.body, maxBytes);
  if (body === null) return 'too-large';
  if (body instanceof ArrayBuffer && body.byteLength === 0) return 'empty';
  await bucket.put(key, body, { httpMetadata: { contentType } });
  return 'ok';
}

const storeFailure = (
  result: 'empty' | 'too-large',
  cors: Record<string, string>
) =>
  result === 'empty'
    ? failure('沒有檔案內容', 400, cors)
    : failure('檔案超過大小上限', 413, cors);

function newKey(dir: string, ext: 'mp3' | 'json'): string {
  const random = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return `${dir}${Date.now().toString(36)}${random}.${ext}`;
}

async function upload(
  kind: 'audio' | 'manifest',
  area: string,
  slug: string,
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  const id = `${area}/${slug}`;
  const page = await env.CONTENT_DB.prepare(
    'SELECT page_type FROM pages WHERE id = ? AND deleted_at IS NULL'
  )
    .bind(id)
    .first<Pick<PageRow, 'page_type'>>();
  if (!page) return failure('Page not found', 404, cors);
  if (!isNarratablePage(area, page.page_type)) {
    return failure('這一頁不支援有聲書', 400, cors);
  }
  const dir = await narrationDir(id);

  if (kind === 'audio') {
    if (request.headers.get('Content-Type') !== 'audio/mpeg') {
      return failure('音檔必須是 mp3', 415, cors);
    }
    const audioKey = newKey(dir, 'mp3');
    const result = await storeBody(
      env.ASSETS_BUCKET,
      audioKey,
      request,
      'audio/mpeg',
      MAX_AUDIO_BYTES
    );
    if (result !== 'ok') return storeFailure(result, cors);
    return reply({ ok: true, data: { audioKey } }, 201, cors);
  }

  const text = await readManifestText(request);
  if (text === null) return failure('對照檔過大', 413, cors);
  const parsed = parseNarrationManifest(text);
  if (!parsed.ok) return failure(parsed.error, 400, cors);
  const { manifest } = parsed;
  if (canonicalizePagePath(manifest.pageId) !== canonicalizePagePath(id)) {
    return failure('對照檔屬於另一頁（pageId 不符）', 400, cors);
  }
  const manifestKey = newKey(dir, 'json');
  await env.ASSETS_BUCKET.put(manifestKey, JSON.stringify(manifest), {
    httpMetadata: { contentType: 'application/json' },
  });
  return reply(
    { ok: true, data: { manifestKey, durationMs: manifest.durationMs } },
    201,
    cors
  );
}

async function status(
  area: string,
  slug: string,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  const id = `${area}/${slug}`;
  const row = await env.CONTENT_DB.prepare(
    'SELECT content, metadata FROM pages WHERE id = ? AND deleted_at IS NULL'
  )
    .bind(id)
    .first<Pick<PageRow, 'content' | 'metadata'>>();
  if (!row) return failure('Page not found', 404, cors);
  const meta = JSON.parse(row.metadata || '{}') as Record<string, unknown>;
  const narration = await parsePageNarration(meta.narration, id);
  if (!narration) {
    return reply(
      { ok: true, data: { narration: null, stale: false, missing: false } },
      200,
      cors
    );
  }
  const [audio, manifest] = await Promise.all([
    env.ASSETS_BUCKET.head(narration.audioKey),
    env.ASSETS_BUCKET.head(narration.manifestKey),
  ]);
  const stale =
    !!narration.contentHash &&
    narration.contentHash !== (await computeContentOnlyHash(row.content));
  return reply(
    { ok: true, data: { narration, stale, missing: !audio || !manifest } },
    200,
    cors
  );
}

async function objectRoute(
  rawKey: string,
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  let key: string;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    return failure('Not found', 404, cors);
  }
  if (!isWellFormedNarrationKey(key)) return failure('Not found', 404, cors);
  const contentType = key.endsWith('.mp3') ? 'audio/mpeg' : 'application/json';

  if (request.method === 'PUT') {
    // 對照檔一樣要驗：內容的 pageId 必須就是 key 目錄所屬的頁
    if (key.endsWith('.json')) {
      const text = await readManifestText(request);
      if (text === null) return failure('對照檔過大', 413, cors);
      const parsed = parseNarrationManifest(text);
      if (!parsed.ok) return failure(parsed.error, 400, cors);
      if (!key.startsWith(await narrationDir(parsed.manifest.pageId))) {
        return failure('對照檔屬於另一頁（pageId 不符）', 400, cors);
      }
      await env.ASSETS_BUCKET.put(key, JSON.stringify(parsed.manifest), {
        httpMetadata: { contentType },
      });
    } else {
      const result = await storeBody(
        env.ASSETS_BUCKET,
        key,
        request,
        contentType,
        MAX_AUDIO_BYTES
      );
      if (result !== 'ok') return storeFailure(result, cors);
    }
    await env.CONTENT_DB.prepare('DELETE FROM deleted_assets WHERE key = ?')
      .bind(key)
      .run();
    return reply({ ok: true, data: { key } }, 201, cors);
  }

  const response = await rangeResponse(env.ASSETS_BUCKET, key, request, {
    ...cors,
    ...PRIVATE_HEADERS,
    'Content-Type': contentType,
  });
  return response ?? failure('Not found', 404, cors);
}

/** 不是有聲書路由回 null */
export async function handleNarrationRoutes(
  path: string,
  request: Request,
  url: URL,
  env: Env,
  cors: Record<string, string>
): Promise<Response | null> {
  const linkMatch = path.match(/^\/api\/narration\/link\/([a-z]+)\/(.+)$/);
  const manifestMatch = path.match(
    /^\/api\/narration\/manifest\/([a-z]+)\/(.+)$/
  );
  const audioMatch = path.match(/^\/api\/narration\/audio\/([a-z]+)\/(.+)$/);
  const statusMatch = path.match(/^\/api\/narration\/status\/([a-z]+)\/(.+)$/);
  const objectMatch = path.match(/^\/api\/narration\/object\/(.+)$/);

  const isRead = request.method === 'GET' || request.method === 'HEAD';
  const isPut = request.method === 'PUT';
  const isAdmin = async () =>
    (await requireJwtOrApiToken(request, env)) !== null;

  if (linkMatch && isRead) {
    const [, area, slug] = linkMatch;
    return serveReader('link', area, slug, request, env, url, cors);
  }

  const fileMatch = manifestMatch ?? audioMatch;
  if (fileMatch) {
    const kind = manifestMatch ? 'manifest' : 'audio';
    const [, area, slug] = fileMatch;
    if (isRead) {
      return serveReader(kind, area, slug, request, env, url, cors);
    }
    if (isPut) {
      if (!(await isAdmin())) return failure('Unauthorized', 401, cors);
      return upload(kind, area, slug, request, env, cors);
    }
  }

  if (statusMatch && isRead) {
    if (!(await isAdmin())) return failure('Unauthorized', 401, cors);
    return status(statusMatch[1], statusMatch[2], env, cors);
  }

  if (objectMatch && (isRead || isPut)) {
    if (!(await isAdmin())) return failure('Unauthorized', 401, cors);
    return objectRoute(objectMatch[1], request, env, cors);
  }

  return null;
}
