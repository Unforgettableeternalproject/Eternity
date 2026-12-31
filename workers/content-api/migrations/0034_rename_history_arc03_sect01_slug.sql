-- History 章節頁改用純編號 slug（03-01 -> arc.03/sect.01）
--
-- 作法與 0032 相同：pages.id 與 slug 一起改，引用 page id 的資料一併改寫；
-- 語句可安全重跑，環境中沒有該頁時為 no-op。pages.updated_at 不動。

-- ===== 頁面本體 =====
UPDATE pages SET
  id = 'history/passage/unforgettable_story/chpt.01/arc.03/sect.01',
  slug = 'passage/unforgettable_story/chpt.01/arc.03/sect.01'
WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/sect.01');

-- ===== 以 page id 為鍵的資料 =====
-- 舊 id 的頁面仍存在（改名被跳過）時不搬；新 id 已有版本時也不搬。
UPDATE page_versions SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.03/sect.01'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1')
  AND NOT EXISTS (SELECT 1 FROM page_versions WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.03/sect.01');
UPDATE history_interlink_index SET page_id = 'history/passage/unforgettable_story/chpt.01/arc.03/sect.01'
WHERE page_id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1'
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');

-- ===== 內嵌的引用（completed:{pageId} 旗標、進度資料、?page= 連結） =====
-- 以不含 'history/' 的 slug 取代；改名被跳過時以下語句不執行。
UPDATE pages SET content = REPLACE(content, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1', 'passage/unforgettable_story/chpt.01/arc.03/sect.01')
WHERE instr(content, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');

UPDATE pages SET metadata = REPLACE(metadata, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1', 'passage/unforgettable_story/chpt.01/arc.03/sect.01')
WHERE instr(metadata, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');

UPDATE page_versions SET content = REPLACE(content, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1', 'passage/unforgettable_story/chpt.01/arc.03/sect.01')
WHERE instr(content, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');

UPDATE page_versions SET metadata = REPLACE(metadata, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1', 'passage/unforgettable_story/chpt.01/arc.03/sect.01')
WHERE instr(metadata, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');

UPDATE site_homepage SET content = REPLACE(content, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1', 'passage/unforgettable_story/chpt.01/arc.03/sect.01')
WHERE instr(content, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');

-- 讀者進度：有改到的帳號遞增 progress_rev，讓仍持有舊快照的分頁收到 409、
-- 改以伺服器資料收斂。
UPDATE uep_users SET
  progress = REPLACE(progress, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1', 'passage/unforgettable_story/chpt.01/arc.03/sect.01'),
  progress_rev = progress_rev + 1,
  progress_reset_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE instr(progress, 'passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1') > 0
  AND NOT EXISTS (SELECT 1 FROM pages WHERE id = 'history/passage/unforgettable_story/chpt.01/arc.03/03-01-%E9%99%B7%E9%98%B1');
