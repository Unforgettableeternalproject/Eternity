/**
 * 更新通知訂閱的 API 用戶端
 *
 * 純函式：token 由呼叫端傳入，結果以判別聯集回傳；session 失效的後續處理
 * 由呼叫端負責。
 */

import { getApiBase } from '../lib/apiBase';

export type SubscriptionStatus =
  | 'none'
  | 'pending'
  | 'active'
  | 'unsubscribed'
  | 'suppressed';

export interface SubscriptionInfo {
  status: SubscriptionStatus;
  email: string | null;
  suggestedEmail: string | null;
}

export interface SubscribeReply {
  status: 'pending' | 'active';
  email: string;
  mailSent: boolean;
}

export type SubscriptionError =
  | 'unauthorized'
  | 'invalid_email'
  | 'rate_limited'
  | 'suppressed'
  | 'unavailable'
  | 'invalid_token'
  | 'expired_token'
  | 'network'
  | 'unknown';

export type SubscriptionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: SubscriptionError; retryAfter?: number };

const PATH = '/api/uep/subscription';
const TIMEOUT_MS = 15_000;

const STATUS_ERRORS: Record<number, SubscriptionError> = {
  401: 'unauthorized',
  409: 'suppressed',
  429: 'rate_limited',
  503: 'unavailable',
};

/** 400 回應只認這幾個錯誤碼 */
const BODY_ERRORS: readonly SubscriptionError[] = [
  'invalid_email',
  'invalid_token',
  'expired_token',
];

async function request<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<SubscriptionResult<T>> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const abort = new globalThis.AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);

  let res: Response;
  let json: { ok?: boolean; data?: T; error?: string } | null = null;
  try {
    res = await fetch(`${getApiBase()}${path}`, {
      method,
      headers,
      signal: abort.signal,
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
    });
    try {
      json = await res.json();
    } catch {
      // 非 JSON 回應只憑狀態碼判斷；讀到一半逾時則視為網路錯誤
      if (abort.signal.aborted) return { ok: false, error: 'network' };
    }
  } catch {
    return { ok: false, error: 'network' };
  } finally {
    clearTimeout(timer);
  }

  if (res.ok && json && json.ok !== false) {
    return { ok: true, data: (json.data ?? json) as T };
  }

  const error =
    STATUS_ERRORS[res.status] ??
    BODY_ERRORS.find((code) => code === json?.error) ??
    'unknown';
  const retryAfter = Number(res.headers.get('Retry-After'));
  return {
    ok: false,
    error,
    ...(error === 'rate_limited' && retryAfter > 0 ? { retryAfter } : {}),
  };
}

export function fetchSubscription(token: string) {
  return request<SubscriptionInfo>('GET', PATH, { token });
}

export function requestSubscription(token: string, email: string) {
  return request<SubscribeReply>('POST', PATH, { token, body: { email } });
}

export function cancelSubscription(token: string) {
  return request<{ status: 'unsubscribed' }>('DELETE', PATH, { token });
}

export function verifySubscription(linkToken: string) {
  return request<{ status: 'active' }>('POST', `${PATH}/verify`, {
    body: { token: linkToken },
  });
}

export function unsubscribeByLink(linkToken: string) {
  return request<{ status: 'unsubscribed' }>('POST', `${PATH}/unsubscribe`, {
    body: { token: linkToken },
  });
}
