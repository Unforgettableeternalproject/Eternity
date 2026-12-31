/**
 * 訪客限制的前台狀態
 *
 * 限制開關在 Worker 端。只有確認端點明確回覆的值才會被記住（localStorage，
 * 讓下一次載入的第一拍就能套用），也只有它能作廢訪客留下的紀錄。內容回應
 * 帶 `viewer` 但確認不了時（Worker 讀不到開關、保守視為開啟），只影響本次
 * 載入的呈現。跨 island 走 `window.__uepViewer` bridge 與
 * `uep:viewer-change` 事件。
 *
 * 本模組不 import readerAuth／progressStore，避免循環依賴。
 */

import { PROGRESS_STORAGE_KEY } from '../progress/adapters';
import { isTestMode } from './apiBase';
import { isDevGuestPreview } from './devGuestPreview';

export type RestrictionState = 'unknown' | 'off' | 'on';

export const READER_SESSION_KEY = isTestMode()
  ? 'uep.reader.session.v1:test'
  : 'uep.reader.session.v1';

export const GUEST_SNAPSHOT_KEY = isTestMode()
  ? 'uep.reader.guest-progress.v1:test'
  : 'uep.reader.guest-progress.v1';

export const ONBOARDED_KEY = isTestMode()
  ? 'uep.onboarded.v1:test'
  : 'uep.onboarded.v1';

/** 這個瀏覽器的進度紀錄是在入站儀式完成前建立的，儀式仍待完成 */
export const ONBOARD_PENDING_KEY = isTestMode()
  ? 'uep.onboard-pending.v1:test'
  : 'uep.onboard-pending.v1';

export const RESTRICTION_STORAGE_KEY = isTestMode()
  ? 'uep.viewer.restriction.v1:test'
  : 'uep.viewer.restriction.v1';

export const VIEWER_CHANGE_EVENT = 'uep:viewer-change';

/** 要求開啟登入視窗 */
export const LOGIN_REQUIRED_EVENT = 'uep:login-required';

export interface LoginRequiredDetail {
  /** 登入後要回到的站內路徑；省略時回到目前網址 */
  returnTo?: string;
}

const UNKNOWN_REUSE_MS = 15_000;

interface ViewerStore {
  state: RestrictionState;
  /** 本次載入收到訪客視圖的回應、但確認不了開關狀態 */
  assumed: boolean;
  /** 在這個時間之前沿用「讀不到」的回答，不重問 */
  unknownUntil?: number;
}

declare global {
  interface Window {
    __uepViewer?: ViewerStore;
    __uepNavigatingAway?: boolean;
  }
}

function readStored(): RestrictionState {
  try {
    const raw = window.localStorage.getItem(RESTRICTION_STORAGE_KEY);
    return raw === 'on' || raw === 'off' ? raw : 'unknown';
  } catch {
    return 'unknown';
  }
}

const ssrStore: ViewerStore = { state: 'unknown', assumed: false };

function store(): ViewerStore {
  if (typeof window === 'undefined') return ssrStore;
  window.__uepViewer ??= { state: readStored(), assumed: false };
  return window.__uepViewer;
}

/** 開發模式的訪客預覽；正式建置恆為 false */
export function isGuestPreview(): boolean {
  return import.meta.env.DEV && isDevGuestPreview();
}

/** 呈現與請求用的限制狀態（含開發模式預覽） */
export function getRestrictionState(): RestrictionState {
  return isGuestPreview() ? 'on' : store().state;
}

/** Worker 是否明確確認過限制開啟；刪除本機資料只認這個 */
export function isRestrictionConfirmedOn(): boolean {
  return store().state === 'on';
}

export function markRestrictionUnknown(now = Date.now()): void {
  store().unknownUntil = now + UNKNOWN_REUSE_MS;
}

export function isRecentlyUnknown(now = Date.now()): boolean {
  return (store().unknownUntil ?? 0) > now;
}

/**
 * 進度寫入前呼叫：若這是此瀏覽器的第一筆紀錄，記下「儀式仍待完成」。
 *
 * 進站就會自動寫入進度（例如 `uep:intro`），事後看進度 key 是否存在分不出
 * 新訪客與舊使用者。結果必須落地：深連結導回首頁、沒做選擇就離開，都要在
 * 下一次載入認得出來。
 */
export function recordFirstVisit(): void {
  if (typeof window === 'undefined') return;
  try {
    if (
      window.localStorage.getItem(ONBOARDED_KEY) === null &&
      window.localStorage.getItem(PROGRESS_STORAGE_KEY) === null
    ) {
      window.localStorage.setItem(ONBOARD_PENDING_KEY, '1');
    }
  } catch {
    // localStorage 不可用時不會有儀式，也不需要記
  }
}

export function hasReaderSession(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(READER_SESSION_KEY) !== null;
  } catch {
    return false;
  }
}

/** 限制開啟且沒有讀者 session：訪客不保存任何進度 */
export function isGuestView(): boolean {
  if (isGuestPreview()) return true;
  return store().state === 'on' && !hasReaderSession();
}

/** 畫面是否照訪客呈現（含確認不了開關時的本次呈現） */
export function isGuestPresentation(): boolean {
  return isGuestView() || (store().assumed && !hasReaderSession());
}

/**
 * 刪除訪客身分留在本機的進度、快照與入站標記。只在限制確定開啟時呼叫。
 */
export function purgeLocalProgress(): void {
  if (!isRestrictionConfirmedOn()) return;
  try {
    window.localStorage.removeItem(PROGRESS_STORAGE_KEY);
    window.localStorage.removeItem(GUEST_SNAPSHOT_KEY);
    window.localStorage.removeItem(ONBOARDED_KEY);
    window.localStorage.removeItem(ONBOARD_PENDING_KEY);
  } catch {
    // localStorage 不可用時本來就沒有紀錄
  }
}

function announce(): void {
  window.dispatchEvent(
    new CustomEvent(VIEWER_CHANGE_EVENT, { detail: getRestrictionState() })
  );
}

/** 記錄確認端點回覆的限制狀態；由未開啟轉為開啟時作廢訪客紀錄 */
export function setRestrictionState(next: 'on' | 'off'): void {
  if (typeof window === 'undefined' || isGuestPreview()) return;
  const current = store();
  const changed = current.state !== next || current.assumed;
  const turnedOn = current.state !== 'on' && next === 'on';
  current.state = next;
  current.assumed = false;
  try {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, next);
  } catch {
    // 寫不進去時只影響下次載入的第一拍
  }
  if (turnedOn && !hasReaderSession()) purgeLocalProgress();
  if (changed) announce();
}

/** 本次載入暫時照訪客呈現；不寫入任何東西 */
export function assumeRestricted(): void {
  if (typeof window === 'undefined') return;
  const current = store();
  if (current.assumed || current.state === 'on') return;
  current.assumed = true;
  announce();
}

/** 呼叫端自己要導向別頁時，避免身分改變的整頁重載蓋掉它 */
export function markNavigatingAway(): void {
  window.__uepNavigatingAway = true;
}

export function requestLogin(detail: LoginRequiredDetail = {}): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<LoginRequiredDetail>(LOGIN_REQUIRED_EVENT, { detail })
  );
}
