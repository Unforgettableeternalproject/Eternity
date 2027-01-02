/* global RequestInit */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  confirmCampaign,
  SEND_TIMEOUT_MS,
  sendNext,
  sendTest,
  updateCampaign,
} from '../mail/mailApi';

const stub = (body: unknown, status = 200) => {
  const mock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    () => Promise.resolve(new Response(JSON.stringify(body), { status }))
  );
  vi.stubGlobal('fetch', mock);
  return mock;
};

describe('通知信 API 用戶端', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('更新草稿用 PUT', async () => {
    const mock = stub({ ok: true, data: {} });
    await updateCampaign('id', { subject: 's', intro: '', items: [] });
    expect(mock.mock.calls[0][0]).toBe('/api/admin/mail/campaigns/id');
    expect(mock.mock.calls[0][1]?.method).toBe('PUT');
  });

  it.each([
    ['confirm', () => confirmCampaign('id', 't'), '{"expectedUpdatedAt":"t"}'],
    ['send-next', () => sendNext('id'), '{}'],
  ])('%s 以 JSON POST 送出', async (action, run, body) => {
    const mock = stub({ ok: true, data: {} });
    await run();
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`/api/admin/mail/campaigns/id/${action}`);
    expect(init).toMatchObject({
      method: 'POST',
      body,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  it('send-next 逾時視同失敗', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
          })
      )
    );
    const settled = vi.fn();
    void sendNext('id').then(settled);
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith({
      ok: false,
      error: 'Error: aborted',
    });
    vi.useRealTimers();
  });

  it('信箱只放在請求內容，失敗的 details 保留給呼叫端', async () => {
    const failure = {
      ok: false,
      error: 'item_unavailable',
      details: { pageIds: ['a'] },
    };
    const mock = stub(failure, 409);
    expect(await sendTest('id', 'reader@example.com')).toEqual(failure);
    const [url, init] = mock.mock.calls[0];
    expect(url).not.toContain('example.com');
    expect(init?.body).toBe('{"email":"reader@example.com"}');
  });
});
