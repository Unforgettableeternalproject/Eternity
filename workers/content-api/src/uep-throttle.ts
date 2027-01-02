/**
 * 認證節流（/api/uep/auth/register、/api/uep/auth/login、/api/auth/login），
 * 以及訂閱驗證信的寄送節流
 *
 * 取代原本「失敗時 setTimeout 200ms」的作法——那個延遲只拖慢單一連線，
 * 並行發出的請求各睡各的，字典攻擊完全不受影響；公開註冊更是連上限都沒有。
 *
 * 兩個維度同時生效：
 * - IP 維度：擋單一來源的洪水（含註冊灌庫）
 * - 帳號維度：擋分散 IP 對同一帳號的密碼嘗試，連續失敗達門檻即鎖定
 *
 * ⚠️ **先計數再判斷**，不可改成「先查詢，超限才不寫」。D1 的 read-then-write
 * 在並行下會讓 N 個同時到達的請求各自讀到同一個舊值、全部放行——那正是原本
 * 200ms 延遲失效的同一個原因。這裡的遞增與取值合併成單一 UPSERT ... RETURNING，
 * 由 D1 保證原子性。
 */

import type { Env } from './types';

/** 節流桶的一次計數結果 */
export interface ThrottleBucket {
  count: number;
  windowStart: number;
  lockedUntil: number | null;
}

/** 節流判定結果——`retryAfter` 為建議的 Retry-After 秒數 */
export interface ThrottleVerdict {
  limited: boolean;
  retryAfter: number;
  /** 觸發的桶，寫 log 用（不回給客戶端，避免洩漏是哪個維度擋的） */
  reason?: 'ip' | 'account';
}

/** 登入：同一 IP 的窗口長度與嘗試上限 */
const LOGIN_IP_WINDOW = 900; // 15 分鐘
const LOGIN_IP_LIMIT = 30;

/** 登入：同一帳號的窗口長度、連續失敗上限與鎖定時間 */
const LOGIN_ACCOUNT_WINDOW = 900;
const LOGIN_ACCOUNT_LIMIT = 5;
const LOGIN_ACCOUNT_LOCK = 900;

/** 註冊：同一 IP 的窗口長度與上限（比登入嚴，正常人不會連開帳號） */
const REGISTER_IP_WINDOW = 3600; // 1 小時
const REGISTER_IP_LIMIT = 5;

/** 管理員登入：同一 IP、以及同一 IP 對同一帳號的窗口與嘗試上限 */
const ADMIN_LOGIN_WINDOW = 900; // 15 分鐘
const ADMIN_LOGIN_IP_LIMIT = 30;
const ADMIN_LOGIN_PAIR_LIMIT = 5;

/** 訂閱驗證信：同一帳號、以及同一 IP 的窗口與上限 */
const SUBSCRIPTION_MAIL_WINDOW = 3600;
const SUBSCRIPTION_MAIL_ACCOUNT_LIMIT = 3;
const SUBSCRIPTION_MAIL_IP_LIMIT = 10;
export const SUBSCRIPTION_MAIL_ACCOUNT_DAILY_LIMIT = 5;

/** 訂閱驗證信：同一收件信箱、以及全站的每日上限（跨帳號與 IP 合計） */
const VERIFICATION_DAY_WINDOW = 24 * 3600;
export const VERIFICATION_RECIPIENT_DAILY_LIMIT = 3;
/** 免費寄信方案每日 100 封，其餘留給聯絡表單與通知信 */
export const VERIFICATION_SITE_DAILY_LIMIT = 40;
export const VERIFICATION_SITE_KEY = 'subscribe:site';
export const verificationRecipientKey = (emailHash: string) =>
  `subscribe:rcpt:${emailHash}`;

/** 登入頁轉送訪客 IP 用的標頭；簽章時間容許的誤差秒數 */
const FORWARDED_IP_HEADER = 'X-Eternity-Client-IP';
const FORWARDED_TS_HEADER = 'X-Eternity-Client-IP-Time';
const FORWARDED_SIG_HEADER = 'X-Eternity-Client-IP-Signature';
const FORWARDED_MAX_SKEW = 300;

/** 過期桶的保留時間——cron 清理超過此秒數未更新的紀錄 */
const BUCKET_TTL = 24 * 3600;

/**
 * 取得請求來源 IP。
 *
 * 正式環境一定有 `CF-Connecting-IP`（Cloudflare 自己蓋的，客戶端偽造不了）。
 * 本機 wrangler dev 沒有——此時回 null，IP 維度整個跳過，否則本機所有請求
 * 會共用同一個桶，開發時試幾次就被自己鎖住。帳號維度不受影響。
 */
export function clientIp(request: Request): string | null {
  const ip = request.headers.get('CF-Connecting-IP');
  return ip && ip.trim() ? ip.trim() : null;
}

const IPV4_PATTERN =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/**
 * 把來源位址正規化成節流用的鍵值；格式不合法回 null。
 *
 * IPv4 原樣保留。IPv6 取 /64 前綴：單一使用者通常分得到整段 /64，按完整位址
 * 計數等於換個位址就歸零。IPv4-mapped（`::ffff:a.b.c.d`）視同該 IPv4。
 */
export function normalizeIp(raw: string): string | null {
  const value = raw.trim();
  if (IPV4_PATTERN.test(value)) return value;

  const address = value.split('%')[0]; // 去掉 zone id
  if (!address.includes(':') || !/^[0-9a-f:.]+$/i.test(address)) return null;

  let canonical: string;
  try {
    // URL 解析器負責驗證、轉小寫，並把內嵌的 IPv4 改寫成十六進位群組
    canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }

  const [head, tail] = canonical.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];

  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    return groups
      .slice(6)
      .flatMap((group) => {
        const n = parseInt(group, 16);
        return [n >> 8, n & 0xff];
      })
      .join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** 驗證登入頁轉送的訪客 IP；沒帶或任一項不符都回 null */
async function forwardedIp(
  request: Request,
  secret: string,
  now: number
): Promise<string | null> {
  const ip = request.headers.get(FORWARDED_IP_HEADER);
  const ts = request.headers.get(FORWARDED_TS_HEADER);
  const sig = request.headers.get(FORWARDED_SIG_HEADER);
  if (ip === null && ts === null && sig === null) return null;

  const normalized = ip ? normalizeIp(ip) : null;
  if (
    normalized &&
    sig &&
    /^[0-9a-f]{64}$/.test(sig) &&
    Math.abs(now - Number(ts)) <= FORWARDED_MAX_SKEW
  ) {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      new Uint8Array(sig.match(/../g)!.map((h) => parseInt(h, 16))),
      new TextEncoder().encode(`login-ip:${Number(ts)}:${ip}`)
    );
    if (valid) return normalized;
  }

  console.warn(
    '[admin-login] 轉送的訪客 IP 驗證失敗（格式、時間或簽章不符），改用連線來源'
  );
  return null;
}

/**
 * 管理員登入的來源 IP（已正規化）。
 *
 * 後台登入頁是由 Pages 伺服器端呼叫本 Worker，`CF-Connecting-IP` 會是 Pages
 * 的出口位址，所有訪客共用同一個。登入頁因此另外附上訪客 IP，並以兩端共有的
 * JWT_SECRET 簽章；驗不過一律忽略，直接呼叫者無法藉此偽造來源。
 * 簽章端在 `apps/{root,uep}/src/lib/loginClientIp.ts`。
 */
export async function adminClientIp(
  request: Request,
  secret: string,
  now = Math.floor(Date.now() / 1000)
): Promise<string | null> {
  const forwarded = await forwardedIp(request, secret, now);
  if (forwarded) return forwarded;
  const direct = clientIp(request);
  return direct ? normalizeIp(direct) : null;
}

/**
 * 判斷是否為缺表錯誤。預設查節流表——它可能還沒 migrate（0027），
 * 缺表時一律放行，不讓認證整個掛掉。
 */
export function isMissingTable(
  err: unknown,
  table = 'uep_auth_throttle'
): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes(`no such table: ${table}`)
  );
}

/**
 * 原子地遞增一個桶並回傳遞增後的狀態。
 * 窗口過期時 count 重置為 1、window_start 換新，鎖定則一併解除。
 */
async function bump(
  db: D1Database,
  key: string,
  windowSec: number,
  now: number
): Promise<ThrottleBucket | null> {
  const expiry = now - windowSec;
  try {
    const row = await db
      .prepare(
        `INSERT INTO uep_auth_throttle (bucket_key, count, window_start, locked_until)
         VALUES (?1, 1, ?2, NULL)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE WHEN window_start < ?3 THEN 1 ELSE count + 1 END,
           window_start = CASE WHEN window_start < ?3 THEN ?2 ELSE window_start END,
           locked_until = CASE
             WHEN locked_until IS NOT NULL AND locked_until > ?2 THEN locked_until
             ELSE NULL
           END
         RETURNING count, window_start, locked_until`
      )
      .bind(key, now, expiry)
      .first<{
        count: number;
        window_start: number;
        locked_until: number | null;
      }>();
    if (!row) return null;
    return {
      count: row.count,
      windowStart: row.window_start,
      lockedUntil: row.locked_until,
    };
  } catch (err) {
    if (isMissingTable(err)) return null;
    throw err;
  }
}

/** 鎖定一個桶到指定時間 */
async function lock(db: D1Database, key: string, until: number): Promise<void> {
  try {
    await db
      .prepare(
        'UPDATE uep_auth_throttle SET locked_until = ? WHERE bucket_key = ?'
      )
      .bind(until, key)
      .run();
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
}

/** 清除一個桶（登入成功後解除該帳號的失敗累計） */
export async function clearBucket(db: D1Database, key: string): Promise<void> {
  try {
    await db
      .prepare('DELETE FROM uep_auth_throttle WHERE bucket_key = ?')
      .bind(key)
      .run();
  } catch (err) {
    if (!isMissingTable(err)) throw err;
  }
}

/** 帳號維度的桶鍵——大小寫不敏感，與 username 的 COLLATE NOCASE 對齊 */
export function accountKey(identifier: string): string {
  return `user:${identifier.trim().toLowerCase()}`;
}

/**
 * 登入前的節流檢查。呼叫即計入一次嘗試。
 *
 * 帳號維度在超過上限時直接鎖定，鎖定期間即使密碼正確也不放行——這是刻意的：
 * 攻擊進行中時，正確密碼多半也代表攻擊者已經猜到了。
 */
export async function checkLoginThrottle(
  db: D1Database,
  ip: string | null,
  identifier: string,
  now = Math.floor(Date.now() / 1000)
): Promise<ThrottleVerdict> {
  if (ip) {
    const bucket = await bump(db, `ip:${ip}:login`, LOGIN_IP_WINDOW, now);
    if (bucket && bucket.count > LOGIN_IP_LIMIT) {
      return {
        limited: true,
        retryAfter: Math.max(1, bucket.windowStart + LOGIN_IP_WINDOW - now),
        reason: 'ip',
      };
    }
  }

  if (!identifier) return { limited: false, retryAfter: 0 };

  const key = accountKey(identifier);
  const bucket = await bump(db, key, LOGIN_ACCOUNT_WINDOW, now);
  if (!bucket) return { limited: false, retryAfter: 0 };

  if (bucket.lockedUntil && bucket.lockedUntil > now) {
    return {
      limited: true,
      retryAfter: bucket.lockedUntil - now,
      reason: 'account',
    };
  }
  if (bucket.count > LOGIN_ACCOUNT_LIMIT) {
    const until = now + LOGIN_ACCOUNT_LOCK;
    await lock(db, key, until);
    return { limited: true, retryAfter: LOGIN_ACCOUNT_LOCK, reason: 'account' };
  }
  return { limited: false, retryAfter: 0 };
}

/** 管理員的「來源 IP＋帳號」桶鍵 */
function adminPairKey(ip: string, username: string): string {
  return `admin:${username.trim().toLowerCase()}|ip:${ip}`;
}

/**
 * 管理員登入前的節流檢查。呼叫即計入一次嘗試。
 *
 * 刻意不設跨 IP 的帳號鎖定：那會讓任何知道帳號的人把管理員鎖在外面。
 * 兩個桶都只靠固定窗口限制，窗口過期即自動解除，期間的重試不會延長限制。
 * 沒有來源 IP（本機開發）時整個跳過。
 */
export async function checkAdminLoginThrottle(
  db: D1Database,
  ip: string | null,
  username: string,
  now = Math.floor(Date.now() / 1000)
): Promise<ThrottleVerdict> {
  if (!ip) return { limited: false, retryAfter: 0 };

  const buckets: { key: string; limit: number; reason: 'ip' | 'account' }[] = [
    {
      key: `ip:${ip}:admin-login`,
      limit: ADMIN_LOGIN_IP_LIMIT,
      reason: 'ip',
    },
  ];
  if (username.trim()) {
    buckets.push({
      key: adminPairKey(ip, username),
      limit: ADMIN_LOGIN_PAIR_LIMIT,
      reason: 'account',
    });
  }

  for (const { key, limit, reason } of buckets) {
    const bucket = await bump(db, key, ADMIN_LOGIN_WINDOW, now);
    if (bucket && bucket.count > limit) {
      return {
        limited: true,
        retryAfter: Math.max(
          1,
          bucket.windowStart + ADMIN_LOGIN_WINDOW + 1 - now
        ),
        reason,
      };
    }
  }
  return { limited: false, retryAfter: 0 };
}

/**
 * 管理員登入成功後清掉「IP＋帳號」桶。
 * IP 總桶保留，否則持有任一有效帳號的人可以藉登入重置自己的 IP 上限。
 */
export async function clearAdminLoginThrottle(
  db: D1Database,
  ip: string | null,
  username: string
): Promise<void> {
  if (!ip) return;
  await clearBucket(db, adminPairKey(ip, username));
}

/** 註冊前的節流檢查（只有 IP 維度——帳號還不存在） */
export async function checkRegisterThrottle(
  db: D1Database,
  ip: string | null,
  now = Math.floor(Date.now() / 1000)
): Promise<ThrottleVerdict> {
  if (!ip) return { limited: false, retryAfter: 0 };
  const bucket = await bump(db, `ip:${ip}:register`, REGISTER_IP_WINDOW, now);
  if (bucket && bucket.count > REGISTER_IP_LIMIT) {
    return {
      limited: true,
      retryAfter: Math.max(1, bucket.windowStart + REGISTER_IP_WINDOW - now),
      reason: 'ip',
    };
  }
  return { limited: false, retryAfter: 0 };
}

/**
 * 寄訂閱驗證信前的來源與帳號節流。呼叫即計入一次嘗試，被某一層擋下時
 * 不再計入後面的層。
 */
export async function checkSubscriptionMailThrottle(
  db: D1Database,
  ip: string | null,
  userId: number,
  now = Math.floor(Date.now() / 1000)
): Promise<ThrottleVerdict> {
  const buckets: {
    key: string;
    limit: number;
    window: number;
    reason: 'ip' | 'account';
  }[] = [
    {
      key: `subscribe:uid:${userId}`,
      limit: SUBSCRIPTION_MAIL_ACCOUNT_LIMIT,
      window: SUBSCRIPTION_MAIL_WINDOW,
      reason: 'account',
    },
    {
      key: `subscribe:uid-day:${userId}`,
      limit: SUBSCRIPTION_MAIL_ACCOUNT_DAILY_LIMIT,
      window: VERIFICATION_DAY_WINDOW,
      reason: 'account',
    },
  ];
  if (ip) {
    buckets.unshift({
      key: `ip:${ip}:subscribe-mail`,
      limit: SUBSCRIPTION_MAIL_IP_LIMIT,
      window: SUBSCRIPTION_MAIL_WINDOW,
      reason: 'ip',
    });
  }

  for (const { key, limit, window, reason } of buckets) {
    const bucket = await bump(db, key, window, now);
    if (bucket && bucket.count > limit) {
      return {
        limited: true,
        retryAfter: Math.max(1, bucket.windowStart + window + 1 - now),
        reason,
      };
    }
  }
  return { limited: false, retryAfter: 0 };
}

/**
 * 收件信箱與全站兩層的額度檢查，呼叫即計入一次。信箱以雜湊為鍵。
 * 信箱層擋下時不計入全站，單一信箱耗不掉全站額度。
 */
export async function consumeVerificationQuota(
  db: D1Database,
  emailHash: string,
  now = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const recipient = await bump(
    db,
    verificationRecipientKey(emailHash),
    VERIFICATION_DAY_WINDOW,
    now
  );
  if (recipient && recipient.count > VERIFICATION_RECIPIENT_DAILY_LIMIT) {
    return false;
  }
  const site = await bump(
    db,
    VERIFICATION_SITE_KEY,
    VERIFICATION_DAY_WINDOW,
    now
  );
  if (site && site.count > VERIFICATION_SITE_DAILY_LIMIT) {
    console.warn('[subscription] 驗證信已達全站每日上限，本次未寄出');
    return false;
  }
  return true;
}

/** cron 清理：移除窗口早已過期的桶（鎖定中的保留） */
export async function purgeExpiredThrottleBuckets(
  env: Env,
  now = Math.floor(Date.now() / 1000)
): Promise<number> {
  try {
    const result = await env.CONTENT_DB.prepare(
      `DELETE FROM uep_auth_throttle
       WHERE window_start < ?1 AND (locked_until IS NULL OR locked_until < ?2)`
    )
      .bind(now - BUCKET_TTL, now)
      .run();
    return result.meta?.changes ?? 0;
  } catch (err) {
    if (isMissingTable(err)) return 0;
    throw err;
  }
}
