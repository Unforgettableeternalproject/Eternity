-- 版本紀錄「Base 版本」：每頁恰好一個，置頂、不被淘汰、算命名版本
--
-- is_base = 1 的版本必定有 name（由程式保證），並計入命名上限。
-- 部分唯一索引保證每頁最多一個 Base；切換 Base 時程式在同一個 batch 內
-- 先卸除舊的再設定新的。
-- 回填：每頁若尚無 Base，把 seq 最小的版本（任何來源）設為 Base，name 為 NULL 時命名為 Base。
-- 純新增欄位與索引，舊版 Worker 不受影響。
ALTER TABLE page_versions ADD COLUMN is_base INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_page_versions_base
  ON page_versions (page_id) WHERE is_base = 1;

UPDATE page_versions
SET is_base = 1, name = COALESCE(name, 'Base')
WHERE seq = (
    SELECT MIN(b.seq) FROM page_versions b
    WHERE b.page_id = page_versions.page_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM page_versions x
    WHERE x.page_id = page_versions.page_id AND x.is_base = 1
  );
