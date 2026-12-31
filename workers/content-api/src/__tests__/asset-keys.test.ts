import { describe, expect, it } from 'vitest';

import { collectAssetRefs, extractAssetKeysFromContentBlock } from '../assets';

const keys = (content: unknown, metadata: unknown = null) =>
  collectAssetRefs({ content, metadata }).map((ref) => ref.key);

describe('素材 key 抽取', () => {
  it.each([
    'audio/my song-abc.mp3',
    'images/封面 圖-x.png',
    'images/a (1)-x.png',
  ])('裸 key %s 取整串', (key) => {
    expect(keys(null, { file: key })).toEqual([key]);
  });

  it('百分號編碼的裸 key 同時記原字串', () => {
    const [ref] = collectAssetRefs({
      content: null,
      metadata: { file: 'images/a%20b.png' },
    });
    expect(ref).toMatchObject({
      key: 'images/a b.png',
      literal: 'images/a%20b.png',
    });
  });

  it.each([
    ['<img src="/api/assets/images/a (1).png">', ['images/a (1).png']],
    [
      '<img src="/api/assets/images/%E5%9C%96%20x.png?v=1">',
      ['images/圖 x.png'],
    ],
    [
      '<img srcset="/api/assets/images/a b.png 1x, /api/assets/images/c.png 2x">',
      ['images/a b.png', 'images/c.png'],
    ],
    [
      '<div data-list="/api/assets/images/a.png /api/assets/images/b.png"></div>',
      ['images/a.png', 'images/b.png'],
    ],
  ])('%s', (html, expected) => {
    expect(keys([{ type: 'rich_text', content: html }])).toEqual(expected);
    expect([
      ...extractAssetKeysFromContentBlock({ type: 'rich_text', content: html }),
    ]).toEqual(expected);
  });
});
