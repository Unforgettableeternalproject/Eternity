/* global HTMLMediaElement, Range */
import { render, cleanup } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { normalizeEditorHtml } from '../../components/editor/editorExtensions';
import { renderHistoryBlocks } from '../../components/history/renderHistoryBlocks';
import renderInteractiveHtml from '../../components/ui/renderInteractiveHtml';
import { createInitialState } from '../../progress/types';
import { alignSentences, CANDIDATES_PER_SIDE } from '../align';
import { extractScriptUnits } from '../extract';
import type { AlignmentResult } from '../types';
import { collectNarratableBlocks, blockText, compactText } from '../walker';

vi.mock('../../islands/useDeferredStyle', () => ({
  useDeferredStyle: () => {},
}));
vi.mock('../../auth', () => ({
  getReaderAuth: () => ({
    isLoggedIn: () => true,
    subscribe: () => () => {},
  }),
}));

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** 以讀者端的渲染函式產生 DOM */
function mount(html: string, islands = false): HTMLElement {
  const progress = {
    ...createInitialState(),
    ...(islands ? { islandsUnlocked: ['concepts' as const] } : {}),
  };
  const { container } = render(
    <div>
      {renderInteractiveHtml(html, progress, 'article', 'history-prose')}
    </div>
  );
  return container;
}

function rangeText(result: AlignmentResult, i: number): string | null {
  const found = result.ranges[i];
  if (!found) return null;
  const range = document.createRange();
  range.setStart(found.startNode, found.startOffset);
  range.setEnd(found.endNode, found.endOffset);
  return range.toString();
}

const FULL_HTML = [
  '<h2>假章節標題</h2>',
  '<p>這是開頭的假段落。它有兩個句子！</p>',
  '<p>\u3000\u3000全形縮排的<strong>粗體<em>斜體</em></strong>跨節點假句子，&amp;實體&nbsp;字元。</p>',
  '<div data-role="progress-marker" data-label="m"></div>',
  '<p>……</p>',
  '<p><span data-uep-entity="character" data-ref="entity:fake-one">假角色甲</span>走向了<span data-uep-cue="song" data-ref="echoes/x">假歌</span>。「好。」她說。</p>',
  '<div data-role="uep" data-side="right">U.E.P 的假台詞。<br>第二行假台詞 (｡•̀ᴗ-)✧</div>',
  '<div data-role="echo-spot" data-spot-id="s"></div>',
  '<blockquote><p>引用中的假句子。</p><div data-role="uep">引用裡面的假台詞。還有一句！</div></blockquote>',
  '<ul><li><p>假清單項目</p><ul><li><p>巢狀假項目</p></li></ul></li></ul>',
  '<table><tbody><tr><th><p>假欄名</p></th><td><p>假欄值</p></td></tr></tbody></table>',
  '<p>……</p>',
  '<div data-role="audio-player" data-src="/api/assets/audio/fake.mp3" data-label="假播放器標籤"></div>',
  '<p>斷行前的假句子<br>斷行後的假句子。……</p>',
  '<img src="a.png" alt="假圖">',
  '<hr><pre><code>fake()</code></pre>',
  '<p>「好。」她說。</p>',
].join('');

describe('抽句與比對自洽', () => {
  it.each([false, true])('覆蓋率 100%%（浮島掛載：%s）', (islands) => {
    const units = extractScriptUnits(FULL_HTML);
    const root = mount(FULL_HTML, islands);
    expect(root.querySelector('.uep-voice')).not.toBeNull();
    expect(root.querySelector('.inline-audio-player')).not.toBeNull();
    expect(root.querySelector('[data-uep-entity-active]') !== null).toBe(
      islands
    );

    const domBlocks = collectNarratableBlocks(root);
    expect(compactText(domBlocks.map(blockText).join(''))).toBe(
      units.map((u) => compactText(u.text)).join('')
    );

    const result = alignSentences(root, units);
    expect(result.matched).toBe(units.length);
    expect(result.manifestCoverage).toBe(1);
    expect(result.manifestCharCoverage).toBe(1);
    expect(result.screenCoverage).toBe(1);
    units.forEach((unit, i) => {
      expect(compactText(rangeText(result, i)!)).toBe(compactText(unit.text));
      expect(result.ranges[i]!.block).toBe(unit.block);
    });
    for (let i = 1; i < units.length; i++) {
      const prev = result.ranges[i - 1]!;
      const next = result.ranges[i]!;
      const end = document.createRange();
      end.setStart(prev.endNode, prev.endOffset);
      const start = document.createRange();
      start.setStart(next.startNode, next.startOffset);
      expect(
        end.compareBoundaryPoints(Range.START_TO_START, start)
      ).toBeLessThanOrEqual(0);
    }
  });

  it('經編輯器序列化後的內容同樣自洽', () => {
    const html = normalizeEditorHtml(FULL_HTML);
    const units = extractScriptUnits(html);
    const root = mount(html);
    expect(units.length).toBeGreaterThan(10);
    expect(
      compactText(collectNarratableBlocks(root).map(blockText).join(''))
    ).toBe(units.map((u) => compactText(u.text)).join(''));
    expect(alignSentences(root, units).manifestCoverage).toBe(1);
  });

  it('比對不改動 DOM', () => {
    const root = mount(FULL_HTML);
    const before = root.innerHTML;
    alignSentences(root, extractScriptUnits(FULL_HTML));
    expect(root.innerHTML).toBe(before);
  });
});

describe('定位', () => {
  it('不朗讀節點裡的同文字不會被選中', () => {
    const html =
      '<h2>重複出現的假句子</h2>' +
      '<div data-role="audio-player" data-src="/api/assets/audio/fake.mp3" data-label="重複出現的假句子"></div>' +
      '<pre><code>重複出現的假句子</code></pre>' +
      '<p>重複出現的假句子</p>';
    const root = mount(html);
    const result = alignSentences(root, [{ text: '重複出現的假句子' }]);
    expect(result.ranges[0]!.startNode.parentElement!.tagName).toBe('P');
  });

  it('句子橫跨行內標記時起訖落在不同節點', () => {
    const html = '<p>前半段<strong>中段</strong>後半段假句子。</p>';
    const result = alignSentences(mount(html), extractScriptUnits(html));
    const found = result.ranges[0]!;
    expect(found.startNode).not.toBe(found.endNode);
    expect(rangeText(result, 0)).toBe('前半段中段後半段假句子。');
  });

  it('重複句依序對上各自的位置', () => {
    const html =
      '<p>……</p><p>「我知道了。」</p><p>……</p><p>中間的假句子。</p>' +
      '<p>「我知道了。」</p><p>……</p><p>……</p>';
    const units = extractScriptUnits(html);
    const result = alignSentences(mount(html), units);
    expect(result.ranges.map((r) => r!.block)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('完全沒有唯一句時仍依序對上', () => {
    const html = '<p>……</p><p>……</p><p>……</p>';
    const result = alignSentences(mount(html), extractScriptUnits(html));
    expect(result.ranges.map((r) => r!.block)).toEqual([0, 1, 2]);
  });
});

describe('內文改動後', () => {
  const BEFORE = [
    '<p>甲段的假句子在這裡。</p>',
    '<p>……</p>',
    '<p>乙段的假句子在這裡。</p>',
    '<p>丙段的假句子在這裡。</p>',
    '<p>……</p>',
    '<p>丁段的假句子在這裡。</p>',
  ];
  const units = extractScriptUnits(BEFORE.join(''));
  const found = (parts: string[]) =>
    alignSentences(mount(parts.join('')), units).ranges.map((r) => r !== null);

  it('改過的句子找不到，其餘照常', () => {
    const parts = [...BEFORE];
    parts[2] = '<p>乙段的假句子被改寫了。</p>';
    expect(found(parts)).toEqual([true, true, false, true, true, true]);
  });

  it('句首或句尾插入文字視為改動', () => {
    const parts = [...BEFORE];
    parts[2] = '<p>其實乙段的假句子在這裡。</p>';
    parts[3] = '<p>丙段的假句子在這裡。吧</p>';
    expect(found(parts).slice(2, 4)).toEqual([false, true]);
  });

  it('插入新段落不影響既有句子', () => {
    const parts = [...BEFORE];
    parts.splice(2, 0, '<p>新插入的假段落。</p>');
    expect(found(parts)).toEqual([true, true, true, true, true, true]);
  });

  it('刪掉一段只影響該句', () => {
    const parts = [...BEFORE];
    parts.splice(3, 1);
    expect(found(parts)).toEqual([true, true, true, false, true, true]);
  });

  it('被搬到前面的句子不打亂順序', () => {
    const parts = [...BEFORE];
    const [moved] = parts.splice(5, 1);
    parts.unshift(moved);
    const result = found(parts);
    expect(result).toEqual([true, true, true, true, true, false]);
  });

  it('覆蓋率以句數與字數分別計算', () => {
    const result = alignSentences(mount('<p>短的假句子。</p>'), [
      { text: '短的假句子。' },
      { text: '一個長很多但是對不到的假句子。' },
    ]);
    expect(result).toMatchObject({
      matched: 1,
      total: 2,
      manifestCoverage: 0.5,
      screenCoverage: 1,
    });
    expect(result.manifestCharCoverage).toBeCloseTo(6 / 21);
  });

  it('沒有句子時覆蓋率為 0', () => {
    expect(alignSentences(mount('<p>假</p>'), [])).toMatchObject({
      total: 0,
      manifestCoverage: 0,
      manifestCharCoverage: 0,
      screenCoverage: 0,
    });
  });
});

/** 每個配對起點在畫面上的區塊序號；找不到為 null */
const matchedBlocks = (result: AlignmentResult) =>
  result.ranges.map((r) => r?.block ?? null);

const paragraphs = (texts: readonly string[]) =>
  texts.map((t) => `<p>${t}</p>`).join('');

describe('畫面側覆蓋率', () => {
  it('插入沒朗讀過的段落時下降，對照側不變', () => {
    const before = ['甲段的假句子在這裡。', '乙段的假句子在這裡。'];
    const units = extractScriptUnits(paragraphs(before));
    const result = alignSentences(
      mount(paragraphs([...before, '後來新增的假段落喔。'])),
      units
    );
    expect(result.manifestCoverage).toBe(1);
    expect(result.manifestCharCoverage).toBe(1);
    expect(result.screenCoverage).toBeCloseTo(2 / 3);
  });

  it('佔位句不算可朗讀文字', () => {
    const root = mount('<p class="empty-notice">這篇內容目前是空的。</p>');
    expect(collectNarratableBlocks(root)).toEqual([]);
  });
});

describe('句子不跨區塊', () => {
  const units = [{ text: '甲段沒有句號乙段沒有句號' }];

  it.each([
    '<p>甲段沒有句號</p><h2>假標題</h2><p>乙段沒有句號</p>',
    '<ul><li><p>甲段沒有句號</p></li><li><p>乙段沒有句號</p></li></ul>',
  ])('%s', (html) => {
    expect(alignSentences(mount(html), units).ranges).toEqual([null]);
  });
});

describe('重複句對到正確的位置', () => {
  const A = '甲的重複假句。';
  const B = '乙的重複假句。';
  const C = '丙的重複假句。';

  it('只改第一個重複句，其餘留在原位', () => {
    const units = extractScriptUnits(`<p>${[A, B, C, A, B, C].join('')}</p>`);
    const root = mount(
      `<p>${['甲被改掉的假句。', B, C, A, B, C].join('')}</p>`
    );
    const result = alignSentences(root, units);
    expect(result.ranges[0]).toBeNull();
    expect(result.ranges.slice(1).map((r) => r!.startOffset)).toEqual(
      [1, 2, 3, 4, 5].map((n) => n * A.length + 1)
    );
  });

  it('刪掉第一個重複句不會整串後移', () => {
    const script = ['……', '好的。', '……', '好的。', '……', '好的。'];
    const units = script.map((text) => ({ text }));
    const result = alignSentences(mount(paragraphs(script.slice(1))), units);
    expect(matchedBlocks(result)).toEqual([null, 0, 1, 2, 3, 4]);
  });

  it('中段插入時前後各自對齊', () => {
    const units = [A, B, A, B].map((text) => ({ text }));
    const result = alignSentences(
      mount(paragraphs([A, B, A, B, A, B])),
      units.slice(0, 4)
    );
    expect(result.matched).toBe(4);
  });

  it('配對數相同時取位移最小的位置', () => {
    const head = '唯一的開頭假句。';
    const tail = '唯一的結尾假句。';
    const units = [head, A, tail].map((text) => ({ text }));
    // 第二個重複句緊鄰結尾錨點，與原本的順序一致；第一個則前後都對不上
    const result = alignSentences(
      mount(paragraphs([head, B, A, C, A, tail])),
      units
    );
    expect(matchedBlocks(result)).toEqual([0, 4, 5]);
  });

  it('重複出現的句子不當錨點', () => {
    // 畫面前方多了一份後段的內容：若以第一次出現處定位，唯一句會被擠掉
    const head = '唯一的開頭假句。';
    const units = [head, A, B, C].map((text) => ({ text }));
    const result = alignSentences(
      mount(paragraphs([A, B, C, head, A, B, C])),
      units
    );
    expect(matchedBlocks(result)).toEqual([3, 4, 5, 6]);
  });

  it('重複次數超過候選上限時仍對到正確位置', () => {
    const count = CANDIDATES_PER_SIDE * 10;
    const script = Array.from({ length: count }, () => '……');
    const units = ['開頭唯一假句。', ...script, '結尾唯一假句。'].map(
      (text) => ({ text })
    );
    const dom = units.map((u) => u.text);
    dom.splice(1, 1, '被換掉的假句。');
    const result = alignSentences(mount(paragraphs(dom)), units);
    expect(result.matched).toBe(units.length - 1);
    expect(result.ranges[1]).toBeNull();
    expect(matchedBlocks(result).slice(2)).toEqual(
      Array.from({ length: count }, (_, i) => i + 2)
    );
  });
});

describe('其他內文結構', () => {
  const selfConsistent = (html: string) => {
    const units = extractScriptUnits(html);
    const root = mount(html);
    const result = alignSentences(root, units);
    expect(units.length).toBeGreaterThan(0);
    expect(result.manifestCoverage).toBe(1);
    expect(result.screenCoverage).toBe(1);
    units.forEach((unit, i) => {
      expect(compactText(rangeText(result, i)!)).toBe(compactText(unit.text));
    });
    return units;
  };

  it('連結、行內 code 與其他行內樣式', () => {
    selfConsistent(
      normalizeEditorHtml(
        '<p><a href="https://example.com">假連結</a>與<code>假代號</code>的假句子。</p>' +
          '<p><u>底線</u><s>刪除線</s><mark>螢光</mark><span style="color: #ff0000">顏色</span><span style="font-size: 20px">大字</span>的假句子。</p>' +
          '<ol><li><p>有序假項目</p></li></ol>' +
          '<p style="text-align: center">置中的假句子。</p>'
      )
    );
  });

  it('氣泡內有多個段落', () => {
    const units = selfConsistent(
      '<p>氣泡前的假句子。</p>' +
        '<div data-role="uep"><p>假台詞第一段</p><p>第二段。</p></div>' +
        '<p>氣泡後的假句子。</p>'
    );
    expect(units.map((u) => u.text)).toContain('假台詞第一段 第二段。');
  });

  it('舊格式區塊', () => {
    const html = renderHistoryBlocks(
      [
        { type: 'heading', content: '假標題', attrs: { level: 2 } },
        { type: 'paragraph', content: '純文字段落 <假> & 符號。' },
        { type: 'paragraph', content: '<strong>帶標記</strong>的段落。' },
        { type: 'blockquote', content: '舊格式引用假句。' },
        { type: 'code', content: 'fake()' },
        { type: 'divider', content: '' },
        { type: 'image', content: 'a.png', attrs: { alt: '假圖' } },
        { type: 'rich_text', content: '<p>富文字假句子。</p>' },
      ].map((b, i) => ({ id: String(i), ...b }))
    );
    expect(selfConsistent(html).map((u) => u.text)).toEqual([
      '純文字段落 <假> & 符號。',
      '帶標記的段落。',
      '舊格式引用假句。',
      '富文字假句子。',
    ]);
  });
});

describe('效能', () => {
  it('約一萬字、四百句的頁面', () => {
    const html = Array.from({ length: 100 }, (_, p) => {
      const body = Array.from(
        { length: 3 },
        (_, s) => `第${p}段第${s}句是用來量測效能的假內容，沒有任何意義。`
      ).join('');
      return `<p>${body}</p><p>……</p>`;
    }).join('');
    const units = extractScriptUnits(html);
    expect(units).toHaveLength(400);
    const root = mount(html);

    const started = performance.now();
    const result = alignSentences(root, units);
    const elapsed = performance.now() - started;

    expect(result.manifestCoverage).toBe(1);
    expect(elapsed).toBeLessThan(3000);
  });

  it('五千個相同句子且開頭少一句', () => {
    const units = Array.from({ length: 5000 }, () => ({ text: '……' }));
    const root = document.createElement('div');
    root.innerHTML = '<p>……</p>'.repeat(4999);

    const started = performance.now();
    const result = alignSentences(root, units);
    const elapsed = performance.now() - started;

    expect(result.matched).toBe(4999);
    expect(elapsed).toBeLessThan(10_000);
  });
});
