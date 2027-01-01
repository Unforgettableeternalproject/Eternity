/**
 * 開發模式限定的訪客預覽開關
 *
 * 本機的匿名請求會被 Worker 當成管理員，看不到訪客畫面。開啟後讀取端改帶
 * `?as=guest`，前台照訪客流程呈現。
 *
 * 所有呼叫點都要包在 `import.meta.env.DEV` 之後，正式建置才會整段移除。
 */

const PREVIEW_KEY = 'uep.dev.guest-preview';

export function isDevGuestPreview(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(PREVIEW_KEY) === '1';
  } catch {
    return false;
  }
}

export function setDevGuestPreview(on: boolean): void {
  if (on) window.localStorage.setItem(PREVIEW_KEY, '1');
  else window.localStorage.removeItem(PREVIEW_KEY);
}
