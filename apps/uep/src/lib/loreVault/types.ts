/** Lore Vault 登入鎖定管理：同源 API 與後台頁面共用的型別 */

export const LOGIN_RESULTS = [
  'success',
  'bad_credentials',
  'locked',
  'no_account',
  'unlock',
] as const;

export type LoginResult = (typeof LOGIN_RESULTS)[number];

export interface LockState {
  locked: boolean;
  locked_at: string | null;
  failures: number;
  failure_day: string | null;
  remaining: number;
  max_failures: number;
}

export interface LoginLogItem {
  seq: number;
  at: string;
  ip: string;
  /** 登入時輸入的任意字串；主機指令解鎖的紀錄為 null */
  username: string | null;
  result: string;
}

export interface LoginLogData {
  lock: LockState;
  items: LoginLogItem[];
  has_more: boolean;
  testMode: boolean;
}

export interface UnlockData {
  was_locked: boolean;
  lock: LockState;
}

export type LoreVaultErrorCode =
  | 'method_not_allowed'
  | 'cross_origin'
  | 'unsupported_media_type'
  | 'unauthenticated'
  | 'forbidden'
  | 'server_misconfigured'
  | 'not_configured'
  | 'test_mode'
  | 'invalid_operator'
  | 'invalid_request'
  | 'unlock_rate_limited'
  | 'unlock_daily_limit_reached'
  | 'unlock_remote_disabled'
  | 'upstream_rate_limited'
  | 'upstream_auth'
  | 'upstream_timeout'
  | 'upstream_unreachable'
  | 'upstream_invalid'
  | 'upstream_not_found'
  | 'upstream_error';

export interface LoreVaultError {
  code: LoreVaultErrorCode;
  retryAfter?: number;
}

export type LoreVaultReply<T> =
  | { ok: true; data: T }
  | { ok: false; error: LoreVaultError };
