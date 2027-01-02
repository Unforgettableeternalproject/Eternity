/** 訂閱相關的文案 */

import type {
  SubscriptionError,
  SubscriptionStatus,
} from '../../auth/readerSubscription';

export const SUBSCRIBE_PITCH = '有新的更新公告或內容時寄信通知，可隨時取消';
export const SUBSCRIBE_LABEL = '訂閱更新通知';
export const MAIL_FAILED_TEXT = '驗證信暫時無法寄出，請稍後再試';
export const SUPPRESSED_TEXT = '這個信箱無法收信，請改用其他信箱';

export const STATUS_LABELS: Record<SubscriptionStatus, string> = {
  none: '未訂閱',
  unsubscribed: '未訂閱',
  pending: '待驗證',
  active: '已訂閱',
  suppressed: '無法收信',
};

function waitText(seconds: number): string {
  if (seconds < 60) return `${Math.ceil(seconds)} 秒`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} 分鐘`;
  return `${Math.ceil(seconds / 3600)} 小時`;
}

export function errorText(
  error: SubscriptionError,
  retryAfter?: number
): string {
  switch (error) {
    case 'invalid_email':
      return '信箱格式不正確';
    case 'rate_limited':
      return retryAfter
        ? `嘗試次數過多，請在 ${waitText(retryAfter)}後再試`
        : '嘗試次數過多，請稍後再試';
    case 'suppressed':
      return SUPPRESSED_TEXT;
    case 'unavailable':
      return '訂閱功能暫時無法使用，請稍後再試';
    case 'network':
      return '連線失敗，請確認網路後再試';
    default:
      return '操作沒有完成，請稍後再試';
  }
}
