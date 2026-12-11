/**
 * 觀測者視角不記錄讀者進度——集中擋寫（progressStore 的 record 入口）
 *
 * 驗證三件事：觀測期間各「記錄類」action 無效果且不持久化／不通知；
 * 非進度狀態（視角、印記、便條、reset）照常運作；切回探索者後恢復記錄，
 * 進入觀測前的既有進度完整保留。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PROGRESS_STORAGE_KEY } from '../adapters';
import type { ProgressAdapter } from '../types';

async function freshStore() {
  vi.resetModules();
  return import('../progressStore');
}

beforeEach(() => {
  window.localStorage.clear();
  delete window.__uepProgress;
});

describe('觀測者視角不記錄進度', () => {
  it('所有記錄類 action 在 observer 下無效果', async () => {
    const { uepProgress } = await freshStore();
    uepProgress.setView('observer');
    const before = uepProgress.getState();

    uepProgress.grantFlags(['a', 'completed:1-1']);
    uepProgress.markPageCompleted('1-1');
    uepProgress.markPageVisited('1-1');
    uepProgress.updatePageMarker('1-1', 3, 3, 5);
    uepProgress.advanceFog('1-1', 1);
    uepProgress.addReadingTime(5000);
    uepProgress.updateLostBookmark({ visible: true, missCount: 2 });
    uepProgress.unlockIsland('history');
    uepProgress.updateConceptsReadLevel({ k: 3 });
    uepProgress.bumpZoneFamiliarity('history');

    // 整個 state 物件維持同一個參考：連 updatedAt 都沒被動
    expect(uepProgress.getState()).toBe(before);
    const s = uepProgress.getState();
    expect(s.flags).toEqual([]);
    expect(s.completedPageIds).toEqual([]);
    expect(s.pageMarkers).toEqual({});
    expect(s.fogRatio).toEqual({});
    expect(s.islandsUnlocked).toEqual([]);
    expect(s.conceptsReadLevel).toEqual({});
    expect(s.zoneFamiliarity).toEqual({});
    expect(s.readingStats.totalMs).toBe(0);
    expect(s.lastVisitedPageId).toBeNull();
    expect(s.lostBookmark).toEqual({ missCount: 0, visible: false });
  });

  it('被擋的寫入不通知、不持久化', async () => {
    const { uepProgress } = await freshStore();
    uepProgress.setView('observer');
    const saved = window.localStorage.getItem(PROGRESS_STORAGE_KEY);
    const listener = vi.fn();
    uepProgress.subscribe(listener);

    uepProgress.grantFlags(['x']);
    uepProgress.markPageCompleted('1-1');
    uepProgress.advanceFog('1-1', 0.8);

    expect(listener).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(PROGRESS_STORAGE_KEY)).toBe(saved);
  });

  it('被擋的寫入不會經 adapter 上傳到伺服器', async () => {
    const { uepProgress } = await freshStore();
    const save = vi.fn().mockResolvedValue(undefined);
    const adapter: ProgressAdapter = {
      load: async () => null,
      save,
    };
    await uepProgress.setAdapter(adapter, { hydrate: false });
    uepProgress.setView('observer');
    save.mockClear();

    uepProgress.grantFlags(['x']);
    uepProgress.updatePageMarker('1-1', 2, 2, 4);
    uepProgress.addReadingTime(1000);

    expect(save).not.toHaveBeenCalled();
  });

  it('非進度狀態在觀測期間照常寫入', async () => {
    const { uepProgress } = await freshStore();
    uepProgress.setView('observer');
    expect(uepProgress.getState().observerEver).toBe(true);

    expect(uepProgress.addStorageNote('便條')).toBe(true);
    expect(uepProgress.getState().storageNotes).toHaveLength(1);

    uepProgress.setIslandDisabled('echoes', true);
    expect(uepProgress.getState().islandsDisabled).toContain('echoes');

    uepProgress.setView('explorer');
    expect(uepProgress.getState().view).toBe('explorer');
  });

  it('reset 在觀測期間仍可用（保留印記）', async () => {
    const { uepProgress } = await freshStore();
    uepProgress.grantFlags(['a']);
    uepProgress.setView('observer');
    uepProgress.reset();
    expect(uepProgress.getState().flags).toEqual([]);
    expect(uepProgress.getState().observerEver).toBe(true);
  });

  it('進入觀測前的進度完整保留，觀測期間無殘留，切回後恢復記錄', async () => {
    const { uepProgress } = await freshStore();
    uepProgress.grantFlags(['before']);
    uepProgress.markPageCompleted('1-1');
    uepProgress.updatePageMarker('1-2', 2, 2, 5);
    uepProgress.advanceFog('1-2', 0.5);
    uepProgress.markPageVisited('1-2');
    const snapshot = {
      flags: [...uepProgress.getState().flags],
      completed: [...uepProgress.getState().completedPageIds],
      markers: { ...uepProgress.getState().pageMarkers },
      fog: { ...uepProgress.getState().fogRatio },
      visited: uepProgress.getState().lastVisitedPageId,
    };

    uepProgress.setView('observer');
    uepProgress.grantFlags(['during']);
    uepProgress.markPageCompleted('1-2');
    uepProgress.updatePageMarker('1-2', 5, 5, 5);
    uepProgress.advanceFog('1-2', 1);
    uepProgress.markPageVisited('1-9');
    uepProgress.setView('explorer');

    const s = uepProgress.getState();
    expect(s.flags).toEqual(snapshot.flags);
    expect(s.completedPageIds).toEqual(snapshot.completed);
    expect(s.pageMarkers).toEqual(snapshot.markers);
    expect(s.fogRatio).toEqual(snapshot.fog);
    expect(s.lastVisitedPageId).toBe(snapshot.visited);

    // 切回探索者後恢復記錄
    uepProgress.grantFlags(['after']);
    uepProgress.markPageCompleted('1-2');
    uepProgress.advanceFog('1-2', 1);
    const after = uepProgress.getState();
    expect(after.flags).toContain('after');
    expect(after.completedPageIds).toContain('1-2');
    expect(after.fogRatio['1-2']).toBe(1);
  });
});
