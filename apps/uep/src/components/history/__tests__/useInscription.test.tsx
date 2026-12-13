/**
 * 視角即時切換時刻印（UNWRITTEN）狀態的清理
 *
 * 觀測者沒有迷霧：enabled 由 true 轉為 false 時，殘留的墨痕 class
 * 必須被清掉，不能等到換頁。
 */
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { UNWRITTEN_CLASS, useInscription } from '../useInscription';

describe('useInscription enabled 切換', () => {
  it('啟用時藏起刻印線以下的區塊，關閉後清掉 UNWRITTEN', () => {
    const scroller = document.createElement('div');
    const flow = document.createElement('div');
    const content = document.createElement('div');
    const p = document.createElement('p');
    content.appendChild(p);
    flow.appendChild(content);
    scroller.appendChild(flow);
    document.body.appendChild(scroller);

    // jsdom 沒有版面：scroller 很高，區塊位於 100% 處（刻印線之下）
    Object.defineProperty(scroller, 'scrollHeight', { value: 1000 });
    Object.defineProperty(scroller, 'clientHeight', { value: 100 });
    scroller.getBoundingClientRect = () => ({ top: 0, height: 100 }) as DOMRect;
    p.getBoundingClientRect = () =>
      ({ top: 900, height: 50, bottom: 950 }) as DOMRect;

    const refs = {
      scrollRef: { current: scroller },
      flowRef: { current: flow },
      contentRef: { current: content },
    };

    const { rerender } = renderHook(
      ({ enabled }) =>
        useInscription({ enabled, fogRatio: 0, contentKey: 'k', ...refs }),
      { initialProps: { enabled: true } }
    );
    expect(p.classList.contains(UNWRITTEN_CLASS)).toBe(true);

    rerender({ enabled: false });
    expect(p.classList.contains(UNWRITTEN_CLASS)).toBe(false);

    scroller.remove();
  });
});
