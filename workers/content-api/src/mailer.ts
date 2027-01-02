/**
 * 對外寄信（Resend REST API）
 *
 * `send` 只有在寄信服務確認收下時回 true；設定缺漏、被 test 白名單擋下或
 * 呼叫失敗一律回 false。log 不印收件人與服務端的回應內容。
 */

import type { Env } from './types';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
  /** 同一個 key 只能搭配同一份內容，服務端保留 24 小時 */
  idempotencyKey: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<boolean>;
}

export interface BatchItemResult {
  /** false：test 白名單擋下，沒有送給寄信服務 */
  allowed: boolean;
  id: string | null;
}

export type BatchResult =
  | { kind: 'accepted'; results: BatchItemResult[] }
  | { kind: 'not_configured' }
  /** status 為 null 表示連不上或逾時 */
  | { kind: 'error'; status: number | null; name: string | null };

export interface BatchMailer {
  /** 一次最多 100 封；任一封不合法時服務端整批退回。結果與輸入同序 */
  sendBatch(
    messages: MailMessage[],
    idempotencyKey: string
  ): Promise<BatchResult>;
}

/** 寄信用的環境判斷；test 旗標優先，收件白名單不因其他旗標失效 */
function mailEnvironment(
  env: Pick<Env, 'ETERNITY_TEST_ENV' | 'ETERNITY_DEV'>
): 'test' | 'dev' | 'production' {
  if (env.ETERNITY_TEST_ENV === 'true') return 'test';
  return env.ETERNITY_DEV === 'true' ? 'dev' : 'production';
}

/**
 * 寄出的每封信都帶的標籤。寄信服務的 webhook 會回帶，退信與投訴事件靠它
 * 認出是不是本環境寄出的訂閱信：同一個帳號下還有其他環境與其他用途的信。
 * 值只能用 ASCII 英數、底線與連字號。
 */
export function mailTags(
  env: Pick<Env, 'ETERNITY_TEST_ENV' | 'ETERNITY_DEV'>
): Record<string, string> {
  return {
    eternity_env: mailEnvironment(env),
    eternity_category: 'subscription',
  };
}

export type MailerEnv = Pick<
  Env,
  | 'RESEND_API_KEY'
  | 'MAIL_FROM'
  | 'MAIL_TEST_ALLOWLIST'
  | 'ETERNITY_TEST_ENV'
  | 'ETERNITY_DEV'
>;

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const RESEND_BATCH_ENDPOINT = 'https://api.resend.com/emails/batch';
const SEND_TIMEOUT_MS = 10_000;
const BATCH_TIMEOUT_MS = 20_000;

function isAllowedInTest(env: MailerEnv, to: string): boolean {
  return (env.MAIL_TEST_ALLOWLIST ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .includes(to.toLowerCase());
}

export function createMailer(
  env: MailerEnv,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init)
): Mailer & BatchMailer {
  const post = (
    endpoint: string,
    body: unknown,
    idempotencyKey: string,
    timeoutMs: number
  ) =>
    fetchImpl(endpoint, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
        'User-Agent': 'eternity-content-api',
      },
      body: JSON.stringify(body),
    });

  const payload = (message: MailMessage) => ({
    from: env.MAIL_FROM,
    to: [message.to],
    subject: message.subject,
    text: message.text,
    html: message.html,
    ...(message.headers ? { headers: message.headers } : {}),
    tags: Object.entries(mailTags(env)).map(([name, value]) => ({
      name,
      value,
    })),
  });

  return {
    async sendBatch(messages, idempotencyKey) {
      if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
        console.warn('[mailer] 未寄出：缺 RESEND_API_KEY 或 MAIL_FROM');
        return { kind: 'not_configured' };
      }
      const isTest = mailEnvironment(env) === 'test';
      const allowed = messages.map(
        (message) => !isTest || isAllowedInTest(env, message.to)
      );
      const outgoing = messages.filter((_, i) => allowed[i]);
      let ids: Array<string | null> = [];
      if (outgoing.length > 0) {
        try {
          const res = await post(
            RESEND_BATCH_ENDPOINT,
            outgoing.map(payload),
            idempotencyKey,
            BATCH_TIMEOUT_MS
          );
          const body = (await res.json().catch(() => null)) as {
            name?: unknown;
            data?: Array<{ id?: unknown }>;
          } | null;
          if (!res.ok) {
            // 只取錯誤代碼；服務端的訊息可能含收件信箱
            const name =
              typeof body?.name === 'string' && /^[a-z_]{1,64}$/.test(body.name)
                ? body.name
                : null;
            console.warn(
              `[mailer] 批次寄信失敗：HTTP ${res.status} ${name ?? ''}`
            );
            return { kind: 'error', status: res.status, name };
          }
          ids = outgoing.map((_, i) => {
            const id = body?.data?.[i]?.id;
            return typeof id === 'string' ? id : null;
          });
        } catch {
          console.warn('[mailer] 批次寄信失敗：無法連到寄信服務');
          return { kind: 'error', status: null, name: null };
        }
      }
      let next = 0;
      return {
        kind: 'accepted',
        results: allowed.map((ok) => ({
          allowed: ok,
          id: ok ? ids[next++] : null,
        })),
      };
    },

    async send(message) {
      const isTest = mailEnvironment(env) === 'test';
      if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
        // 本機沒有寄信設定時印出內文，供手動開啟其中的連結
        if (mailEnvironment(env) === 'dev') {
          console.log(`[mailer] 未寄出，信件內文：\n${message.text}`);
        } else {
          console.warn('[mailer] 未寄出：缺 RESEND_API_KEY 或 MAIL_FROM');
        }
        return false;
      }
      if (isTest && !isAllowedInTest(env, message.to)) return false;

      try {
        const res = await post(
          RESEND_ENDPOINT,
          payload(message),
          message.idempotencyKey,
          SEND_TIMEOUT_MS
        );
        if (!res.ok) console.warn(`[mailer] 寄信失敗：HTTP ${res.status}`);
        return res.ok;
      } catch {
        console.warn('[mailer] 寄信失敗：無法連到寄信服務');
        return false;
      }
    },
  };
}
