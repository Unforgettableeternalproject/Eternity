/**
 * 登入後回跳目標的檢查
 *
 * 目標來自網址參數，不能只看字首：瀏覽器把反斜線當斜線、會丟掉 tab 與換行，
 * `/\host` 之類的寫法最後會解析到站外。這裡照 `new URL` 的規則解析後比對
 * origin，回傳正規化後的站內路徑。
 */

/** 伺服器端沒有 location；目標必須是站內路徑，基底用哪個結果都一樣 */
const SSR_ORIGIN = 'http://ssr.invalid';
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** 不合格（站外、協定相對、登入頁自己）回傳 `fallback` */
export function safeReturnPath(
  raw: string | null | undefined,
  fallback = '/'
): string {
  if (!raw || CONTROL_CHARS.test(raw)) return fallback;
  if (!/^\/(?![/\\])/.test(raw)) return fallback;
  const origin =
    typeof window === 'undefined' ? SSR_ORIGIN : window.location.origin;
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return fallback;
  }
  // `/.//host` 解析後的 pathname 以 `//` 開頭，拿去導向會變成站外
  if (url.origin !== origin || url.pathname.startsWith('//')) return fallback;
  if (url.pathname.startsWith('/login')) return fallback;
  return url.pathname + url.search + url.hash;
}
