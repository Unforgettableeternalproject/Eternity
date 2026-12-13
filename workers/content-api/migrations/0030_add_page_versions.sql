-- 頁面版本紀錄（編輯器「版本紀錄」P0）
--
-- 鏡像 pages 的分欄存放（title／content／metadata 各自一欄），任何存得進
-- pages 的頁面就一定存得進版本，不受單欄大小上限影響。
-- page_id 不設外鍵：軟刪除保留版本，硬刪除（purge／cron）由程式同步清理。
-- sort_order 不入快照：同層重排會被歸一化，進快照只會製造雜訊。
-- 純新增表，舊版 Worker 不受影響。
CREATE TABLE IF NOT EXISTS page_versions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id      TEXT    NOT NULL,
  -- 每頁遞增，UI 顯示「版本 #12」
  seq          INTEGER NOT NULL,
  title        TEXT    NOT NULL DEFAULT '',
  content      TEXT    NOT NULL DEFAULT '[]',
  metadata     TEXT    NOT NULL DEFAULT '{}',
  page_type    TEXT,
  parent_id    TEXT,
  depth        INTEGER,
  -- (title, content, metadata) 穩定序列化後的 SHA-256
  content_hash TEXT    NOT NULL,
  -- 快照引用的 R2 key（JSON 陣列），供 renameAsset 改寫與反查
  asset_keys   TEXT    NOT NULL DEFAULT '[]',
  size_bytes   INTEGER NOT NULL DEFAULT 0,
  -- editor | patch | sync | restore | flag-rename | manual | pre-restore | baseline
  source       TEXT    NOT NULL,
  -- admin:<display_name> | cli | lobby；baseline 為空字串
  actor        TEXT    NOT NULL DEFAULT '',
  -- NULL＝未命名；非 NULL＝已命名（置頂、不被淘汰）
  name         TEXT,
  note         TEXT,
  created_at   TEXT    NOT NULL,
  -- 合併寫入時更新
  updated_at   TEXT    NOT NULL,
  UNIQUE (page_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_page_versions_page
  ON page_versions (page_id, seq DESC);
