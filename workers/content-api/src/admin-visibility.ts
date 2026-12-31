/**
 * /api/admin/visibility — 頁面公開旗標（pages.is_public）的讀寫端點。
 *
 * 只收 admin JWT：API_TOKEN、LOBBY_TOKEN 與讀者 token 一律拒絕。
 * 寫入只動 is_public，不改 updated_at／status（公開狀態各環境獨立，
 * 不該讓同步或最近更新把它當成內容變更）。
 */

import { requireJwt } from './auth';
import { isAlwaysPublic, isGuestReadable } from './viewer-access';
import { GUEST_ROW_COLS } from './guest-view';
import { parseMetadata } from './visibility';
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
  _env: Env,
  _changedIds: string[]
): Promise<void> {}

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
  const readable = new Set(
    rows
      .filter((row) => isGuestReadable(row, parseMetadata(row.metadata)))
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
  if (statements.length > 0) {
    await env.CONTENT_DB.batch(statements);
    await onVisibilityChanged(env, changed);
  }

  return respond({ ok: true, data: { changed } }, 200, cors);
}

export async function handleVisibilityRoutes(
  path: string,
  request: Request,
  url: URL,
  env: Env,
  cors: Record<string, string>
): Promise<Response | null> {
  if (path !== '/api/admin/visibility') return null;
  if (!(await requireJwt(request, env))) {
    return respond({ ok: false, error: 'Unauthorized' }, 401, cors);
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
