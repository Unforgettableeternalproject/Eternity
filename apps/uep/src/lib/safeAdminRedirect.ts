/**
 * 後台登入後的導向目標：只接受正規化後仍在 `/admin` 底下的站內路徑
 */

import { safeReturnPath } from './safeReturnPath';

const FALLBACK = '/admin';

export function safeAdminRedirect(raw: string | null | undefined): string {
  if (!raw || raw.includes('\\')) return FALLBACK;
  const path = safeReturnPath(raw, FALLBACK);
  // 前綴要比對正規化後的結果：`/admin/..//host` 解析完已經不在後台
  const pathname = path.split(/[?#]/)[0];
  return pathname === FALLBACK || pathname.startsWith(`${FALLBACK}/`)
    ? path
    : FALLBACK;
}
