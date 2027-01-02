import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cancelSubscription,
  fetchSubscription,
  requestSubscription,
  verifySubscription,
} from '../readerSubscription';

function reply(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
) {
  const fetchMock = vi.fn(
    async (..._args: Parameters<typeof fetch>) =>
      new Response(JSON.stringify(body), { status, headers })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe('訂閱 API 用戶端', () => {
  it('讀取狀態帶讀者 token 並取出 data', async () => {
    const info = { status: 'none', email: null, suggestedEmail: null };
    const fetchMock = reply(200, { ok: true, data: info });

    expect(await fetchSubscription('t1')).toEqual({ ok: true, data: info });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/api\/uep\/subscription$/);
    expect(init?.headers).toEqual({ Authorization: 'Bearer t1' });
    expect(init?.signal).toBeTruthy();
  });

  it('訂閱與取消用對應的方法', async () => {
    const fetchMock = reply(200, { ok: true, data: {} });
    await requestSubscription('t1', 'a@example.com');
    await cancelSubscription('t1');

    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[0][1]?.body).toBe(
      JSON.stringify({ email: 'a@example.com' })
    );
    expect(fetchMock.mock.calls[1][1]?.method).toBe('DELETE');
  });

  it('匿名驗證不帶 Authorization', async () => {
    const fetchMock = reply(200, { ok: true, data: { status: 'active' } });
    await verifySubscription('abc');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/api\/uep\/subscription\/verify$/);
    expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it.each([
    [400, 'invalid_email', 'invalid_email'],
    [400, 'invalid_token', 'invalid_token'],
    [400, 'expired_token', 'expired_token'],
    [400, '其他訊息', 'unknown'],
    [401, 'Unauthorized', 'unauthorized'],
    [409, 'suppressed', 'suppressed'],
    [503, 'x', 'unavailable'],
    [500, 'x', 'unknown'],
  ])('%i %s 對應 %s', async (status, error, expected) => {
    reply(status, { ok: false, error });
    expect(await fetchSubscription('t')).toEqual({
      ok: false,
      error: expected,
    });
  });

  it('429 讀得到 Retry-After 時帶上秒數', async () => {
    reply(429, { ok: false, error: 'rate_limited' }, { 'Retry-After': '120' });
    expect(await fetchSubscription('t')).toEqual({
      ok: false,
      error: 'rate_limited',
      retryAfter: 120,
    });
  });

  it('超過 15 秒沒回應視為網路錯誤', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: Parameters<typeof fetch>[1]) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
          })
      )
    );
    const result = fetchSubscription('t');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toEqual({ ok: false, error: 'network' });
    vi.useRealTimers();
  });

  it('fetch 失敗回 network', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('offline');
      })
    );
    expect(await fetchSubscription('t')).toEqual({
      ok: false,
      error: 'network',
    });
  });
});
