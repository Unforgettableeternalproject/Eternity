/**
 * 後台用的 Concepts 條目可見性清單：列出訪客看不到的條目與原因。
 *
 * 判定一律走訪客視圖的同一套函式，這裡只負責走訪原始資料並記下位置。
 */

import { parseStructuredBlock } from './concepts-index';
import {
  CONCEPTS_BLOCK_STACKS,
  isListable,
  judgeEntry,
  type ConceptsHiddenReason,
  type ConceptsStackStyle,
} from './guest-concepts';
import { isPageOpen, loadConceptsRows, visibleBlock } from './guest-context';
import { computeGuestFlags } from './guest-gate';
import { parseMetadata } from './visibility';

type Dict = Record<string, unknown>;

/** 整頁對訪客關閉的原因 */
type PageReason = 'page_closed' | 'block_hidden';

export interface HiddenConceptsEntry {
  label: string;
  /** 分類、群組等上層名稱 */
  path: string[];
  /** `unnamed`：條件通過但沒有名稱，訪客清單不收 */
  reason: ConceptsHiddenReason | PageReason | 'unnamed';
  /** 原始資料中的索引路徑，供編輯器定位 */
  focus: number[];
}

export interface ConceptsVisibilityPage {
  id: string;
  title: string;
  total: number;
  hidden: HiddenConceptsEntry[];
}

interface Located {
  entry: Dict;
  containers: Dict[];
  label: string;
  path: string[];
  focus: number[];
}

const isDict = (value: unknown): value is Dict =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** 保留原始索引的物件清單 */
function indexed(value: unknown): Array<[Dict, number]> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) =>
    isDict(item) ? [[item, index] as [Dict, number]] : []
  );
}

const str = (value: unknown): string =>
  typeof value === 'string' ? value : '';

function locateEntries(data: Dict, stack: ConceptsStackStyle): Located[] {
  const out: Located[] = [];
  const add = (
    entry: Dict,
    containers: Dict[],
    label: unknown,
    path: unknown[],
    focus: number[]
  ) =>
    out.push({
      entry,
      containers,
      label: str(label),
      path: path.map(str).filter(Boolean),
      focus,
    });

  if (stack === 'dossier') {
    for (const [variant, v] of indexed(data.variants)) {
      for (const [subcat, s] of indexed(variant.subcategories)) {
        for (const [group, g] of indexed(subcat.groups)) {
          for (const [entry, e] of indexed(group.entries)) {
            add(
              entry,
              [variant, subcat, group],
              entry.name,
              [variant.label, subcat.label, group.label],
              [v, s, g, e]
            );
          }
        }
      }
    }
  } else if (stack === 'browser') {
    for (const [entry, i] of indexed(data.profiles)) {
      const categories = Array.isArray(entry.categories)
        ? entry.categories
        : [];
      add(entry, [], entry.name, categories, [i]);
    }
  } else if (stack === 'chrono') {
    for (const [entry, i] of indexed(data.periods)) {
      add(entry, [], entry.year, [entry.title], [i]);
    }
  } else {
    for (const [subcat, s] of indexed(data.subcategories)) {
      for (const [section, t] of indexed(subcat.sections)) {
        for (const [entry, e] of indexed(section.entries)) {
          add(
            entry,
            [subcat, section],
            entry.term,
            [subcat.label, section.label],
            [s, t, e]
          );
        }
      }
    }
  }
  return out;
}

export async function reportConceptsVisibility(
  db: D1Database
): Promise<ConceptsVisibilityPage[]> {
  const flags = await computeGuestFlags(db);
  const { rows, context } = await loadConceptsRows(db, flags);

  return rows.flatMap((row) => {
    const meta = parseMetadata(row.metadata) ?? {};
    const stack = meta.stack_style as ConceptsStackStyle;
    if (!CONCEPTS_BLOCK_STACKS.includes(stack)) return [];
    const data = parseStructuredBlock(row.content);
    if (!data) return [];
    const pageReason: PageReason | null = !isPageOpen(row, meta, flags)
      ? 'page_closed'
      : visibleBlock(row.content)
        ? null
        : 'block_hidden';

    const entries = locateEntries(data, stack);
    const hidden = entries.flatMap(
      ({ entry, containers, label, path, focus }) => {
        let reason: HiddenConceptsEntry['reason'] | null = pageReason;
        if (!reason) {
          const verdict = judgeEntry(entry, containers, context);
          reason = verdict.reason
            ? verdict.reason
            : isListable(verdict.entry, stack)
              ? null
              : 'unnamed';
        }
        return reason ? [{ label, path, reason, focus }] : [];
      }
    );
    return [{ id: row.id, title: row.title, total: entries.length, hidden }];
  });
}
