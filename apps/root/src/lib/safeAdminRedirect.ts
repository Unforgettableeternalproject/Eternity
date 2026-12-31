/**
 * 後台登入後的導向目標：只接受正規化後仍在 `/admin` 底下的站內路徑
 */

const FALLBACK = '/admin';
/** 目標必須是站內路徑，解析用的基底是哪個網域都一樣 */
const BASE_ORIGIN = 'http://base.invalid';
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_OR_BACKSLASH = /[\u0000-\u001f\u007f\\]/;

export function safeAdminRedirect(raw: string | null | undefined): string {
  if (!raw || CONTROL_CHARS_OR_BACKSLASH.test(raw)) return FALLBACK;
  if (!raw.startsWith('/') || raw.startsWith('//')) return FALLBACK;
  let url: URL;
  try {
    url = new URL(raw, BASE_ORIGIN);
  } catch {
    return FALLBACK;
  }
  // 前綴要比對正規化後的結果：`/admin/..//host` 解析完已經不在後台
  const inAdmin =
    url.pathname === FALLBACK || url.pathname.startsWith(`${FALLBACK}/`);
  if (url.origin !== BASE_ORIGIN || !inAdmin) return FALLBACK;
  return url.pathname + url.search + url.hash;
}
