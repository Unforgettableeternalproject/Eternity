import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getProgressManager } from '../../../progress';
import HistoryReader from '../HistoryReader';

const PAGE_ID = 'history/c1/a1/s1';

/** 內容區高度刻意矮於載入佔位畫面（筆電、手機橫向的情境） */
const VIEWPORT = 577;
const PLACEHOLDER_HEIGHT = 603;
const ARTICLE_HEIGHT = 4000;
/** 首屏線：捲動位置 0 時掃描線所在的內容比例 */
const FIRST_SCREEN_RATIO = (VIEWPORT * 0.8) / ARTICLE_HEIGHT;

const page = {
  id: PAGE_ID,
  slug: 'c1/a1/s1',
  title: '長篇段落',
  area: 'history',
  pageType: 'section',
  sortOrder: 0,
  status: 'published',
  metadata: { progressPage: true },
  children: [],
};

const ok = (data: unknown) =>
  new Response(JSON.stringify({ ok: true, data }), { status: 200 });

const nextFrame = () =>
  new Promise((resolve) => requestAnimationFrame(() => resolve(null)));

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem('uep.viewer.restriction.v1', 'off');
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('History 迷霧取樣', () => {
  it('載入佔位畫面上的捲動事件不影響新頁的迷霧線', async () => {
    let deliverPage = () => {};
    const pageResponse = new Promise<Response>((resolve) => {
      deliverPage = () =>
        resolve(
          ok({
            ...page,
            content: [
              { id: 'b', type: 'rich_text', content: '<p>可讀的內文</p>' },
            ],
          })
        );
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes('/content/history/tree')) return ok([page]);
        if (url.includes(`/content/${PAGE_ID}`)) return pageResponse;
        return ok(null);
      })
    );
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fs1');

    const { container } = render(<HistoryReader />);
    await waitFor(() =>
      expect(screen.getByText('正在讀取內容...')).toBeTruthy()
    );

    // jsdom 沒有版面，捲動尺寸由測試提供
    const scroller = container.querySelector('.history-content') as HTMLElement;
    const size = { top: 0, height: PLACEHOLDER_HEIGHT };
    Object.defineProperties(scroller, {
      clientHeight: { get: () => VIEWPORT },
      scrollHeight: { get: () => size.height },
      scrollTop: { get: () => size.top, set: () => {} },
    });

    // 上一頁的捲動位置被夾到佔位畫面底部
    size.top = PLACEHOLDER_HEIGHT - VIEWPORT;
    fireEvent.scroll(scroller);
    await nextFrame();

    size.top = 0;
    size.height = ARTICLE_HEIGHT;
    deliverPage();
    await waitFor(() => expect(screen.getByText('可讀的內文')).toBeTruthy());
    await nextFrame();
    await nextFrame();

    const writes: number[] = [];
    const unsubscribe = getProgressManager().subscribe(() => {
      const ratio = getProgressManager().getState().fogRatio[PAGE_ID];
      if (ratio != null) writes.push(ratio);
    });
    size.top = 300;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(writes.length).toBeGreaterThan(0));
    unsubscribe();

    // 從首屏線往後推進：進頁的不限速取樣是打在真正的內容上
    expect(writes[0]).toBeGreaterThan(FIRST_SCREEN_RATIO);
    expect(writes[0]).toBeLessThan(1);
  });
});
