/**
 * 單一請求的訪客脈絡：靜態旗標集，以及訪客進得去的 Concepts 條目頁。
 *
 * 兩者都在需要時才查詢，同一請求內只算一次；不跨請求快取，公開狀態或內容
 * 一變更就在下一個請求生效。
 */

import {
  CONCEPTS_BLOCK_STACKS,
  flattenConcepts,
  type ConceptsGuestContext,
  type ConceptsStackStyle,
  type FlattenedConcepts,
} from './guest-concepts';
import { computeGuestFlags, gateVerdict, type GuestFlags } from './guest-gate';
import {
  collectFromPage,
  parseStructuredBlock,
  pickStructuredBlock,
  type EntityIndexEntry,
} from './concepts-index';
import { parseGateCondition } from './shared-rules';
import { isReadableRow, type ReadableRow } from './guest-readable';
import { ALWAYS_PUBLIC_SQL, type VisibilityRow } from './viewer-access';
import {
  applyCascade,
  isExcludedRow,
  isStaticallyLocked,
  parseMetadata,
  resolveAncestors,
  type VisibilityNode,
} from './visibility';

export interface ConceptsGuestPage {
  id: string;
  title: string;
  stack: ConceptsStackStyle;
  /** 結構化區塊的識別（content 由攤平結果重建） */
  block: { id: unknown; type: unknown };
  flat: FlattenedConcepts;
}

export interface GuestContext {
  flags(): Promise<GuestFlags>;
  /** 訪客可進入的 Concepts 條目頁（至少一筆可見條目） */
  concepts(): Promise<ReadonlyMap<string, ConceptsGuestPage>>;
}

export interface ConceptsPageRow extends VisibilityRow {
  id: string;
  title: string;
  metadata: string;
  content: string;
}

/** 條目頁本身的條件（不含條目） */
export function isPageOpen(
  row: ConceptsPageRow,
  meta: Record<string, unknown>,
  flags: GuestFlags
): boolean {
  if (isExcludedRow(row) || isStaticallyLocked(meta)) return false;
  if (meta.alwaysLocked === true || meta.pristineOnly === true) return false;
  const verdict = gateVerdict(parseGateCondition(meta), flags);
  return verdict === 'none' || verdict === 'pass';
}

/** 結構化區塊本身被隱藏時整頁視為沒有條目 */
export function visibleBlock(content: string): Record<string, unknown> | null {
  const block = pickStructuredBlock(content);
  const attrs = block?.attrs as { hidden?: unknown } | undefined;
  return block && !attrs?.hidden ? block : null;
}

/** 全部條目頁，以及判斷手動來源用的脈絡 */
export async function loadConceptsRows(
  db: D1Database,
  flags: GuestFlags
): Promise<{ rows: ConceptsPageRow[]; context: ConceptsGuestContext }> {
  const [pages, sources, nodes] = await db.batch([
    db.prepare(
      `SELECT id, area, slug, title, page_type, status, deleted_at, is_public, metadata, content
       FROM pages
       WHERE area = 'concepts' AND page_type = 'type' AND deleted_at IS NULL
       ORDER BY sort_order ASC, id ASC`
    ),
    // 手動來源可能指向任何一區
    db.prepare(
      `SELECT id, area, slug, page_type, status, deleted_at, is_public, metadata
       FROM pages WHERE deleted_at IS NULL
         AND (is_public = 1 OR ${ALWAYS_PUBLIC_SQL})`
    ),
    db.prepare('SELECT id, parent_id, status, deleted_at, metadata FROM pages'),
  ]);

  const cascade = resolveAncestors(
    nodes.results as unknown as VisibilityNode[]
  );
  const readableSources = new Set(
    applyCascade(sources.results as unknown as ReadableRow[], cascade)
      // 條目頁不能當來源（不帶 concepts 集合即一律不可讀）
      .filter((row) => isReadableRow(row, { concepts: new Set(), flags }))
      .map((row) => row.id)
  );
  return {
    rows: applyCascade(pages.results as unknown as ConceptsPageRow[], cascade),
    context: {
      flags,
      isReadableSource: (pageId: string) => readableSources.has(pageId),
    },
  };
}

async function loadConceptsPages(
  db: D1Database,
  flags: GuestFlags
): Promise<Map<string, ConceptsGuestPage>> {
  const { rows, context } = await loadConceptsRows(db, flags);

  const out = new Map<string, ConceptsGuestPage>();
  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta || !isPageOpen(row, meta, flags)) continue;
    const stack = meta.stack_style as ConceptsStackStyle;
    if (!CONCEPTS_BLOCK_STACKS.includes(stack)) continue;
    const block = visibleBlock(row.content);
    const data = block ? parseStructuredBlock(row.content) : null;
    if (!block || !data) continue;
    try {
      const flat = flattenConcepts(data, stack, context);
      if (flat.entryCount === 0) continue;
      out.set(row.id, {
        id: row.id,
        title: row.title,
        stack,
        block: { id: block.id, type: block.type },
        flat,
      });
    } catch (error) {
      console.error('Concepts 頁面攤平失敗，視為不可見：', row.id, error);
    }
  }
  return out;
}

/** 訪客版條目索引：從攤平結果建立，因此不含任何條件與未可見條目 */
export async function guestConceptsIndex(
  context: GuestContext
): Promise<EntityIndexEntry[]> {
  return [...(await context.concepts()).values()].flatMap((page) =>
    collectFromPage(page.flat.data, page.stack, page.id, page.title)
  );
}

export function createGuestContext(db: D1Database): GuestContext {
  let flags: Promise<GuestFlags> | undefined;
  let concepts: Promise<Map<string, ConceptsGuestPage>> | undefined;
  const loadFlags = () => (flags ??= computeGuestFlags(db));
  return {
    flags: loadFlags,
    concepts: () =>
      (concepts ??= loadFlags().then((value) => loadConceptsPages(db, value))),
  };
}
