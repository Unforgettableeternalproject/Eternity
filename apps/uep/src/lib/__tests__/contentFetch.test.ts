import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROGRESS_STORAGE_KEY } from '../../progress/adapters';
import { getApiBase } from '../apiBase';
import { confirmRestriction, contentFetch } from '../contentFetch';
import {
  getRestrictionState,
  GUEST_SNAPSHOT_KEY,
  isGuestPresentation,
  isGuestView,
  LOGIN_REQUIRED_EVENT,
  ONBOARDED_KEY,
  READER_SESSION_KEY,
  RESTRICTION_STORAGE_KEY,
} from '../viewerState';

const freshToken = () => `${Math.floor(Date.now() / 1000) + 20 * 3600}.sig`;

let session: { token: string; mediaToken?: string } | null;
const logout = vi.fn(async () => {
  session = null;
});
const refresh = vi.fn(async () => {});
const loginRequired = vi.fn();

/** 確認端點的回覆；null 代表端點失敗 */
let restriction: 'on' | 'off' | 'unknown' | null = 'on';
const API = getApiBase();

function respond(body: unknown, status = 200) {
  const fetchMock = vi.fn(async (url: string) => {
    if (!url.endsWith('/api/viewer/restriction')) {
      return new Response(JSON.stringify(body), { status });
    }
    if (restriction === null) throw new TypeError('offline');
    return new Response(JSON.stringify({ ok: true, data: { restriction } }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const confirmations = (mock: ReturnType<typeof respond>) =>
  mock.mock.calls.filter(([url]) => url.endsWith('/api/viewer/restriction'))
    .length;

beforeEach(() => {
  session = null;
  restriction = 'on';
  window.localStorage.clear();
  delete window.__uepViewer;
  logout.mockClear();
  refresh.mockClear();
  loginRequired.mockClear();
  window.__uepReaderAuth = {
    getSession: () => session,
    logout,
    refresh,
  } as unknown as typeof window.__uepReaderAuth;
  window.addEventListener(LOGIN_REQUIRED_EVENT, loginRequired);
});

afterEach(() => {
  window.removeEventListener(LOGIN_REQUIRED_EVENT, loginRequired);
  delete window.__uepReaderAuth;
  delete window.__uepViewer;
  vi.unstubAllGlobals();
});

describe('contentFetch', () => {
  it('沒有 session 時照原樣呼叫 fetch', async () => {
    const fetchMock = respond({ ok: true });
    await contentFetch('/api/content/history/tree');
    expect(fetchMock).toHaveBeenCalledWith('/api/content/history/tree');
  });

  it('有 session 時帶 Authorization 並保留原本的 header', async () => {
    session = { token: 't1' };
    const fetchMock = respond({ ok: true });
    await contentFetch(`${API}/x`, { headers: { Accept: 'application/json' } });
    const init = fetchMock.mock.calls[0] as unknown as [
      string,
      { headers: Headers },
    ];
    const headers = init[1].headers;
    expect(headers.get('Authorization')).toBe('Bearer t1');
    expect(headers.get('Accept')).toBe('application/json');
  });

  it('沒有 viewer 欄時不改變限制狀態', async () => {
    respond({ ok: true, data: [] });
    await (await contentFetch('/x')).json();
    expect(getRestrictionState()).toBe('unknown');
  });

  it('帶了 token 卻被當成訪客：只登出一次', async () => {
    session = { token: 't1' };
    respond({ ok: true, viewer: 'guest' });
    const [a, b] = await Promise.all([
      contentFetch(`${API}/a`),
      contentFetch(`${API}/b`),
    ]);
    await Promise.all([a.json(), b.json()]);
    expect(logout).toHaveBeenCalledTimes(1);
    expect(logout).toHaveBeenCalledWith(true);
    expect(getRestrictionState()).toBe('on');
  });

  it('管理員預覽回應不觸發登出', async () => {
    session = { token: 't1' };
    const mock = respond({ ok: true, viewer: 'guest', preview: true });
    await (await contentFetch(`${API}/a`)).json();
    expect(confirmations(mock)).toBe(0);
    expect(getRestrictionState()).toBe('unknown');
    expect(logout).not.toHaveBeenCalled();
  });

  it('限制開啟且 media token 過期時，先換新再發請求', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
    session = { token: 't1', mediaToken: '1.old' };
    respond({ ok: true });
    await contentFetch(`${API}/a`);
    expect(refresh).toHaveBeenCalledTimes(1);

    session = { token: 't1', mediaToken: freshToken() };
    await contentFetch(`${API}/a`);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('訪客收到 login_required：只有 loginPrompt 的請求開視窗', async () => {
    respond({ ok: false, error: 'login_required', viewer: 'guest' }, 403);
    await contentFetch('/a');
    expect(loginRequired).not.toHaveBeenCalled();
    const res = await contentFetch('/a', undefined, { loginPrompt: true });
    expect(res.status).toBe(403);
    expect(loginRequired).toHaveBeenCalledTimes(1);
  });

  it('其他 403 與網路錯誤不被當成需要登入', async () => {
    respond({ ok: false, error: 'forbidden' }, 403);
    await contentFetch('/a', undefined, { loginPrompt: true });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('cors')));
    await expect(contentFetch('/a')).rejects.toThrow('cors');
    expect(loginRequired).not.toHaveBeenCalled();
    expect(getRestrictionState()).toBe('unknown');
  });

  it('只有確認端點能把狀態設回關閉', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
    restriction = 'off';
    respond({ ok: true, data: {} });
    await (await contentFetch('/a')).json();
    expect(getRestrictionState()).toBe('on');
    await confirmRestriction();
    expect(getRestrictionState()).toBe('off');
  });

  it('非內容 API 的來源不附 Authorization', async () => {
    session = { token: 't1' };
    const mock = respond({ ok: true });
    await contentFetch('https://elsewhere.test/a');
    expect(mock).toHaveBeenCalledWith('https://elsewhere.test/a');
  });
});

describe('訪客紀錄的作廢', () => {
  const marks = [PROGRESS_STORAGE_KEY, GUEST_SNAPSHOT_KEY, ONBOARDED_KEY];
  const seed = () => marks.forEach((k) => window.localStorage.setItem(k, 'v'));
  const kept = () => marks.map((k) => window.localStorage.getItem(k));
  const guestResponse = { ok: true, viewer: 'guest' };
  const read = async () =>
    (await contentFetch(`${API}/a`)).json() as Promise<unknown>;

  beforeEach(seed);

  it.each(['unknown', null, 'off'] as const)(
    '內容回應帶 viewer 但確認結果是 %s：不刪任何東西',
    async (answer) => {
      restriction = answer;
      respond(guestResponse);
      await read();
      expect(kept()).toEqual(['v', 'v', 'v']);
      expect(isGuestView()).toBe(false);
    }
  );

  it('確認不了時只在本次呈現當訪客，不持久化、不登出', async () => {
    restriction = 'unknown';
    respond(guestResponse);
    await read();
    expect(isGuestPresentation()).toBe(true);
    expect(window.localStorage.getItem(RESTRICTION_STORAGE_KEY)).toBeNull();

    session = { token: 't1' };
    await read();
    expect(logout).not.toHaveBeenCalled();
  });

  it('403 login_required 也要確認過才作廢', async () => {
    restriction = 'unknown';
    respond({ ok: false, error: 'login_required', viewer: 'guest' }, 403);
    await contentFetch(`${API}/a`);
    expect(kept()).toEqual(['v', 'v', 'v']);
  });

  it('確定開啟且沒有 session：作廢一次', async () => {
    respond(guestResponse);
    await read();
    expect(kept()).toEqual([null, null, null]);

    seed();
    await confirmRestriction();
    await read();
    expect(kept()).toEqual(['v', 'v', 'v']);
  });

  it('有 session 時本機鏡像不被清', async () => {
    window.localStorage.setItem(READER_SESSION_KEY, '{"token":"t"}');
    respond({ ok: true, viewer: 'reader' });
    await read();
    expect(getRestrictionState()).toBe('on');
    expect(kept()).toEqual(['v', 'v', 'v']);
  });

  it('開發模式的訪客預覽：帶 as=guest，不確認、不作廢、不帶 token', async () => {
    window.localStorage.setItem('uep.dev.guest-preview', '1');
    session = { token: 't1' };
    const mock = respond({ ...guestResponse, preview: true });
    await read();
    expect(mock).toHaveBeenCalledWith(`${API}/a?as=guest`);
    await expect(confirmRestriction()).resolves.toBe('unknown');
    expect(confirmations(mock)).toBe(0);
    expect(isGuestView()).toBe(true);
    expect(kept()).toEqual(['v', 'v', 'v']);
    expect(window.localStorage.getItem(RESTRICTION_STORAGE_KEY)).toBeNull();
  });
});

describe('讀不到開關時', () => {
  it('短時間內的多個回應只問一次，過了再重問', async () => {
    restriction = 'unknown';
    const fetchMock = respond({ ok: true, viewer: 'guest' });
    for (let i = 0; i < 3; i++) {
      await (await contentFetch(`${API}/a`)).json();
    }
    expect(confirmations(fetchMock)).toBe(1);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await (await contentFetch(`${API}/a`)).json();
    expect(confirmations(fetchMock)).toBe(2);
    vi.restoreAllMocks();
  });
});
