/**
 * 資產網址的唯一出口
 *
 * `<img>`、`<audio>` 帶不了 header，限制開啟時靠 `?mt=` 證明身分。
 * 只對本站自己的 `/api/assets/` 網址附加，第三方網址一律原樣；限制沒有
 * 確定開啟時原樣回傳。
 *
 * 同一個網址（或同一份內文）發過的結果會沿用到該 token 到期或載入失敗
 * 為止：token 輪替不換字串，播放中的音訊與已掛載的內容不會被重建。
 *
 * 後台（`/admin`）一律改用同源 proxy、不帶 token：proxy 以 admin cookie
 * 驗身分，內容裡也就不會被存進任何 token。
 *
 * 持久化（localStorage、匯出、複製）的網址一律用 `stripMediaToken` 後的值。
 */

import { getApiBase } from './apiBase';
import {
  getRestrictionState,
  hasReaderSession,
  READER_SESSION_KEY,
} from './viewerState';

const ASSET_PATH = '/api/assets/';
/** 到期前多久就視為該換新 */
export const MEDIA_TOKEN_REFRESH_MARGIN_MS = 60 * 60 * 1000;

/** token 格式為 `{到期秒數}.{簽章}` */
export function mediaTokenExpiry(token: string): number {
  return Number(token.split('.')[0]) * 1000 || 0;
}

export function isMediaTokenStale(
  token: string | null | undefined,
  now = Date.now()
): boolean {
  return (
    !token || mediaTokenExpiry(token) - now < MEDIA_TOKEN_REFRESH_MARGIN_MS
  );
}

/** 目前可用的 media token（直接讀 session，避免與 auth 模組循環依賴） */
function currentToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(READER_SESSION_KEY);
    if (!raw) return null;
    const token = (JSON.parse(raw) as { mediaToken?: unknown }).mediaToken;
    return typeof token === 'string' && mediaTokenExpiry(token) > Date.now()
      ? token
      : null;
  } catch {
    return null;
  }
}

function isAdminPage(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.location.pathname.startsWith('/admin')
  );
}

/** 網址指向本站資產時回傳 `/api/assets/…` 起的部分，否則 null */
function assetPathOf(url: string): string | null {
  if (url.startsWith(ASSET_PATH)) return url;
  const base = getApiBase();
  for (const origin of [
    base,
    typeof window !== 'undefined' ? window.location.origin : '',
  ]) {
    if (origin && url.startsWith(origin + ASSET_PATH)) {
      return url.slice(origin.length);
    }
  }
  return null;
}

export function stripMediaToken(url: string): string {
  return url
    .replace(/([?&])mt=[^&#"')\s]*&/g, '$1')
    .replace(/[?&]mt=[^&#"')\s]*/g, '');
}

interface Issued {
  value: string;
  expires: number;
}

const HTML_CACHE_LIMIT = 50;
const issuedUrls = new Map<string, Issued>();
const issuedHtml = new Map<string, Issued>();

/** 限制開啟且手上有可用 token 時回傳 token */
function activeToken(): string | null {
  return getRestrictionState() === 'on' ? currentToken() : null;
}

/**
 * 這個網址是不是需要靠身分才拿得到的本站資產（前台、限制開啟、已登入）。
 * 不看手上的 token 是否還有效：過期正是需要換新的時候。
 */
export function isGatedAsset(url: string): boolean {
  return (
    assetPathOf(url) !== null &&
    !isAdminPage() &&
    getRestrictionState() === 'on' &&
    hasReaderSession()
  );
}

/** 載入失敗時丟掉沿用中的結果，下次重新發 */
export function forgetMediaUrl(url: string): void {
  const clean = stripMediaToken(url);
  issuedUrls.delete(clean);
  issuedHtml.clear();
}

/** 既有的資產網址：限制開啟時附上 `mt` */
export function mediaUrl(url: string): string {
  if (!url) return url;
  const path = assetPathOf(url);
  if (path === null) return url;
  if (isAdminPage()) return stripMediaToken(path);
  const token = activeToken();
  if (!token) return url;
  const clean = stripMediaToken(url);
  const hit = issuedUrls.get(clean);
  if (hit && hit.expires > Date.now()) return hit.value;
  const hashAt = clean.indexOf('#');
  const head = hashAt < 0 ? clean : clean.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : clean.slice(hashAt);
  const value = `${head}${head.includes('?') ? '&' : '?'}mt=${token}${hash}`;
  issuedUrls.set(clean, { value, expires: mediaTokenExpiry(token) });
  return value;
}

function encodeKey(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

/** R2 key → 可直接放進 `src` 的網址 */
export function assetUrl(key: string): string {
  return mediaUrl(`${getApiBase()}${ASSET_PATH}${encodeKey(key)}`);
}

/** 會實際載入媒體的屬性；`<a href>` 與 `data-*` 不在內 */
const MEDIA_ATTRS: Record<string, string[]> = {
  IMG: ['src', 'srcset'],
  AUDIO: ['src'],
  VIDEO: ['src', 'poster'],
  SOURCE: ['src', 'srcset'],
};
const CSS_URL_RE = /url\(\s*(["']?)([^"')]+)\1\s*\)/gi;
/** 候選之間的逗號：後面接的是另一個網址，不是網址本身的一部分 */
const SRCSET_SPLIT_RE = /,(?=\s*(?:\/|https?:|data:))/;

const rewriteCss = (css: string) =>
  css.replace(
    CSS_URL_RE,
    (_m, quote: string, url: string) => `url(${quote}${mediaUrl(url)}${quote})`
  );

const rewriteSrcset = (value: string) =>
  value
    .split(SRCSET_SPLIT_RE)
    .map((candidate) =>
      candidate.replace(
        /^(\s*)(\S+)/,
        (_m, space: string, url: string) => `${space}${mediaUrl(url)}`
      )
    )
    .join(',');

function rewriteHtml(html: string): string {
  // template 的內容是惰性的，解析時不會先去抓圖
  const template = document.createElement('template');
  template.innerHTML = html;
  let changed = false;
  const set = (el: Element, name: string, rewrite: (v: string) => string) => {
    const before = el.getAttribute(name);
    if (before === null) return;
    const after = rewrite(before);
    if (after === before) return;
    el.setAttribute(name, after);
    changed = true;
  };
  for (const el of Array.from(template.content.querySelectorAll('*'))) {
    for (const name of MEDIA_ATTRS[el.tagName] ?? []) {
      set(el, name, name === 'srcset' ? rewriteSrcset : mediaUrl);
    }
    set(el, 'style', rewriteCss);
    if (el.tagName === 'STYLE') {
      const after = rewriteCss(el.textContent ?? '');
      if (after !== el.textContent) {
        el.textContent = after;
        changed = true;
      }
    }
  }
  return changed ? template.innerHTML : html;
}

/** 改寫一段 HTML 內載入本站資產的屬性；不需要改寫時回傳原字串 */
export function withMediaUrls(html: string): string {
  if (!html.includes(ASSET_PATH) || typeof document === 'undefined') {
    return html;
  }
  if (isAdminPage()) return rewriteHtml(html);
  const token = activeToken();
  if (!token) return html;
  const hit = issuedHtml.get(html);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = rewriteHtml(html);
  if (issuedHtml.size >= HTML_CACHE_LIMIT) {
    issuedHtml.delete(issuedHtml.keys().next().value as string);
  }
  issuedHtml.set(html, { value, expires: mediaTokenExpiry(token) });
  return value;
}
