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

/**
 * 白名單：主站內容與世界觀站各區塊頁面的讀取、新增／修改與軟刪除，
 * 加上兩站資產的列表、讀取與上傳。世界觀站的 PUT 也涵蓋同層排序
 * （`/:area/reorder`）。
 *
 * 刻意不含：資產刪除（R2 實體刪除，無法復原）與 rename、內容硬刪除
 * purge、首頁 zone、旗標／設定、同步／reset 與帳號相關路由。
 * 新增路由時同步補 `__tests__/lobby-token.test.ts`。
 */
export const LOBBY_ROUTES: readonly LobbyRoute[] = [
  { methods: ['GET'], pattern: /^\/api\/health$/ },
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
  // 資產：列表、上傳、讀取單檔（不含刪除與 rename）
  { methods: ['GET', 'POST'], pattern: /^\/api\/assets$/ },
  { methods: ['GET'], pattern: new RegExp(`^/api/assets/${ASSET_KEY}$`) },
  { methods: ['GET', 'POST'], pattern: /^\/api\/root\/assets$/ },
  { methods: ['GET'], pattern: new RegExp(`^/api/root/assets/${ASSET_KEY}$`) },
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
function timingSafeEqual(a: string, b: string): boolean {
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
