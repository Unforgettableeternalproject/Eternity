/**
 * 「這個請求能不能讀這一頁」的判定。單頁內容端點與以頁面為鍵的素材端點
 * 共用。
 */

import { createGuestContext, type GuestContext } from './guest-context';
import {
  GUEST_ROW_COLS,
  isReadableRow,
  readableConceptsIds,
} from './guest-view';
import type { PageRow } from './types';
import type { ViewerAccess } from './viewer-access';
import {
  applyCascade,
  isExcludedRow,
  isStaticallyLocked,
  loadPageCascade,
  parseMetadata,
} from './visibility';

/**
 * 訪客視圖。可讀時回傳併入祖先條件的判定欄位列（不含內文），不可讀回 null。
 *
 * 先只讀判定欄位，確認訪客可讀才讓呼叫端讀內文：存在的非公開頁與不存在的
 * 頁面做同樣的工作量。
 */
export async function readGuestPageRow(
  db: D1Database,
  area: string,
  slug: string
): Promise<{ row: PageRow; context: GuestContext } | null> {
  const id = `${area}/${slug}`;
  const meta = await db
    .prepare(
      `SELECT ${GUEST_ROW_COLS} FROM pages WHERE id = ? AND deleted_at IS NULL`
    )
    .bind(id)
    .first<PageRow>();
  // 條目頁與歌曲的可讀性要看內容；不論頁面存在與否都先算，工作量一致
  const context = createGuestContext(db);
  const gates = {
    concepts:
      area === 'concepts'
        ? await readableConceptsIds(context)
        : new Set<string>(),
    flags: area === 'echoes' ? await context.flags() : new Set<string>(),
  };
  // 祖先鏈不論頁面存在與否都查，工作量一致
  const cascade = await loadPageCascade(db, id);
  const effective = meta ? applyCascade([meta], cascade)[0] : undefined;
  if (!effective || !isReadableRow(effective, gates)) return null;
  return { row: effective, context };
}

/** 非訪客視圖的頁面列：非管理員併入祖先條件，草稿與刪除視同不存在 */
export async function readPageRow(
  db: D1Database,
  id: string,
  admin: boolean,
  includeDeleted = false
): Promise<PageRow | null> {
  const query = includeDeleted
    ? 'SELECT * FROM pages WHERE id = ?'
    : 'SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL';
  let row = await db.prepare(query).bind(id).first<PageRow>();

  // 公開回應併入祖先的條件；頂層頁沒有祖先，不多查
  if (row?.parent_id && !admin) {
    row = applyCascade([row], await loadPageCascade(db, id))[0] ?? null;
  }
  if (!row || (!admin && isExcludedRow(row))) return null;
  return row;
}

/** 靜態鎖頁對非管理員只給存根 */
export function isStubbedFor(admin: boolean, meta: unknown): boolean {
  return !admin && isStaticallyLocked(parseMetadata(meta));
}

/** 讀得到完整內容時回傳頁面列；不存在、不可讀、只給存根一律 null */
export async function readFullPageRow(
  db: D1Database,
  area: string,
  slug: string,
  access: Pick<ViewerAccess, 'privileged' | 'restricted'>
): Promise<PageRow | null> {
  if (access.restricted) {
    return (await readGuestPageRow(db, area, slug))?.row ?? null;
  }
  const row = await readPageRow(db, `${area}/${slug}`, access.privileged);
  return row && !isStubbedFor(access.privileged, row.metadata) ? row : null;
}
