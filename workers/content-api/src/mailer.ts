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

export type MailerEnv = Pick<
  Env,
  | 'RESEND_API_KEY'
  | 'MAIL_FROM'
  | 'MAIL_TEST_ALLOWLIST'
  | 'ETERNITY_TEST_ENV'
  | 'ETERNITY_DEV'
>;

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

function isAllowedInTest(env: MailerEnv, to: string): boolean {
  return (env.MAIL_TEST_ALLOWLIST ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .includes(to.toLowerCase());
}

export function createMailer(
  env: MailerEnv,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init)
): Mailer {
  return {
    async send(message) {
      const isTest = env.ETERNITY_TEST_ENV === 'true';
      if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
        // 本機沒有寄信設定時印出內文，供手動開啟其中的連結
        if (env.ETERNITY_DEV === 'true' && !isTest) {
          console.log(`[mailer] 未寄出，信件內文：\n${message.text}`);
        } else {
          console.warn('[mailer] 未寄出：缺 RESEND_API_KEY 或 MAIL_FROM');
        }
        return false;
      }
      if (isTest && !isAllowedInTest(env, message.to)) return false;

      try {
        const res = await fetchImpl(RESEND_ENDPOINT, {
          method: 'POST',
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': message.idempotencyKey,
            'User-Agent': 'eternity-content-api',
          },
          body: JSON.stringify({
            from: env.MAIL_FROM,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            html: message.html,
            ...(message.headers ? { headers: message.headers } : {}),
          }),
        });
        if (!res.ok) console.warn(`[mailer] 寄信失敗：HTTP ${res.status}`);
        return res.ok;
      } catch {
        console.warn('[mailer] 寄信失敗：無法連到寄信服務');
        return false;
      }
    },
  };
}
