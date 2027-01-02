import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LoreVaultLockPanel from './LoreVaultLockPanel';

const LOCKED = {
  locked: true,
  locked_at: '2027-01-01T04:00:00.000Z',
  failures: 3,
  failure_day: '2027-01-01',
  remaining: 0,
  max_failures: 3,
};
const OPEN = { ...LOCKED, locked: false, locked_at: null, failures: 0 };

const item = (seq: number, username: string | null = `user-${seq}`) => ({
  seq,
  at: '2027-01-01T04:00:00.000Z',
  ip: '203.0.113.5',
  username,
  result: 'bad_credentials',
});

const page = (
  overrides: Record<string, unknown> = {},
  items = [item(3), item(2)]
) => ({
  ok: true,
  data: {
    lock: LOCKED,
    items,
    has_more: false,
    testMode: false,
    ...overrides,
  },
});

const failure = (code: string, retryAfter?: number) => ({
  ok: false,
  error: { code, retryAfter },
});

const respond = (body: unknown) => ({ json: async () => body });

const fetchMock = vi.fn();
const calls = (action: string) =>
  fetchMock.mock.calls
    .filter(([url]) => url === `/api/lore-vault/${action}`)
    .map(([, init]) => JSON.parse(init.body));

function serve(log: unknown, unlock?: unknown) {
  fetchMock.mockImplementation(async (url: string) =>
    respond(url.endsWith('/unlock') ? unlock : log)
  );
}

const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LoreVaultLockPanel', () => {
  it('顯示鎖定狀態與紀錄', async () => {
    serve(page());
    render(<LoreVaultLockPanel />);
    expect(await screen.findByText('已鎖定')).toBeInTheDocument();
    expect(screen.getByText('user-3')).toBeInTheDocument();
    expect(screen.getAllByText('203.0.113.5')).toHaveLength(2);
    expect(screen.getByText(/此功能不分環境/)).toBeInTheDocument();
    expect(button('解除鎖定')).toBeEnabled();
  });

  it('帳號中的 HTML 不被解讀，過長時截斷且可看全文', async () => {
    const html = '<img src=x onerror=alert(1)>';
    serve(page({}, [item(1, html)]));
    const { container } = render(<LoreVaultLockPanel />);
    const toggle = await screen.findByRole('button', {
      name: `${html.slice(0, 24)}…`,
    });
    expect(container.querySelector('img')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent(html);
  });

  it('二次確認：原按鈕停用、焦點移到返回，返回後焦點回來', async () => {
    serve(page());
    render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    fireEvent.click(button('解除鎖定'));
    expect(button('解除鎖定')).toBeDisabled();
    expect(button('返回')).toHaveFocus();
    expect(button('確定解除')).toBeInTheDocument();
    expect(calls('unlock')).toHaveLength(0);
    fireEvent.click(button('返回'));
    expect(screen.queryByRole('button', { name: '確定解除' })).toBeNull();
    expect(button('解除鎖定')).toHaveFocus();
  });

  it('確認後解鎖一次並重讀；連點不重送', async () => {
    let locked = true;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/unlock')) {
        await gate;
        locked = false;
        return respond({ ok: true, data: { was_locked: true, lock: OPEN } });
      }
      return respond(page({ lock: locked ? LOCKED : OPEN }));
    });
    render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    fireEvent.click(button('解除鎖定'));
    const confirm = button('確定解除');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await act(async () => release());
    expect(await screen.findByText('已解除鎖定。')).toBeInTheDocument();
    expect(screen.getByText('未鎖定')).toBeInTheDocument();
    expect(calls('unlock')).toEqual([{}]);
    await waitFor(() => expect(calls('login-log')).toHaveLength(2));
    await waitFor(() => expect(button('重新讀取')).toBeEnabled());
  });

  it.each([
    ['unlock_rate_limited', 800, /約 14 分鐘後可再試.*15 分鐘最多 5 次/],
    ['unlock_daily_limit_reached', 43_200, /次數已用完。約 12 小時後可再試/],
    ['unlock_remote_disabled', undefined, /已停用遠端解除鎖定，需在主機上操作/],
    ['upstream_timeout', undefined, /回應逾時.*結果不明/],
    ['upstream_unreachable', undefined, /連不上.*結果不明/],
    ['upstream_invalid', undefined, /回應異常.*結果不明/],
    ['upstream_error', undefined, /回應異常.*結果不明/],
    ['upstream_not_found', undefined, /可能尚未部署/],
    ['invalid_operator', undefined, /無法記為操作者/],
  ])(
    '解鎖失敗 %s：重讀狀態，焦點移到狀態標題',
    async (code, retryAfter, text) => {
      serve(page(), failure(code, retryAfter));
      render(<LoreVaultLockPanel />);
      await screen.findByText('已鎖定');
      fireEvent.click(button('解除鎖定'));
      fireEvent.click(button('確定解除'));
      expect(await screen.findByText(text)).toBeInTheDocument();
      await waitFor(() => expect(calls('login-log')).toHaveLength(2));
      await waitFor(() => expect(button('重新讀取')).toBeEnabled());
      expect(screen.getByRole('heading', { name: '鎖定狀態' })).toHaveFocus();
    }
  );

  it('停用遠端解鎖是明確拒絕，不附結果不明與倒數', async () => {
    serve(page(), failure('unlock_remote_disabled'));
    render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    fireEvent.click(button('解除鎖定'));
    fireEvent.click(button('確定解除'));
    await screen.findByText(/已停用遠端解除鎖定/);
    expect(screen.queryByText(/結果不明|後可再試|設定問題/)).toBeNull();
    await waitFor(() => expect(button('重新讀取')).toBeEnabled());
  });

  it.each([
    ['連線中斷', () => Promise.reject(new Error('offline'))],
    ['回應缺少 ok', () => Promise.resolve(respond({}))],
  ])('解鎖請求%s時說明結果不明', async (_name, unlock) => {
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/unlock') ? unlock() : Promise.resolve(respond(page()))
    );
    render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    fireEvent.click(button('解除鎖定'));
    fireEvent.click(button('確定解除'));
    expect(await screen.findByText(/結果不明/)).toBeInTheDocument();
    expect(screen.queryByText('送出時並未鎖定，失敗次數已歸零。')).toBeNull();
    await waitFor(() => expect(calls('login-log')).toHaveLength(2));
    await waitFor(() => expect(button('重新讀取')).toBeEnabled());
  });

  it('查詢失敗不附解除結果不明；缺少 ok 視為錯誤', async () => {
    serve({});
    render(<LoreVaultLockPanel />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('回應異常');
    expect(alert).not.toHaveTextContent('結果不明');
  });

  it('未鎖定時停用並說明', async () => {
    serve(page({ lock: OPEN }));
    render(<LoreVaultLockPanel />);
    await screen.findByText('未鎖定');
    expect(button('解除鎖定')).toBeDisabled();
    expect(screen.getByText(/目前沒有鎖定/)).toBeInTheDocument();
  });

  it('Test Mode 下停用解鎖並說明', async () => {
    serve(page({ testMode: true }));
    render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    expect(button('解除鎖定')).toBeDisabled();
    expect(screen.getByText(/測試環境下停用/)).toBeInTheDocument();
  });

  it.each([
    ['not_configured', /尚未設定/],
    ['forbidden', /權限不足/],
    ['unauthenticated', /需要以管理員帳號登入/],
    ['upstream_auth', /設定問題/],
    ['upstream_unreachable', /連不上/],
  ])('讀取失敗 %s 時停用解鎖', async (code, text) => {
    serve(failure(code));
    render(<LoreVaultLockPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
    expect(button('解除鎖定')).toBeDisabled();
  });

  it('載入更多以最後一筆序號接續', async () => {
    fetchMock
      .mockResolvedValueOnce(respond(page({ has_more: true })))
      .mockResolvedValueOnce(respond(page({}, [item(1)])));
    render(<LoreVaultLockPanel />);
    fireEvent.click(await screen.findByRole('button', { name: '載入更多' }));
    expect(await screen.findByText('user-1')).toBeInTheDocument();
    expect(screen.getByText('user-3')).toBeInTheDocument();
    expect(calls('login-log')[1]).toEqual({ limit: 50, before_seq: 2 });
    expect(screen.queryByRole('button', { name: '載入更多' })).toBeNull();
  });

  it('依結果篩選，舊回應不蓋掉新資料', async () => {
    let releaseFirst: (v: unknown) => void = () => {};
    fetchMock
      .mockReturnValueOnce(new Promise((resolve) => (releaseFirst = resolve)))
      .mockResolvedValueOnce(respond(page({}, [item(9, 'filtered')])));
    render(<LoreVaultLockPanel />);
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'unlock' },
    });
    expect(await screen.findByText('filtered')).toBeInTheDocument();
    await act(async () => releaseFirst(respond(page({}, [item(1, 'stale')]))));
    expect(screen.queryByText('stale')).toBeNull();
    expect(calls('login-log')[1]).toEqual({ limit: 50, result: ['unlock'] });
  });

  it('解鎖請求未回時卸載，回應後不再重讀', async () => {
    let release: (v: unknown) => void = () => {};
    fetchMock.mockImplementation((url: string) =>
      url.endsWith('/unlock')
        ? new Promise((resolve) => (release = resolve))
        : Promise.resolve(respond(page()))
    );
    const { unmount } = render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    fireEvent.click(button('解除鎖定'));
    fireEvent.click(button('確定解除'));
    unmount();
    await act(async () =>
      release(respond({ ok: true, data: { was_locked: true, lock: OPEN } }))
    );
    expect(calls('login-log')).toHaveLength(1);
  });

  it('確認區開著時重讀失敗，恢復後不會自己再出現', async () => {
    serve(page());
    render(<LoreVaultLockPanel />);
    await screen.findByText('已鎖定');
    fireEvent.click(button('解除鎖定'));
    serve(failure('upstream_unreachable'));
    fireEvent.click(button('重新讀取'));
    await screen.findByRole('alert');
    serve(page());
    fireEvent.click(button('重新讀取'));
    await screen.findByText('已鎖定');
    expect(screen.queryByRole('button', { name: '確定解除' })).toBeNull();
  });
});
