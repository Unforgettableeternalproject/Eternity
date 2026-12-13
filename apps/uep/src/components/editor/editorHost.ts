/**
 * editorHost — 編輯器與「宿主」之間的接縫
 *
 * 編輯器原本只跑在文件站的 `/admin/*`：跳頁直接改 `window.location`、
 * 後台連結寫死 `/admin/...`、資產網址用同源相對路徑 `/api/assets/...`
 * （文件站有同源 proxy）。個人大廳（Utopia）把整套編輯器同步過去用，
 * 那邊的路由與網域都不同，所以這三件事集中到這裡，由宿主在掛載前設定。
 *
 * 文件站不呼叫 `configureEditorHost`，一律走預設值，行為與抽出前完全相同。
 *
 * 只放「宿主不同就必須不同」的東西。API 請求不在這裡：編輯器一律打
 * 相對路徑 `/api/...`，宿主若不是同源 proxy，自行在 fetch 層轉送。
 */

export interface EditorHost {
  /** 整頁跳轉（建立頁面後開啟、刪除目前頁面後回總覽） */
  navigate: (href: string) => void;
  /** 把文件站後台路徑（`/admin`、`/admin/edit/:area/:slug`…）換成宿主的路徑 */
  adminHref: (path: string) => string;
  /** 資產網址的前綴；空字串＝同源相對路徑 `/api/assets/...` */
  assetOrigin: string;
}

const DEFAULT_HOST: EditorHost = {
  navigate: (href) => {
    window.location.href = href;
  },
  adminHref: (path) => path,
  assetOrigin: '',
};

let host: EditorHost = DEFAULT_HOST;

/** 宿主在掛載編輯器前呼叫；未提供的欄位維持預設 */
export function configureEditorHost(overrides: Partial<EditorHost>): void {
  host = { ...DEFAULT_HOST, ...overrides };
}

/** 還原預設宿主（測試用） */
export function resetEditorHost(): void {
  host = DEFAULT_HOST;
}

/** 後台路徑經宿主換算後的連結 */
export function adminHref(path: string): string {
  return host.adminHref(path);
}

/** 跳到後台路徑（經宿主換算） */
export function navigateAdmin(path: string): void {
  host.navigate(host.adminHref(path));
}

/** 資產網址前綴；文件站為空字串（同源相對路徑） */
export function assetOrigin(): string {
  return host.assetOrigin;
}
