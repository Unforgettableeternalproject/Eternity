import type { Env, JwtPayload } from './types';

/**
 * 個人大廳（Utopia）專用的限定權杖 `LOBBY_TOKEN`。
 *
 * 與 `API_TOKEN` 的差別：API_TOKEN 是 CLI 的完整寫入授權；LOBBY_TOKEN 只能
 * 打 `LOBBY_ROUTES` 白名單內的「方法 + 路徑」。大廳權杖外流或要撤銷時，
 * 只需輪替這一把 secret，不影響 `pnpm sync`。
 *
 * 邊界的唯一執行點是 `lobbyScopeGate`：fetch 進入路由前先擋下白名單外的
 * 請求（403）。`requireJwtOrApiToken` 與 `isAuthorized` 之所以也認這把權杖，
 * 是讓白名單內的路由沿用既有授權閘；它們本身不檢查路徑，**gate 必須排在
 * 所有路由之前**，移動順序前先確認這點。
 *
 * ⚠️ 只認 `requireJwtOrApiToken` / `isAuthorized` 的路由才可能放行；只呼叫
 * `requireJwt` 的路由（例如 test reset proxy）即使誤加進白名單也會 401。
 */

interface LobbyRoute {
  methods: readonly string[];
  pattern: RegExp;
}

const ID = '[a-z0-9][a-z0-9_-]*';
const KEY = '[a-z][a-z0-9-]*';

/** 世界觀站（文件站）開放給大廳編輯的區塊；purge／sync／recent 不是區塊，不可改成 [a-z]+ */
const UEP_AREAS = '(?:history|echoes|visuals|concepts|storage)';

/** 資產子路徑中屬於管理／同步操作的保留字，不當作檔案 key 放行 */
const ASSET_KEY = '(?!(?:deleted|batch|rename)(?:/|$)).+';

/** 旗標名稱（單一路徑段）；`audit` 是稽核端點，不當作旗標名 */
const FLAG = '(?!audit$)[^/]+';

/**
 * 白名單：主站內容與世界觀站各區塊頁面的讀取、新增／修改與軟刪除，
 * 加上兩站資產的列表、讀取與上傳。世界觀站的 PUT 也涵蓋同層排序
 * （`/:area/reorder`）。
 *
 * 為了把後台編輯器整套搬進大廳，另外開放三組：
 * - A 唯讀索引：實體索引、歌曲／畫廊反查、interlink、旗標與設定的讀取、網站首頁
 * - B 結構設定寫入：旗標（新增、修改、刪除、改名）、interlink 鍵說明、站台設定、網站首頁
 * - C 資產刪除與改名（R2 實體刪除，無法復原）
 *
 * 仍然不含：內容硬刪除 purge、同步／reset、刪除紀錄、interlink 重建索引、
 * 讀者帳號管理（`/api/uep/admin/*`）與測試路由。
 * 新增路由時同步補 `__tests__/lobby-token.test.ts`。
 */
export const LOBBY_ROUTES: readonly LobbyRoute[] = [
  { methods: ['GET'], pattern: /^\/api\/health$/ },
  // 資產讀取用的短期 token（大廳編輯器顯示圖片與音檔）
  { methods: ['GET'], pattern: /^\/api\/media-token$/ },
  // 主站內容（DELETE 皆為軟刪除）
  { methods: ['GET'], pattern: /^\/api\/root\/projects$/ },
  {
    methods: ['GET', 'PUT', 'DELETE'],
    pattern: new RegExp(`^/api/root/projects/${ID}$`),
  },
  { methods: ['GET'], pattern: /^\/api\/root\/links$/ },
  {
    methods: ['GET', 'PUT', 'DELETE'],
    pattern: new RegExp(`^/api/root/links/${ID}$`),
  },
  { methods: ['GET'], pattern: /^\/api\/root\/updates$/ },
  {
    methods: ['GET', 'PUT', 'DELETE'],
    pattern: new RegExp(`^/api/root/updates/${ID}$`),
  },
  {
    methods: ['GET', 'PUT'],
    pattern: new RegExp(`^/api/root/singletons/${KEY}$`),
  },
  { methods: ['GET'], pattern: /^\/api\/root\/cards$/ },
  { methods: ['GET', 'PUT'], pattern: new RegExp(`^/api/root/cards/${KEY}$`) },
  // 世界觀站：列表、樹狀結構、單頁讀寫與軟刪除、metadata 局部更新
  { methods: ['GET'], pattern: new RegExp(`^/api/content/${UEP_AREAS}$`) },
  {
    methods: ['GET', 'PUT', 'DELETE'],
    pattern: new RegExp(`^/api/content/${UEP_AREAS}/.+$`),
  },
  {
    methods: ['PATCH'],
    pattern: new RegExp(`^/api/content/${UEP_AREAS}/.+/metadata$`),
  },
  // 資產：列表、上傳、讀取單檔（刪除與 rename 見下方 C 組）
  { methods: ['GET', 'POST'], pattern: /^\/api\/assets$/ },
  { methods: ['GET'], pattern: new RegExp(`^/api/assets/${ASSET_KEY}$`) },
  { methods: ['GET', 'POST'], pattern: /^\/api\/root\/assets$/ },
  { methods: ['GET'], pattern: new RegExp(`^/api/root/assets/${ASSET_KEY}$`) },

  // 頁面版本紀錄：以版本／頁面 id 定址，gate 看不到頁面 area，
  // 區塊限制（UEP_AREAS）由 page-versions.ts 的 handler 再檢查
  { methods: ['GET', 'POST'], pattern: /^\/api\/page-versions$/ },
  { methods: ['GET', 'PATCH'], pattern: /^\/api\/page-versions\/\d+$/ },
  { methods: ['POST'], pattern: /^\/api\/page-versions\/\d+\/restore$/ },

  // ── A 唯讀索引（編輯器的實體綁定、@ 建議、回聲點與視覺線索選擇器、進度閘門）──
  {
    methods: ['GET'],
    pattern: /^\/api\/(?:concepts|echoes|visuals)\/entity-index$/,
  },
  { methods: ['GET'], pattern: /^\/api\/echoes\/(?:song|entity-song)$/ },
  {
    methods: ['GET'],
    pattern: /^\/api\/visuals\/(?:gallery|entity-gallery)$/,
  },
  {
    methods: ['GET'],
    pattern: /^\/api\/interlink\/(?:keys|usage|anchors|anchors-summary)$/,
  },
  { methods: ['GET'], pattern: /^\/api\/flags(?:\/audit)?$/ },
  { methods: ['GET'], pattern: /^\/api\/settings$/ },
  { methods: ['GET'], pattern: /^\/api\/homepage$/ },

  // ── B 結構設定寫入 ──
  { methods: ['POST'], pattern: /^\/api\/flags$/ },
  {
    methods: ['PUT', 'DELETE'],
    pattern: new RegExp(`^/api/flags/${FLAG}$`),
  },
  {
    methods: ['POST'],
    pattern: new RegExp(`^/api/flags/${FLAG}/rename$`),
  },
  {
    methods: ['PUT'],
    pattern: /^\/api\/interlink\/keys\/(?:entity|story)\/.+$/,
  },
  { methods: ['PUT'], pattern: /^\/api\/settings$/ },
  { methods: ['PUT'], pattern: new RegExp(`^/api/homepage/${KEY}$`) },

  // ── C 資產刪除與改名（R2 實體刪除）──
  { methods: ['DELETE'], pattern: /^\/api\/assets\/batch$/ },
  { methods: ['POST'], pattern: /^\/api\/assets\/rename$/ },
  { methods: ['DELETE'], pattern: new RegExp(`^/api/assets/${ASSET_KEY}$`) },
  { methods: ['DELETE'], pattern: /^\/api\/root\/assets\/batch$/ },
  {
    methods: ['DELETE'],
    pattern: new RegExp(`^/api/root/assets/${ASSET_KEY}$`),
  },
];

export function isLobbyRouteAllowed(method: string, path: string): boolean {
  const m = method === 'HEAD' ? 'GET' : method;
  return LOBBY_ROUTES.some(
    (route) => route.methods.includes(m) && route.pattern.test(path)
  );
}

function bearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  return auth.startsWith('Bearer ') ? auth.slice(7) : auth;
}

/** 長度不同直接 false；長度相同時逐字元比對，不提早結束 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * 請求是否帶著 LOBBY_TOKEN。未設定 secret、或 secret 與 API_TOKEN 相同
 * （設定錯誤，無法區分權限）時一律 false。
 */
export function isLobbyToken(request: Request, env: Env): boolean {
  const secret = env.LOBBY_TOKEN;
  if (!secret || secret === env.API_TOKEN) return false;
  const token = bearerToken(request);
  return token !== null && timingSafeEqual(token, secret);
}

/** 帶 LOBBY_TOKEN 但路由不在白名單 → 403；其餘回 null 交給後續路由 */
export function lobbyScopeGate(
  request: Request,
  env: Env,
  path: string,
  cors: Record<string, string>
): Response | null {
  if (!isLobbyToken(request, env)) return null;
  if (isLobbyRouteAllowed(request.method, path)) return null;
  return new Response(
    JSON.stringify({ ok: false, error: 'Forbidden: route not in lobby scope' }),
    {
      status: 403,
      headers: { ...cors, 'Content-Type': 'application/json' },
    }
  );
}

/**
 * 合成 payload，只為了沿用 `if (!jwtUser) 401` 的授權閘形狀。
 * 與 API_TOKEN 的合成 payload 相同，**不要拿 sub 當真實使用者記錄**。
 */
export const LOBBY_PAYLOAD: JwtPayload = {
  sub: 'lobby',
  role: 'editor',
  display_name: 'Lobby (LOBBY_TOKEN)',
  iat: 0,
  exp: 0,
  jti: 'lobby-token',
};
