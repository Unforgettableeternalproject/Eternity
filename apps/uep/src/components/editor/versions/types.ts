/**
 * 版本紀錄共用型別（對應 docs/agent/EDITOR_VERSION_HISTORY_DESIGN.md 第 2、3 節）
 */

export interface SnapshotBlock {
  id: string;
  type: string;
  content: string;
}

export interface PageSnapshot {
  title: string;
  content: SnapshotBlock[];
  metadata: Record<string, unknown>;
  pageType: string | null;
  parentId: string | null;
  depth: number | null;
}

/** 列表項（不含內文） */
/** 與後端 page-versions.ts 的 VersionSource 一致 */
export type VersionSource =
  | 'editor'
  | 'patch'
  | 'sync'
  | 'restore'
  | 'flag-rename'
  | 'manual'
  | 'pre-restore'
  | 'baseline';

export interface VersionSummary {
  id: number;
  seq: number;
  name: string | null;
  note: string | null;
  /** 該頁的 Base 版本（每頁恰好一個；必為命名版本，不可取消命名） */
  isBase: boolean;
  /** 未知值（後端新增來源）原樣顯示 */
  source: VersionSource | (string & {});
  actor: string;
  createdAt: string;
  updatedAt: string;
  sizeBytes: number;
  isCurrent: boolean;
  /** 伺服器若在列表就帶遺失素材旗標則顯示警示點；缺省視為未知 */
  hasMissingAssets?: boolean;
  contentHash?: string;
  /** 只算內文的雜湊；要求時才附，且只有命名版本有 */
  bodyHash?: string;
}

export interface VersionList {
  versions: VersionSummary[];
  /** 頁面目前為軟刪除狀態 */
  deleted: boolean;
  drift: boolean;
  counts: { unnamed: number; named: number };
  /** 目前頁面內容的 hash，復原時作為 expectedLiveHash */
  liveHash: string | null;
  /** 目前內文的雜湊（只算內文）；要求時才附 */
  liveBodyHash?: string;
}

export interface AssetRefStatus {
  key: string;
  path: string;
  /** null＝伺服器無法確認（超過檢查上限或 head 失敗），不可當遺失 */
  exists: boolean | null;
  deletedAt?: string | null;
}

export interface VersionDetail extends VersionSummary {
  snapshot: PageSnapshot;
  assets: AssetRefStatus[];
  /** 引用的素材超過伺服器檢查上限，只檢查了一部分 */
  assetsTruncated?: boolean;
}

export type LeafKind = 'text' | 'richtext' | 'asset' | 'flag' | 'plain';

export type DiffEntry =
  | {
      kind: 'added' | 'removed';
      path: string;
      label: string;
      value: unknown;
      leaf: LeafKind;
    }
  | {
      kind: 'changed';
      path: string;
      label: string;
      before: unknown;
      after: unknown;
      leaf: LeafKind;
    }
  | { kind: 'moved'; path: string; label: string; from: number; to: number };

export interface DiffSection {
  id: string;
  label: string;
  entries: DiffEntry[];
  /** richtext 區段交給 RichTextDiffView，不展開成 entries */
  richtext?: { before: string; after: string };
}

export interface ZoneVersionAdapter {
  /** 對應 editorModeRegistry 的 mode id；'*' 為 generic fallback */
  modeId: string;
  normalize(snapshot: PageSnapshot): PageSnapshot;
  diff(before: PageSnapshot, after: PageSnapshot): DiffSection[];
  summarize(before: PageSnapshot | null, after: PageSnapshot): string;
  /** 把素材引用路徑翻成人話（「第 2 張圖片」「內嵌音訊」） */
  describeAssetRef(path: string, snapshot: PageSnapshot, key?: string): string;
}

/** 復原失敗的可讀分類 */
export type RestoreErrorCode =
  | 'live_changed'
  | 'key_conflict'
  | 'page_deleted'
  | 'base_locked'
  | 'narration_locked'
  | 'conflict'
  | 'unknown';
