import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getPublicRefsState,
  notePublicRefs,
  requestPublicRefsRebuild,
  cancelPublicRefsRebuild,
  resetPublicRefs,
  resumePublicRefs,
  retryPublicRefs,
  schedulePublicRefsRecheck,
  trackPublicRefs,
} from '../publicRefs';

const reply = (data: Record<string, unknown>) =>
  new Response(JSON.stringify({ ok: true, data }));
const done = () => reply({ processed: 1, cursor: null, done: true });
const fail = (status: number) =>
  new Response(JSON.stringify({ ok: false, error: 'boom' }), { status });

const fetchMock = vi.fn();
const bodies = () => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body));
const settle = () =>
  vi.waitFor(() => expect(getPublicRefsState().phase).not.toBe('running'));

beforeEach(() => {
  resetPublicRefs(() => Promise.resolve());
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('公開檔案清單自動重建', () => {
  it('回應沒有 publicRefsStale 時不動作', () => {
    notePublicRefs({ ok: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('寫入回應帶旗標時以只補缺重建，且原回應仍可讀取', async () => {
    fetchMock.mockResolvedValue(done());
    const res = await trackPublicRefs(
      Promise.resolve(
        new Response(JSON.stringify({ ok: true, publicRefsStale: true }))
      )
    );
    expect(await res.json()).toMatchObject({ ok: true });
    await settle();
    expect(bodies()).toEqual([{ onlyMissing: true }]);
    expect(getPublicRefsState().phase).toBe('done');
  });

  it('多輪時原樣帶回游標直到完成', async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ processed: 5, cursor: 'c1', done: false }))
      .mockResolvedValueOnce(
        reply({ processed: 0, cursor: 'c1', done: false, retry: true })
      )
      .mockResolvedValueOnce(done());

    expect(await requestPublicRefsRebuild({ full: true })).toBe(true);
    expect(bodies()).toEqual([
      { onlyMissing: false },
      { onlyMissing: false, cursor: 'c1' },
      { onlyMissing: false, cursor: 'c1' },
    ]);
    expect(getPublicRefsState().processed).toBe(6);
    expect(getPublicRefsState().lastFullAt).not.toBeNull();
  });

  it('失敗後可重試，沿用原本的重建範圍', async () => {
    fetchMock.mockResolvedValueOnce(fail(500)).mockResolvedValueOnce(done());

    expect(await requestPublicRefsRebuild({ full: true })).toBe(false);
    expect(getPublicRefsState()).toMatchObject({
      phase: 'error',
      error: 'boom',
      lastFullAt: null,
    });
    expect(await retryPublicRefs()).toBe(true);
    expect(bodies()[1]).toEqual({ onlyMissing: false });
  });

  it('持續被作廢時會停下來而不是無限呼叫', async () => {
    fetchMock.mockImplementation(async () =>
      reply({ processed: 0, cursor: null, done: false, retry: true })
    );
    expect(await requestPublicRefsRebuild()).toBe(false);
    expect(fetchMock.mock.calls.length).toBeLessThan(20);
  });

  it('進行中再次觸發只會在結束後多跑一輪', async () => {
    let release!: (r: Response) => void;
    fetchMock
      .mockReturnValueOnce(new Promise<Response>((r) => (release = r)))
      .mockImplementation(async () => done());

    const first = requestPublicRefsRebuild();
    void requestPublicRefsRebuild();
    void requestPublicRefsRebuild();
    release(done());
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('沒有管理權限時，自動觸發安靜結束', async () => {
    fetchMock.mockResolvedValue(fail(403));
    await requestPublicRefsRebuild();
    expect(getPublicRefsState().phase).toBe('idle');
  });

  it('沒跑完的重建在下次開頁時接著做', async () => {
    fetchMock.mockResolvedValueOnce(fail(500)).mockResolvedValueOnce(done());
    await requestPublicRefsRebuild();

    resumePublicRefs();
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

const TEST_API = 'https://eternity-content-api-test.ptyc4076.workers.dev';
const switchToTest = () => {
  document.cookie = `uep-test-api-url=${encodeURIComponent(TEST_API)}; Path=/`;
};
const switchBack = () => {
  document.cookie = 'uep-test-api-url=; Path=/; Max-Age=0';
};

/** 重新載入分頁：記憶體狀態清掉，localStorage 留著 */
function reload() {
  const saved = localStorage.getItem('uep-public-refs-pending');
  resetPublicRefs(() => Promise.resolve());
  if (saved) localStorage.setItem('uep-public-refs-pending', saved);
}

describe('待辦的範圍與環境', () => {
  afterEach(() => {
    switchBack();
    vi.useRealTimers();
  });

  it('中斷的完整重建續跑時仍是完整重建', async () => {
    fetchMock.mockResolvedValueOnce(fail(500)).mockResolvedValue(done());
    await requestPublicRefsRebuild({ full: true });

    reload();
    resumePublicRefs();
    await settle();
    expect(bodies()[1]).toEqual({ onlyMissing: false });
  });

  it('切換環境後不跑也不清掉另一邊的待辦', async () => {
    fetchMock.mockResolvedValueOnce(fail(500)).mockResolvedValue(done());
    await requestPublicRefsRebuild({ full: true });

    switchToTest();
    reload();
    resumePublicRefs();
    await requestPublicRefsRebuild();
    expect(bodies().slice(1)).toEqual([{ onlyMissing: true }]);

    switchBack();
    reload();
    resumePublicRefs();
    await settle();
    expect(bodies()[2]).toEqual({ onlyMissing: false });
  });

  it('跑到一半切換環境就停下來', async () => {
    fetchMock.mockImplementation(async () => {
      switchToTest();
      return reply({ processed: 5, cursor: 'c1', done: false });
    });
    expect(await requestPublicRefsRebuild({ full: true })).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('uep-public-refs-pending')).toContain('full');
  });

  it('排隊中的完整重建在前一輪結束時仍有紀錄', async () => {
    const saved: (string | null)[] = [];
    fetchMock.mockImplementation(async () => {
      // 讓出一次：真實的 fetch 回應不會在送出當下同步回頭呼叫
      await Promise.resolve();
      if (saved.length === 0) void requestPublicRefsRebuild({ full: true });
      saved.push(localStorage.getItem('uep-public-refs-pending'));
      return done();
    });
    await requestPublicRefsRebuild();
    expect(saved[1]).toContain('"full":true');
    expect(bodies()).toEqual([{ onlyMissing: true }, { onlyMissing: false }]);
  });

  it('沒跑到的重新檢查，下次開頁時補上', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => done());
    schedulePublicRefsRecheck(60_000);
    await requestPublicRefsRebuild();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 分頁在計時到之前就關了
    reload();
    vi.setSystemTime(Date.now() + 120_000);
    resumePublicRefs();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(localStorage.getItem('uep-public-refs-pending')).toBeNull()
    );
  });

  it('重新開頁時還沒到時間就繼續等', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => done());
    schedulePublicRefsRecheck(60_000);
    reload();
    resumePublicRefs();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPublicRefsState().recheckPending).toBe(true);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('取消重建', () => {
  it('停在目前這批之後，不留待辦，之後仍可再重建', async () => {
    let release: (value: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (release = resolve))
    );
    const running = requestPublicRefsRebuild({ full: true });
    void requestPublicRefsRebuild({ full: true });

    cancelPublicRefsRebuild();
    expect(getPublicRefsState().phase).toBe('idle');
    release(reply({ processed: 5, cursor: 'c1', done: false }));

    expect(await running).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('uep-public-refs-pending')).toBeNull();
    expect(getPublicRefsState().lastFullAt).toBeNull();

    fetchMock.mockResolvedValue(done());
    expect(await requestPublicRefsRebuild({ full: true })).toBe(true);
  });
});
