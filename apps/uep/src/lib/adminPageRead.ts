/**
 * 後台讀取受可見度過濾端點的共用工具。
 *
 * content-api 對未認證的讀取把靜態鎖頁（metadata.locked）換成存根：標題與
 * content 清空、metadata 只留結構鍵並標 `redacted: true`。後台若以訪客身分
 * 讀到存根再存回去，等於把封存內容覆蓋成空，所以：
 *
 * 1. SSR 直連 worker 的讀取必須轉發 httpOnly cookie 裡的管理員 JWT
 *    （同源 `/api/*` proxy 已各自轉發，這裡處理不經 proxy 的 SSR 路徑）
 * 2. 任何要進編輯器的資料都先檢查存根標記，帶標記一律拒絕進入可存檔狀態
 */

export const ADMIN_JWT_COOKIE = 'uep-admin-jwt';

export const REDACTED_STUB_ERROR =
  '讀取到受保護的存根資料，請重新登入後再開啟編輯器';

/**
 * 編輯中途憑證失效：內容還在編輯器裡，重新整理就沒了。用登出頁登入，避免
 * 失效的 cookie 讓登入頁直接跳走。
 */
export const REDACTED_SAVE_ERROR =
  '管理員憑證已失效，這次沒有儲存。請不要重新整理這一頁：另開分頁到 /admin/logout 重新登入，再回到這裡按儲存';

/** 管理員 JWT → Authorization header；沒有 JWT 回空物件 */
export function adminAuthHeaders(
  jwt: string | null | undefined
): Record<string, string> {
  return jwt ? { Authorization: `Bearer ${jwt}` } : {};
}

/** metadata 是否為 content-api 的存根（visibility.ts `stubMetadata`） */
export function isRedactedMetadata(meta: unknown): boolean {
  return (
    !!meta &&
    typeof meta === 'object' &&
    !Array.isArray(meta) &&
    (meta as Record<string, unknown>).redacted === true
  );
}

/**
 * 存檔前的存根檢查：開頁時的 metadata 或存檔前重讀的 metadata 任一為存根，
 * 回傳錯誤訊息並擋下存檔；兩者皆非存根回 null。開頁時就是存根的話編輯器裡
 * 沒有可信的內容，只能重開。
 */
export function redactedSaveBlock(
  initialMetadata: unknown,
  latestMetadata: unknown
): string | null {
  if (isRedactedMetadata(initialMetadata)) return REDACTED_STUB_ERROR;
  return isRedactedMetadata(latestMetadata) ? REDACTED_SAVE_ERROR : null;
}

export const NON_ADMIN_VIEW_ERROR =
  '讀取到的是訪客視圖（管理員憑證缺失或過期），為避免覆蓋原文已停止載入，請重新登入';

/**
 * 回應是不是管理員以外的視圖。限制開啟時 envelope 帶 `viewer`；管理員的
 * `?as=guest` 預覽另帶 `preview`。限制關閉時沒有這兩欄。
 */
export function isNonAdminView(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const { viewer, preview } = body as { viewer?: unknown; preview?: unknown };
  if (preview === true) return true;
  return (
    typeof viewer === 'string' && viewer !== 'admin' && viewer !== 'service'
  );
}

const rejected = new WeakSet<object>();

/** `adminRead` 是否因為拿到訪客視圖而擋下這個回應 */
export function isRejectedView(res: unknown): boolean {
  return !!res && typeof res === 'object' && rejected.has(res);
}

/**
 * 編輯器讀取內容一律走這裡：拿到訪客視圖（清洗、裁剪過的內容）時換成
 * 401 錯誤回應，呼叫端照一般讀取失敗處理，不會進入可存檔狀態。
 */
export async function adminRead(
  url: string,
  init?: Parameters<typeof fetch>[1],
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const res = init ? await fetchImpl(url, init) : await fetchImpl(url);
  const body = await res
    .clone?.()
    .json()
    .catch(() => null);
  if (!isNonAdminView(body)) return res;
  const blocked = new Response(
    JSON.stringify({ ok: false, error: NON_ADMIN_VIEW_ERROR }),
    { status: 401, headers: { 'Content-Type': 'application/json' } }
  );
  rejected.add(blocked);
  return blocked;
}

export interface AdminEditPageResult {
  page: any | null;
  error: string | null;
}

/**
 * `/admin/edit/[...slug]` 的 SSR 讀取：以管理員身分直連 content-api 取單頁。
 * 回應若仍是存根（JWT 缺失或失效），回錯誤而不交給編輯器。
 */
export async function loadAdminEditPage(
  contentApi: string,
  area: string,
  pageSlug: string,
  jwt: string | null | undefined,
  fetchImpl: typeof fetch = fetch
): Promise<AdminEditPageResult> {
  try {
    const res = await fetchImpl(
      `${contentApi}/api/content/${area}/${pageSlug}`,
      {
        headers: adminAuthHeaders(jwt),
      }
    );
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      throw new Error('Content API not available (received non-JSON response)');
    }
    const json = await res.json();
    if (isNonAdminView(json)) {
      return { page: null, error: NON_ADMIN_VIEW_ERROR };
    }
    if (!json.ok) {
      return { page: null, error: json.error || 'Page not found' };
    }
    if (isRedactedMetadata(json.data?.metadata)) {
      return { page: null, error: REDACTED_STUB_ERROR };
    }
    return { page: json.data, error: null };
  } catch (e: any) {
    return {
      page: null,
      error: e?.message || 'Failed to connect to Content API',
    };
  }
}

/**
 * 讀伺服器上這一頁最新的 metadata；讀不到（新頁面、離線、壞回應）回 null。
 * 只在存檔路徑上用，作為 PUT 整份 metadata 的底稿。讀到訪客視圖不能當成
 * 「沒有伺服器版本」放行，以存根身分回傳讓 `redactedSaveBlock` 擋下存檔。
 */
export async function readLatestMetadata(
  url: string,
  fetchImpl?: Parameters<typeof adminRead>[2]
): Promise<Record<string, unknown> | null> {
  try {
    const res = await adminRead(url, undefined, fetchImpl);
    if (isRejectedView(res)) return { redacted: true };
    if (!res.ok) return null;
    const json = await res.json();
    const meta = json?.data?.metadata;
    return meta && typeof meta === 'object' && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
