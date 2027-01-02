import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SubscriptionLanding from '../SubscriptionLanding';

const api = vi.hoisted(() => ({
  verifySubscription: vi.fn(),
  unsubscribeByLink: vi.fn(),
}));
vi.mock('../../../auth/readerSubscription', () => api);

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState(null, '', '/subscription/verify?token=abc');
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe.each([
  ['verify', '完成訂閱', 'verifySubscription'],
  ['unsubscribe', '取消訂閱', 'unsubscribeByLink'],
] as const)('%s 落點頁', (mode, action, method) => {
  const press = () =>
    fireEvent.click(screen.getByRole('button', { name: action }));

  it('進頁不送出，按下才送', async () => {
    api[method].mockResolvedValue({ ok: true, data: {} });
    render(<SubscriptionLanding mode={mode} />);
    expect(api[method]).not.toHaveBeenCalled();

    press();
    expect(await screen.findByText(/訂閱完成|已取消訂閱/)).toBeTruthy();
    expect(api[method]).toHaveBeenCalledWith('abc');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['invalid_token', /這個連結無效。/],
    ['expired_token', '這個連結已經過期，請回站內重新訂閱。'],
  ])('%s 顯示結果且不能再按', async (error, text) => {
    api[method].mockResolvedValue({ ok: false, error });
    render(<SubscriptionLanding mode={mode} />);
    press();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('link', { name: '回到站內' })).toBeTruthy();
  });

  it('讀到 token 後清掉網址上的參數', async () => {
    api[method].mockResolvedValue({ ok: true, data: {} });
    render(<SubscriptionLanding mode={mode} />);
    expect(window.location.search).toBe('');
    press();
    const message = await screen.findByText(/訂閱完成|已取消訂閱/);
    expect(api[method]).toHaveBeenCalledWith('abc');
    expect(document.activeElement).toBe(message);
  });

  it('送出中重按不重送', () => {
    api[method].mockReturnValue(new Promise(() => {}));
    render(<SubscriptionLanding mode={mode} />);
    press();
    press();
    expect(api[method]).toHaveBeenCalledTimes(1);
  });

  it('無效連結的說明', () => {
    window.history.replaceState(null, '', '/subscription/verify');
    render(<SubscriptionLanding mode={mode} />);
    expect(screen.getByRole('status').textContent).toMatch(
      mode === 'verify' ? /可忽略這個訊息/ : /到識別證取消訂閱/
    );
  });

  it('網路錯誤可以重按', async () => {
    api[method].mockResolvedValueOnce({ ok: false, error: 'network' });
    render(<SubscriptionLanding mode={mode} />);
    press();
    expect((await screen.findByRole('alert')).textContent).toBe(
      '連線失敗，請確認網路後再試'
    );
    api[method].mockResolvedValue({ ok: true, data: {} });
    press();
    expect(await screen.findByText(/訂閱完成|已取消訂閱/)).toBeTruthy();
  });

  it('網址沒有 token：直接顯示無效，不打 API', () => {
    window.history.replaceState(null, '', '/subscription/verify');
    render(<SubscriptionLanding mode={mode} />);
    expect(screen.getByText(/這個連結無效。/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(api[method]).not.toHaveBeenCalled();
  });
});
