/** 前端元件與伺服器驗證共用的 Turnstile 常數 */

/** 元件的 action 值；伺服器端會核對回應中的 action 與此一致 */
export const TURNSTILE_ACTION = 'contact';

/** 請求 body 中放置 token 的欄位名 */
export const TURNSTILE_TOKEN_FIELD = 'turnstileToken';
