/** 哪些頁面有可朗讀的小說內文。 */

/** History 的故事段落層；zone 是分區入口、chapter 是目錄頁 */
const NARRATABLE_PAGE_TYPES: ReadonlySet<string> = new Set(['arc', 'section']);

export function isNarratablePage(area: string, pageType: string): boolean {
  return area === 'history' && NARRATABLE_PAGE_TYPES.has(pageType);
}
