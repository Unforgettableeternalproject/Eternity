/** 訂閱「畫面照訪客呈現」，以及「限制是否開啟」 */

import { useSyncExternalStore } from 'react';

import {
  getRestrictionState,
  isGuestPresentation,
  VIEWER_CHANGE_EVENT,
} from './viewerState';

/** 與 readerAuth 的 `AUTH_CHANGE_EVENT` 同值；不 import 它以免拉進整個 auth 模組 */
const AUTH_EVENT = 'uep:auth-change';

function subscribe(onChange: () => void): () => void {
  window.addEventListener(VIEWER_CHANGE_EVENT, onChange);
  window.addEventListener(AUTH_EVENT, onChange);
  return () => {
    window.removeEventListener(VIEWER_CHANGE_EVENT, onChange);
    window.removeEventListener(AUTH_EVENT, onChange);
  };
}

export function useGuestView(): boolean {
  return useSyncExternalStore(subscribe, isGuestPresentation, () => false);
}

const isRestrictionOn = () => getRestrictionState() === 'on';

export function useRestrictionOn(): boolean {
  return useSyncExternalStore(subscribe, isRestrictionOn, () => false);
}
