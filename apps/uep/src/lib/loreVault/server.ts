/**
 * Lore Vault 登入鎖定管理的伺服器端邏輯，只供 `/api/lore-vault/*` 使用。
 *
 * 解鎖能繞過 Lore Vault 的登入鎖定，所以這裡不做通用轉送：上游的路徑與 body
 * 一律由伺服器決定，回應只挑需要的欄位，上游的錯誤內文與標頭不回給瀏覽器。
 * 紀錄裡的 `username` 可能是誤打進帳號欄的密碼，不得寫進任何 log。
 *
 * 部署須知：`LORE_VAULT_*` 這四個變數只應設定在正式環境的伺服器端設定中，
 * 預覽環境不要設定。預覽的程式取得權杖後，解鎖不一定會被測試模式擋下。
 */

import type { APIContext } from 'astro';

import { verifyJwt } from '../adminJwt';
import { ADMIN_JWT_COOKIE } from '../adminPageRead';
import {
  isTestMode,
  isTestModeOverrideValue,
  TEST_MODE_COOKIE_NAME,
} from '../apiBase';

import {
  LOGIN_RESULTS,
  type LockState,
  type LoginLogItem,
  type LoreVaultErrorCode,
  type UnlockData,
} from './types';

/** 上游請求（含讀取回應內文）的時間上限 */
export const UPSTREAM_TIMEOUT_MS = 10_000;

const MAX_BODY_BYTES = 2048;
/** 最多 100 筆紀錄的回應遠小於此值 */
const MAX_UPSTREAM_BYTES = 1024 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
/** 上游把操作者記成 `eternity:<operator>`，扣掉前綴後最多 55 個字元 */
const OPERATOR_MAX = 55;
/** 可列印且非空白的字元（字母、標記、數字、標點、符號） */
const OPERATOR_PATTERN = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]+$/u;

const NO_STORE_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
};

function reply(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: NO_STORE_HEADERS,
  });
}

function fail(
  code: LoreVaultErrorCode,
  status: number,
  retryAfter?: number
): Response {
  return reply({ ok: false, error: { code, retryAfter } }, status);
}

export function methodNotAllowed(): Response {
  return fail('method_not_allowed', 405);
}

/**
 * 正式環境只讀 runtime env；本機 dev server 沒有 runtime，改讀 `.env`。
 * 條件必須直接寫 `import.meta.env.DEV`，正式建置才能整段消除 `.env` 的讀取。
 */
function readEnv(context: APIContext) {
  const runtime = context.locals.runtime?.env;
  const pick = (value: unknown, local: unknown): string => {
    const found = typeof value === 'string' ? value : local;
    return typeof found === 'string' ? found.trim() : '';
  };
  return {
    url: pick(
      runtime?.LORE_VAULT_ADMIN_URL,
      import.meta.env.DEV ? import.meta.env.LORE_VAULT_ADMIN_URL : ''
    ),
    token: pick(
      runtime?.LORE_VAULT_ETERNITY_TOKEN,
      import.meta.env.DEV ? import.meta.env.LORE_VAULT_ETERNITY_TOKEN : ''
    ),
    accessId: pick(
      runtime?.LORE_VAULT_ACCESS_CLIENT_ID,
      import.meta.env.DEV ? import.meta.env.LORE_VAULT_ACCESS_CLIENT_ID : ''
    ),
    accessSecret: pick(
      runtime?.LORE_VAULT_ACCESS_CLIENT_SECRET,
      import.meta.env.DEV ? import.meta.env.LORE_VAULT_ACCESS_CLIENT_SECRET : ''
    ),
  };
}

interface UpstreamConfig {
  base: string;
  headers: Record<string, string>;
}

const HEADER_VALUE = /^[\x21-\x7e]+$/;

/**
 * 上游位址與所有認證標頭只在這裡組出。缺位址或權杖、位址不是 https
 * （本機回送位址除外）或不是單純的來源（帶路徑、查詢、片段、使用者資訊）、
 * Access 憑證只設一半，一律視為未設定。
 */
function upstreamConfig(context: APIContext): UpstreamConfig | null {
  const { url: rawUrl, token, accessId, accessSecret } = readEnv(context);
  if (!rawUrl || !HEADER_VALUE.test(token)) return null;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  const loopback = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    return null;
  }
  // 用整個網址比對：空的 `?`、`#` 不會出現在 search、hash
  if (url.href !== `${url.origin}/`) return null;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (accessId || accessSecret) {
    if (!HEADER_VALUE.test(accessId) || !HEADER_VALUE.test(accessSecret)) {
      return null;
    }
    headers['CF-Access-Client-Id'] = accessId;
    headers['CF-Access-Client-Secret'] = accessSecret;
  }
  return { base: url.origin, headers };
}

interface AdminRequest {
  username: string;
  config: UpstreamConfig;
  testMode: boolean;
  body: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 邊讀邊計量，超過上限回 null，不把整份內文收進記憶體 */
async function readCapped(
  source: Request | Response,
  maxBytes: number
): Promise<string | null> {
  if (Number(source.headers.get('Content-Length')) > maxBytes) return null;
  if (!source.body) return '';
  const reader = source.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * 兩個端點共用的檢查，順序固定：同源 → JSON → 管理員 JWT → super_admin →
 * 是否已設定。middleware 只保護 `/admin` 頁面，`/api/*` 必須自己驗證；
 * 本機 DEV 的免登入身分在這裡不算數，一律要有驗得過的 JWT。
 */
async function admit(
  context: APIContext,
  { write }: { write: boolean }
): Promise<AdminRequest | Response> {
  const { request, cookies, url } = context;
  if (request.method !== 'POST') return methodNotAllowed();
  // 跨站表單帶得上 cookie，但帶不出同源的 Origin 與 JSON 的 Content-Type
  if (request.headers.get('Origin') !== url.origin) {
    return fail('cross_origin', 403);
  }
  const type = request.headers.get('Content-Type') ?? '';
  if (type.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return fail('unsupported_media_type', 415);
  }

  const secret =
    context.locals.runtime?.env?.JWT_SECRET || import.meta.env.JWT_SECRET;
  if (!secret) return fail('server_misconfigured', 500);
  const jwt = cookies.get(ADMIN_JWT_COOKIE)?.value;
  const payload = jwt ? await verifyJwt(jwt, secret) : null;
  if (!payload) return fail('unauthenticated', 401);
  if (payload.role !== 'super_admin' || typeof payload.sub !== 'string') {
    return fail('forbidden', 403);
  }

  const config = upstreamConfig(context);
  if (!config) return fail('not_configured', 503);

  const testMode =
    isTestModeOverrideValue(cookies.get(TEST_MODE_COOKIE_NAME)?.value) ||
    isTestMode();
  // Lore Vault 只有一個實體：測試環境的解鎖動到的仍是正式那台
  if (write && testMode) return fail('test_mode', 403);

  let body: unknown;
  try {
    const text = await readCapped(request, MAX_BODY_BYTES);
    if (text === null) return fail('invalid_request', 400);
    body = JSON.parse(text);
  } catch {
    return fail('invalid_request', 400);
  }
  if (!isRecord(body)) return fail('invalid_request', 400);

  return { username: payload.sub, config, testMode, body };
}

const positiveInt = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const stringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string';

function parseLock(value: unknown): LockState | null {
  if (!isRecord(value)) return null;
  const { locked, locked_at, failures, failure_day, remaining, max_failures } =
    value;
  if (
    typeof locked !== 'boolean' ||
    !stringOrNull(locked_at) ||
    !count(failures) ||
    !stringOrNull(failure_day) ||
    !count(remaining) ||
    !count(max_failures)
  ) {
    return null;
  }
  return {
    locked,
    locked_at,
    failures,
    failure_day,
    remaining,
    max_failures,
  };
}

function parseItem(value: unknown): LoginLogItem | null {
  if (!isRecord(value)) return null;
  const { seq, at, ip, username, result } = value;
  if (
    !positiveInt(seq) ||
    typeof at !== 'string' ||
    typeof ip !== 'string' ||
    !stringOrNull(username) ||
    typeof result !== 'string'
  ) {
    return null;
  }
  return { seq, at, ip, username, result };
}

function parseLog(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const lock = parseLock(value.lock);
  const items = value.items.map(parseItem);
  if (!lock || items.includes(null) || typeof value.has_more !== 'boolean') {
    return null;
  }
  return { lock, items: items as LoginLogItem[], has_more: value.has_more };
}

function parseUnlock(value: unknown): UnlockData | null {
  if (!isRecord(value) || typeof value.was_locked !== 'boolean') return null;
  const lock = parseLock(value.lock);
  return lock ? { was_locked: value.was_locked, lock } : null;
}

function upstreamError(body: unknown): Record<string, unknown> {
  return isRecord(body) && isRecord(body.error) ? body.error : {};
}

/** 內文過大或不是 JSON 回 undefined */
async function readJson(res: Response): Promise<unknown> {
  const text = await readCapped(res, MAX_UPSTREAM_BYTES);
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function rateLimited(body: unknown): Response {
  const error = upstreamError(body);
  const code =
    error.code === 'unlock_rate_limited' ||
    error.code === 'unlock_daily_limit_reached'
      ? error.code
      : 'upstream_rate_limited';
  const retryAfter = positiveInt(error.retry_after)
    ? error.retry_after
    : undefined;
  return fail(code, 429, retryAfter);
}

/** 送出上游請求並把各種失敗轉成固定錯誤碼；成功時回解析後的 JSON */
async function callUpstream(
  config: UpstreamConfig,
  path: '/v1/ui_login_log' | '/v1/ui_unlock',
  body: Record<string, unknown>
): Promise<{ data: unknown } | Response> {
  // eslint-disable-next-line no-undef
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(`${config.base}${path}`, {
      method: 'POST',
      headers: config.headers,
      body: JSON.stringify(body),
      // 跟隨轉址會把 Access 憑證標頭帶到別的主機
      redirect: 'manual',
      signal: controller.signal,
    });
    const { status } = res;
    // 停用遠端解鎖也是 403，要和憑證被拒分開；讀不出錯誤碼就當憑證問題
    if (status === 403 && path === '/v1/ui_unlock') {
      const body = await readJson(res).catch(() => undefined);
      if (upstreamError(body).code === 'unlock_remote_disabled') {
        return fail('unlock_remote_disabled', 403);
      }
    }
    if ((status >= 300 && status < 400) || status === 401 || status === 403) {
      return fail('upstream_auth', 502);
    }
    const data = await readJson(res);
    if (status === 429) return rateLimited(data);
    if (status === 404) return fail('upstream_not_found', 502);
    if ([502, 503, 504].includes(status) || (status >= 520 && status <= 530)) {
      return fail('upstream_unreachable', 502);
    }
    if (status !== 200) return fail('upstream_error', 502);
    if (data === undefined) return fail('upstream_invalid', 502);
    return { data };
  } catch {
    return controller.signal.aborted
      ? fail('upstream_timeout', 504)
      : fail('upstream_unreachable', 502);
  } finally {
    clearTimeout(timer);
  }
}

/** 查詢鎖定狀態與登入紀錄；body 只收 `limit`、`before_seq`、`result` */
export async function handleLoginLog(context: APIContext): Promise<Response> {
  const admitted = await admit(context, { write: false });
  if (admitted instanceof Response) return admitted;
  const { config, body, testMode } = admitted;

  const {
    limit = DEFAULT_LIMIT,
    before_seq: beforeSeq,
    result,
    ...rest
  } = body;
  if (
    Object.keys(rest).length > 0 ||
    !positiveInt(limit) ||
    limit > MAX_LIMIT ||
    (beforeSeq !== undefined && !positiveInt(beforeSeq)) ||
    (result !== undefined &&
      (!Array.isArray(result) ||
        result.length < 1 ||
        result.length > LOGIN_RESULTS.length ||
        !result.every((r) =>
          (LOGIN_RESULTS as readonly unknown[]).includes(r)
        )))
  ) {
    return fail('invalid_request', 400);
  }

  const upstream = await callUpstream(config, '/v1/ui_login_log', {
    limit,
    before_seq: beforeSeq,
    result,
  });
  if (upstream instanceof Response) return upstream;
  const data = parseLog(upstream.data);
  if (!data) return fail('upstream_invalid', 502);
  return reply({ ok: true, data: { ...data, testMode } }, 200);
}

/** 解除鎖定；body 必須是空物件，操作者取自登入的管理員帳號 */
export async function handleUnlock(context: APIContext): Promise<Response> {
  const admitted = await admit(context, { write: true });
  if (admitted instanceof Response) return admitted;
  const { config, body, username } = admitted;

  if (Object.keys(body).length > 0) return fail('invalid_request', 400);
  // 不截斷、不替換：紀錄裡的操作者是唯一的人員線索
  if (!OPERATOR_PATTERN.test(username) || [...username].length > OPERATOR_MAX) {
    return fail('invalid_operator', 422);
  }

  const upstream = await callUpstream(config, '/v1/ui_unlock', {
    operator: username,
  });
  if (upstream instanceof Response) return upstream;
  const data = parseUnlock(upstream.data);
  if (!data) return fail('upstream_invalid', 502);
  return reply({ ok: true, data }, 200);
}
