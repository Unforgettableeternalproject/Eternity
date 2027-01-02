/* global HTMLMediaElement, Range */
import { render, cleanup } from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { normalizeEditorHtml } from '../../components/editor/editorExtensions';
import renderInteractiveHtml from '../../components/ui/renderInteractiveHtml';
import { createInitialState } from '../../progress/types';
import { alignSentences } from '../align';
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
    expect(result.coverage).toBe(1);
    expect(result.charCoverage).toBe(1);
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
    expect(alignSentences(root, units).coverage).toBe(1);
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
    expect(result).toMatchObject({ matched: 1, total: 2, coverage: 0.5 });
    expect(result.charCoverage).toBeCloseTo(6 / 21);
  });

  it('沒有句子時覆蓋率為 0', () => {
    expect(alignSentences(mount('<p>假</p>'), [])).toMatchObject({
      total: 0,
      coverage: 0,
      charCoverage: 0,
    });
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

    expect(result.coverage).toBe(1);
    expect(elapsed).toBeLessThan(3000);
  });
});
