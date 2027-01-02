-- 讀者的更新通知訂閱
--
-- 訂閱用的信箱只存在本表，不寫回 uep_users.email：未驗證的信箱寫回帳號會
-- 影響他人以信箱登入。email 一律小寫且不設 UNIQUE，否則未驗證的列會佔住
-- 別人的信箱。時間欄位皆為 ISO 8601。
CREATE TABLE IF NOT EXISTS uep_subscriptions (
  user_id           INTEGER PRIMARY KEY,
  email             TEXT NOT NULL,
  -- 正規化後信箱的雜湊，與 uep_mail_suppressions.email_hash 比對
  email_hash        TEXT NOT NULL,
  status            TEXT NOT NULL
    CHECK (status IN ('pending', 'active', 'unsubscribed')),
  -- 驗證連結 token 的 SHA-256；用過、取消或退訂後清空
  verify_token_hash TEXT,
  verify_expires_at TEXT,
  verified_at       TEXT,
  consented_at      TEXT,
  updated_at        TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES uep_users(id)
);

CREATE INDEX IF NOT EXISTS idx_uep_subscriptions_verify_token
  ON uep_subscriptions(verify_token_hash);

CREATE INDEX IF NOT EXISTS idx_uep_subscriptions_email_hash
  ON uep_subscriptions(email_hash);

-- 不可再寄信的信箱。以信箱為鍵，與帳號無關；只存小寫信箱的雜湊，不存明文。
CREATE TABLE IF NOT EXISTS uep_mail_suppressions (
  email_hash TEXT PRIMARY KEY,
  -- rejected：收件人拒收；bounce：退信；complaint：投訴
  reason     TEXT NOT NULL CHECK (reason IN ('rejected', 'bounce', 'complaint')),
  created_at TEXT NOT NULL
);
