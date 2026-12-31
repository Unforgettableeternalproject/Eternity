-- 訪客存取限制：頁面公開旗標與公開資產引用表
--
-- pages.is_public 預設 0（非公開），既有頁面一律維持非公開。
-- 恆公開的頁面（更新公告、各區首頁）由程式判斷，不靠此欄。
--
-- public_asset_refs 是從內容推導的衍生表：asset_key 用於判定資產是否公開，
-- owner_id 用於重建某一來源的引用。頁面來源的 owner_id 指向 pages.id，
-- 日後若有改寫 pages.id 的 migration，此欄需一併改寫。

ALTER TABLE pages
  ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0
  CHECK (is_public IN (0, 1));

CREATE TABLE IF NOT EXISTS public_asset_refs (
  owner_id  TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  PRIMARY KEY (asset_key, owner_id)
);

CREATE INDEX IF NOT EXISTS idx_public_asset_refs_owner
  ON public_asset_refs (owner_id);
