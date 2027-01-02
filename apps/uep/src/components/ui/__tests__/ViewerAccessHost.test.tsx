import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LOGIN_REQUIRED_EVENT,
  markNavigatingAway,
  READER_SESSION_KEY,
  requestLogin,
  RESTRICTION_STORAGE_KEY,
} from '../../../lib/viewerState';
import { resetMediaRetry } from '../../../lib/mediaRetry';
import { AUDIO_STORAGE_KEY } from '../../../audio/audioTypes';
import { PINNED_STORAGE_KEY } from '../../../islands/storage/pinnedStore';
import ViewerAccessHost from '../ViewerAccessHost';

type Listener = (session: unknown) => void;

let loggedIn = false;
const listeners: Listener[] = [];
const tokenFor = (name: string) =>
  `${Math.floor(Date.now() / 1000) + 20 * 3600}.${name}`;
const loginWith = (mediaToken: string) =>
  window.localStorage.setItem(
    READER_SESSION_KEY,
    JSON.stringify({ token: 't', mediaToken })
  );
let nextToken = '';
const refresh = vi.fn(async () => loginWith(nextToken));
const flush = () => act(() => new Promise((r) => setTimeout(r, 5)));

beforeEach(() => {
  loggedIn = false;
  window.localStorage.clear();
  window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
  delete window.__uepViewer;
  delete window.__uepNavigatingAway;
  resetMediaRetry();
  refresh.mockClear();
  listeners.length = 0;
  window.__uepReaderAuth = {
    getSession: () => null,
    isLoggedIn: () => loggedIn,
    subscribe: (fn: Listener) => {
      listeners.push(fn);
      return () => {};
    },
    refresh,
  } as unknown as typeof window.__uepReaderAuth;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{"ok":true,"viewer":"guest"}'))
  );
  window.history.replaceState(null, '', '/history?page=abc');
});

afterEach(() => {
  delete window.__uepReaderAuth;
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const dialog = () => screen.queryByRole('dialog');
const loginLink = () =>
  screen.getByRole('link', { name: '登入或建立記錄' }).getAttribute('href');

describe('登入視窗', () => {
  it('事件開啟視窗；預設回到目前網址，Escape 關閉', () => {
    render(<ViewerAccessHost />);
    act(() => requestLogin());
    expect(dialog()?.getAttribute('aria-modal')).toBe('true');
    expect(loginLink()).toBe('/login?return=%2Fhistory%3Fpage%3Dabc');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog()).toBeNull();
  });

  it('呼叫端可以換掉說明文字', () => {
    render(<ViewerAccessHost />);
    act(() => requestLogin({ message: '登入後即可訂閱更新通知' }));
    expect(screen.getByText('登入後即可訂閱更新通知')).toBeTruthy();
  });

  it('回跳目標只接受站內路徑', () => {
    render(<ViewerAccessHost />);
    act(() => requestLogin({ returnTo: '//evil.test' }));
    expect(loginLink()).toBe('/login?return=%2F');
  });

  it('已登入者不顯示', () => {
    loggedIn = true;
    render(<ViewerAccessHost />);
    act(() => requestLogin());
    expect(dialog()).toBeNull();
  });

  it('內文中被移除目標的連結開啟視窗，一般連結不受影響', () => {
    const listener = vi.fn();
    window.addEventListener(LOGIN_REQUIRED_EVENT, listener);
    render(
      <>
        <ViewerAccessHost />
        <div className="x-prose">
          <a>被移除的連結</a>
          <a href="#ok">一般連結</a>
        </div>
        <a href="">清單裡的空目標</a>
      </>
    );
    fireEvent.click(screen.getByText('一般連結'));
    expect(listener).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('被移除的連結'));
    fireEvent.click(screen.getByText('清單裡的空目標'));
    expect(listener).toHaveBeenCalledTimes(2);
    window.removeEventListener(LOGIN_REQUIRED_EVENT, listener);
  });
});

describe('資產網址', () => {
  beforeEach(() => {
    loggedIn = true;
    nextToken = tokenFor('new');
    loginWith(tokenFor('old'));
  });

  it('圖片 403：換 token、換網址，同一張只重試一次', async () => {
    render(
      <>
        <ViewerAccessHost />
        <img alt="圖" src="/api/assets/a.png?mt=1.x" />
      </>
    );
    const img = screen.getByAltText('圖');
    fireEvent.error(img);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(img.getAttribute('src')).toBe(`/api/assets/a.png?mt=${nextToken}`);
    fireEvent.error(img);
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('限制沒開時圖片錯誤不打 me', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'off');
    delete window.__uepViewer;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"data":{"restriction":"off"}}'))
    );
    render(
      <>
        <ViewerAccessHost />
        <img alt="圖" src="/api/assets/a.png" />
      </>
    );
    fireEvent.error(screen.getByAltText('圖'));
    await flush();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('下載連結點擊時才附 token，DOM 上的 href 不變', () => {
    const opened: string[] = [];
    const spy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        opened.push(this.getAttribute('href') ?? '');
      });
    render(
      <>
        <ViewerAccessHost />
        <a href="/api/assets/files/b.pdf">下載</a>
      </>
    );
    const link = screen.getByText('下載');
    expect(fireEvent.click(link)).toBe(false);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain('/api/assets/files/b.pdf?mt=');
    expect(link.getAttribute('href')).toBe('/api/assets/files/b.pdf');
    spy.mockRestore();
  });
});

describe('身分改變', () => {
  const reload = vi.fn();
  const original = window.location;

  beforeEach(() => {
    reload.mockClear();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        pathname: '/history',
        search: '',
        href: 'http://localhost/history',
        origin: 'http://localhost',
        reload,
      },
    });
    window.localStorage.setItem(AUDIO_STORAGE_KEY, 'x');
    window.localStorage.setItem(PINNED_STORAGE_KEY, 'x');
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: original,
    });
  });

  const change = async (next: boolean) => {
    loggedIn = next;
    listeners.forEach((fn) => fn(next ? {} : null));
    await flush();
  };

  it('限制開啟時登出：清掉帳號痕跡後重載', async () => {
    loggedIn = true;
    render(<ViewerAccessHost />);
    await change(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(AUDIO_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(PINNED_STORAGE_KEY)).toBeNull();
  });

  it('主動登出正在導向首頁：不重載蓋掉它，仍清掉痕跡', async () => {
    loggedIn = true;
    render(<ViewerAccessHost />);
    markNavigatingAway();
    await change(false);
    expect(reload).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(AUDIO_STORAGE_KEY)).toBeNull();
  });

  it('從 bfcache 回來時身分已在別處改變：重載', () => {
    loggedIn = true;
    loginWith(tokenFor('t'));
    render(<ViewerAccessHost />);
    const show = (persisted: boolean) =>
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
    show(true);
    expect(reload).not.toHaveBeenCalled();
    window.localStorage.removeItem(READER_SESSION_KEY);
    show(false);
    expect(reload).not.toHaveBeenCalled();
    show(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('限制關閉時登入登出都不重載、不清任何東西', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'off');
    delete window.__uepViewer;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"data":{"restriction":"off"}}'))
    );
    render(<ViewerAccessHost />);
    await change(true);
    await change(false);
    expect(reload).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(PINNED_STORAGE_KEY)).toBe('x');
  });
});

describe('token 已過期（超過到期時間）', () => {
  const expired = `${Math.floor(Date.now() / 1000) - 60}.old`;

  beforeEach(() => {
    loggedIn = true;
    nextToken = tokenFor('new');
    loginWith(expired);
  });

  it('圖片載入失敗仍會換新', async () => {
    render(
      <>
        <ViewerAccessHost />
        <img alt="圖" src="/api/assets/a.png" />
      </>
    );
    fireEvent.error(screen.getByAltText('圖'));
    await flush();
    expect(screen.getByAltText('圖').getAttribute('src')).toBe(
      `/api/assets/a.png?mt=${nextToken}`
    );
  });

  it('下載連結先換新再開', async () => {
    const opened: string[] = [];
    const spy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        opened.push(this.getAttribute('href') ?? '');
      });
    render(
      <>
        <ViewerAccessHost />
        <a href="/api/assets/files/b.pdf">下載</a>
      </>
    );
    fireEvent.click(screen.getByText('下載'));
    await flush();
    expect(opened).toEqual([`/api/assets/files/b.pdf?mt=${nextToken}`]);
    spy.mockRestore();
  });
});

describe('背景停用', () => {
  it('視窗開啟時背景 inert，關閉後解除', () => {
    const { container } = render(<ViewerAccessHost />);
    expect(container.hasAttribute('inert')).toBe(false);
    act(() => requestLogin());
    expect(container.hasAttribute('inert')).toBe(true);
    expect(dialog()?.closest('[inert]')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(container.hasAttribute('inert')).toBe(false);
  });
});
