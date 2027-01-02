/**
 * 通知信的每日預算。寄信服務的免費方案每日 100 封，與聯絡表單、驗證信共用，
 * 通知信只用其中一部分；服務端的額度在 UTC 午夜重置，這裡以 UTC 日期計。
 */

export const NOTIFICATION_DAILY_BUDGET = 50;

export const quotaDay = (now = new Date()) => now.toISOString().slice(0, 10);

export interface QuotaStatus {
  day: string;
  limit: number;
  used: number;
  remaining: number;
}

export async function quotaStatus(
  db: D1Database,
  day = quotaDay()
): Promise<QuotaStatus> {
  const row = await db
    .prepare('SELECT sent FROM mail_daily_usage WHERE day = ?')
    .bind(day)
    .first<{ sent: number }>();
  const used = row?.sent ?? 0;
  return {
    day,
    limit: NOTIFICATION_DAILY_BUDGET,
    used,
    remaining: Math.max(0, NOTIFICATION_DAILY_BUDGET - used),
  };
}

/** 原子地佔用 `count` 封額度；超過預算時不佔用並回 false */
export async function reserveQuota(
  db: D1Database,
  count: number,
  day: string
): Promise<boolean> {
  if (count > NOTIFICATION_DAILY_BUDGET) return false;
  const result = await db
    .prepare(
      `INSERT INTO mail_daily_usage (day, sent) VALUES (?1, ?2)
       ON CONFLICT(day) DO UPDATE SET sent = sent + ?2 WHERE sent + ?2 <= ?3`
    )
    .bind(day, count, NOTIFICATION_DAILY_BUDGET)
    .run();
  return result.meta.changes > 0;
}

/** 確定沒有寄出的信，把佔用的額度還回去 */
export async function releaseQuota(
  db: D1Database,
  count: number,
  day: string
): Promise<void> {
  if (count <= 0) return;
  await db
    .prepare(
      'UPDATE mail_daily_usage SET sent = MAX(0, sent - ?) WHERE day = ?'
    )
    .bind(count, day)
    .run();
}
