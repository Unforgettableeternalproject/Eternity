/** 後台寄信流程中可預期的失敗；由路由層轉成回應 */
export class MailError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly details?: Record<string, unknown>
  ) {
    super(code);
  }
}
