-- 公開資產引用的失效：頁面或首頁一有變動，相關的放行紀錄在同一個語句內收回。
-- 重建由 Worker 負責；沒有重建的部分維持非公開。
--
-- public_refs_state.generation 每次失效遞增，重建寫入前比對，避免以舊資料
-- 算出的引用在較新的變更之後寫回。dependents 只在收回相依頁面時遞增，
-- 寫入端比對前後值決定是否要求 backfill。
--
-- 相依頁面（可見內容隨靜態旗標改變）：Concepts 條目頁、帶 spoilerRevisions
-- 的歌曲、帶圖片條件的畫廊。History 頁變動即收回它們的引用；唯一例外是
-- 非公開且非區域首頁的 History 頁只改內文（該內文不影響靜態旗標集）。
-- 狀態只有進出草稿會影響可讀性，同步頁存檔時轉為 modified 不算。

CREATE TABLE IF NOT EXISTS public_refs_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generation INTEGER NOT NULL,
  dependents INTEGER NOT NULL
);
INSERT OR IGNORE INTO public_refs_state (id, generation, dependents) VALUES (1, 0, 0);

CREATE TRIGGER IF NOT EXISTS pages_public_refs_insert
AFTER INSERT ON pages
BEGIN
  UPDATE public_refs_state SET
    generation = generation + 1,
    dependents = dependents + (NEW.area = 'history' OR EXISTS (
      SELECT 1 FROM pages WHERE area = 'concepts' AND page_type = 'type'
        AND instr(content, 'sourcePageIds') > 0 AND instr(content, NEW.id) > 0
    ))
  WHERE id = 1;
  DELETE FROM public_asset_refs WHERE owner_id = NEW.id;
  DELETE FROM public_asset_refs WHERE NEW.area = 'history' AND owner_id IN (
    SELECT id FROM pages WHERE
      (area = 'concepts' AND page_type = 'type')
      OR (area = 'echoes' AND page_type = 'song' AND instr(metadata, 'spoilerRevisions') > 0)
      OR (area = 'visuals' AND page_type = 'gallery' AND (instr(metadata, 'lockGate') > 0 OR instr(metadata, 'partialGate') > 0 OR instr(metadata, 'initialState') > 0))
  );
  DELETE FROM public_asset_refs WHERE owner_id IN (
    SELECT id FROM pages WHERE area = 'concepts' AND page_type = 'type'
      AND instr(content, 'sourcePageIds') > 0 AND instr(content, NEW.id) > 0
  );
END;

CREATE TRIGGER IF NOT EXISTS pages_public_refs_update
AFTER UPDATE OF id, area, slug, page_type, status, deleted_at, is_public, parent_id, content, metadata ON pages
WHEN OLD.id IS NOT NEW.id OR OLD.area IS NOT NEW.area OR OLD.slug IS NOT NEW.slug
  OR OLD.page_type IS NOT NEW.page_type OR OLD.status IS NOT NEW.status
  OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.is_public IS NOT NEW.is_public
  OR OLD.parent_id IS NOT NEW.parent_id OR OLD.content IS NOT NEW.content
  OR OLD.metadata IS NOT NEW.metadata
BEGIN
  UPDATE public_refs_state SET
    generation = generation + 1,
    dependents = dependents + (NOT (
      OLD.area = 'history' AND NEW.area = 'history' AND OLD.id IS NEW.id
      AND OLD.slug IS NEW.slug AND NEW.slug <> 'homepage'
      AND OLD.page_type IS NEW.page_type
      AND (OLD.status IS 'draft') IS (NEW.status IS 'draft')
      AND OLD.deleted_at IS NEW.deleted_at AND OLD.parent_id IS NEW.parent_id
      AND OLD.metadata IS NEW.metadata
      AND OLD.is_public IS NOT 1 AND NEW.is_public IS NOT 1
    )
      AND (OLD.area = 'history' OR NEW.area = 'history' OR EXISTS (
      SELECT 1 FROM pages WHERE area = 'concepts' AND page_type = 'type'
        AND instr(content, 'sourcePageIds') > 0 AND instr(content, OLD.id) > 0
    )))
  WHERE id = 1;
  DELETE FROM public_asset_refs WHERE owner_id IN (OLD.id, NEW.id);
  DELETE FROM public_asset_refs WHERE (OLD.area = 'history' OR NEW.area = 'history')
    AND NOT (
      OLD.area = 'history' AND NEW.area = 'history' AND OLD.id IS NEW.id
      AND OLD.slug IS NEW.slug AND NEW.slug <> 'homepage'
      AND OLD.page_type IS NEW.page_type
      AND (OLD.status IS 'draft') IS (NEW.status IS 'draft')
      AND OLD.deleted_at IS NEW.deleted_at AND OLD.parent_id IS NEW.parent_id
      AND OLD.metadata IS NEW.metadata
      AND OLD.is_public IS NOT 1 AND NEW.is_public IS NOT 1
    )
    AND owner_id IN (
    SELECT id FROM pages WHERE
      (area = 'concepts' AND page_type = 'type')
      OR (area = 'echoes' AND page_type = 'song' AND instr(metadata, 'spoilerRevisions') > 0)
      OR (area = 'visuals' AND page_type = 'gallery' AND (instr(metadata, 'lockGate') > 0 OR instr(metadata, 'partialGate') > 0 OR instr(metadata, 'initialState') > 0))
  );
  -- 以這一頁為手動來源的條目頁
  DELETE FROM public_asset_refs WHERE NOT (
      OLD.area = 'history' AND NEW.area = 'history' AND OLD.id IS NEW.id
      AND OLD.slug IS NEW.slug AND NEW.slug <> 'homepage'
      AND OLD.page_type IS NEW.page_type
      AND (OLD.status IS 'draft') IS (NEW.status IS 'draft')
      AND OLD.deleted_at IS NEW.deleted_at AND OLD.parent_id IS NEW.parent_id
      AND OLD.metadata IS NEW.metadata
      AND OLD.is_public IS NOT 1 AND NEW.is_public IS NOT 1
    )
    AND owner_id IN (
    SELECT id FROM pages WHERE area = 'concepts' AND page_type = 'type'
      AND instr(content, 'sourcePageIds') > 0 AND instr(content, OLD.id) > 0
  );
END;

CREATE TRIGGER IF NOT EXISTS pages_public_refs_delete
AFTER DELETE ON pages
BEGIN
  UPDATE public_refs_state SET
    generation = generation + 1,
    dependents = dependents + (OLD.deleted_at IS NULL AND (OLD.area = 'history' OR EXISTS (
      SELECT 1 FROM pages WHERE area = 'concepts' AND page_type = 'type'
        AND instr(content, 'sourcePageIds') > 0 AND instr(content, OLD.id) > 0
    )))
  WHERE id = 1;
  DELETE FROM public_asset_refs WHERE owner_id = OLD.id;
  DELETE FROM public_asset_refs WHERE OLD.deleted_at IS NULL AND OLD.area = 'history' AND owner_id IN (
    SELECT id FROM pages WHERE
      (area = 'concepts' AND page_type = 'type')
      OR (area = 'echoes' AND page_type = 'song' AND instr(metadata, 'spoilerRevisions') > 0)
      OR (area = 'visuals' AND page_type = 'gallery' AND (instr(metadata, 'lockGate') > 0 OR instr(metadata, 'partialGate') > 0 OR instr(metadata, 'initialState') > 0))
  );
  DELETE FROM public_asset_refs WHERE OLD.deleted_at IS NULL AND owner_id IN (
    SELECT id FROM pages WHERE area = 'concepts' AND page_type = 'type'
      AND instr(content, 'sourcePageIds') > 0 AND instr(content, OLD.id) > 0
  );
END;

CREATE TRIGGER IF NOT EXISTS homepage_public_refs_insert
AFTER INSERT ON site_homepage
BEGIN
  UPDATE public_refs_state SET generation = generation + 1 WHERE id = 1;
  DELETE FROM public_asset_refs WHERE owner_id = 'site:homepage';
END;

CREATE TRIGGER IF NOT EXISTS homepage_public_refs_update
AFTER UPDATE OF content ON site_homepage
WHEN OLD.content IS NOT NEW.content
BEGIN
  UPDATE public_refs_state SET generation = generation + 1 WHERE id = 1;
  DELETE FROM public_asset_refs WHERE owner_id = 'site:homepage';
END;

CREATE TRIGGER IF NOT EXISTS homepage_public_refs_delete
AFTER DELETE ON site_homepage
BEGIN
  UPDATE public_refs_state SET generation = generation + 1 WHERE id = 1;
  DELETE FROM public_asset_refs WHERE owner_id = 'site:homepage';
END;

-- 放行紀錄的起算點：清單清空時記下各 trigger 與狀態表在 sqlite_master 的
-- rowid，之後任何一項被移除又建回（即使定義相同、期間沒有任何請求）都會
-- 改變。沒有資料列代表尚未起算，清單不可信。
--
-- 本表必須是這些物件之中最後建立的：rowid 排在它們之後，建回的 trigger 才
-- 不可能拿到原本的 rowid。之後的 migration 若重建了上面任何一項（例如重建
-- pages 表），要一併 DROP 並重新建立本表。
CREATE TABLE IF NOT EXISTS public_refs_epoch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fingerprint TEXT NOT NULL,
  -- 起算後是否已有一次涵蓋全站的重建跑到完成
  complete INTEGER NOT NULL DEFAULT 0
);
