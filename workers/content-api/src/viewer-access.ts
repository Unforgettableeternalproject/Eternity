/**
 * 讀取者身分與訪客可讀性的唯一判斷點。
 *
 * 讀取者分四種：
 * - admin：有效的 admin JWT
 * - service：非瀏覽器的授權讀取者（API_TOKEN 的 CLI 腳本、大廳的 LOBBY_TOKEN）
 * - reader：有效的讀者 JWT，且帳號仍啟用、未刪除
 * - guest：其餘（含無效或過期的 token）
 *
 * 訪客限制由 `uep_settings.guest_restriction` 控制，缺列即關閉。
 */

import { requireJwtOrApiToken } from './auth';
import { parseGateCondition } from './shared-rules';
import { requireReaderJwt } from './uep-auth';
import { isExcludedRow, isStaticallyLocked } from './visibility';
import type { Env } from './types';

export type ViewerKind = 'admin' | 'service' | 'reader' | 'guest';

/** 管理端身分；非管理端回 null */
async function resolvePrivileged(
  request: Request,
  env: Env
): Promise<'admin' | 'service' | null> {
  const payload = await requireJwtOrApiToken(request, env);
  if (!payload) return null;
  // 兩種權杖的 payload 是合成的，以固定的 jti 區分
  return payload.jti === 'api-token' || payload.jti === 'lobby-token'
    ? 'service'
    : 'admin';
}

/**
 * 讀者 token 有效期長，帳號停用或刪除必須即時生效，因此逐請求查一次
 * （username 有索引的單列查詢，只在限制開啟且帶了有效讀者 token 時發生）。
 */
async function isActiveReader(
  db: D1Database,
  username: string
): Promise<boolean> {
  const row = await db
    .prepare(
      'SELECT 1 AS ok FROM uep_users WHERE username = ? AND is_active = 1 AND deleted_at IS NULL'
    )
    .bind(username)
    .first<{ ok: number }>();
  return !!row;
}

export async function resolveViewer(
  request: Request,
  env: Env
): Promise<ViewerKind> {
  const privileged = await resolvePrivileged(request, env);
  if (privileged) return privileged;
  const reader = await requireReaderJwt(request, env);
  if (reader && (await isActiveReader(env.CONTENT_DB, reader.sub))) {
    return 'reader';
  }
  return 'guest';
}

const RESTRICTION_TTL_MS = 60_000;
let restrictionCache: { value: boolean; at: number } | null = null;

/** 清掉 isolate 內的開關快取；後台切換開關後立即呼叫 */
export function resetGuestRestrictionCache(): void {
  restrictionCache = null;
}

/** 快取過期但讀取失敗時，仍以此模擬過期 */
export function expireGuestRestrictionCache(): void {
  if (restrictionCache) restrictionCache.at = 0;
}

/**
 * 開關在資料庫裡的值：JSON 布林；缺列視為 false，其他內容回 null。
 * 判定與後台顯示共用，避免兩邊對同一個值有不同解讀。
 */
export function parseGuestRestriction(raw: string | undefined): boolean | null {
  if (raw === undefined) return false;
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === 'boolean' ? value : null;
  } catch {
    return null;
  }
}

/**
 * 只有 JSON 布林 `true` 視為開啟；缺列、值不是布林、或設定表尚未建立時視為關閉，
 * 讓原本不依賴這張表的請求照常回應。
 *
 * 讀到的值在 isolate 內快取 60 秒，因此切換開關最多約 60 秒後才在所有
 * 請求生效。讀取失敗時沿用上一次讀到的值；從未讀到過則回 null（無法得知）。
 */
export async function readGuestRestriction(
  db: D1Database
): Promise<boolean | null> {
  const now = Date.now();
  if (restrictionCache && now - restrictionCache.at < RESTRICTION_TTL_MS) {
    return restrictionCache.value;
  }
  const remember = (value: boolean) => {
    restrictionCache = { value, at: now };
    return value;
  };
  let raw: string | undefined;
  try {
    const row = await db
      .prepare("SELECT value FROM uep_settings WHERE key = 'guest_restriction'")
      .first<{ value: string }>();
    raw = row?.value;
  } catch (error) {
    if (error instanceof Error && /no such table/i.test(error.message)) {
      console.error('訪客限制的設定表不存在，視為關閉：', error);
      return remember(false);
    }
    console.error('讀取訪客限制開關失敗：', error);
    return restrictionCache?.value ?? null;
  }
  const value = parseGuestRestriction(raw);
  if (value !== null) return remember(value);
  console.error('訪客限制開關的值不是布林，視為關閉：', raw);
  return remember(false);
}

/**
 * 內容端點與寫入路徑用：無法得知開關狀態時視為開啟，寧可暫時把訪客擋在
 * 外面，也不在開關其實已開啟時送出完整內容。
 */
export async function isGuestRestrictionEnabled(
  db: D1Database
): Promise<boolean> {
  return (await readGuestRestriction(db)) ?? true;
}

/** 單一請求的讀取視圖 */
export interface ViewerAccess {
  /** 管理端（admin／service）：沿用完整資料與 include_deleted 權限 */
  privileged: boolean;
  /** 以訪客視圖回應 */
  restricted: boolean;
  /** 回應 envelope 的 `viewer` 值；限制關閉且非預覽時為 null（不加欄位） */
  label: ViewerKind | null;
  /** admin 以 `?as=guest` 預覽訪客視圖 */
  preview: boolean;
  /** 開關讀不到、暫時視為開啟 */
  assumed?: boolean;
}

export async function resolveAccess(
  request: Request,
  env: Env,
  url: URL
): Promise<ViewerAccess> {
  const privileged = await resolvePrivileged(request, env);
  // 預覽只認真正的 admin，其他身分帶了參數無效
  if (privileged === 'admin' && url.searchParams.get('as') === 'guest') {
    return {
      privileged: true,
      restricted: true,
      label: 'guest',
      preview: true,
    };
  }
  const restriction = await readGuestRestriction(env.CONTENT_DB);
  if (restriction === false) {
    return {
      privileged: privileged !== null,
      restricted: false,
      label: null,
      preview: false,
    };
  }
  const kind = privileged ?? (await resolveViewer(request, env));
  return {
    privileged: privileged !== null,
    restricted: kind === 'guest',
    label: kind,
    preview: false,
    // 開關讀不到、保守視為開啟：放行照舊，但回應不可進共用快取
    assumed: restriction === null,
  };
}

// ===== 可讀性規則 =====

export interface VisibilityRow {
  area: string;
  slug: string;
  page_type: string;
  status: string;
  deleted_at: string | null;
  is_public: number;
}

/**
 * 恆公開頁面：各區首頁、Storage 的更新公告，以及公告的容器
 * （`storage/changelog`，沒有它清單走不到公告）。
 *
 * History 的「三向通道」與 Echoes 的「空白廣場」是掛著整棵樹的區域入口，
 * 視同首頁。只認這兩頁本身，底下的子頁照常判定。
 *
 * 規則另有 SQL 版本 `ALWAYS_PUBLIC_SQL`，兩者要一起改。
 */
export function isAlwaysPublic(page: { area: string; slug: string }): boolean {
  if (page.slug === 'homepage') return true;
  if (page.area === 'history' && page.slug === 'passage') return true;
  if (page.area === 'echoes' && page.slug === 'plaza') return true;
  return (
    page.area === 'storage' &&
    (page.slug === 'changelog' || page.slug.startsWith('changelog/'))
  );
}

/** `isAlwaysPublic` 的 SQL 條件，供 `pages` 的查詢使用 */
export const ALWAYS_PUBLIC_SQL = `(slug = 'homepage'
  OR (area = 'history' AND slug = 'passage')
  OR (area = 'echoes' AND slug = 'plaza')
  OR (area = 'storage' AND (slug = 'changelog' OR slug LIKE 'changelog/%')))`;

/**
 * 訪客能否讀取這一頁。草稿、刪除、手動封存、恆鎖定與純潔者限定一律不可；
 * Concepts 的條目頁（type）沒有頁面層公開，一律不可。
 */
export function isGuestReadable(
  row: VisibilityRow,
  meta: Record<string, unknown> | null
): boolean {
  if (!meta || isExcludedRow(row) || isStaticallyLocked(meta)) return false;
  const gate = parseGateCondition(meta);
  if (gate?.alwaysLocked || gate?.pristineOnly) return false;
  if (meta.alwaysLocked === true || meta.pristineOnly === true) return false;
  if (row.area === 'concepts' && row.page_type === 'type') return false;
  return isAlwaysPublic(row) || row.is_public === 1;
}

// ===== 不透明 id =====

const ID_KEY_PURPOSE = 'eternity:guest-page-id:v1';

async function hmacKey(raw: BufferSource): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

/**
 * 非公開頁在訪客回應中的代號：穩定、不可逆。子金鑰由 JWT_SECRET 以用途
 * 前綴衍生；缺 secret 時只有本機開發可用固定值，其餘直接失敗。
 */
export async function createIdMasker(
  env: Env
): Promise<(id: string) => Promise<string>> {
  const secret =
    env.JWT_SECRET ||
    (env.ETERNITY_DEV === 'true' ? 'uep-dev-jwt-secret' : null);
  if (!secret) throw new Error('JWT_SECRET not configured');
  const encoder = new TextEncoder();
  const root = await hmacKey(encoder.encode(secret));
  const key = await hmacKey(
    await crypto.subtle.sign('HMAC', root, encoder.encode(ID_KEY_PURPOSE))
  );
  return async (id: string) => {
    const sig = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, encoder.encode(id))
    );
    const b64 = btoa(String.fromCharCode(...sig.slice(0, 16)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    return `masked-${b64}`;
  };
}

// ===== 回應 =====

export function accessCacheHeaders(
  access: ViewerAccess
): Record<string, string> {
  const shared = access.restricted && !access.preview && !access.assumed;
  return {
    'Cache-Control': shared
      ? 'public, s-maxage=60, max-age=10'
      : 'private, no-store',
    Vary: 'Authorization',
  };
}

/** 限制開啟或預覽時的成功回應（envelope 帶 `viewer`） */
export function accessResponse(
  data: unknown,
  access: ViewerAccess,
  cors: Record<string, string>
): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      data,
      viewer: access.label,
      ...(access.preview ? { preview: true } : {}),
    }),
    {
      status: 200,
      headers: {
        ...cors,
        'Content-Type': 'application/json',
        ...accessCacheHeaders(access),
      },
    }
  );
}

/** 非公開與不存在共用同一個回應，不可帶任何與該頁有關的內容 */
export function loginRequiredResponse(cors: Record<string, string>): Response {
  return new Response(
    JSON.stringify({ ok: false, error: 'login_required', viewer: 'guest' }),
    {
      status: 403,
      headers: {
        ...cors,
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
        Vary: 'Authorization',
      },
    }
  );
}
