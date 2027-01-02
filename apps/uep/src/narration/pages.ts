/** 哪些頁面有可朗讀的小說內文。 */

/** History 讀者端會渲染內文的頁型；zone 是分區入口 */
const NARRATABLE_PAGE_TYPES: ReadonlySet<string> = new Set([
  'chapter',
  'arc',
  'section',
]);

export function isNarratablePage(area: string, pageType: string): boolean {
  return area === 'history' && NARRATABLE_PAGE_TYPES.has(pageType);
}
