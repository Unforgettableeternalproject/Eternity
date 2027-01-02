/**
 * 訪客限制的後台端點：頁面公開旗標（pages.is_public）、公開資產重建、
 * 限制的啟用開關，以及 Concepts 條目的訪客可見性清單。
 *
 * 只收 admin JWT：API_TOKEN、LOBBY_TOKEN 與讀者 token 一律拒絕。
 * 寫入只動 is_public，不改 updated_at／status（公開狀態各環境獨立，
 * 不該讓同步或最近更新把它當成內容變更）。
 */

import { requireJwt } from './auth';
import { reportConceptsVisibility } from './concepts-report';
import {
  isAlwaysPublic,
  parseGuestRestriction,
  resetGuestRestrictionCache,
} from './viewer-access';
import { createGuestContext } from './guest-context';
import {
  GUEST_ROW_COLS,
  isReadableRow,
  readableConceptsIds,
} from './guest-view';
import {
  backfillPublicRefs,
  dependentsMark,
  checkRevocation,
  refreshPublicRefs,
  trustResetStatements,
  resetRevocationCache,
  RevocationIncompleteError,
  withStaleFlag,
  type RefsMark,
} from './public-refs';
import { cascadeRows, parseMetadata } from './visibility';
import type { Env, PageRow } from './types';

/** 單次請求可指定的頁面數上限 */
const MAX_IDS = 2000;
/** D1 單一陳述式的綁定參數上限為 100 */
const CHUNK = 90;

function respond(
  body: unknown,
  status: number,
  cors: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    },
  });
}

/** 公開狀態變更後的衍生資料更新掛在這裡 */
async function onVisibilityChanged(
  env: Env,
  changedIds: string[],
  before: RefsMark | null
): Promise<boolean> {
  return refreshPublicRefs(env, changedIds, before);
}

async function listVisibility(
  env: Env,
  area: string,
  cors: Record<string, string>
): Promise<Response> {
  const { results } = await env.CONTENT_DB.prepare(
    `SELECT ${GUEST_ROW_COLS} FROM pages WHERE area = ? AND deleted_at IS NULL ORDER BY sort_order ASC`
  )
    .bind(area)
    .all<PageRow>();
  const rows = results || [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const context = createGuestContext(env.CONTENT_DB);
  const gates = {
    concepts:
      area === 'concepts'
        ? await readableConceptsIds(context)
        : new Set<string>(),
    flags: area === 'echoes' ? await context.flags() : new Set<string>(),
  };
  const readable = new Set(
    cascadeRows(rows)
      .filter((row) => isReadableRow(row, gates))
      .map((row) => row.id)
  );

  const hasClosedAncestor = (row: PageRow): boolean => {
    const seen = new Set<string>();
    let parentId = row.parent_id;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) return false;
      if (!readable.has(parent.id)) return true;
      parentId = parent.parent_id;
    }
    return false;
  };

  return respond(
    {
      ok: true,
      data: {
        pages: rows.map((row) => ({
          id: row.id,
          parentId: row.parent_id,
          title: row.title,
          slug: row.slug,
          pageType: row.page_type,
          depth: row.depth,
          sortOrder: row.sort_order,
          isPublic: row.is_public === 1,
          alwaysPublic: isAlwaysPublic(row),
          guestReadable: readable.has(row.id),
        })),
        publicUnderPrivate: rows
          .filter(
            (row) =>
              readable.has(row.id) &&
              !isAlwaysPublic(row) &&
              hasClosedAncestor(row)
          )
          .map((row) => row.id),
      },
    },
    200,
    cors
  );
}

interface VisibilityRequest {
  ids: string[];
  isPublic: boolean;
  includeDescendants: boolean;
  includeAncestors: boolean;
}

function parseRequest(body: unknown): VisibilityRequest | string {
  if (!body || typeof body !== 'object') return '請求格式錯誤';
  const { ids, isPublic, includeDescendants, includeAncestors } =
    body as Record<string, unknown>;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > MAX_IDS ||
    !ids.every((id) => typeof id === 'string' && id)
  ) {
    return `ids 必須是 1 到 ${MAX_IDS} 個頁面 id`;
  }
  if (typeof isPublic !== 'boolean') return 'isPublic 必須是布林值';
  if (includeAncestors === true && !isPublic) {
    return 'includeAncestors 只能用於設為公開';
  }
  return {
    ids: [...new Set(ids as string[])],
    isPublic,
    includeDescendants: includeDescendants === true,
    includeAncestors: includeAncestors === true,
  };
}

async function updateVisibility(
  env: Env,
  body: unknown,
  cors: Record<string, string>
): Promise<Response> {
  const request = parseRequest(body);
  if (typeof request === 'string') {
    return respond({ ok: false, error: request }, 400, cors);
  }

  const { results } = await env.CONTENT_DB.prepare(
    'SELECT id, parent_id, is_public FROM pages WHERE deleted_at IS NULL'
  ).all<{ id: string; parent_id: string | null; is_public: number }>();
  const rows = results || [];
  const byId = new Map(rows.map((row) => [row.id, row]));

  const missing = request.ids.filter((id) => !byId.has(id));
  if (missing.length > 0) {
    return respond(
      { ok: false, error: '部分頁面不存在或已刪除', data: { missing } },
      400,
      cors
    );
  }

  const targets = new Set(request.ids);
  if (request.includeDescendants) {
    const children = new Map<string, string[]>();
    for (const row of rows) {
      if (!row.parent_id) continue;
      const list = children.get(row.parent_id);
      if (list) list.push(row.id);
      else children.set(row.parent_id, [row.id]);
    }
    const queue = [...request.ids];
    while (queue.length > 0) {
      for (const child of children.get(queue.pop()!) ?? []) {
        if (targets.has(child)) continue;
        targets.add(child);
        queue.push(child);
      }
    }
  }
  if (request.includeAncestors) {
    for (const id of request.ids) {
      let parentId = byId.get(id)?.parent_id;
      while (parentId && byId.has(parentId) && !targets.has(parentId)) {
        targets.add(parentId);
        parentId = byId.get(parentId)?.parent_id;
      }
    }
  }

  const value = request.isPublic ? 1 : 0;
  const changed = [...targets].filter(
    (id) => byId.get(id)!.is_public !== value
  );
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < changed.length; i += CHUNK) {
    const slice = changed.slice(i, i + CHUNK);
    statements.push(
      env.CONTENT_DB.prepare(
        `UPDATE pages SET is_public = ? WHERE deleted_at IS NULL AND id IN (${slice.map(() => '?').join(', ')})`
      ).bind(value, ...slice)
    );
  }
  let stale = false;
  if (statements.length > 0) {
    const before = await dependentsMark(env);
    await env.CONTENT_DB.batch(statements);
    stale = await onVisibilityChanged(env, changed, before);
  }

  return withStaleFlag(
    respond({ ok: true, data: { changed } }, 200, cors),
    stale
  );
}

const BACKFILL_DEFAULT = 2;
const BACKFILL_MAX = 25;
const AREAS = ['history', 'echoes', 'visuals', 'concepts', 'storage', 'portal'];

/** 重建公開資產引用的一批；`{ cursor, limit, area, onlyMissing }` 皆選填 */
async function runBackfill(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text) ?? {};
  } catch {
    return respond({ ok: false, error: 'Invalid JSON body' }, 400, cors);
  }
  const { cursor, limit, area, onlyMissing } = body;
  if (area !== undefined && area !== null && !AREAS.includes(area as string)) {
    return respond({ ok: false, error: 'area 不是有效的區域' }, 400, cors);
  }
  try {
    const data = await backfillPublicRefs(env, {
      cursor: typeof cursor === 'string' && cursor ? cursor : null,
      limit:
        typeof limit === 'number' && Number.isInteger(limit)
          ? Math.min(Math.max(limit, 1), BACKFILL_MAX)
          : BACKFILL_DEFAULT,
      area: (area as string | null | undefined) ?? null,
      onlyMissing: onlyMissing === true,
    });
    return respond({ ok: true, data }, 200, cors);
  } catch (error) {
    if (error instanceof RevocationIncompleteError) {
      return respond(
        { ok: false, error: `無法重建公開檔案清單：${error.message}` },
        409,
        cors
      );
    }
    console.error('公開資產引用 backfill 失敗：', error);
    return respond({ ok: false, error: '重建失敗' }, 500, cors);
  }
}

/** 後台要看到實際存的值，因此直接讀資料庫，不經 isolate 快取 */
async function readRestrictionSetting(env: Env): Promise<boolean> {
  const row = await env.CONTENT_DB.prepare(
    "SELECT value FROM uep_settings WHERE key = 'guest_restriction'"
  ).first<{ value: string }>();
  return parseGuestRestriction(row?.value) === true;
}

/**
 * 開關以外的狀態欄位。檢查失敗時整組省略，後台顯示為無法確認；開關本身的
 * 讀寫不受影響。
 */
async function revocationFields(env: Env) {
  try {
    const { ready, missing, trusted, complete } = await checkRevocation(
      env.CONTENT_DB
    );
    const ref = ready
      ? await env.CONTENT_DB.prepare(
          'SELECT 1 AS ok FROM public_asset_refs LIMIT 1'
        ).first()
      : null;
    return {
      revocation: { ready, missing },
      needsRebuild: ready && (!trusted || !complete || !ref),
    };
  } catch (error) {
    console.error('檢查公開檔案收回機制失敗：', error);
    return {};
  }
}

/**
 * 寫入開關。由關轉開時在同一個 batch 清空放行紀錄：停用期間沒有任何檢查，
 * 舊紀錄不能沿用。回傳拒絕啟用的回應，成功回 null。
 */
async function writeRestriction(
  env: Env,
  enabled: boolean,
  cors: Record<string, string>
): Promise<Response | null> {
  const db = env.CONTENT_DB;
  const upsert = db
    .prepare(
      `INSERT INTO uep_settings (key, value, updated_at)
       VALUES ('guest_restriction', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(JSON.stringify(enabled));

  // 停用不做任何檢查
  if (!enabled) {
    await upsert.run();
    return null;
  }

  let status;
  try {
    status = await checkRevocation(db);
  } catch (error) {
    console.error('檢查公開檔案收回機制失敗：', error);
    return respond(
      {
        ok: false,
        error: '無法確認資料庫的自動收回機制是否完整，訪客限制沒有啟用',
      },
      503,
      cors
    );
  }
  if (!status.ready) {
    const { message } = new RevocationIncompleteError(status.missing);
    return respond(
      { ok: false, error: `訪客限制還不能啟用：${message}` },
      409,
      cors
    );
  }
  if (await readRestrictionSetting(env)) await upsert.run();
  else await db.batch([...trustResetStatements(db, status), upsert]);
  return null;
}

async function handleRestriction(
  request: Request,
  env: Env,
  cors: Record<string, string>
): Promise<Response> {
  let written: boolean | null = null;
  if (request.method === 'PUT') {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return respond({ ok: false, error: 'Invalid JSON body' }, 400, cors);
    }
    const enabled = (body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== 'boolean') {
      return respond({ ok: false, error: 'enabled 必須是布林值' }, 400, cors);
    }
    const refused = await writeRestriction(env, enabled, cors);
    if (refused) return refused;
    written = enabled;
    // 只清得到目前這個 isolate，其他 isolate 等快取過期
    resetGuestRestrictionCache();
    resetRevocationCache();
  } else if (request.method !== 'GET') {
    return respond({ ok: false, error: 'Method not allowed' }, 405, cors);
  }
  return respond(
    {
      ok: true,
      data: {
        enabled: written ?? (await readRestrictionSetting(env)),
        ...(await revocationFields(env)),
      },
    },
    200,
    cors
  );
}

export async function handleVisibilityRoutes(
  path: string,
  request: Request,
  url: URL,
  env: Env,
  cors: Record<string, string>
): Promise<Response | null> {
  const backfill = path === '/api/admin/public-refs/backfill';
  const restriction = path === '/api/admin/guest-restriction';
  const concepts = path === '/api/admin/concepts-visibility';
  if (
    !backfill &&
    !restriction &&
    !concepts &&
    path !== '/api/admin/visibility'
  ) {
    return null;
  }
  if (!(await requireJwt(request, env))) {
    return respond({ ok: false, error: 'Unauthorized' }, 401, cors);
  }
  if (restriction) return handleRestriction(request, env, cors);
  if (concepts) {
    if (request.method !== 'GET') {
      return respond({ ok: false, error: 'Method not allowed' }, 405, cors);
    }
    return respond(
      {
        ok: true,
        data: { pages: await reportConceptsVisibility(env.CONTENT_DB) },
      },
      200,
      cors
    );
  }
  if (backfill) {
    if (request.method !== 'POST') {
      return respond({ ok: false, error: 'Method not allowed' }, 405, cors);
    }
    return runBackfill(request, env, cors);
  }
  if (request.method === 'GET') {
    const area = url.searchParams.get('area')?.trim();
    if (!area) return respond({ ok: false, error: 'Missing area' }, 400, cors);
    return listVisibility(env, area, cors);
  }
  if (request.method === 'PUT') {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return respond({ ok: false, error: 'Invalid JSON body' }, 400, cors);
    }
    return updateVisibility(env, body, cors);
  }
  return respond({ ok: false, error: 'Method not allowed' }, 405, cors);
}
