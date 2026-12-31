/**
 * 讀者端讀取內容的唯一入口
 *
 * 本機有讀者 session 就帶 `Authorization`（只送給內容 API 的來源）。回應的
 * envelope 帶 `viewer` 代表 Worker 套用了限制，此時向確認端點求證：
 * - 確定開啟：記住狀態；帶了 token 卻被當成 guest ＝ token 失效，走登出流程
 * - 讀不到：只在本次載入照訪客呈現
 *
 * 只用於前台讀取；後台走同源 proxy 與 admin cookie。
 */

import { getReaderAuth } from '../auth/readerAuth';
import { getApiBase } from './apiBase';
import { isMediaTokenStale } from './mediaUrl';
import {
  assumeRestricted,
  isRecentlyUnknown,
  markRestrictionUnknown,
  getRestrictionState,
  isGuestPreview,
  requestLogin,
  setRestrictionState,
} from './viewerState';

export interface ContentFetchOptions {
  /**
   * 使用者主動前往某頁時設為 true：訪客收到 403 `login_required` 會開啟
   * 登入視窗。背景預取不設，避免視窗無故跳出。
   */
  loginPrompt?: boolean;
}

interface ViewerEnvelope {
  viewer?: unknown;
  preview?: unknown;
  error?: unknown;
}

let pendingLogout: Promise<void> | null = null;

/** token 已不被承認：同一份 token 只登出一次 */
function expireSession(sentToken: string | null): void {
  const auth = getReaderAuth();
  if (pendingLogout || auth.getSession()?.token !== sentToken) return;
  pendingLogout = auth.logout(true).finally(() => {
    pendingLogout = null;
  });
}

export type RestrictionAnswer = 'on' | 'off' | 'unknown';

const CONFIRM_TIMEOUT_MS = 4000;
let pendingConfirm: Promise<RestrictionAnswer> | null = null;

async function askRestriction(): Promise<RestrictionAnswer> {
  const abort = new globalThis.AbortController();
  const timer = setTimeout(() => abort.abort(), CONFIRM_TIMEOUT_MS);
  try {
    const res = await fetch(`${getApiBase()}/api/viewer/restriction`, {
      cache: 'no-store',
      signal: abort.signal,
    });
    if (!res.ok) return 'unknown';
    const json = (await res.json()) as { data?: { restriction?: unknown } };
    const answer = json.data?.restriction;
    if (answer !== 'on' && answer !== 'off') return 'unknown';
    setRestrictionState(answer);
    return answer;
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 向 Worker 確認限制是否開啟，並記住明確的答案。這是唯一能改變記住值的
 * 地方；失敗或讀不到時維持原值。
 */
export function confirmRestriction(): Promise<RestrictionAnswer> {
  if (isGuestPreview() || isRecentlyUnknown()) {
    return Promise.resolve('unknown');
  }
  pendingConfirm ??= askRestriction()
    .then((answer) => {
      if (answer === 'unknown') markRestrictionUnknown();
      return answer;
    })
    .finally(() => {
      pendingConfirm = null;
    });
  return pendingConfirm;
}

async function observe(body: unknown, sentToken: string | null): Promise<void> {
  if (typeof body !== 'object' || body === null) return;
  const { viewer, preview, error } = body as ViewerEnvelope;
  // 管理員的 `?as=guest` 預覽回應不代表開關狀態
  if (typeof viewer !== 'string' || preview === true) return;
  const rejected =
    !!sentToken && (viewer === 'guest' || error === 'login_required');
  if (getRestrictionState() === 'on' && !rejected) return;
  const answer = await confirmRestriction();
  if (answer === 'unknown') assumeRestricted();
  else if (answer === 'on' && rejected) expireSession(sentToken);
}

/** token 只送給內容 API 的來源 */
function isContentApi(url: string): boolean {
  try {
    const here = window.location.href;
    return (
      new URL(url, here).origin === new URL(getApiBase() || here, here).origin
    );
  } catch {
    return false;
  }
}

function asGuest(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}as=guest`;
}

export async function contentFetch(
  url: string,
  init?: Parameters<typeof fetch>[1],
  options: ContentFetchOptions = {}
): Promise<Response> {
  const auth = getReaderAuth();
  const preview = isGuestPreview();
  const trusted = isContentApi(url);
  const target = preview && trusted ? asGuest(url) : url;
  // 限制開啟時，渲染前必須拿到可用的 media token
  if (!preview && getRestrictionState() === 'on' && auth.getSession()) {
    if (isMediaTokenStale(auth.getSession()?.mediaToken)) await auth.refresh();
  }

  // 預覽要靠管理員身分，帶讀者 token 反而會被忽略
  const token = preview || !trusted ? null : (auth.getSession()?.token ?? null);
  let res: Response;
  if (token) {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    res = await fetch(target, { ...init, headers });
  } else {
    res = init ? await fetch(target, init) : await fetch(target);
  }

  if (res.status === 403) {
    const body = (await res
      .clone?.()
      .json()
      .catch(() => null)) as ViewerEnvelope | null | undefined;
    if (body?.error === 'login_required') {
      await observe(body, token);
      if (!token && options.loginPrompt) requestLogin();
    }
    return res;
  }

  if (typeof res.json === 'function') {
    const readJson = res.json.bind(res);
    res.json = async () => {
      const body: unknown = await readJson();
      await observe(body, token);
      return body;
    };
  }
  return res;
}
