import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LOGIN_REQUIRED_EVENT } from '../../../lib/viewerState';
import ReadingSubscription from '../ReadingSubscription';
import SubscriptionPanel from '../SubscriptionPanel';
import { resetSubscriptionStore } from '../useSubscription';

const api = vi.hoisted(() => ({
  fetchSubscription: vi.fn(),
  requestSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
}));
vi.mock('../../../auth/readerSubscription', () => api);

const auth = vi.hoisted(() => ({
  session: null as { token: string } | null,
  logout: vi.fn(),
}));
vi.mock('../../../auth', () => ({
  useReaderAuth: () => auth.session,
  getReaderAuth: () => ({
    getSession: () => auth.session,
    logout: auth.logout,
  }),
}));

const EMAIL = 'reader@example.com';

function state(
  status: string,
  email: string | null = null,
  suggestedEmail: string | null = null
) {
  api.fetchSubscription.mockResolvedValue({
    ok: true,
    data: { status, email, suggestedEmail },
  });
}

const button = (name: string) => screen.getByRole('button', { name });
const findButton = (name: string) => screen.findByRole('button', { name });
const input = () => screen.getByLabelText('電子信箱') as HTMLInputElement;

const summary = () => screen.getByRole('button', { name: /^更新通知：/ });

/** 識別證版本預設收合，掛上後先展開 */
function mount(variant: 'card' | 'reading' = 'card') {
  const view = render(<SubscriptionPanel token="t" variant={variant} />);
  if (variant === 'card') fireEvent.click(summary());
  return view;
}

beforeEach(() => {
  vi.resetAllMocks();
  resetSubscriptionStore();
  auth.session = { token: 't' };
});
afterEach(cleanup);

describe('各狀態的呈現', () => {
  it.each(['none', 'unsubscribed'])('%s：預填信箱與訂閱按鈕', async (s) => {
    state(s, null, EMAIL);
    mount();
    expect(await findButton('訂閱更新通知')).toBeEnabled();
    expect(input().value).toBe(EMAIL);
    expect(
      screen.getByText('有新的更新公告或內容時寄信通知，可隨時取消')
    ).toBeTruthy();
  });

  it('pending：說明、重新寄送與取消', async () => {
    state('pending', EMAIL);
    mount();
    expect(
      await screen.findByText(
        `請到 ${EMAIL} 收驗證信，點信中的連結完成訂閱。沒收到可以重新寄送。`
      )
    ).toBeTruthy();
    expect(button('重新寄送')).toBeTruthy();
    expect(button('取消申請')).toBeTruthy();
  });

  it('active：信箱與取消訂閱', async () => {
    state('active', EMAIL);
    mount();
    expect(await screen.findByText(`已訂閱：${EMAIL}`)).toBeTruthy();
    expect(button('取消訂閱')).toBeTruthy();
  });

  it('active 在閱讀頁只顯示狀態', async () => {
    state('active', EMAIL);
    mount('reading');
    expect(await screen.findByText(`已訂閱：${EMAIL}`)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('suppressed：提示改用其他信箱，輸入框不預填', async () => {
    state('suppressed', EMAIL, EMAIL);
    mount();
    expect(
      await screen.findByText('這個信箱無法收信，請改用其他信箱')
    ).toBeTruthy();
    expect(input().value).toBe('');
    expect(button('訂閱更新通知')).toBeDisabled();
  });

  it('active=false 時不讀取', () => {
    state('none');
    render(<SubscriptionPanel token="t" variant="card" active={false} />);
    expect(api.fetchSubscription).not.toHaveBeenCalled();
  });

  it('閱讀頁讀取中不佔版面', () => {
    api.fetchSubscription.mockReturnValue(new Promise(() => {}));
    const { container } = mount('reading');
    expect(container.innerHTML).toBe('');
  });

  it('閱讀頁讀取失敗不佔版面', async () => {
    api.fetchSubscription.mockResolvedValue({
      ok: false,
      error: 'unavailable',
    });
    const { container } = mount('reading');
    await waitFor(() => expect(api.fetchSubscription).toHaveBeenCalled());
    await act(async () => {});
    expect(container.innerHTML).toBe('');
  });

  it('閱讀頁已訂閱只留一行淡字', async () => {
    state('active', EMAIL);
    const { container } = mount('reading');
    await screen.findByText(`已訂閱：${EMAIL}`);
    expect(container.querySelector('.uep-sub--quiet')).toBeTruthy();
  });

  it('讀取失敗可重新讀取', async () => {
    api.fetchSubscription.mockResolvedValueOnce({
      ok: false,
      error: 'network',
    });
    mount();
    const retry = await findButton('重新讀取');
    expect(screen.getByRole('alert').textContent).toBe(
      '連線失敗，請確認網路後再試'
    );
    state('active', EMAIL);
    fireEvent.click(retry);
    expect(await screen.findByText(`已訂閱：${EMAIL}`)).toBeTruthy();
  });
});

describe('收合列', () => {
  it.each([
    ['none', '未訂閱'],
    ['unsubscribed', '未訂閱'],
    ['pending', '待驗證'],
    ['active', '已訂閱'],
    ['suppressed', '無法收信'],
  ])('%s 摘要為%s，操作收著', async (s, label) => {
    state(s, EMAIL);
    render(<SubscriptionPanel token="t" variant="card" />);
    const toggle = await findButton(`更新通知：${label}`);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByLabelText('電子信箱')).toBeNull();
  });

  it('證卡翻回正面後再翻開是收合的', async () => {
    state('none', null, EMAIL);
    const { rerender } = render(
      <SubscriptionPanel token="t" variant="card" active />
    );
    fireEvent.click(await findButton('更新通知：未訂閱'));
    expect(summary().getAttribute('aria-expanded')).toBe('true');

    rerender(<SubscriptionPanel token="t" variant="card" active={false} />);
    rerender(<SubscriptionPanel token="t" variant="card" active />);
    await waitFor(() =>
      expect(summary().getAttribute('aria-expanded')).toBe('false')
    );
    expect(screen.queryByLabelText('電子信箱')).toBeNull();
  });

  it('同時發出的讀取共用一次請求', async () => {
    state('active', EMAIL);
    render(
      <>
        <SubscriptionPanel token="t" variant="card" />
        <SubscriptionPanel token="t" variant="reading" />
      </>
    );
    await screen.findByText(`已訂閱：${EMAIL}`);
    expect(api.fetchSubscription).toHaveBeenCalledTimes(1);
  });
});

describe('操作', () => {
  async function submit(mailSent = true) {
    state('none', null, EMAIL);
    api.requestSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'pending', email: EMAIL, mailSent },
    });
    mount();
    fireEvent.click(await findButton('訂閱更新通知'));
  }

  it('訂閱送出信箱並轉為 pending', async () => {
    await submit();
    expect(await findButton('重新寄送')).toBeTruthy();
    expect(api.requestSubscription).toHaveBeenCalledWith('t', EMAIL);
  });

  it('mailSent=false 顯示寄不出的說明，重新寄送再送同一信箱', async () => {
    await submit(false);
    expect(
      await screen.findByText('驗證信暫時無法寄出，請稍後再試')
    ).toBeTruthy();

    api.requestSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'pending', email: EMAIL, mailSent: true },
    });
    fireEvent.click(button('重新寄送'));
    expect(await screen.findByText(/收驗證信/)).toBeTruthy();
    expect(api.requestSubscription).toHaveBeenLastCalledWith('t', EMAIL);
  });

  it('pending 取消後回到表單並帶回信箱', async () => {
    state('pending', EMAIL);
    api.cancelSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'unsubscribed' },
    });
    mount();
    fireEvent.click(await findButton('取消申請'));
    expect(await findButton('訂閱更新通知')).toBeTruthy();
    expect(input().value).toBe(EMAIL);
  });

  it('取消訂閱要二段確認，可反悔', async () => {
    state('active', EMAIL);
    api.cancelSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'unsubscribed' },
    });
    mount();

    fireEvent.click(await findButton('取消訂閱'));
    expect(api.cancelSubscription).not.toHaveBeenCalled();
    fireEvent.click(button('保留訂閱'));
    fireEvent.click(button('取消訂閱'));
    fireEvent.click(button('確定取消'));

    expect(await findButton('訂閱更新通知')).toBeTruthy();
    expect(api.cancelSubscription).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ error: 'invalid_email' }, '信箱格式不正確'],
    [
      { error: 'rate_limited', retryAfter: 45 },
      '嘗試次數過多，請在 45 秒後再試',
    ],
    [
      { error: 'rate_limited', retryAfter: 600 },
      '嘗試次數過多，請在 10 分鐘後再試',
    ],
    [{ error: 'rate_limited' }, '嘗試次數過多，請稍後再試'],
    [{ error: 'suppressed' }, '這個信箱無法收信，請改用其他信箱'],
    [{ error: 'unavailable' }, '訂閱功能暫時無法使用，請稍後再試'],
    [{ error: 'network' }, '連線失敗，請確認網路後再試'],
    [{ error: 'unknown' }, '操作沒有完成，請稍後再試'],
  ])('錯誤 %o 的文案', async (failure, text) => {
    state('none', null, EMAIL);
    api.requestSubscription.mockResolvedValue({ ok: false, ...failure });
    mount();
    fireEvent.click(await findButton('訂閱更新通知'));
    expect((await screen.findByRole('alert')).textContent).toBe(text);
  });

  it('401 走既有的 session 失效流程', async () => {
    api.fetchSubscription.mockResolvedValue({
      ok: false,
      error: 'unauthorized',
    });
    mount();
    await waitFor(() => expect(auth.logout).toHaveBeenCalledWith(true));
  });

  it('401 回來時已換了 token：不登出', async () => {
    auth.session = { token: 'other' };
    api.fetchSubscription.mockResolvedValue({
      ok: false,
      error: 'unauthorized',
    });
    mount();
    await waitFor(() => expect(api.fetchSubscription).toHaveBeenCalled());
    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('同頁兩個入口的狀態同步', async () => {
    state('none', null, EMAIL);
    api.requestSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'active', email: EMAIL, mailSent: false },
    });
    render(
      <>
        <SubscriptionPanel token="t" variant="card" />
        <SubscriptionPanel token="t" variant="reading" />
      </>
    );
    fireEvent.click(summary());
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: '訂閱更新通知' })
      ).toHaveLength(2)
    );
    fireEvent.click(screen.getAllByRole('button', { name: '訂閱更新通知' })[1]);
    await waitFor(() =>
      expect(screen.getAllByText(`已訂閱：${EMAIL}`)).toHaveLength(2)
    );
  });
});

describe('已訂閱者換信箱被寄送上限擋下', () => {
  const NEW_EMAIL = 'changed@example.com';
  const FAILED = '驗證信暫時無法寄出，請稍後再試';

  /** 這個分頁以為尚未訂閱，實際上帳號已用原信箱訂閱 */
  async function submit(
    variant: 'card' | 'reading',
    typed: string,
    returned = EMAIL
  ) {
    state('none');
    api.requestSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'active', email: returned, mailSent: false },
    });
    mount(variant);
    await findButton('訂閱更新通知');
    fireEvent.change(input(), { target: { value: typed } });
    fireEvent.click(button('訂閱更新通知'));
    await screen.findByText(`已訂閱：${returned}`);
  }

  it.each(['card', 'reading'] as const)(
    '%s：顯示原信箱與寄不出的說明，保留剛輸入的信箱',
    async (variant) => {
      await submit(variant, NEW_EMAIL);
      expect(screen.getByRole('status').textContent).toContain(FAILED);
      expect(input().value).toBe(NEW_EMAIL);
      expect(document.querySelector('.uep-sub--quiet')).toBeNull();
    }
  );

  it('送的就是訂閱中的信箱時不顯示寄送失敗', async () => {
    await submit('card', EMAIL.toUpperCase());
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(screen.queryByLabelText('電子信箱')).toBeNull();
  });
});

describe('取消的二段確認', () => {
  beforeEach(() => {
    state('active', EMAIL);
    api.cancelSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'unsubscribed' },
    });
  });

  it('連按 Enter 不會取消', async () => {
    const user = userEvent.setup();
    mount();
    (await findButton('取消訂閱')).focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(button('保留訂閱'));
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(button('取消訂閱'));
    await user.keyboard('{Enter}{Enter}{Enter}');
    expect(api.cancelSubscription).not.toHaveBeenCalled();
  });

  it('同一位置連點不會取消', async () => {
    const user = userEvent.setup();
    mount();
    const first = await findButton('取消訂閱');
    await user.dblClick(first);
    // 原按鈕換成新的元素，原位置是「保留訂閱」
    expect(first.isConnected).toBe(false);
    const group = button('確定取消').parentElement!;
    expect(group.firstElementChild).toBe(button('保留訂閱'));
    await user.click(button('保留訂閱'));
    expect(api.cancelSubscription).not.toHaveBeenCalled();
  });
});

describe('焦點與播報', () => {
  const status = () => screen.getByRole('status');

  it('播報區常駐，收合時是空的', async () => {
    state('none');
    render(<SubscriptionPanel token="t" variant="card" />);
    await findButton('更新通知：未訂閱');
    const region = status();
    expect(region.textContent).toBe('');
    fireEvent.click(summary());
    expect(status()).toBe(region);
    expect(region.textContent).toContain('可隨時取消');
  });

  it('送出與取消申請後焦點留在區塊內並播報結果', async () => {
    const user = userEvent.setup();
    state('none', null, EMAIL);
    api.requestSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'pending', email: EMAIL, mailSent: true },
    });
    api.cancelSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'unsubscribed' },
    });
    mount();

    await user.click(await findButton('訂閱更新通知'));
    expect(document.activeElement).toBe(status());
    await user.click(button('重新寄送'));
    expect(status().textContent).toContain('已重新送出');
    expect(document.activeElement).toBe(button('重新寄送'));
    await user.click(button('取消申請'));
    expect(status().textContent).toContain('已取消申請');
    expect(document.activeElement).toBe(status());
  });

  it('確定取消後焦點留在區塊內', async () => {
    const user = userEvent.setup();
    state('active', EMAIL);
    api.cancelSubscription.mockResolvedValue({
      ok: true,
      data: { status: 'unsubscribed' },
    });
    mount();
    await user.click(await findButton('取消訂閱'));
    await user.click(button('確定取消'));
    expect(status().textContent).toContain('已取消訂閱');
    expect(document.activeElement).toBe(status());
  });
});

describe('跨實例狀態', () => {
  const pending = (mailSent: boolean) => ({
    ok: true,
    data: { status: 'pending', email: EMAIL, mailSent },
  });

  it('同步不經 window 事件', async () => {
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    state('none', null, EMAIL);
    api.requestSubscription.mockResolvedValue(pending(true));
    mount();
    fireEvent.click(await findButton('訂閱更新通知'));
    await findButton('重新寄送');
    const leaked = dispatch.mock.calls.filter(
      ([event]) => 'detail' in event && (event as CustomEvent).detail
    );
    expect(leaked).toEqual([]);
    dispatch.mockRestore();
  });

  it('寄送失敗的提示在另一個入口、重新讀取後仍在', async () => {
    state('none', null, EMAIL);
    api.requestSubscription.mockResolvedValue(pending(false));
    const first = mount();
    fireEvent.click(await findButton('訂閱更新通知'));
    await findButton('重新寄送');
    first.unmount();

    state('pending', EMAIL);
    mount('reading');
    expect(
      await screen.findByText('驗證信暫時無法寄出，請稍後再試')
    ).toBeTruthy();
  });

  /** 讀取狀態後再發一次讀取並讓它懸著，回傳放行函式與重掛函式 */
  async function holdSecondRead() {
    state('none', null, EMAIL);
    const panel = (active: boolean) => (
      <SubscriptionPanel token="t" variant="card" active={active} />
    );
    const view = render(panel(true));
    await findButton('更新通知：未訂閱');

    let release!: (value: unknown) => void;
    api.fetchSubscription.mockReturnValueOnce(
      new Promise((resolve) => (release = resolve))
    );
    view.rerender(panel(false));
    view.rerender(panel(true));
    fireEvent.click(summary());

    api.requestSubscription.mockResolvedValue(pending(true));
    fireEvent.click(button('訂閱更新通知'));
    await findButton('更新通知：待驗證');
    const reopen = () => {
      view.rerender(panel(false));
      view.rerender(panel(true));
    };
    return { release, reopen };
  }

  it('晚於訂閱結果回來的舊讀取不覆蓋狀態', async () => {
    const { release } = await holdSecondRead();
    await act(async () => {
      release({
        ok: true,
        data: { status: 'none', email: null, suggestedEmail: EMAIL },
      });
    });
    expect(button('更新通知：待驗證')).toBeTruthy();
  });

  it('訂閱後的讀取不沿用進行中的舊請求', async () => {
    const { reopen } = await holdSecondRead();
    state('pending', EMAIL);
    const before = api.fetchSubscription.mock.calls.length;
    reopen();
    await act(async () => {});
    expect(api.fetchSubscription.mock.calls.length).toBe(before + 1);
  });
});

describe('閱讀頁入口', () => {
  it('訪客點擊開登入視窗，不打訂閱端點', () => {
    auth.session = null;
    const onLogin = vi.fn();
    window.addEventListener(LOGIN_REQUIRED_EVENT, onLogin);
    render(<ReadingSubscription />);
    fireEvent.click(button('訂閱更新通知'));
    expect(onLogin).toHaveBeenCalledTimes(1);
    expect(api.fetchSubscription).not.toHaveBeenCalled();
    window.removeEventListener(LOGIN_REQUIRED_EVENT, onLogin);
  });

  it('讀者就地訂閱', async () => {
    state('none', null, EMAIL);
    render(<ReadingSubscription />);
    expect(await findButton('訂閱更新通知')).toBeTruthy();
    expect(input().value).toBe(EMAIL);
  });
});
