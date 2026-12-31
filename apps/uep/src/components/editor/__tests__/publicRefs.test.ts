import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getPublicRefsState,
  notePublicRefs,
  requestPublicRefsRebuild,
  resetPublicRefs,
  resumePublicRefs,
  retryPublicRefs,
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
