/**
 * 頁面完成旗標的命名慣例（gating 統一以旗標消費完成狀態）。
 *
 * 獨立成檔是因為 gating 也在 Worker 上執行，不能連帶引入依賴 DOM 的 markers。
 */
export function completionFlag(pageId: string): string {
  return `completed:${pageId}`;
}
