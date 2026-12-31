/**
 * 資產載入失敗時換新 media token 再試一次
 *
 * `new Audio()` 建立的播放器不在 DOM 裡，錯誤事件不會冒泡到 `document`，
 * 要各自掛上 `retryAudioOnExpiry`。讀者身分走 window bridge，不 import
 * auth 模組。
 */

import {
  forgetMediaUrl,
  isGatedAsset,
  mediaUrl,
  stripMediaToken,
} from './mediaUrl';

const REFRESH_INTERVAL_MS = 60_000;
let last: { at: number; done: Promise<void> } | null = null;

/** 一分鐘內的多個失敗共用同一次更新 */
function refreshMediaToken(): Promise<void> {
  if (!last || Date.now() - last.at >= REFRESH_INTERVAL_MS) {
    const done = window.__uepReaderAuth?.refresh() ?? Promise.resolve();
    last = { at: Date.now(), done };
  }
  return last.done;
}

/** 測試用 */
export function resetMediaRetry(): void {
  last = null;
}

/** 換一個帶新 token 的網址 */
export async function freshMediaUrl(src: string): Promise<string> {
  forgetMediaUrl(src);
  await refreshMediaToken();
  return mediaUrl(stripMediaToken(src));
}

function reportFailure(): void {
  window.__uepToastManager?.error('音檔載入失敗，請重新整理頁面再試。');
}

/**
 * 限制開啟時，音訊載入失敗就換新網址重試一次並接回原位置。回傳解除函式。
 */
export function retryAudioOnExpiry(
  audio: HTMLAudioElement,
  onResume?: () => void,
  onFail: () => void = reportFailure
): () => void {
  let wantsPlay = false;
  let retried: string | null = null;
  let position = { src: '', time: 0 };
  const current = () => stripMediaToken(audio.getAttribute('src') ?? '');

  const onPlay = () => {
    wantsPlay = true;
  };
  const onPause = () => {
    if (!audio.error) wantsPlay = false;
  };
  const onTime = () => {
    if (audio.currentTime > 0) {
      position = { src: current(), time: audio.currentTime };
    }
  };
  const onLoaded = () => {
    retried = null;
  };
  const onError = () => {
    const src = audio.getAttribute('src');
    if (!src || !isGatedAsset(src)) return;
    const clean = stripMediaToken(src);
    if (retried === clean) {
      onFail();
      return;
    }
    retried = clean;
    const at = position.src === clean ? position.time : 0;
    const resume = wantsPlay;
    void freshMediaUrl(src).then((next) => {
      // 等待期間已換曲或卸載
      if (audio.getAttribute('src') !== src) return;
      audio.src = next;
      if (at > 0) {
        audio.addEventListener(
          'loadedmetadata',
          () => {
            audio.currentTime = at;
          },
          { once: true }
        );
      }
      audio.load();
      if (resume) {
        void audio
          .play()
          ?.then(() => onResume?.())
          .catch(() => {});
      }
    });
  };

  const listeners = [
    ['play', onPlay],
    ['pause', onPause],
    ['timeupdate', onTime],
    ['loadedmetadata', onLoaded],
    ['error', onError],
  ] as const;
  listeners.forEach(([name, fn]) => audio.addEventListener(name, fn));
  return () =>
    listeners.forEach(([name, fn]) => audio.removeEventListener(name, fn));
}
