/**
 * 可放進通知信的頁面：更新公告（整頁為單位）與其他區域的內容頁。
 *
 * 「有變動」以內容雜湊與上次通知時比較。`pages.updated_at` 會被排序、
 * metadata 與同步等動作推進且格式混用，不作依據。
 */

import { createGuestContext } from './guest-context';
import { isReadableRow, readableConceptsIds } from './guest-view';
import { pageUrl } from './mail-content';
import { computePageContentHash } from './page-versions';
import { parseGateCondition } from './shared-rules';
import type { PageRow } from './types';
import {
  applyCascade,
  isExcludedRow,
  isHiddenMeta,
  loadCascade,
  isStaticallyLocked,
  parseMetadata,
} from './visibility';

const AREAS = ['history', 'echoes', 'visuals', 'concepts', 'storage'];
const CONTENT_TYPES = ['section', 'page', 'song', 'gallery', 'type', 'stuff'];
const ANNOUNCEMENT_PREFIX = 'changelog/';
/** D1 單一陳述式的綁定參數上限為 100 */
const CHUNK = 90;

export type CandidateRow = Pick<
  PageRow,
  | 'id'
  | 'area'
  | 'title'
  | 'slug'
  | 'status'
  | 'page_type'
  | 'metadata'
  | 'deleted_at'
  | 'is_public'
  | 'updated_at'
>;

const COLUMNS =
  'id, area, title, slug, status, page_type, metadata, deleted_at, is_public, updated_at';

export interface CandidateFlags {
  /** 手動封存 */
  locked: boolean;
  /** 需旗標、純潔者限定、恆鎖定或受進度限制 */
  gated: boolean;
  /** 訪客讀不到 */
  notPublic: boolean;
}

export const isAnnouncement = (row: { area: string; slug: string }) =>
  row.area === 'storage' && row.slug.startsWith(ANNOUNCEMENT_PREFIX);

/** 軟刪除、草稿與隱藏頁不可通知 */
export function isNotifiable(row: CandidateRow): boolean {
  if (isExcludedRow(row)) return false;
  if (!AREAS.includes(row.area)) return false;
  if (!isAnnouncement(row) && !CONTENT_TYPES.includes(row.page_type)) {
    return false;
  }
  const meta = parseMetadata(row.metadata);
  return !!meta && !isHiddenMeta(meta);
}

function isGated(meta: Record<string, unknown>): boolean {
  if (parseGateCondition(meta)) return true;
  if (Array.isArray(meta.requiresFlags) && meta.requiresFlags.length > 0) {
    return true;
  }
  return (
    meta.pristineOnly === true ||
    meta.alwaysLocked === true ||
    !!meta.progressPage
  );
}

export async function candidateFlags(
  db: D1Database,
  rows: CandidateRow[]
): Promise<Map<string, CandidateFlags>> {
  const context = createGuestContext(db);
  const gates = {
    concepts: rows.some((row) => row.area === 'concepts')
      ? await readableConceptsIds(context)
      : new Set<string>(),
    flags: rows.some((row) => row.area === 'echoes')
      ? await context.flags()
      : new Set<string>(),
  };
  return new Map(
    rows.map((row) => {
      const meta = parseMetadata(row.metadata) ?? {};
      return [
        row.id,
        {
          locked: isStaticallyLocked(meta),
          gated: isGated(meta),
          notPublic: !isReadableRow(row, gates),
        },
      ];
    })
  );
}

/** 套上由上層連帶的隱藏、鎖定與排除，可否通知的判定才與前台一致 */
async function withAncestors(
  db: D1Database,
  rows: CandidateRow[]
): Promise<CandidateRow[]> {
  return rows.length ? applyCascade(rows, await loadCascade(db)) : rows;
}

export async function findPages(
  db: D1Database,
  ids: string[]
): Promise<Map<string, CandidateRow>> {
  const rows: CandidateRow[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const { results } = await db
      .prepare(
        `SELECT ${COLUMNS} FROM pages WHERE id IN (${part.map(() => '?').join(',')})`
      )
      .bind(...part)
      .all<CandidateRow>();
    rows.push(...(results ?? []));
  }
  return new Map((await withAncestors(db, rows)).map((row) => [row.id, row]));
}

export async function pageContentHashes(
  db: D1Database,
  ids: string[]
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const { results } = await db
      .prepare(
        `SELECT id, title, content, metadata FROM pages WHERE id IN (${part.map(() => '?').join(',')})`
      )
      .bind(...part)
      .all<Pick<PageRow, 'id' | 'title' | 'content' | 'metadata'>>();
    for (const row of results ?? []) {
      hashes.set(
        row.id,
        await computePageContentHash(row.title, row.content, row.metadata)
      );
    }
  }
  return hashes;
}

export interface Candidate {
  pageId: string;
  area: string;
  pageType: string;
  title: string;
  slug: string;
  /** 前台連結；沒有設定站台網址時為 null */
  url: string | null;
  updatedAt: string;
  lastNotifiedAt: string | null;
  /** 從未通知，或內容與上次通知時不同 */
  changed: boolean;
  flags: CandidateFlags;
}

/** 更新公告全部列出；其他內容只列有變動的 */
export async function listCandidates(
  db: D1Database,
  site: string | null
): Promise<{ announcements: Candidate[]; content: Candidate[] }> {
  const areaMarks = AREAS.map(() => '?').join(',');
  const typeMarks = CONTENT_TYPES.map(() => '?').join(',');
  const [{ results: pages }, { results: notified }] = await Promise.all([
    db
      .prepare(
        `SELECT ${COLUMNS} FROM pages
         WHERE deleted_at IS NULL AND area IN (${areaMarks})
           AND (page_type IN (${typeMarks})
                OR (area = 'storage' AND slug LIKE '${ANNOUNCEMENT_PREFIX}%'))
         ORDER BY updated_at DESC`
      )
      .bind(...AREAS, ...CONTENT_TYPES)
      .all<CandidateRow>(),
    db
      .prepare('SELECT page_id, content_hash, notified_at FROM mail_notified')
      .all<{ page_id: string; content_hash: string; notified_at: string }>(),
  ]);
  const rows = (await withAncestors(db, pages ?? [])).filter(isNotifiable);
  const records = new Map((notified ?? []).map((row) => [row.page_id, row]));
  // 從未通知的頁面一定列出，只有通知過的需要計算雜湊
  const hashes = await pageContentHashes(
    db,
    rows.filter((row) => records.has(row.id)).map((row) => row.id)
  );
  const isChanged = (id: string) =>
    records.get(id)?.content_hash !== hashes.get(id) || !records.has(id);

  const listed = rows.filter((row) => isAnnouncement(row) || isChanged(row.id));
  const flags = await candidateFlags(db, listed);
  const toCandidate = (row: CandidateRow): Candidate => ({
    pageId: row.id,
    area: row.area,
    pageType: row.page_type,
    title: row.title,
    slug: row.slug,
    url: site ? pageUrl(site, row) : null,
    updatedAt: row.updated_at,
    lastNotifiedAt: records.get(row.id)?.notified_at ?? null,
    changed: isChanged(row.id),
    flags: flags.get(row.id)!,
  });
  return {
    announcements: listed.filter(isAnnouncement).map(toCandidate),
    content: listed.filter((row) => !isAnnouncement(row)).map(toCandidate),
  };
}
