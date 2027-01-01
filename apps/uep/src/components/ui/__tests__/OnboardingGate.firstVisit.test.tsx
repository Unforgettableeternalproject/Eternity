/**
 * @vitest-environment jsdom
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PROGRESS_KEY = 'uep.progress.v1';
const ONBOARDED = 'uep.onboarded.v1';
const PENDING = 'uep.onboard-pending.v1';
const SESSION_KEY = 'uep.reader.session.v1';
const RESTRICTION = 'uep.viewer.restriction.v1';

/** 模擬一次全新的頁面載入：module singleton 與 window bridge 全部重來 */
async function loadPage() {
  cleanup();
  vi.resetModules();
  delete (window as { __uepProgress?: unknown }).__uepProgress;
  delete window.__uepViewer;
  const [host, gate] = await Promise.all([
    import('../../../progress/UepFlagsHost'),
    import('../OnboardingGate'),
  ]);
  return { UepFlagsHost: host.default, OnboardingGate: gate.default };
}

/** 旗標主機與入站儀式是各自獨立的 island，這裡固定讓旗標主機先掛載 */
async function visit() {
  const { UepFlagsHost, OnboardingGate } = await loadPage();
  const guest = window.localStorage.getItem(RESTRICTION) === 'on';
  render(<UepFlagsHost />);
  if (!guest) {
    expect(window.localStorage.getItem(PROGRESS_KEY)).toContain('uep:intro');
  }
  render(<OnboardingGate />);
}

function expectNoRecord() {
  for (const key of [PROGRESS_KEY, ONBOARDED, PENDING]) {
    expect(window.localStorage.getItem(key)).toBeNull();
  }
}

describe('OnboardingGate：其他 island 先寫入進度', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('全新訪客仍出現儀式', async () => {
    await visit();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(window.localStorage.getItem(ONBOARDED)).toBeNull();
  });

  it('沒做選擇就離開，下次載入仍出現', async () => {
    await visit();
    await visit();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('首次造訪停在沒有儀式的頁面，之後到首頁仍出現', async () => {
    window.history.replaceState(null, '', '/history');
    const { UepFlagsHost } = await loadPage();
    render(<UepFlagsHost />);

    window.history.replaceState(null, '', '/');
    await visit();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('完成儀式後不再出現', async () => {
    await visit();
    fireEvent.click(screen.getByRole('button', { name: /探索者/ }));
    expect(window.localStorage.getItem(PENDING)).toBeNull();

    await visit();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('有進度、沒有標記的舊使用者不出現，靜默補標記', async () => {
    window.localStorage.setItem(
      PROGRESS_KEY,
      JSON.stringify({ view: 'explorer', completedPageIds: ['page-1'] })
    );
    await visit();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.localStorage.getItem(ONBOARDED)).not.toBeNull();
    expect(window.localStorage.getItem(PENDING)).toBeNull();
  });

  it('儀式前直接登入的讀者回來後不出現', async () => {
    await visit();
    window.localStorage.setItem(SESSION_KEY, '{}');

    await visit();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.localStorage.getItem(ONBOARDED)).not.toBeNull();
  });
});

describe('OnboardingGate：訪客限制清除本機紀錄', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    delete window.__uepViewer;
  });

  it('確認限制開啟時，待完成標記跟著進度一起清掉', async () => {
    const { UepFlagsHost } = await loadPage();
    render(<UepFlagsHost />);
    expect(window.localStorage.getItem(PENDING)).not.toBeNull();

    const { setRestrictionState } = await import('../../../lib/viewerState');
    setRestrictionState('on');
    expect(window.localStorage.getItem(PROGRESS_KEY)).toBeNull();
    expect(window.localStorage.getItem(PENDING)).toBeNull();
  });
});

describe('OnboardingGate：深連結上的限制狀態確認', () => {
  const realLocation = window.location;
  const replace = vi.fn();
  /** 放行限制狀態查詢 */
  let answer: (restriction: 'on' | 'off' | 'error') => Promise<void>;

  const goTo = (pathname: string) => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        pathname,
        search: '',
        href: `http://localhost${pathname}`,
        replace,
      },
    });
  };

  beforeEach(() => {
    window.localStorage.clear();
    replace.mockReset();
    goTo('/history');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: { signal?: globalThis.AbortSignal }) =>
          new Promise((resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
            answer = async (restriction) => {
              await act(async () => {
                if (restriction === 'error') reject(new Error('offline'));
                else {
                  resolve({
                    ok: true,
                    json: async () => ({ data: { restriction } }),
                  });
                }
                await new Promise((done) => setTimeout(done, 0));
              });
            };
          })
      )
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: realLocation,
    });
    window.localStorage.clear();
    delete window.__uepViewer;
  });

  it('確認限制開啟：留在原網址，不顯示儀式', async () => {
    await visit();
    await answer('on');
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.localStorage.getItem(PENDING)).toBeNull();
  });

  it('確認限制關閉：導回首頁，首頁顯示儀式', async () => {
    await visit();
    expect(replace).not.toHaveBeenCalled();
    await answer('off');
    expect(replace).toHaveBeenCalledExactlyOnceWith('/');

    goTo('/');
    await visit();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('查詢失敗：當成關閉，導回首頁', async () => {
    await visit();
    await answer('error');
    expect(replace).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('查詢逾時：最多等 4 秒後導回首頁', async () => {
    vi.useFakeTimers();
    await visit();
    await act(() => vi.advanceTimersByTimeAsync(3999));
    expect(replace).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(replace).toHaveBeenCalledExactlyOnceWith('/');
  });

  it.each([
    ['頁面正在卸載', () => window.dispatchEvent(new Event('beforeunload'))],
    [
      '頁面已隱藏（含 bfcache）',
      () => window.dispatchEvent(new Event('pagehide')),
    ],
    ['網址已經換了', () => goTo('/echoes')],
    [
      '使用者點了連結',
      () => {
        const link = document.createElement('a');
        link.href = '/visuals';
        document.body.appendChild(link);
        fireEvent.click(link);
        link.remove();
      },
    ],
  ])('等待期間%s：回覆後不導向', async (_name, happen) => {
    await visit();
    happen();
    await answer('off');
    expect(replace).not.toHaveBeenCalled();
  });

  it('等待期間只是旗標主機移除 from 參數：仍導向', async () => {
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        pathname: '/history',
        search: '',
        href: 'http://localhost/history?from=portal',
        replace,
      },
    });
    const { OnboardingGate } = await loadPage();
    render(<OnboardingGate />);
    goTo('/history');
    await answer('off');
    expect(replace).toHaveBeenCalledExactlyOnceWith('/');
  });

  it('記住關閉但已改為開啟：留在原網址', async () => {
    window.localStorage.setItem(RESTRICTION, 'off');
    await visit();
    expect(replace).not.toHaveBeenCalled();
    await answer('on');
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['off', 'error'] as const)(
    '記住關閉、確認結果為 %s：導回首頁',
    async (result) => {
      window.localStorage.setItem(RESTRICTION, 'off');
      await visit();
      expect(replace).not.toHaveBeenCalled();
      await answer(result);
      expect(replace).toHaveBeenCalledExactlyOnceWith('/');
    }
  );

  it('記住開啟：不查詢，留在原網址', async () => {
    window.localStorage.setItem(RESTRICTION, 'on');
    await visit();
    expect(fetch).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('有足跡的舊使用者：不等待，掛載當下補標記', async () => {
    window.localStorage.setItem(PROGRESS_KEY, '{"view":"explorer"}');
    await visit();
    expect(window.localStorage.getItem(ONBOARDED)).not.toBeNull();
    expect(replace).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('已登入讀者：不等待、不導向，補上標記', async () => {
    window.localStorage.setItem(PROGRESS_KEY, '{"view":"explorer"}');
    window.localStorage.setItem(PENDING, '1');
    window.localStorage.setItem(SESSION_KEY, '{"token":"t"}');
    await visit();
    expect(fetch).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(ONBOARDED)).not.toBeNull();
    expect(window.localStorage.getItem(PENDING)).toBeNull();
  });

  it('首頁：不等待確認，掛載當下就出現', async () => {
    goTo('/');
    await visit();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('等待期間元件卸載：不導向', async () => {
    await visit();
    cleanup();
    await answer('off');
    expect(replace).not.toHaveBeenCalled();
  });

  it('限制清除訪客紀錄後，訪客的寫入不會重建任何鍵', async () => {
    await visit();
    await answer('on');

    await visit();
    expectNoRecord();
  });
});
