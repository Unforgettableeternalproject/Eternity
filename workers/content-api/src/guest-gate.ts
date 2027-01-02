/**
 * 訪客的條件求值與靜態旗標集。
 *
 * 訪客沒有進度，能視為「已持有」的旗標只有：訪客可讀的 History 頁本身的
 * 完成旗標，以及這些頁面內容裡的旗標標記所授予者。回聲點、視覺線索等由
 * 互動觸發授予的旗標不在其中（訪客視圖不含那些互動節點）。內容標記授予的
 * `completed:` 旗標同樣不收：完成旗標只能來自「該頁本身訪客可讀」。
 *
 * 與前端語意不同之處：`pristineOnly` 與 `alwaysLocked` 對訪客一律不通過。
 */

import { scanGrantedFlags } from './flags-scan';
import { completionFlag } from '../../../apps/uep/src/progress/completionFlag';
import { ALWAYS_PUBLIC_SQL, isGuestReadable } from './viewer-access';
import {
  cascadeRows,
  isExcludedRow,
  isStaticallyLocked,
  parseMetadata,
} from './visibility';

export type GuestFlags = ReadonlySet<string>;

/**
 * - none：沒有任何條件
 * - pass：有條件且全部滿足
 * - fail：有條件但未滿足（含無法辨識的形狀）
 * - blocked：訪客永遠不可通過
 */
export type GateVerdict = 'none' | 'pass' | 'fail' | 'blocked';

export function gateVerdict(gate: unknown, flags: GuestFlags): GateVerdict {
  if (gate === null || gate === undefined) return 'none';
  if (typeof gate !== 'object' || Array.isArray(gate)) return 'fail';
  const { pristineOnly, alwaysLocked, requiresFlags } = gate as Record<
    string,
    unknown
  >;
  if (pristineOnly || alwaysLocked) return 'blocked';
  if (requiresFlags === null || requiresFlags === undefined) return 'none';
  if (!Array.isArray(requiresFlags)) return 'fail';
  if (requiresFlags.length === 0) return 'none';
  return requiresFlags.every((f) => typeof f === 'string' && flags.has(f))
    ? 'pass'
    : 'fail';
}

const COMPLETION_PREFIX = completionFlag('');

interface HistoryRow {
  id: string;
  area: string;
  slug: string;
  page_type: string;
  status: string;
  deleted_at: string | null;
  is_public: number;
  parent_id: string | null;
  metadata: string;
  content: string;
}

/** 訪客視圖不送出隱藏區塊，其中的旗標標記也不算數 */
function visibleBlocks(content: string): unknown[] {
  try {
    const blocks = JSON.parse(content) as unknown;
    if (!Array.isArray(blocks)) return [];
    return blocks.filter(
      (block) =>
        !(block as { attrs?: { hidden?: unknown } } | null)?.attrs?.hidden
    );
  } catch {
    return [];
  }
}

/**
 * 靜態旗標集。單一查詢，只有可能公開且含旗標標記的頁面會取回內文。
 *
 * 容器頁的完成旗標常被當作「整段讀完」使用，因此只有底下所有頁面
 * （草稿與手動封存除外）同樣可讀時才納入。
 */
export async function computeGuestFlags(db: D1Database): Promise<GuestFlags> {
  const { results } = await db
    .prepare(
      `SELECT id, area, slug, page_type, status, deleted_at, is_public, parent_id, metadata,
              CASE WHEN (is_public = 1 OR ${ALWAYS_PUBLIC_SQL})
                        AND instr(content, 'progress-marker') > 0
                   THEN content ELSE '' END AS content
       FROM pages WHERE area = 'history' AND deleted_at IS NULL`
    )
    .all<HistoryRow>();
  const rows = cascadeRows(results || []);

  const readable = new Set<string>();
  const children = new Map<string, HistoryRow[]>();
  for (const row of rows) {
    if (isGuestReadable(row, parseMetadata(row.metadata))) readable.add(row.id);
    if (!row.parent_id) continue;
    const list = children.get(row.parent_id);
    if (list) list.push(row);
    else children.set(row.parent_id, [row]);
  }

  const complete = (id: string, seen: Set<string>): boolean => {
    for (const child of children.get(id) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      const counted =
        !isExcludedRow(child) &&
        !isStaticallyLocked(parseMetadata(child.metadata));
      if (counted && !readable.has(child.id)) return false;
      if (!complete(child.id, seen)) return false;
    }
    return true;
  };

  const flags = new Set<string>();
  for (const row of rows) {
    if (!readable.has(row.id)) continue;
    if (complete(row.id, new Set([row.id]))) flags.add(completionFlag(row.id));
    if (row.content) {
      for (const flag of scanGrantedFlags(visibleBlocks(row.content))) {
        if (!flag.startsWith(COMPLETION_PREFIX)) flags.add(flag);
      }
    }
  }
  return flags;
}
