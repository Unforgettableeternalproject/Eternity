-- History 的區域入口容器（`history/passage`）列入恆公開頁面。它的內文因此
-- 會影響靜態旗標集，變動時要和區域首頁一樣收回相依頁面的引用。其餘行為與
-- 0036 相同。`echoes/plaza` 不是 History 頁，原本的條件已涵蓋。
--
-- 起算表要排在所有受監看物件之後，重建 trigger 後一併重建；清單因此需要
-- 完整重建一次。

DROP TRIGGER IF EXISTS pages_public_refs_update;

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
      AND OLD.slug IS NEW.slug AND NEW.slug NOT IN ('homepage', 'passage')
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
      AND OLD.slug IS NEW.slug AND NEW.slug NOT IN ('homepage', 'passage')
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
      AND OLD.slug IS NEW.slug AND NEW.slug NOT IN ('homepage', 'passage')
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

DROP TABLE IF EXISTS public_refs_epoch;

CREATE TABLE IF NOT EXISTS public_refs_epoch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fingerprint TEXT NOT NULL,
  -- 起算後是否已有一次涵蓋全站的重建跑到完成
  complete INTEGER NOT NULL DEFAULT 0
);
