// 單元測試用的 astro:middleware 替身（該虛擬模組只在 Astro 建置時存在）
export const defineMiddleware = <T>(handler: T): T => handler;
