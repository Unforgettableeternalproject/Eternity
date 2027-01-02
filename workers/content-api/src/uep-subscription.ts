/**
 * 讀者更新通知訂閱 — /api/uep/subscription*
 *
 * - GET / POST / DELETE /api/uep/subscription：讀者查詢、訂閱、取消
 * - POST /api/uep/subscription/verify：匿名，以信中的 token 啟用訂閱
 * - POST /api/uep/subscription/unsubscribe：匿名，以簽章 token 退訂或拒收
 * - GET /api/uep/subscription/unsubscribe：轉到前台的退訂頁
 *
 * GET 不改任何狀態：郵件掃描器會預抓信中的連結。
 *
 * 抑制名單以信箱為鍵、與帳號無關：名單內的信箱不能訂閱、驗證或收信。
 * POST 的 409 會透露某信箱在名單內，`mailSent:false` 會透露寄送額度狀態；
 * 查詢次數受帳號與 IP 節流限制。
 *
 * 匿名端點收兩種 token：退訂 token 綁帳號與信箱，只改該列；拒收 token 只綁
 * 信箱，不依賴任何資料列仍然存在。信箱沒有驗證過的紀錄時列入抑制名單，
 * 驗證過則只退訂。
 *
 * 啟用中的訂閱不能改信箱（須先取消）；其他帳號已啟用的信箱不寄驗證信。
 *
 * 寄信服務回報的永久退信與投訴走 `suppressReported`：不論有沒有驗證過，
 * 一律列入抑制名單並退訂。
 */

import { escapeHtml, trimOrigin } from './mail-content';
import { createMailer, type Mailer } from './mailer';
import { base64Url, fromBase64Url, purposeKey } from './media-token';
import type { ApiResponse, Env, UepSubscriptionRow } from './types';
import { EMAIL_RE, requireReaderJwt } from './uep-auth';
import {
  checkSubscriptionMailThrottle,
  clientIp,
  consumeVerificationQuota,
  isMissingTable,
  normalizeIp,
} from './uep-throttle';

const VERIFY_TTL_MS = 48 * 3600 * 1000;
const EMAIL_MAX_LENGTH = 254;
const UNSUBSCRIBE_PURPOSE = 'eternity:unsubscribe:v1';
const UNSUBSCRIBE_TOKEN_PATTERN = /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/;
const REJECT_PURPOSE = 'eternity:mail-reject:v1';
const REJECT_TOKEN_PATTERN = /^r\.([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/;

type Cors = Record<string, string>;
type SecretEnv = Pick<Env, 'JWT_SECRET' | 'ETERNITY_DEV'>;

function json<T>(data: ApiResponse<T>, status: number, cors: Cors): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    },
  });
}

const ok = <T>(data: T, cors: Cors) => json({ ok: true, data }, 200, cors);
const fail = (error: string, status: number, cors: Cors) =>
  json({ ok: false, error }, status, cors);

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// ===== 抑制名單 =====

export type SuppressionReason = 'rejected' | 'bounce' | 'complaint';

/**
 * 信箱的比對鍵：抑制名單、節流桶、拒收 token 與資料列共用。去掉 local part
 * 的 `+tag`，同一個收件匣的別名算同一個。固定前綴讓它不等於信箱的一般
 * SHA-256；前綴或正規化一改，既有的抑制紀錄全部對不上。
 */
export const emailHash = (email: string) => {
  const normalized = email
    .trim()
    .toLowerCase()
    .replace(/\+[^@]*(?=@)/, '');
  return sha256Hex(`eternity:mail-address:v1:${normalized}`);
};

function suppressionInsert(
  db: D1Database,
  hash: string,
  reason: SuppressionReason
): D1PreparedStatement {
  return db
    .prepare(
      'INSERT OR IGNORE INTO uep_mail_suppressions (email_hash, reason, created_at) VALUES (?, ?, ?)'
    )
    .bind(hash, reason, new Date().toISOString());
}

/** 把信箱列入抑制名單；已在名單內時保留原本的原因與時間 */
export async function suppressEmail(
  db: D1Database,
  email: string,
  reason: SuppressionReason
): Promise<void> {
  await suppressionInsert(db, await emailHash(email), reason).run();
}

/** 同一信箱雜湊的 pending 與 active 列改為退訂 */
function unsubscribeHashStatement(
  db: D1Database,
  hash: string,
  now: string
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE uep_subscriptions
       SET status = 'unsubscribed', verify_token_hash = NULL, verify_expires_at = NULL, updated_at = ?
       WHERE email_hash = ? AND status IN ('pending', 'active')`
    )
    .bind(now, hash);
}

/**
 * 寄信服務回報的退信或投訴：列入抑制名單，同時讓該信箱的訂閱離開 active，
 * 讀者才能改訂其他信箱。重複呼叫結果不變。
 */
export async function suppressReported(
  db: D1Database,
  email: string,
  reason: Exclude<SuppressionReason, 'rejected'>
): Promise<void> {
  const hash = await emailHash(email);
  await db.batch([
    suppressionInsert(db, hash, reason),
    unsubscribeHashStatement(db, hash, new Date().toISOString()),
  ]);
}

async function isSuppressed(db: D1Database, hash: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS ok FROM uep_mail_suppressions WHERE email_hash = ?')
    .bind(hash)
    .first();
  return row !== null;
}

// ===== 退訂 token =====

const unsubscribePayload = (userId: number, email: string) =>
  new TextEncoder().encode(`${userId}:${email.toLowerCase()}`);

/** 無狀態的退訂 token，綁定帳號與訂閱信箱；信箱改了即失效 */
export async function issueUnsubscribeToken(
  env: SecretEnv,
  userId: number,
  email: string
): Promise<string | null> {
  const key = await purposeKey(env, UNSUBSCRIBE_PURPOSE);
  if (!key) return null;
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    unsubscribePayload(userId, email)
  );
  return `${userId}.${base64Url(new Uint8Array(signature))}`;
}

// ===== 拒收 token =====

const rejectPayload = (hash: string) => new TextEncoder().encode(hash);

/** 無狀態、不過期；放在寄給尚未驗證信箱的信裡 */
export async function issueRejectToken(
  env: SecretEnv,
  email: string
): Promise<string | null> {
  const key = await purposeKey(env, REJECT_PURPOSE);
  if (!key) return null;
  const hash = await emailHash(email);
  const signature = await crypto.subtle.sign('HMAC', key, rejectPayload(hash));
  return `r.${hash}.${base64Url(new Uint8Array(signature))}`;
}

// ===== 讀者端點 =====

interface Reader {
  id: number;
  username: string;
  alias: string | null;
  email: string | null;
}

/** token 只證明簽章與角色，停用與刪除的帳號要另外查 */
async function activeReader(
  request: Request,
  env: Env
): Promise<Reader | null> {
  const payload = await requireReaderJwt(request, env);
  if (!payload) return null;
  return env.CONTENT_DB.prepare(
    'SELECT id, username, alias, email FROM uep_users WHERE username = ? AND is_active = 1 AND deleted_at IS NULL'
  )
    .bind(payload.sub)
    .first<Reader>();
}

function findSubscription(
  db: D1Database,
  userId: number
): Promise<UepSubscriptionRow | null> {
  return db
    .prepare('SELECT * FROM uep_subscriptions WHERE user_id = ?')
    .bind(userId)
    .first<UepSubscriptionRow>();
}

async function activeElsewhere(
  db: D1Database,
  hash: string,
  userId: number
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 AS ok FROM uep_subscriptions WHERE email_hash = ? AND status = 'active' AND user_id != ?"
    )
    .bind(hash, userId)
    .first();
  return row !== null;
}

/** 只收可列印 ASCII 的一般信箱；回傳小寫，不合法回 null */
async function readEmail(request: Request): Promise<string | null> {
  const body = (await request.json().catch(() => null)) as {
    email?: unknown;
  } | null;
  return parseEmail(body?.email);
}

/** 驗證並正規化單一信箱字串；不合法回 null */
export function parseEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  // 轉小寫之前檢查：部分非 ASCII 字元轉小寫後會變成 ASCII
  if (raw.length > EMAIL_MAX_LENGTH || !/^[!-~]+$/.test(raw)) return null;
  const email = raw.toLowerCase();
  // 角括號與分隔符號會讓寄信服務把一個字串解讀成別的收件人
  if (!EMAIL_RE.test(email) || /[<>(),;:"]/.test(email)) return null;
  const [local, domain] = email.split('@');
  // 每一段都要有內容：擋掉開頭、結尾與連續的點
  if (local.split('.').includes('') || domain.split('.').includes('')) {
    return null;
  }
  // 去掉別名標記後仍要有帳號名稱
  if (local.startsWith('+')) return null;
  return email;
}

/** 組出驗證信並寄出；缺站台網址或簽章金鑰時視為未寄出 */
async function sendVerification(
  env: Env,
  mailer: Mailer,
  request: Request,
  account: string,
  email: string,
  token: string,
  tokenHash: string
): Promise<boolean> {
  const site = env.UEP_SITE_URL?.replace(/\/+$/, '');
  const rejectToken = await issueRejectToken(env, email);
  if (!site || !rejectToken) return false;

  const verifyUrl = `${site}/subscription/verify?token=${token}`;
  const apiOrigin =
    trimOrigin(env.API_PUBLIC_URL) ?? new URL(request.url).origin;
  const oneClickUrl = `${apiOrigin}/api/uep/subscription/unsubscribe?token=${rejectToken}`;
  // 收件人不一定是申請的人：註明帳號，並給一個拒收的入口
  const rejectUrl = `${site}/subscription/unsubscribe?token=${rejectToken}`;
  const who = `帳號「${account}」申請以這個信箱訂閱 U.E.P 更新通知。`;
  const line = '請開啟下面的連結完成訂閱，連結 48 小時內有效。';
  return mailer.send({
    to: email,
    subject: '確認訂閱 U.E.P 更新通知',
    text: `${who}\n${line}\n\n${verifyUrl}\n\n這不是我：${rejectUrl}\n`,
    html: `<p>${escapeHtml(who)}</p>\n<p>${line}</p>\n<p><a href="${verifyUrl}">確認訂閱</a></p>\n<p><a href="${rejectUrl}">這不是我</a></p>`,
    headers: {
      'List-Unsubscribe': `<${oneClickUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    idempotencyKey: `verify/${tokenHash}`,
  });
}

async function handleSubscribe(
  request: Request,
  env: Env,
  reader: Reader,
  mailer: Mailer,
  cors: Cors
): Promise<Response> {
  const email = await readEmail(request);
  if (!email) return fail('invalid_email', 400, cors);

  const db = env.CONTENT_DB;
  const current = await findSubscription(db, reader.id);
  const sameEmail = current?.email === email;
  const kept = (address: string) =>
    ok({ status: 'active', email: address, mailSent: false }, cors);
  // 啟用中的訂閱不接受改信箱；不寫入也不扣任何額度
  if (current?.status === 'active' && !sameEmail) return kept(current.email);

  const hash = await emailHash(email);
  const suppressed = await isSuppressed(db, hash);
  if (!suppressed && current?.status === 'active') return kept(email);

  // 被抑制的請求同樣計數，409 不能拿來無限次查名單
  const ip = clientIp(request);
  const verdict = await checkSubscriptionMailThrottle(
    db,
    ip ? normalizeIp(ip) : null,
    reader.id
  );
  if (verdict.limited) {
    return fail('rate_limited', 429, {
      ...cors,
      'Retry-After': String(verdict.retryAfter),
      // 前台跨來源呼叫，未列出的回應標頭讀不到
      'Access-Control-Expose-Headers': 'Retry-After',
    });
  }
  if (suppressed) return fail('suppressed', 409, cors);

  /* 其他帳號已啟用的信箱不寄驗證信，也不扣收件信箱與全站額度。這兩種與
     額度擋下都回 200 加 mailSent:false，不回 429。 */
  const allowed =
    !(await activeElsewhere(db, hash, reader.id)) &&
    (await consumeVerificationQuota(db, hash));
  const pending = { status: 'pending', email, mailSent: false };
  // 沒有新信可寄時不換 token，已寄到信箱的連結要繼續有效
  if (!allowed && sameEmail && current?.status === 'pending') {
    return ok(pending, cors);
  }

  const token = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(token);
  const now = new Date();
  const timestamp = now.toISOString();
  /* 條件寫在陳述式上，以寫入當下的資料為準：抑制名單內的信箱不寫入，
     啟用中的訂閱不覆寫。 */
  const written = await db
    .prepare(
      `INSERT INTO uep_subscriptions
         (user_id, email, email_hash, status, verify_token_hash, verify_expires_at, verified_at, consented_at, updated_at)
       SELECT ?1, ?2, ?6, 'pending', ?3, ?4, NULL, ?5, ?5
       WHERE NOT EXISTS (SELECT 1 FROM uep_mail_suppressions WHERE email_hash = ?6)
       ON CONFLICT(user_id) DO UPDATE SET
         email = ?2, email_hash = ?6, status = 'pending', verify_token_hash = ?3,
         verify_expires_at = ?4, verified_at = NULL, consented_at = ?5, updated_at = ?5
       WHERE uep_subscriptions.status != 'active'`
    )
    .bind(
      reader.id,
      email,
      tokenHash,
      new Date(now.getTime() + VERIFY_TTL_MS).toISOString(),
      timestamp,
      hash
    )
    .run();
  if (written.meta.changes === 0) {
    if (await isSuppressed(db, hash)) return fail('suppressed', 409, cors);
    const latest = await findSubscription(db, reader.id);
    return kept(latest?.email ?? email);
  }
  if (!allowed) return ok(pending, cors);

  const mailSent = await sendVerification(
    env,
    mailer,
    request,
    reader.alias || reader.username,
    email,
    token,
    tokenHash
  );
  return ok({ ...pending, mailSent }, cors);
}

const UNSUBSCRIBE_SQL = `UPDATE uep_subscriptions
  SET status = 'unsubscribed', verify_token_hash = NULL, verify_expires_at = NULL, updated_at = ?1
  WHERE user_id = ?2 AND status IN ('pending', 'active')`;

/** 讀者自行取消；不進抑制名單 */
async function cancelSubscription(
  db: D1Database,
  userId: number
): Promise<void> {
  await db
    .prepare(UNSUBSCRIBE_SQL)
    .bind(new Date().toISOString(), userId)
    .run();
}

/**
 * 收件人拒收：同一信箱的訂閱一併退訂，不需要找得到資料列。這個信箱沒有
 * 任何驗證過的紀錄時，另外列入抑制名單；驗證過的本人之後仍可重新訂閱。
 * 判斷依 `verified_at`（退訂不清除），重複送出同一個 token 結果不變。
 */
async function rejectAddress(db: D1Database, hash: string): Promise<void> {
  const now = new Date().toISOString();
  await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO uep_mail_suppressions (email_hash, reason, created_at)
         SELECT ?1, 'rejected', ?2
         WHERE NOT EXISTS
           (SELECT 1 FROM uep_subscriptions WHERE email_hash = ?1 AND verified_at IS NOT NULL)`
      )
      .bind(hash, now),
    unsubscribeHashStatement(db, hash, now),
  ]);
}

// ===== 匿名端點 =====

/** 依 Content-Type 取出 body 裡的 token；讀不出來回 null */
async function bodyToken(request: Request): Promise<string | null> {
  const type = request.headers.get('Content-Type') ?? '';
  try {
    if (/form-urlencoded|multipart\/form-data/i.test(type)) {
      const value = (await request.formData()).get('token');
      return typeof value === 'string' ? value : null;
    }
    const body = (await request.json()) as { token?: unknown } | null;
    return typeof body?.token === 'string' ? body.token : null;
  } catch {
    return null;
  }
}

async function handleVerify(
  request: Request,
  env: Env,
  cors: Cors
): Promise<Response> {
  const token = await bodyToken(request);
  if (!token) return fail('invalid_token', 400, cors);

  const db = env.CONTENT_DB;
  const tokenHash = await sha256Hex(token);
  const now = new Date().toISOString();
  // 條件寫在 UPDATE 上：並行的請求只有一個能用掉 token
  const result = await db
    .prepare(
      `UPDATE uep_subscriptions
       SET status = 'active', verify_token_hash = NULL, verify_expires_at = NULL,
           verified_at = ?1, updated_at = ?1
       WHERE verify_token_hash = ?2 AND status = 'pending' AND verify_expires_at > ?1
         AND user_id IN (SELECT id FROM uep_users WHERE is_active = 1 AND deleted_at IS NULL)
         AND email_hash NOT IN (SELECT email_hash FROM uep_mail_suppressions)`
    )
    .bind(now, tokenHash)
    .run();
  if (result.meta.changes > 0) return ok({ status: 'active' }, cors);

  const expired = await db
    .prepare(
      'SELECT 1 AS ok FROM uep_subscriptions WHERE verify_token_hash = ? AND verify_expires_at <= ?'
    )
    .bind(tokenHash, now)
    .first();
  return fail(expired ? 'expired_token' : 'invalid_token', 400, cors);
}

async function handleUnsubscribe(
  request: Request,
  env: Env,
  cors: Cors
): Promise<Response> {
  // 信箱服務商的一鍵退訂把 token 放在網址、body 另有固定內容
  const token =
    new URL(request.url).searchParams.get('token') ??
    (await bodyToken(request));
  const rejection = token ? REJECT_TOKEN_PATTERN.exec(token) : null;
  if (rejection) return handleReject(env, rejection[1], rejection[2], cors);
  const match = token ? UNSUBSCRIBE_TOKEN_PATTERN.exec(token) : null;
  if (!match) return fail('invalid_token', 400, cors);

  const userId = Number(match[1]);
  const key = await purposeKey(env, UNSUBSCRIBE_PURPOSE);
  if (!key) return fail('subscription_unavailable', 503, cors);
  const row = await findSubscription(env.CONTENT_DB, userId);
  // 沒有資料列時也做一次 HMAC 比對
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    fromBase64Url(match[2]),
    unsubscribePayload(userId, row?.email ?? '')
  );
  if (!row || !valid) return fail('invalid_token', 400, cors);

  /* 收到 token 的是信箱本人：同一收件匣在其他帳號的訂閱一併退訂。
     比對信箱：驗章後這個帳號改了信箱就整個不動。 */
  await env.CONTENT_DB.prepare(
    `UPDATE uep_subscriptions
     SET status = 'unsubscribed', verify_token_hash = NULL, verify_expires_at = NULL, updated_at = ?1
     WHERE email_hash = ?2 AND status IN ('pending', 'active')
       AND EXISTS (SELECT 1 FROM uep_subscriptions WHERE user_id = ?3 AND email = ?4)`
  )
    .bind(new Date().toISOString(), row.email_hash, userId, row.email)
    .run();
  return ok({ status: 'unsubscribed' }, cors);
}

async function handleReject(
  env: Env,
  hash: string,
  signature: string,
  cors: Cors
): Promise<Response> {
  const key = await purposeKey(env, REJECT_PURPOSE);
  if (!key) return fail('subscription_unavailable', 503, cors);
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    fromBase64Url(signature),
    rejectPayload(hash)
  );
  if (!valid) return fail('invalid_token', 400, cors);

  await rejectAddress(env.CONTENT_DB, hash);
  return ok({ status: 'unsubscribed' }, cors);
}

/** 信件軟體直接開啟一鍵退訂的網址時，轉到前台頁面由按鈕發 POST */
function redirectToUnsubscribePage(
  request: Request,
  env: Env,
  cors: Cors
): Response {
  const site = env.UEP_SITE_URL?.replace(/\/+$/, '');
  if (!site) return fail('subscription_unavailable', 503, cors);
  const token = new URL(request.url).searchParams.get('token') ?? '';
  return new Response(null, {
    status: 302,
    headers: {
      ...cors,
      Location: `${site}/subscription/unsubscribe?token=${encodeURIComponent(token)}`,
      'Cache-Control': 'private, no-store',
    },
  });
}

// ===== 路由分派 =====

async function dispatch(
  path: string,
  method: string,
  request: Request,
  env: Env,
  cors: Cors,
  mailer: Mailer
): Promise<Response | null> {
  if (path === '/api/uep/subscription/verify' && method === 'POST') {
    return handleVerify(request, env, cors);
  }
  if (path === '/api/uep/subscription/unsubscribe') {
    if (method === 'POST') return handleUnsubscribe(request, env, cors);
    if (method === 'GET') return redirectToUnsubscribePage(request, env, cors);
    return null;
  }
  if (path !== '/api/uep/subscription') return null;
  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') return null;

  const reader = await activeReader(request, env);
  if (!reader) return fail('Unauthorized', 401, cors);

  if (method === 'POST') {
    return handleSubscribe(request, env, reader, mailer, cors);
  }
  if (method === 'DELETE') {
    await cancelSubscription(env.CONTENT_DB, reader.id);
    return ok({ status: 'unsubscribed' }, cors);
  }
  const row = await findSubscription(env.CONTENT_DB, reader.id);
  const suppressed =
    row !== null && (await isSuppressed(env.CONTENT_DB, row.email_hash));
  return ok(
    {
      status: suppressed ? 'suppressed' : (row?.status ?? 'none'),
      email: row?.email ?? null,
      suggestedEmail: reader.email ?? null,
    },
    cors
  );
}

/** 無匹配時回傳 null（交回主路由繼續） */
export async function handleSubscriptionRoutes(
  path: string,
  method: string,
  request: Request,
  env: Env,
  cors: Cors,
  mailer: Mailer = createMailer(env)
): Promise<Response | null> {
  try {
    return await dispatch(path, method, request, env, cors, mailer);
  } catch (err) {
    // Worker 先於 migration 部署時資料表還不存在
    if (
      isMissingTable(err, 'uep_subscriptions') ||
      isMissingTable(err, 'uep_mail_suppressions')
    ) {
      return fail('subscription_unavailable', 503, cors);
    }
    throw err;
  }
}
