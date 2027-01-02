/**
 * Resend 的退信、投訴與抑制事件 — POST /api/webhooks/resend
 *
 * 匿名端點，身分以簽章驗證（Svix 格式）：對 `{svix-id}.{svix-timestamp}.{原始
 * body}` 做 HMAC-SHA256，金鑰為 signing secret 去掉 `whsec_` 後的 base64 解碼
 * 值。沒有設定 `RESEND_WEBHOOK_SECRET` 時一律拒絕。
 *
 * 帳號下所有的信（其他環境、主站聯絡表單）都會送到每一個 webhook，只處理
 * 標籤與本環境寄出的訂閱信相符的事件。驗章通過但不處理的事件回 200，寄信
 * 服務才不會重送；寫入失敗回非 2xx，讓它重送。
 *
 * log 不印信箱與事件內容。
 *
 * 操作須知：後台解除某信箱的限制只清本站名單。Resend 帳號的抑制名單要另外
 * 移除，否則驗證信仍寄不到，且會收到 `email.suppressed` 再次列入。
 */

import { timingSafeEqual } from './lobby-token';
import { isMissingMailTable } from './mail-delivery';
import { mailTags } from './mailer';
import { fromBase64Url } from './media-token';
import type { Env } from './types';
import { parseEmail, suppressReported } from './uep-subscription';

const SECRET_PREFIX = 'whsec_';
const MAX_BODY_BYTES = 64 * 1024;
/** 簽章時間與現在的最大差距（秒） */
const TOLERANCE_SECONDS = 5 * 60;
/* 簽章標頭來自匿名請求：限制長度與比對組數。一組 v1 簽章約 47 字元 */
const MAX_SIGNATURE_HEADER_LENGTH = 1024;
const MAX_SIGNATURES = 10;

type Cors = Record<string, string>;

function respond(status: number, cors: Cors): Response {
  const body =
    status === 200 ? { ok: true } : { ok: false, error: 'webhook_rejected' };
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

/** 讀出原始 body；超過上限回 null，不把整份讀進記憶體 */
async function readCapped(request: Request): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** 驗證簽章與時間；`body` 必須是收到的原始位元組 */
export async function verifyWebhookSignature(
  secret: string,
  headers: Headers,
  body: Uint8Array,
  nowMs: number = Date.now()
): Promise<boolean> {
  const id = headers.get('svix-id');
  const timestamp = headers.get('svix-timestamp');
  const signatures = headers.get('svix-signature');
  if (!id || !timestamp || !signatures || !/^\d{1,12}$/.test(timestamp)) {
    return false;
  }
  if (signatures.length > MAX_SIGNATURE_HEADER_LENGTH) return false;
  const age = Math.floor(nowMs / 1000) - Number(timestamp);
  if (Math.abs(age) > TOLERANCE_SECONDS) return false;

  const prefix = new TextEncoder().encode(`${id}.${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);

  const encodedKey = secret.startsWith(SECRET_PREFIX)
    ? secret.slice(SECRET_PREFIX.length)
    : secret;
  if (!encodedKey) return false;

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      'raw',
      fromBase64Url(encodedKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
  } catch {
    // secret 不是合法的 base64
    console.error('[webhook] RESEND_WEBHOOK_SECRET 格式錯誤');
    return false;
  }
  // 整份 body 只算一次，之後逐組比對字串
  const digest = await crypto.subtle.sign('HMAC', key, signed);
  const expected = `v1,${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
  // 標頭可能帶多組以空白分隔的簽章（換 secret 期間），任一組相符即可
  return signatures
    .split(' ', MAX_SIGNATURES)
    .some((entry) => timingSafeEqual(entry, expected));
}

interface WebhookEvent {
  type?: unknown;
  data?: {
    email_id?: unknown;
    to?: unknown;
    tags?: unknown;
    bounce?: { type?: unknown } | null;
  } | null;
}

/** 事件裡的標籤是鍵值物件；寄信 API 的 `{name, value}` 陣列形式一併接受 */
function tagValue(tags: unknown, name: string): unknown {
  if (Array.isArray(tags)) {
    return tags.find((tag) => tag?.name === name)?.value;
  }
  return (tags as Record<string, unknown> | null | undefined)?.[name];
}

/** 要寫進抑制名單的原因；不處理的事件回 null */
function suppressionReason(event: WebhookEvent): 'bounce' | 'complaint' | null {
  if (event.type === 'email.complained') return 'complaint';
  /* 地址已在寄信服務的帳號抑制名單上，這封沒有送出。造成抑制的退信可能來自
     本站收不到的事件（其他來源的信、webhook 設定之前） */
  if (event.type === 'email.suppressed') return 'bounce';
  // 只認永久退信；暫時性與無法判定的退信不列入
  if (
    event.type === 'email.bounced' &&
    event.data?.bounce?.type === 'Permanent'
  ) {
    return 'bounce';
  }
  return null;
}

/**
 * 這個事件的信是不是本環境寄出的訂閱信。`other`：標籤明確屬於別的環境或
 * 類別；`unknown`：缺標籤或形狀認不得。
 */
function ownership(env: Env, tags: unknown): 'ours' | 'other' | 'unknown' {
  const found = Object.entries(mailTags(env)).map(([name, expected]) => {
    const value = tagValue(tags, name);
    if (typeof value !== 'string') return 'unknown';
    return value === expected ? 'ours' : 'other';
  });
  if (found.includes('other')) return 'other';
  return found.includes('unknown') ? 'unknown' : 'ours';
}

/** 略過了可能該處理的事件；只記類型與原因 */
function warnSkipped(type: unknown, cause: 'tags' | 'recipients'): void {
  console.warn(`[webhook] 略過 ${String(type)}：無法辨識的 ${cause}`);
}

async function applyEvent(env: Env, event: WebhookEvent): Promise<void> {
  const reason = suppressionReason(event);
  const data = event.data;
  if (!reason || !data) return;
  const owner = ownership(env, data.tags);
  if (owner === 'unknown') warnSkipped(event.type, 'tags');
  if (owner !== 'ours') return;

  const recipients: unknown[] = Array.isArray(data.to) ? data.to : [];
  const emails = recipients.map(parseEmail).filter((email) => email !== null);
  if (emails.length === 0 || emails.length < recipients.length) {
    warnSkipped(event.type, 'recipients');
  }
  if (emails.length === 0) return;

  const db = env.CONTENT_DB;
  for (const email of emails) await suppressReported(db, email, reason);
  // 驗證信與測試信沒有寄送紀錄；通知信在原紀錄上記下原因，狀態不變
  if (typeof data.email_id === 'string') {
    await db
      .prepare(
        "UPDATE mail_deliveries SET error = ? WHERE provider_id = ? AND status = 'sent'"
      )
      .bind(reason, data.email_id)
      .run();
  }
}

async function receive(
  request: Request,
  env: Env,
  cors: Cors
): Promise<Response> {
  const secret = env.RESEND_WEBHOOK_SECRET;
  if (!secret) {
    console.warn('[webhook] 未設定 RESEND_WEBHOOK_SECRET，拒絕事件');
    return respond(401, cors);
  }
  const body = await readCapped(request);
  if (!body) return respond(413, cors);
  if (!(await verifyWebhookSignature(secret, request.headers, body))) {
    return respond(401, cors);
  }

  let event: unknown;
  try {
    event = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return respond(400, cors);
  }
  if (!event || typeof event !== 'object') return respond(400, cors);

  try {
    await applyEvent(env, event as WebhookEvent);
  } catch (err) {
    // Worker 先於 migration 部署時資料表還不存在
    if (isMissingMailTable(err)) return respond(503, cors);
    throw err;
  }
  return respond(200, cors);
}

/** 非本模組的路徑回 null（交回主路由繼續） */
export async function handleResendWebhookRoutes(
  path: string,
  request: Request,
  env: Env,
  cors: Cors
): Promise<Response | null> {
  if (path !== '/api/webhooks/resend' || request.method !== 'POST') return null;
  return receive(request, env, cors);
}
