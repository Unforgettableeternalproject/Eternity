/**
 * 改名頁面的「舊 page id → 新 page id」對照
 *
 * 伺服器端資料由 D1 migration 0032、0033、0034（history 章節 slug 改名）改寫，
 * 這裡補伺服器改不到的部分：匿名讀者的本機進度、舊網址與本機釘選。
 * 兩邊的對照必須一致。
 */

import { canonicalizePagePath } from './pagePath';

const CHAPTER = 'passage/unforgettable_story/chpt.01';

/** 不含 `history/` 前綴的 slug；舊值保持資料庫內的 percent-encoded 原樣 */
const SLUG_ALIASES: ReadonlyArray<readonly [string, string]> = [
  [
    `${CHAPTER}/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90`,
    `${CHAPTER}/arc.01/sect.06`,
  ],
  [`${CHAPTER}/arc.01/01-07-%E8%A1%8C%E5%8B%95`, `${CHAPTER}/arc.01/sect.07`],
  [`${CHAPTER}/arc.01/01-08-%E7%BE%BD%E6%AF%9B`, `${CHAPTER}/arc.01/sect.08`],
  [`${CHAPTER}/arc.01/01-09-%E6%84%8F%E5%A4%96`, `${CHAPTER}/arc.01/sect.09`],
  [
    `${CHAPTER}/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1`,
    `${CHAPTER}/arc.01/sect.10`,
  ],
  [
    `${CHAPTER}/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0`,
    `${CHAPTER}/arc.01/sect.11`,
  ],
  [
    `${CHAPTER}/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89`,
    `${CHAPTER}/arc.01/sect.12`,
  ],
  [`${CHAPTER}/arc.03/03-01-%E9%99%B7%E9%98%B1`, `${CHAPTER}/arc.03/sect.01`],
];

const BY_OLD_SLUG = new Map(SLUG_ALIASES);
const AREA_PREFIX = 'history/';

/**
 * 解析單一頁面 id／slug。接受 percent-encoded 或解碼後的寫法、有無
 * `history/` 前綴皆可，回傳值沿用輸入的前綴形式；非改名頁原樣回傳。
 */
export function resolvePageAlias(path: string): string {
  const canonical = canonicalizePagePath(path);
  const prefix = canonical.startsWith(AREA_PREFIX) ? AREA_PREFIX : '';
  const next = BY_OLD_SLUG.get(canonical.slice(prefix.length));
  return next ? `${prefix}${next}` : path;
}

/** 改寫字串中內嵌的舊 slug（如 `completed:{pageId}` 旗標） */
export function replaceAliasedSlugs(text: string): string {
  return SLUG_ALIASES.reduce(
    (result, [from, to]) =>
      result.replaceAll(from, to).replaceAll(decodeURIComponent(from), to),
    text
  );
}
