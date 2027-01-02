import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOGIN_REQUIRED_EVENT } from '../../../lib/viewerState';
import StorageReader from '../StorageReader';

function node(
  id: string,
  pageType: string,
  extra: Record<string, unknown> = {}
) {
  return {
    id,
    slug: id.replace(/^storage\//, ''),
    title: id,
    pageType,
    sortOrder: 0,
    status: 'published',
    metadata: {},
    children: [],
    ...extra,
  };
}

function mockPage(style: string, content: unknown[]) {
  const entry = node(`storage/${style}/entry`, 'stuff');
  const tree = [
    node(`storage/${style}`, 'clearing', {
      metadata: { style },
      children: [entry],
    }),
  ];
  const page = { ...entry, title: '測試條目', content };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input);
      let data: unknown = null;
      if (url.includes('/storage/tree')) data = tree;
      else if (url.includes(`/storage/${style}/entry`)) data = page;
      return new Response(JSON.stringify({ ok: true, data }), { status: 200 });
    })
  );
  window.history.replaceState(null, '', `/storage?page=${style}%2Fentry`);
}

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal('scrollTo', () => {});
  Element.prototype.scrollIntoView = () => {};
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

describe('更新公告閱讀頁的訂閱入口', () => {
  it('訪客看得到入口，點擊開登入視窗', async () => {
    mockPage('log', [{ id: 'b', type: 'log_items', content: '[]' }]);
    const onLogin = vi.fn();
    window.addEventListener(LOGIN_REQUIRED_EVENT, onLogin);
    render(<StorageReader />);

    // 換頁後的轉場會把閱讀頁重掛一次，每次都取畫面上現有的按鈕
    await waitFor(() => {
      fireEvent.click(screen.getByRole('button', { name: '訂閱更新通知' }));
      expect(onLogin).toHaveBeenCalled();
    });
    window.removeEventListener(LOGIN_REQUIRED_EVENT, onLogin);
  });

  it('其他類型的閱讀頁沒有入口', async () => {
    mockPage('blog', [{ id: 'b', type: 'rich_text', content: '<p>內文</p>' }]);
    render(<StorageReader />);

    expect(await screen.findByText('內文')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '訂閱更新通知' })).toBeNull();
  });
});
