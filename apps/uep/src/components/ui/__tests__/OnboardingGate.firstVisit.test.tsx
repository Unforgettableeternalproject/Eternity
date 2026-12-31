/**
 * @vitest-environment jsdom
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PROGRESS_KEY = 'uep.progress.v1';
const ONBOARDED = 'uep.onboarded.v1';
const PENDING = 'uep.onboard-pending.v1';
const SESSION_KEY = 'uep.reader.session.v1';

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
  render(<UepFlagsHost />);
  expect(window.localStorage.getItem(PROGRESS_KEY)).toContain('uep:intro');
  render(<OnboardingGate />);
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
