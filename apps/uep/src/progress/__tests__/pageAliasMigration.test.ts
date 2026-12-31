/**
 * 改名頁的進度映射：normalizeState 的合併規則，以及舊 id 進度不會讓
 * 孤兒清理刪掉後續頁面的完成紀錄
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PROGRESS_STORAGE_KEY, normalizeState } from '../adapters';
import { buildProgressTreeAdapter } from '../tree';

const P = 'history/passage/unforgettable_story/chpt.01/arc.01';
const OLD_11 = `${P}/01-11-%E7%AE%A1%E9%81%93%E6%88%B0`;
const NEW_11 = `${P}/sect.11`;
const NEXT = `${P}/sect.12`;

const marker = (maxMarkerIdx: number, updatedAt: string) => ({
  maxMarkerIdx,
  lastMarkerIdx: maxMarkerIdx,
  totalMarkers: 10,
  updatedAt,
});

async function freshStore() {
  vi.resetModules();
  return (await import('../progressStore')).uepProgress;
}

const tree = buildProgressTreeAdapter([
  { id: NEW_11, metadata: { progressPage: true }, children: [] },
  { id: NEXT, metadata: { progressPage: true }, children: [] },
]);

beforeEach(() => {
  window.localStorage.clear();
  delete window.__uepProgress;
});

describe('normalizeState 的改名頁映射', () => {
  it('各欄位換成新 id', () => {
    const state = normalizeState({
      flags: [`completed:${OLD_11}`],
      completedPageIds: [OLD_11],
      pageMarkers: { [OLD_11]: marker(3, '2026-01-01') },
      fogRatio: { [OLD_11]: 0.5 },
      lastVisitedPageId: OLD_11,
    })!;
    expect(state.flags).toEqual([`completed:${NEW_11}`]);
    expect(state.completedPageIds).toEqual([NEW_11]);
    expect(Object.keys(state.pageMarkers)).toEqual([NEW_11]);
    expect(state.fogRatio).toEqual({ [NEW_11]: 0.5 });
    expect(state.lastVisitedPageId).toBe(NEW_11);
  });

  it('新舊並存時去重，進度取較大者', () => {
    const state = normalizeState({
      flags: [`completed:${NEW_11}`, `completed:${OLD_11}`],
      completedPageIds: [OLD_11, NEW_11],
      pageMarkers: {
        [OLD_11]: marker(7, '2026-01-01'),
        [NEW_11]: marker(2, '2026-02-01'),
      },
      fogRatio: { [NEW_11]: 0.9, [OLD_11]: 0.4 },
    })!;
    expect(state.flags).toEqual([`completed:${NEW_11}`]);
    expect(state.completedPageIds).toEqual([NEW_11]);
    expect(state.pageMarkers[NEW_11].maxMarkerIdx).toBe(7);
    expect(state.fogRatio[NEW_11]).toBe(0.9);
  });
});

describe('改名後的孤兒清理', () => {
  it('舊 id 的完成紀錄載入後，後續頁的完成紀錄不會被清掉', async () => {
    window.localStorage.setItem(
      PROGRESS_STORAGE_KEY,
      JSON.stringify({ flags: [`completed:${OLD_11}`, `completed:${NEXT}`] })
    );
    const store = await freshStore();
    expect(store.sweepOrphanCompletions(tree)).toEqual([]);
    expect(store.getState().flags).toEqual([
      `completed:${NEW_11}`,
      `completed:${NEXT}`,
    ]);
  });

  it('對照：舊 id 未經映射時，後續頁會被判為孤兒', async () => {
    const store = await freshStore();
    store.grantFlags([`completed:${OLD_11}`, `completed:${NEXT}`]);
    expect(store.sweepOrphanCompletions(tree)).toEqual([`completed:${NEXT}`]);
  });
});
