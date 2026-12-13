// vitest／vite 的 `?raw` 匯入（測試讀取 migration 原文用）
declare module '*?raw' {
  const content: string;
  export default content;
}
