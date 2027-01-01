/** 訪客可用檔案清單重建中的小提示；失敗時可重試 */
import { useEffect, useState, useSyncExternalStore } from 'react';

import {
  getPublicRefsState,
  resumePublicRefs,
  retryPublicRefs,
  subscribePublicRefs,
} from './publicRefs';
import './PublicRefsStatus.css';

const DONE_VISIBLE_MS = 4000;

export default function PublicRefsStatus() {
  const state = useSyncExternalStore(
    subscribePublicRefs,
    getPublicRefsState,
    getPublicRefsState
  );
  const [showDone, setShowDone] = useState(false);

  useEffect(() => {
    resumePublicRefs();
  }, []);

  useEffect(() => {
    if (state.phase !== 'done') {
      setShowDone(false);
      return undefined;
    }
    setShowDone(true);
    const timer = setTimeout(() => setShowDone(false), DONE_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [state.phase]);

  if (state.phase === 'idle' || (state.phase === 'done' && !showDone)) {
    return null;
  }

  return (
    <div className={`prs prs--${state.phase}`} role="status">
      {state.phase === 'running' && (
        <span>正在更新訪客可用的檔案清單（已處理 {state.processed} 頁）</span>
      )}
      {state.phase === 'done' && <span>訪客可用的檔案清單已更新</span>}
      {state.phase === 'error' && (
        <>
          <span>
            訪客可用的檔案清單更新失敗，部分圖片或音檔訪客暫時看不到（
            {state.error}）
          </span>
          <button type="button" onClick={() => void retryPublicRefs()}>
            重試
          </button>
        </>
      )}
    </div>
  );
}
