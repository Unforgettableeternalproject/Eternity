import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ONBOARDED_KEY,
  READER_SESSION_KEY,
  RESTRICTION_STORAGE_KEY,
} from '../../lib/viewerState';
import { PROGRESS_STORAGE_KEY } from '../adapters';

async function loadStore() {
  vi.resetModules();
  delete window.__uepViewer;
  delete (window as { __uepProgress?: unknown }).__uepProgress;
  const mod = await import('../progressStore');
  return mod.getProgressManager();
}

const stored = JSON.stringify({ completedPageIds: ['history/a'] });

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(PROGRESS_STORAGE_KEY, stored);
  window.localStorage.setItem(ONBOARDED_KEY, 'x');
});

afterEach(() => window.localStorage.clear());

describe('訪客進度', () => {
  it('記住限制開啟且沒有 session：不讀不寫，也不靠這點刪檔', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
    const progress = await loadStore();
    expect(progress.getState().completedPageIds).toEqual([]);
    progress.markPageCompleted('history/b');
    expect(progress.getState().completedPageIds).toEqual([]);
    expect(window.localStorage.getItem(PROGRESS_STORAGE_KEY)).toBe(stored);
    expect(window.localStorage.getItem(ONBOARDED_KEY)).toBe('x');
  });

  it('限制開啟但已登入：本機鏡像保留', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
    window.localStorage.setItem(READER_SESSION_KEY, '{"token":"t"}');
    const progress = await loadStore();
    expect(progress.getState().completedPageIds).toEqual(['history/a']);
  });

  it('限制關閉：訪客進度維持原狀', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'off');
    const progress = await loadStore();
    expect(progress.getState().completedPageIds).toEqual(['history/a']);
    expect(window.localStorage.getItem(ONBOARDED_KEY)).toBe('x');
  });

  it('記住的「開啟」已過期：確認關閉後讀回本機進度，寫入不會蓋掉它', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
    const progress = await loadStore();
    const { setRestrictionState } = await import('../../lib/viewerState');
    setRestrictionState('off');
    expect(progress.getState().completedPageIds).toEqual(['history/a']);
    progress.markPageCompleted('history/b');
    expect(progress.getState().completedPageIds).toEqual([
      'history/a',
      'history/b',
    ]);
  });

  it('本次載入才得知限制開啟：立即清掉', async () => {
    const progress = await loadStore();
    expect(progress.getState().completedPageIds).toEqual(['history/a']);
    const { setRestrictionState } = await import('../../lib/viewerState');
    setRestrictionState('on');
    expect(progress.getState().completedPageIds).toEqual([]);
    expect(window.localStorage.getItem(PROGRESS_STORAGE_KEY)).toBeNull();
  });
});
