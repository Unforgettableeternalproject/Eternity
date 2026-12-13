import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PreviousProgressPreview from '../PreviousProgressPreview';

const TREE = [
  {
    id: 'history/c1',
    title: '第一章',
    pageType: 'chapter',
    metadata: { progressPage: true },
    children: [
      { id: 'history/s1', title: '第一節', pageType: 'section', children: [] },
      { id: 'history/s2', title: '第二節', pageType: 'section', children: [] },
    ],
  },
];

function json(body: unknown) {
  return Promise.resolve({ json: () => Promise.resolve(body) } as Response);
}

function mockFetch(handlers: Record<string, () => Promise<Response>>) {
  const fn = vi.fn((input: unknown) => {
    const url = String(input);
    const key = Object.keys(handlers).find((k) => url.endsWith(k));
    if (!key) return Promise.reject(new Error(`unexpected ${url}`));
    return handlers[key]();
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const STORAGE_KEY = 'ned-prev-progress-preview-collapsed';

describe('PreviousProgressPreview', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('顯示上一頁尾段、來源標題連結，並對內容消毒', async () => {
    mockFetch({
      '/api/content/history/tree': () => json({ ok: true, data: TREE }),
      '/api/content/history/s1': () =>
        json({
          ok: true,
          data: {
            content: [
              {
                id: 'b1',
                type: 'rich_text',
                content:
                  '<p>開頭</p><p>結尾<script>alert(1)</script></p><img src="x" onerror="alert(2)">',
              },
            ],
            metadata: {},
          },
        }),
    });

    const { container } = render(
      <PreviousProgressPreview apiBase="" pageId="history/s2" />
    );

    const link = await screen.findByRole('link', { name: '第一節' });
    expect(link.getAttribute('href')).toContain('/admin/edit/history/s1');
    expect(link.getAttribute('target')).toBe('_blank');

    const prose = container.querySelector('.ned-prevview-prose')!;
    expect(prose.textContent).toContain('結尾');
    expect(prose.innerHTML).not.toMatch(/script|onerror/i);
  });

  it('內容區塊陣列（API 實際格式）不會顯示成 [object Object]', async () => {
    mockFetch({
      '/api/content/history/tree': () => json({ ok: true, data: TREE }),
      '/api/content/history/s1': () =>
        json({
          ok: true,
          data: {
            content: [
              {
                id: 'b1',
                type: 'heading',
                content: '標題',
                attrs: { level: 2 },
              },
              { id: 'b2', type: 'paragraph', content: '最後一段' },
            ],
            metadata: {},
          },
        }),
    });
    const { container } = render(
      <PreviousProgressPreview apiBase="" pageId="history/s2" />
    );
    await screen.findByRole('link', { name: '第一節' });
    const prose = container.querySelector('.ned-prevview-prose')!;
    expect(prose.textContent).toContain('最後一段');
    expect(prose.textContent).not.toContain('[object Object]');
  });

  it('第一頁顯示提示，不再抓取內容頁', async () => {
    const fn = mockFetch({
      '/api/content/history/tree': () => json({ ok: true, data: TREE }),
    });
    render(<PreviousProgressPreview apiBase="" pageId="history/s1" />);
    expect(await screen.findByText(/沒有上一個進度頁/)).toBeTruthy();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('讀取失敗只顯示錯誤提示，不拋出', async () => {
    mockFetch({
      '/api/content/history/tree': () => Promise.reject(new Error('down')),
    });
    render(<PreviousProgressPreview apiBase="" pageId="history/s2" />);
    expect(await screen.findByText(/載入失敗/)).toBeTruthy();
  });

  it('存根（redacted）內容不當成前文', async () => {
    mockFetch({
      '/api/content/history/tree': () => json({ ok: true, data: TREE }),
      '/api/content/history/s1': () =>
        json({
          ok: true,
          data: { content: '', metadata: { redacted: true } },
        }),
    });
    render(<PreviousProgressPreview apiBase="" pageId="history/s2" />);
    expect(await screen.findByText(/載入失敗/)).toBeTruthy();
  });

  it('收合狀態寫入 localStorage，且收合時不發請求', async () => {
    window.localStorage.setItem(STORAGE_KEY, '1');
    const fn = mockFetch({
      '/api/content/history/tree': () => json({ ok: true, data: TREE }),
      '/api/content/history/s1': () =>
        json({ ok: true, data: { content: '<p>尾</p>', metadata: {} } }),
    });
    render(<PreviousProgressPreview apiBase="" pageId="history/s2" />);

    const toggle = screen.getByRole('button', { name: /前文預覽/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fn).not.toHaveBeenCalled();

    await act(async () => {
      await userEvent.click(toggle);
    });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe('0');
    await waitFor(() => expect(screen.getByText('尾')).toBeTruthy());
  });

  it('localStorage 不可用時仍可正常渲染', async () => {
    const storageProto = Object.getPrototypeOf(window.localStorage);
    vi.spyOn(storageProto, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(storageProto, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    mockFetch({
      '/api/content/history/tree': () => json({ ok: true, data: TREE }),
    });
    render(<PreviousProgressPreview apiBase="" pageId="history/s1" />);
    expect(await screen.findByText(/沒有上一個進度頁/)).toBeTruthy();
    await act(async () => {
      await userEvent.click(screen.getByRole('button', { name: /前文預覽/ }));
    });
  });
});
