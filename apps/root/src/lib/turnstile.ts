/* global AbortSignal */
import { TURNSTILE_ACTION } from './turnstileShared';

const SITEVERIFY_URL =
  'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TOKEN_LENGTH = 2048;
const SITEVERIFY_TIMEOUT_MS = 10_000;

export interface TurnstileConfig {
  siteKey: string;
  secretKey: string;
}

export type TurnstileResult =
  | 'passed'
  | 'VERIFICATION_REQUIRED'
  | 'VERIFICATION_FAILED';

function readValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 是否啟用 Turnstile 的唯一判斷：site key 與 secret key 都有才啟用。
 * 只有其中一個時回傳 null，避免表單無法送出或只顯示元件卻未驗證。
 */
export function getTurnstileConfig(
  runtimeEnv: Record<string, unknown> | undefined
): TurnstileConfig | null {
  const siteKey =
    readValue(runtimeEnv?.TURNSTILE_SITE_KEY) ||
    readValue(import.meta.env.TURNSTILE_SITE_KEY);
  const secretKey =
    readValue(runtimeEnv?.TURNSTILE_SECRET_KEY) ||
    readValue(import.meta.env.TURNSTILE_SECRET_KEY);
  return siteKey && secretKey ? { siteKey, secretKey } : null;
}

interface VerifyOptions {
  config: TurnstileConfig | null;
  token: unknown;
  remoteIp: string | null;
  /** 本次請求的主機名，需與驗證回應一致 */
  hostname: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/** 向 siteverify 驗證 token；任何無法確認通過的情況一律拒絕，不拋出例外 */
export async function verifyTurnstile({
  config,
  token,
  remoteIp,
  hostname,
  // Workers 的 fetch 不能脫離全域物件呼叫，所以包一層
  fetchFn = (input, init) => fetch(input, init),
  timeoutMs = SITEVERIFY_TIMEOUT_MS,
}: VerifyOptions): Promise<TurnstileResult> {
  if (!config) return 'passed';

  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) {
    return 'VERIFICATION_REQUIRED';
  }

  const body = new URLSearchParams({
    secret: config.secretKey,
    response: token,
  });
  if (remoteIp) body.set('remoteip', remoteIp);

  try {
    const response = await fetchFn(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      console.error('Turnstile siteverify error, status:', response.status);
      return 'VERIFICATION_FAILED';
    }

    const result = (await response.json()) as {
      success?: unknown;
      action?: unknown;
      hostname?: unknown;
      'error-codes'?: unknown;
    } | null;

    if (result?.success !== true) {
      console.error(
        'Turnstile rejected, status:',
        response.status,
        'error-codes:',
        result?.['error-codes']
      );
      return 'VERIFICATION_FAILED';
    }
    if (result.action !== TURNSTILE_ACTION) {
      console.error(
        'Turnstile action mismatch, expected:',
        TURNSTILE_ACTION,
        'actual:',
        result.action
      );
      return 'VERIFICATION_FAILED';
    }
    if (result.hostname !== hostname) {
      console.error(
        'Turnstile hostname mismatch, expected:',
        hostname,
        'actual:',
        result.hostname
      );
      return 'VERIFICATION_FAILED';
    }
    return 'passed';
  } catch (error) {
    console.error(
      'Turnstile siteverify request failed:',
      error instanceof Error ? error.name : 'unknown'
    );
    return 'VERIFICATION_FAILED';
  }
}
