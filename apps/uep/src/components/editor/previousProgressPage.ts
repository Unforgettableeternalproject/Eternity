/**
 * History 編輯器「前文預覽」的純邏輯：
 * - 依閱讀順序找出目前頁之前最近的進度葉頁
 * - 從上一頁 HTML 取尾端區塊
 *
 * 進度頁的繼承判定沿用 `flattenProgressTree`（進度總覽與編輯器 Inspector 的同一份規則），
 * 閱讀順序與 HistoryReader 的 `flattenTree` 相同：樹的前序走訪（DFS in tree order）。
 */

import { isSamePagePath } from '../../lib/pagePath';
import { tokenizeBlocks } from './versions/diffEngine/htmlBlocks';
import { flattenProgressTree, type ProgressTreeNode } from './ProgressOverview';

/** 會有正文內容的頁面型別（zone／page 是入口與容器殼，不當作前文來源） */
const CONTENT_PAGE_TYPES = new Set(['chapter', 'arc', 'section']);

export interface PreviousProgressPage {
  id: string;
  title: string;
  pageType: string;
}

interface OrderEntry {
  node: ProgressTreeNode;
  /** 祖先鏈與自身都不是 hidden／locked／草稿／軟刪除 */
  eligible: boolean;
  /** 可作為前文來源：有效進度頁、內容型別、子樹內沒有其他有效進度內容頁 */
  leaf: boolean;
}

/**
 * 找出「目前頁之前最近的一個進度葉頁」。
 *
 * - 順序：樹的前序走訪，與 reader 的上一頁／下一頁相同。
 * - 進度頁：`flattenProgressTree` 的 `effective`（自標或祖先容器繼承，gateExempt 切斷）。
 * - 取「葉」：容器（底下仍有有效進度內容頁的節點）不算，與
 *   `collectProgressLeafIds` 的葉定義一致，所以章節首節的上一頁會是前一章的最後一節，
 *   而不是章節容器本身。
 * - hidden／locked、草稿與軟刪除的節點整段子樹略過，只取讀者可見的頁面。
 * - 目前頁自己即使是 hidden／locked 仍會被定位，只是不會被當成來源。
 *
 * 找不到目前頁、或前面沒有進度葉頁時回 null。
 */
export function findPreviousProgressPage(
  roots: ProgressTreeNode[],
  currentId: string
): PreviousProgressPage | null {
  const effectiveById = new Map(
    flattenProgressTree(roots).map((row) => [row.id, row.effective])
  );

  const order: OrderEntry[] = [];
  // 回傳：此子樹（含自身）是否含有可用的有效進度內容頁
  const walk = (node: ProgressTreeNode, parentEligible: boolean): boolean => {
    const meta = (node.metadata ?? {}) as Record<string, unknown>;
    const row = node as ProgressTreeNode & {
      status?: string;
      deletedAt?: string | null;
    };
    const eligible =
      parentEligible &&
      meta.hidden !== true &&
      meta.locked !== true &&
      row.status !== 'draft' &&
      !row.deletedAt;
    const entry: OrderEntry = { node, eligible, leaf: false };
    order.push(entry);

    let hasDescendant = false;
    for (const child of node.children ?? []) {
      if (walk(child, eligible)) hasDescendant = true;
    }

    const isProgressContent =
      eligible &&
      CONTENT_PAGE_TYPES.has(node.pageType) &&
      effectiveById.get(node.id) === true;
    entry.leaf = isProgressContent && !hasDescendant;
    return hasDescendant || isProgressContent;
  };
  for (const root of roots) walk(root, true);

  const currentIndex = order.findIndex((e) =>
    isSamePagePath(e.node.id, currentId)
  );
  if (currentIndex <= 0) return null;

  for (let i = currentIndex - 1; i >= 0; i -= 1) {
    if (order[i].leaf) {
      const { id, title, pageType } = order[i].node;
      return { id, title, pageType };
    }
  }
  return null;
}

/** 純編輯器標記、不屬於閱讀文字的區塊（進度標記、視覺線索錨點） */
function isEditorOnlyBlock(role: string | null): boolean {
  return (
    role !== null &&
    (role === 'progress-marker' || role.startsWith('visual-clue'))
  );
}

export interface TailBlocks {
  /** 尾端區塊的 HTML（尚未消毒，渲染前必須經 sanitizeHtml） */
  html: string;
  /** 實際取到的區塊數 */
  count: number;
  /** 被省略的前方區塊數 */
  omitted: number;
}

/**
 * 從 HTML 取最後 `limit` 個頂層區塊（以區塊為單位，不截字元）。
 * 空段落與編輯器專用標記區塊不計入。
 */
export function extractTailBlocks(html: string, limit = 5): TailBlocks {
  const blocks = tokenizeBlocks(html).filter((b) => !isEditorOnlyBlock(b.role));
  const take = Math.max(0, limit);
  const tail = take === 0 ? [] : blocks.slice(-take);
  return {
    html: tail.map((b) => b.html).join(''),
    count: tail.length,
    omitted: blocks.length - tail.length,
  };
}
