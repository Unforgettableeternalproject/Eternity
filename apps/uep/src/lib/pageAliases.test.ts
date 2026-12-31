import { describe, expect, it } from 'vitest';

import { replaceAliasedSlugs, resolvePageAlias } from './pageAliases';

const P = 'passage/unforgettable_story/chpt.01';
const OLD_07 = `${P}/arc.01/01-07-%E8%A1%8C%E5%8B%95`;
const NEW_07 = `${P}/arc.01/sect.07`;

describe('resolvePageAlias', () => {
  it('percent-encoded 與解碼後的寫法都能解析，並沿用前綴形式', () => {
    for (const old of [
      OLD_07,
      decodeURIComponent(OLD_07),
      OLD_07.toLowerCase().replace('%e8', '%E8'),
    ]) {
      expect(resolvePageAlias(old)).toBe(NEW_07);
      expect(resolvePageAlias(`history/${old}`)).toBe(`history/${NEW_07}`);
    }
  });

  it('sect.06 原本直屬 chpt.01，改名後移入 arc.01', () => {
    expect(
      resolvePageAlias(
        `history/${P}/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90`
      )
    ).toBe(`history/${P}/arc.01/sect.06`);
  });

  it('arc.03 的第一節對應到 sect.01', () => {
    expect(
      resolvePageAlias(`history/${P}/arc.03/03-01-%E9%99%B7%E9%98%B1`)
    ).toBe(`history/${P}/arc.03/sect.01`);
  });

  it('非改名頁原樣回傳，且解析結果冪等', () => {
    for (const id of ['history/passage/中文 頁', 'echoes/a', NEW_07]) {
      expect(resolvePageAlias(id)).toBe(id);
    }
  });

  it('改寫字串中內嵌的舊 slug', () => {
    expect(replaceAliasedSlugs(`completed:history/${OLD_07}`)).toBe(
      `completed:history/${NEW_07}`
    );
    expect(replaceAliasedSlugs('custom-flag')).toBe('custom-flag');
  });
});
