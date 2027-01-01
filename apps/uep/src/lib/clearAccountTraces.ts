/**
 * 限制開啟時登出：刪掉帳號留在本機、帶有非公開頁標題或內文片段的紀錄
 *
 * 進度、session 與訪客快照由 readerAuth 的登出處理。新增會落地的鍵名時，
 * 只要內容來自非公開頁就要列進來。
 */

import { AUDIO_STORAGE_KEY } from '../audio/audioTypes';
import { TERMINAL_LOG_KEY } from '../islands/concepts/terminalLog';
import { PINNED_STORAGE_KEY } from '../islands/storage/pinnedStore';
import { PHANTOM_STATE_STORAGE_KEY } from '../islands/visuals/phantomBridge';

/** sessionStorage 裡以頁面 id 為鍵的紀錄 */
const SESSION_PREFIXES = ['uep.visual-clue.dismissed.', 'uep.echo-spot.'];

export function clearAccountTraces(): void {
  try {
    for (const key of [
      AUDIO_STORAGE_KEY, // 播放清單與歷史的歌名
      PINNED_STORAGE_KEY, // 釘選便條的頁面路徑與頁名
      TERMINAL_LOG_KEY, // 終端輸出的條目內文
      PHANTOM_STATE_STORAGE_KEY, // 幻影投射的畫廊標題與圖片
    ]) {
      window.localStorage.removeItem(key);
    }
    for (const key of Object.keys(window.sessionStorage)) {
      if (SESSION_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        window.sessionStorage.removeItem(key);
      }
    }
  } catch {
    // storage 不可用時本來就沒有紀錄
  }
}
