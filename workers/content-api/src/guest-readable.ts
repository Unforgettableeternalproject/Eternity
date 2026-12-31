/**
 * 「某一頁對訪客是否可讀」的判斷。樹、單頁、索引、反查、手動來源與資產引用
 * 一律走這裡。例外是靜態旗標集：它只看 History 頁（沒有歌曲與條目的分支），
 * 直接用 `isGuestReadable`。
 */

import { gateVerdict, type GuestFlags } from './guest-gate';
import { isGuestReadable, type VisibilityRow } from './viewer-access';
import { parseMetadata } from './visibility';

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export type GuestSpoilerLevel = 0 | 1 | 2 | 3;

/** 與前端 `resolveSpoilerLevel` 同一條鏈：最高有條件的等級起，逐級通過才下降 */
export function guestSpoilerLevel(
  meta: Dict,
  flags: GuestFlags
): GuestSpoilerLevel {
  if (!Array.isArray(meta.spoilerRevisions)) return 0;
  const bySource = new Map<number, unknown>();
  for (const revision of meta.spoilerRevisions) {
    if (!isDict(revision) || !isDict(revision.gate)) continue;
    const { sourceLevel, targetLevel } = revision;
    const source =
      sourceLevel === 1 || sourceLevel === 2 || sourceLevel === 3
        ? sourceLevel
        : targetLevel === 0 || targetLevel === 1 || targetLevel === 2
          ? targetLevel + 1
          : null;
    if (source) bySource.set(source, revision.gate);
  }
  const configured = [...bySource.keys()].sort((a, b) => b - a);
  if (configured.length === 0) return 0;

  let current = configured[0];
  while (current > 0) {
    if (!bySource.has(current)) break;
    const verdict = gateVerdict(bySource.get(current), flags);
    if (verdict !== 'pass' && verdict !== 'none') break;
    current = configured.find((level) => level < current) ?? current - 1;
  }
  return current as GuestSpoilerLevel;
}

/**
 * 單看頁面列無法判定的部分：Concepts 條目頁取決於條目內容，歌曲取決於
 * 劇透等級。缺省值一律偏向不可讀。
 */
export interface GuestGates {
  concepts: ReadonlySet<string>;
  flags: GuestFlags;
}

export const NO_GATES: GuestGates = { concepts: new Set(), flags: new Set() };

export type ReadableRow = VisibilityRow & {
  id: string;
  metadata: string;
};

export function isReadableRow(
  row: ReadableRow,
  gates: GuestGates = NO_GATES
): boolean {
  if (row.area === 'concepts' && row.page_type === 'type') {
    return gates.concepts.has(row.id);
  }
  const meta = parseMetadata(row.metadata);
  if (!isGuestReadable(row, meta)) return false;
  // 完全封存的歌曲與非公開頁同樣處理：連 id 與 slug 都不送
  return !(
    row.area === 'echoes' &&
    row.page_type === 'song' &&
    guestSpoilerLevel(meta ?? {}, gates.flags) === 3
  );
}
