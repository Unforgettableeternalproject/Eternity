-- 更新通知信的 campaign、寄送名單、頁面通知紀錄與每日用量
--
-- 時間欄位皆為 ISO 8601。

CREATE TABLE IF NOT EXISTS mail_campaigns (
  -- UUID：寄信服務的 idempotency key 以它組成，不同環境與重建過的資料庫不會撞號
  id            TEXT PRIMARY KEY,
  subject       TEXT NOT NULL,
  intro         TEXT NOT NULL DEFAULT '',
  -- 草稿：[{pageId,label}]；確認後改為凍結的項目（含連結與內容雜湊）
  items_json    TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL
    CHECK (status IN ('draft', 'sending', 'paused', 'done', 'cancelled')),
  pause_reason  TEXT
    CHECK (pause_reason IN ('manual', 'budget', 'provider_quota', 'provider_error', 'mail_unavailable')),
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  confirmed_at  TEXT,
  completed_at  TEXT,
  -- 確認時凍結的信件內容，退訂連結以佔位字串表示
  mail_html     TEXT,
  mail_text     TEXT,
  api_origin    TEXT,
  -- 確認寄出時的一次性值，名單寫入以它認定是本次確認
  confirm_nonce TEXT,
  -- 已配出的最大批次號
  last_batch_no INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mail_deliveries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id      TEXT NOT NULL,
  user_id          INTEGER NOT NULL,
  -- 完成超過保留期限後清空
  email            TEXT,
  email_hash       TEXT NOT NULL,
  -- 認領送出時才配號
  batch_no         INTEGER,
  status           TEXT NOT NULL
    CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped', 'unknown')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  -- 本批第一次送出的時間；超過 idempotency 有效期後不再自動重送
  first_sending_at TEXT,
  -- 目前這次送出的認領時間；NULL 表示可立即重新認領
  sending_at       TEXT,
  sent_at          TEXT,
  -- 佔用額度的 UTC 日期
  reserved_day     TEXT,
  provider_id      TEXT,
  -- 只存錯誤代碼與狀態碼，不存服務端訊息
  error            TEXT,
  UNIQUE (campaign_id, email_hash),
  FOREIGN KEY (campaign_id) REFERENCES mail_campaigns(id)
);

CREATE INDEX IF NOT EXISTS idx_mail_deliveries_status
  ON mail_deliveries(campaign_id, status);

-- 每個頁面上次通知時的內容雜湊
CREATE TABLE IF NOT EXISTS mail_notified (
  page_id      TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  notified_at  TEXT NOT NULL
);

-- 通知信（含測試信）的每日用量，以 UTC 日期分列
CREATE TABLE IF NOT EXISTS mail_daily_usage (
  day  TEXT PRIMARY KEY,
  sent INTEGER NOT NULL DEFAULT 0
);
