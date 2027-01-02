// ===== 環境綁定 =====

export interface Env {
  CONTENT_DB: D1Database;
  ASSETS_BUCKET: R2Bucket;
  ROOT_ASSETS_BUCKET: R2Bucket;
  ALLOWED_ORIGINS: string;
  API_TOKEN?: string;
  /** 個人大廳專用的限定權杖，只能打 lobby-token.ts 的白名單路由 */
  LOBBY_TOKEN?: string;
  JWT_SECRET?: string;
  BOOTSTRAP_TOKEN?: string;
  /** visitor-counter Worker base URL，供 /api/widget/discord-stats 拿文件站訪客數 */
  VISITOR_API_URL?: string;
  /** visitor-counter Worker service binding，避免 Worker-to-Worker fetch workers.dev 失敗 */
  VISITOR_COUNTER?: Fetcher;
  /**
   * Test env 旗標（wrangler.toml [env.test.vars] 設定為 "true"）。
   * prod worker 永遠不含此 var，用於啟用 /api/test/reset 等測試專屬端點。
   */
  ETERNITY_TEST_ENV?: string;
  /**
   * 本機開發旗標——只由 `wrangler dev --var ETERNITY_DEV:true`（見 package.json
   * 的 dev script）注入，wrangler.toml 的頂層與 [env.test] 都不得設定。
   *
   * ⚠️ 認證的無 secret fallback 一律以「有沒有這個旗標」為準，不可改回以
   * `ETERNITY_TEST_ENV` 判斷：正式 worker 同樣沒有 test 旗標，那樣寫等於
   * 「正式環境缺 JWT_SECRET 就退回原始碼裡的公開字串」，安全邊界是 fail-open。
   * 白名單放行、其餘 fail closed，才不會讓部署疏漏變成靜默的認證繞過。
   */
  ETERNITY_DEV?: string;
  /** 文件站的對外網址，信中的頁面連結以它組成 */
  UEP_SITE_URL?: string;
  /** 本 Worker 的對外網址，信中的一鍵退訂連結以它組成 */
  API_PUBLIC_URL?: string;
  /** Resend 的 API key（secret） */
  RESEND_API_KEY?: string;
  /** 寄件者，例如 `名稱 <位址>` */
  MAIL_FROM?: string;
  /** test 環境允許收信的地址，逗號分隔 */
  MAIL_TEST_ALLOWLIST?: string;
  /** Resend webhook 的 signing secret（secret，`whsec_` 開頭） */
  RESEND_WEBHOOK_SECRET?: string;
}

// ===== 內容區塊系統 =====

/** 區塊類型 — 可依區域需求擴充 */
export type BlockType =
  | 'paragraph'
  | 'heading'
  | 'blockquote'
  | 'code'
  | 'image'
  | 'divider'
  | 'hint'
  | 'spoiler'
  | 'list'
  | 'audio'
  | 'rich_text';

export type PageType =
  | 'zone'
  | 'chapter'
  | 'arc'
  | 'section'
  | 'page' // History 專用
  | 'cluster'
  | 'subcategory'
  | 'song' // Echoes 專用
  | 'homepage' // 區域首頁
  | 'division' // Visuals 專用：分館（profiles/illustrations/sketchs/pixel）
  | 'gallery' // Visuals 專用：畫廊頁面（含多張圖片）
  | 'stack'
  | 'type'
  | 'context' // Concepts 專用
  | 'clearing'
  | 'stuff'; // Storage 專用

/** 單一內容區塊 */
export interface ContentBlock {
  id: string;
  type: BlockType;
  content: string;
  /** 區塊專屬屬性，例如 heading 的 level、hint 的 variant */
  attrs?: Record<string, unknown>;
}

// ===== 頁面資料 =====

export type PageStatus = 'synced' | 'modified' | 'local_only';

/** 資料庫中的頁面原始列 */
export interface PageRow {
  id: string;
  area: string;
  title: string;
  slug: string;
  sort_order: number;
  content: string; // JSON string of ContentBlock[]
  source_file: string | null;
  base_content_hash: string | null;
  status: PageStatus;
  metadata: string; // JSON string
  parent_id: string | null;
  depth: number;
  page_type: PageType;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** 訪客可讀旗標（0／1）；不進對外回應，一般存檔與匯入都不寫入 */
  is_public: number;
}

/** API 回傳用的頁面資料（已解析 JSON） */
export interface Page {
  id: string;
  area: string;
  title: string;
  slug: string;
  sortOrder: number;
  content: ContentBlock[];
  sourceFile: string | null;
  baseContentHash: string | null;
  status: PageStatus;
  metadata: Record<string, unknown>;
  parentId: string | null;
  depth: number;
  pageType: PageType;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** 樹狀結構的頁面節點 */
export interface PageTreeNode {
  id: string;
  title: string;
  slug: string;
  sortOrder: number;
  pageType: PageType;
  depth: number;
  status: PageStatus;
  metadata: Record<string, unknown>;
  updatedAt?: string;
  children: PageTreeNode[];
}

/** 建立/更新頁面的請求 */
export interface UpsertPageRequest {
  title?: string;
  slug?: string;
  sortOrder?: number;
  content?: ContentBlock[];
  metadata?: Record<string, unknown>;
  parentId?: string | null;
  depth?: number;
  pageType?: PageType;
  status?: PageStatus;
  /** 同步時保留來源端的時間戳（不傳則用伺服器當前時間） */
  updatedAt?: string;
  /** 僅建立：id 已存在（含軟刪除）時回 409，不更新也不復原 */
  createOnly?: boolean;
}

/** 匯入頁面的請求（從子倉庫來源） */
export interface ImportPageRequest {
  id: string;
  area: string;
  title: string;
  slug: string;
  sortOrder?: number;
  content: ContentBlock[];
  sourceFile: string;
  contentHash: string;
  parentId?: string | null;
  depth?: number;
  pageType?: PageType;
  metadata?: Record<string, unknown>;
}

// ===== 同步紀錄 =====

export interface SyncLogEntry {
  id: number;
  action: 'import' | 'auto_update' | 'manual_merge';
  area: string | null;
  affectedPages: string[];
  sourceCommit: string | null;
  details: Record<string, unknown>;
  createdAt: string;
}

// ===== API 回應 =====

export interface ApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
  /**
   * 附帶的非資料欄位（目前只有進度同步用）。
   * 放在 `data` 之外，尚未更新的客戶端照舊只讀 `data`、完全不受影響。
   */
  meta?: ProgressMeta;
  /** key 撞名被擋（409）時的指路資訊（S10-1） */
  conflict?: KeyConflictInfo;
  /** 頁面存檔後對應的版本；版本寫入失敗時為 null（存檔仍成功） */
  version?: { id: number; seq: number } | null;
}

/**
 * 存檔被 key 唯一性把關擋下時的附帶資訊。
 *
 * `error` 已經是給人看的完整句子；這裡的結構化欄位供編輯器把游標帶到
 * 出問題的欄位、或提供「開啟衝突頁」的連結。
 */
export interface KeyConflictInfo {
  /** 出問題的欄位名（entityKey / storyKey） */
  field: string;
  /** 撞名的 key 值 */
  key: string;
  conflictingPageId: string;
  conflictingPageTitle: string;
}

/** GET/PUT /api/uep/progress 的附帶欄位 */
export interface ProgressMeta {
  /**
   * 伺服器發放的進度版本號（單調遞增）。
   * 客戶端 PUT 時以 `X-Progress-Rev` 帶回做 compare-and-swap。
   */
  rev: number;
  /**
   * DB `observer_ever` 欄位的當前值——**canonical 事實**。
   *
   * 必須隨 GET 一起回傳：admin 清空 progress 時 blob 變 NULL 但
   * `observer_ever` 保留，若客戶端只看 blob 就會把印記歸零，
   * 使 `pristineOnly`（純潔者限定）內容對印記者誤判為可見而外洩劇透。
   */
  observerEver: boolean;
}

// ===== 認證 =====

export type AdminRole = 'super_admin' | 'editor' | 'viewer';

/** 讀者角色 — UEP 探索者帳號（Epic 2 S5），與 admin 角色互斥 */
export type ReaderRole = 'reader';

export interface AdminUserRow {
  id: number;
  username: string;
  password_hash: string;
  role: AdminRole;
  display_name: string;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface JwtPayload {
  sub: string;
  /**
   * admin 角色或 'reader'（讀者帳號）。
   * ⚠️ admin 保護路由（requireJwt）必須拒絕 'reader'——
   * 兩種 token 共用 JWT_SECRET，僅靠 role 區分權限邊界。
   */
  role: AdminRole | ReaderRole;
  display_name: string;
  iat: number;
  exp: number;
  jti: string;
}

// ===== UEP 讀者帳號（Epic 2 S5） =====

export interface UepUserRow {
  id: number;
  username: string;
  password_hash: string;
  email: string | null;
  alias: string;
  observer_ever: number;
  progress: string | null;
  /**
   * admin 最後一次改寫 progress 的時刻（ISO）。
   * 讀者端 PUT 的樂觀鎖依據——更早的快照一律拒收，避免使用者還開著的
   * 分頁把寫入前的鏡像 debounce 回寫、悄悄復原 admin 的操作。
   * NULL = 從未被 admin 動過。
   *
   * ⚠️ 欄位名是初版命名的遺留：它涵蓋 admin 的**所有** progress 寫入
   * （清除、存入新內容、連帶重寫 blob 的 observerEver toggle），
   * 不限於「重置」。
   */
  progress_reset_at: string | null;
  /**
   * 伺服器發放的進度版本號，每次寫入（讀者或 admin）+1。
   * 讀者端 PUT 以 compare-and-swap 比對，不符即 409。見 migration 0021。
   */
  progress_rev: number;
  is_active: number;
  admin_note: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

/** uep_subscriptions 資料列；時間欄位皆為 ISO 8601 */
export interface UepSubscriptionRow {
  user_id: number;
  email: string;
  email_hash: string;
  status: 'pending' | 'active' | 'unsubscribed';
  verify_token_hash: string | null;
  verify_expires_at: string | null;
  verified_at: string | null;
  consented_at: string | null;
  updated_at: string;
}

export interface MailCampaignRow {
  id: string;
  subject: string;
  intro: string;
  items_json: string;
  status: 'draft' | 'sending' | 'paused' | 'done' | 'cancelled';
  pause_reason:
    | 'manual'
    | 'budget'
    | 'provider_quota'
    | 'provider_error'
    | 'mail_unavailable'
    | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  confirmed_at: string | null;
  completed_at: string | null;
  mail_html: string | null;
  mail_text: string | null;
  api_origin: string | null;
  confirm_nonce: string | null;
  last_batch_no: number;
}

export interface MailDeliveryRow {
  id: number;
  campaign_id: string;
  user_id: number;
  email: string | null;
  email_hash: string;
  batch_no: number | null;
  status: 'queued' | 'sending' | 'sent' | 'failed' | 'skipped' | 'unknown';
  attempts: number;
  first_sending_at: string | null;
  sending_at: string | null;
  sent_at: string | null;
  reserved_day: string | null;
  provider_id: string | null;
  error: string | null;
}

export interface UepRegisterRequest {
  username: string;
  password: string;
  /** 可選郵件信箱 */
  email?: string;
  /** 註冊 UI roll 出的代稱；未傳則由伺服器 roll。必須是詞庫合法組合 */
  alias?: string;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface BootstrapRequest {
  username: string;
  password: string;
  display_name?: string;
}

// ===== 列表項目 =====

export interface PageListItem {
  id: string;
  area: string;
  title: string;
  slug: string;
  sortOrder: number;
  status: PageStatus;
  sourceFile: string | null;
  parentId: string | null;
  depth: number;
  pageType: PageType;
  updatedAt: string;
  deletedAt: string | null;
}

// ===== 媒體庫 =====

export interface AssetItem {
  key: string;
  size: number;
  uploaded: string;
  contentType: string;
  originalName?: string;
  referenced: boolean;
  referencedBy: string[];
}

export interface ListAssetsResponse {
  items: AssetItem[];
  cursor?: string;
  hasMore: boolean;
}

export interface BatchDeleteRequest {
  keys: string[];
}
