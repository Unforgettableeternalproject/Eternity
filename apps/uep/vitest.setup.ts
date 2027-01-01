import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

/**
 * UEP 測試設定檔
 *
 * 載入 @testing-library/jest-dom 的自訂 matcher（toBeInTheDocument 等）。
 * 這個檔案在每個測試檔案執行前自動載入。
 */

// 全量並行時 render 與 effect 會被其他測試 worker 搶佔，waitFor／findBy
// 預設的 1 秒等不到畫面；理由同 vitest.config.ts 的 testTimeout。
configure({ asyncUtilTimeout: 5000 });

// 模擬 window.matchMedia（許多元件需要）
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

// 模擬 IntersectionObserver（首頁捲動等元件需要）
class MockIntersectionObserver {
  observe = () => {};
  disconnect = () => {};
  unobserve = () => {};
}
Object.defineProperty(window, 'IntersectionObserver', {
  writable: true,
  value: MockIntersectionObserver,
});
