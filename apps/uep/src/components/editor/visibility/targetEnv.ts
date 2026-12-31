/** 後台寫入目前會落在哪個環境 */
import { getApiBase, isTestMode } from '../../../lib/apiBase';

export interface TargetEnv {
  base: string;
  label: '正式環境' | '測試環境' | '本機環境';
}

/** 每次呼叫都重新判斷：Test Mode 的 cookie 可能在別的分頁被切換 */
export function currentTarget(): TargetEnv {
  const base = getApiBase();
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)([:/]|$)/.test(base);
  return {
    base,
    label: isTestMode() ? '測試環境' : local ? '本機環境' : '正式環境',
  };
}
