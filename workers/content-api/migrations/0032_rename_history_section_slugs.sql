-- History 章節頁改用純編號 slug（01-06～01-11 -> arc.01/sect.06～sect.11）
--
-- pages.id 為 'history/' + slug，兩欄一起改；引用 page id 的資料一併改寫。
-- 各環境現有的頁面不盡相同，所有語句都可安全重跑，缺頁時為 no-op。
--
-- pages.updated_at 刻意不動：內容同步只比對 id 與 updated_at，各環境套用
-- 時間不同，寫入當下時間反而會製造差異、蓋掉原本的新舊判斷。
-- 不為舊 id 留軟刪除列，因此所有環境都套用本 migration 之後才能執行同步，
-- 否則未套用端的舊 id 會被推回來。
--
-- page_versions.content_hash 由 Worker 以 SHA-256 計算，SQL 無法重算；
-- 內容含舊 id 而被改寫的頁面，版本紀錄會顯示與最新版不同，下次存檔即收斂。

-- ===== 頁面本體 =====
UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.06',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.06'
WHERE id = 'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.06');

UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.07',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.07'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.07');

UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.08',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.08'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.08');

UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.09',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.09'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.09');

UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.10',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.10'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.10');

UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.11',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.11'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.11');

-- ===== 以 page id 為鍵的資料 =====
-- 舊 id 的頁面仍存在（改名被跳過）時不搬；新 id 已有版本時也不搬。
UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.06'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.06');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.06'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90');

UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.07'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.07');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.07'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95');

UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.08'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.08');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.08'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B');

UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.09'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.09');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.09'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96');

UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.10'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.10');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.10'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1');

UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.11'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.11');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.11'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0');

-- ===== 內嵌的引用（completed:{pageId} 旗標、進度資料、?page= 連結） =====
-- 以不含 'history/' 的 slug 取代，完整 id 與連結用的 slug 一併涵蓋。
-- 只要有任一頁改名被跳過，以下語句整句不執行。

UPDATE pages SET
  content = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(content,
    'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'passage/unforgettable_story/chpt.01/arc.01/sect.06'),
    'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'passage/unforgettable_story/chpt.01/arc.01/sect.07'),
    'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'passage/unforgettable_story/chpt.01/arc.01/sect.08'),
    'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'passage/unforgettable_story/chpt.01/arc.01/sect.09'),
    'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'passage/unforgettable_story/chpt.01/arc.01/sect.10'),
    'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0',
    'passage/unforgettable_story/chpt.01/arc.01/sect.11')
WHERE (instr(content, 'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0') > 0)
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id IN (
    'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'));

UPDATE pages SET
  metadata = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(metadata,
    'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'passage/unforgettable_story/chpt.01/arc.01/sect.06'),
    'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'passage/unforgettable_story/chpt.01/arc.01/sect.07'),
    'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'passage/unforgettable_story/chpt.01/arc.01/sect.08'),
    'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'passage/unforgettable_story/chpt.01/arc.01/sect.09'),
    'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'passage/unforgettable_story/chpt.01/arc.01/sect.10'),
    'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0',
    'passage/unforgettable_story/chpt.01/arc.01/sect.11')
WHERE (instr(metadata, 'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0') > 0)
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id IN (
    'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'));

UPDATE page_versions SET
  content = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(content,
    'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'passage/unforgettable_story/chpt.01/arc.01/sect.06'),
    'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'passage/unforgettable_story/chpt.01/arc.01/sect.07'),
    'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'passage/unforgettable_story/chpt.01/arc.01/sect.08'),
    'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'passage/unforgettable_story/chpt.01/arc.01/sect.09'),
    'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'passage/unforgettable_story/chpt.01/arc.01/sect.10'),
    'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0',
    'passage/unforgettable_story/chpt.01/arc.01/sect.11')
WHERE (instr(content, 'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0') > 0)
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id IN (
    'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'));

UPDATE page_versions SET
  metadata = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(metadata,
    'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'passage/unforgettable_story/chpt.01/arc.01/sect.06'),
    'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'passage/unforgettable_story/chpt.01/arc.01/sect.07'),
    'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'passage/unforgettable_story/chpt.01/arc.01/sect.08'),
    'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'passage/unforgettable_story/chpt.01/arc.01/sect.09'),
    'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'passage/unforgettable_story/chpt.01/arc.01/sect.10'),
    'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0',
    'passage/unforgettable_story/chpt.01/arc.01/sect.11')
WHERE (instr(metadata, 'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1') > 0
    OR instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0') > 0)
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id IN (
    'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'));

UPDATE site_homepage SET
  content = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(content,
    'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'passage/unforgettable_story/chpt.01/arc.01/sect.06'),
    'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'passage/unforgettable_story/chpt.01/arc.01/sect.07'),
    'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'passage/unforgettable_story/chpt.01/arc.01/sect.08'),
    'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'passage/unforgettable_story/chpt.01/arc.01/sect.09'),
    'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'passage/unforgettable_story/chpt.01/arc.01/sect.10'),
    'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0',
    'passage/unforgettable_story/chpt.01/arc.01/sect.11')
WHERE (instr(content, 'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1') > 0
    OR instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0') > 0)
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id IN (
    'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'));

-- 讀者進度：有改到的帳號遞增 progress_rev，讓仍持有舊快照的分頁收到 409、
-- 改以伺服器資料收斂，避免舊 id 整份蓋回來。
UPDATE uep_users SET
  progress = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(progress,
    'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'passage/unforgettable_story/chpt.01/arc.01/sect.06'),
    'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'passage/unforgettable_story/chpt.01/arc.01/sect.07'),
    'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'passage/unforgettable_story/chpt.01/arc.01/sect.08'),
    'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'passage/unforgettable_story/chpt.01/arc.01/sect.09'),
    'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'passage/unforgettable_story/chpt.01/arc.01/sect.10'),
    'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0',
    'passage/unforgettable_story/chpt.01/arc.01/sect.11'),
  progress_rev = progress_rev + 1,
  progress_reset_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE (instr(progress, 'passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90') > 0
    OR instr(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95') > 0
    OR instr(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B') > 0
    OR instr(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96') > 0
    OR instr(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1') > 0
    OR instr(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0') > 0)
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id IN (
    'history/passage/unforgettable_story/chpt.01/01-06-%E5%90%8C%E7%97%85%E7%9B%B8%E6%86%90',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-07-%E8%A1%8C%E5%8B%95',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-08-%E7%BE%BD%E6%AF%9B',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-09-%E6%84%8F%E5%A4%96',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-10-%E6%9C%88%E6%A1%82%E8%8A%B1',
    'history/passage/unforgettable_story/chpt.01/arc.01/01-11-%E7%AE%A1%E9%81%93%E6%88%B0'));
