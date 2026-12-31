-- History 章節頁改用純編號 slug（01-12 -> arc.01/sect.12）
--
-- 作法與 0032 相同：pages.id 與 slug 一起改，引用 page id 的資料一併改寫；
-- 語句可安全重跑，環境中沒有該頁時為 no-op。pages.updated_at 不動。

-- ===== 頁面本體 =====
UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.12',
  slug = 'passage/unforgettable_story/chpt.01/arc.01/sect.12'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.12');

-- ===== 以 page id 為鍵的資料 =====
-- 舊 id 的頁面仍存在（改名被跳過）時不搬；新 id 已有版本時也不搬。
UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.12'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.12');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/sect.12'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');

-- ===== 內嵌的引用（completed:{pageId} 旗標、進度資料、?page= 連結） =====
-- 以不含 'history/' 的 slug 取代；改名被跳過時以下語句不執行。
UPDATE pages SET content = REPLACE(content, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89', 'passage/unforgettable_story/chpt.01/arc.01/sect.12')
WHERE instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');

UPDATE pages SET metadata = REPLACE(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89', 'passage/unforgettable_story/chpt.01/arc.01/sect.12')
WHERE instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');

UPDATE page_versions SET content = REPLACE(content, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89', 'passage/unforgettable_story/chpt.01/arc.01/sect.12')
WHERE instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');

UPDATE page_versions SET metadata = REPLACE(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89', 'passage/unforgettable_story/chpt.01/arc.01/sect.12')
WHERE instr(metadata, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');

UPDATE site_homepage SET content = REPLACE(content, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89', 'passage/unforgettable_story/chpt.01/arc.01/sect.12')
WHERE instr(content, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');

-- 讀者進度：有改到的帳號遞增 progress_rev，讓仍持有舊快照的分頁收到 409、
-- 改以伺服器資料收斂。
UPDATE uep_users SET
  progress = REPLACE(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89', 'passage/unforgettable_story/chpt.01/arc.01/sect.12'),
  progress_rev = progress_rev + 1,
  progress_reset_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE instr(progress, 'passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.01/01-12-%E7%9B%A1%E9%A0%AD%E7%9A%84%E5%85%89');
