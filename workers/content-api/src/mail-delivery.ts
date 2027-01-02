/**
 * 分批寄送、暫停／取消／重試與續寄。
 *
 * 批次在認領時才配號（`queued` → `sending`），idempotency key 為 campaign 與
 * 批次號的組合。結果不明（逾時、連線失敗、服務端錯誤）的批次留在 `sending`，
 * 以同一個 key 重送；超過 key 的有效期仍不明的標為 `unknown`，不自動重寄。
 * 一個 campaign 同時只有一批在送。
 */

import { findCampaign } from './mail-campaigns';
import { withUnsubscribeUrl } from './mail-content';
import { MailError } from './mail-error';
import {
  NOTIFICATION_DAILY_BUDGET,
  quotaDay,
  quotaStatus,
  releaseQuota,
  reserveQuota,
} from './mail-quota';
import {
  createMailer,
  type BatchMailer,
  type BatchResult,
  type MailMessage,
} from './mailer';
import type { Env, MailCampaignRow, MailDeliveryRow } from './types';
import { issueUnsubscribeToken } from './uep-subscription';
import { isMissingTable } from './uep-throttle';

/** 一批的封數；小批次讓剩餘的每日預算用得完 */
export const MAIL_BATCH_SIZE = 10;
/** 認領後這段時間內視為仍在送出中 */
const SENDING_LEASE_MS = 2 * 60 * 1000;
/** 略短於寄信服務保留 idempotency key 的 24 小時 */
const RETRY_WINDOW_MS = 23 * 3600 * 1000;
const EMAIL_RETENTION_MS = 30 * 24 * 3600 * 1000;
/** 單次續寄最多送出的批數 */
const RESUME_MAX_BATCHES = 20;

export type SendOutcome =
  | 'sent'
  | 'done'
  | 'busy'
  | 'budget'
  | 'provider_quota'
  | 'rate_limited'
  | 'uncertain'
  | 'rejected'
  | 'mail_unavailable';

export interface SendReport {
  outcome: SendOutcome;
  batch: { no: number; sent: number; skipped: number; failed: number } | null;
}

const report = (
  outcome: SendOutcome,
  batch: SendReport['batch'] = null
): SendReport => ({ outcome, batch });

/** 暫停原因為額度時，之後的送出與續寄可直接接著做 */
const isQuotaPause = (campaign: MailCampaignRow) =>
  campaign.status === 'paused' &&
  (campaign.pause_reason === 'budget' ||
    campaign.pause_reason === 'provider_quota');

async function pauseSending(
  db: D1Database,
  id: string,
  reason: NonNullable<MailCampaignRow['pause_reason']>
): Promise<void> {
  await db
    .prepare(
      `UPDATE mail_campaigns SET status = 'paused', pause_reason = ?, updated_at = ?
       WHERE id = ? AND status = 'sending'`
    )
    .bind(reason, new Date().toISOString(), id)
    .run();
}

/** 超過重送期限仍沒有結果的信標為 unknown */
async function expireUncertain(db: D1Database, now: Date): Promise<void> {
  await db
    .prepare(
      `UPDATE mail_deliveries SET status = 'unknown', sending_at = NULL, error = 'expired'
       WHERE status = 'sending' AND first_sending_at < ?`
    )
    .bind(new Date(now.getTime() - RETRY_WINDOW_MS).toISOString())
    .run();
}

/**
 * 沒有待送與送出中的信時結束 campaign，暫停中的也一樣；唯一例外是整批被拒
 * 而停下、還有 failed 等人處理的。結束時記錄已通知的頁面內容雜湊：有信寄出
 * 或結果不明（很可能已寄達）才記，較新的通知紀錄不會被蓋掉。
 */
async function finalize(
  db: D1Database,
  campaign: MailCampaignRow
): Promise<boolean> {
  const now = new Date().toISOString();
  const [closed] = await db.batch([
    db
      .prepare(
        `UPDATE mail_campaigns
         SET status = 'done', pause_reason = NULL, completed_at = ?1, updated_at = ?1
         WHERE id = ?2 AND status IN ('sending', 'paused') AND NOT EXISTS
           (SELECT 1 FROM mail_deliveries
            WHERE campaign_id = ?2 AND status IN ('queued', 'sending'))
           AND NOT (pause_reason IS 'provider_error' AND EXISTS
             (SELECT 1 FROM mail_deliveries
              WHERE campaign_id = ?2 AND status = 'failed'))`
      )
      .bind(now, campaign.id),
    db
      .prepare(
        `INSERT INTO mail_notified (page_id, content_hash, notified_at)
         SELECT json_extract(value, '$.pageId'), json_extract(value, '$.contentHash'), ?2
         FROM json_each(?1)
         WHERE EXISTS (SELECT 1 FROM mail_campaigns WHERE id = ?3 AND status = 'done')
           AND EXISTS (SELECT 1 FROM mail_deliveries
                       WHERE campaign_id = ?3 AND status IN ('sent', 'unknown'))
         ON CONFLICT(page_id) DO UPDATE SET
           content_hash = excluded.content_hash, notified_at = excluded.notified_at
         WHERE mail_notified.notified_at <= excluded.notified_at`
      )
      .bind(campaign.items_json, campaign.confirmed_at, campaign.id),
  ]);
  return closed.meta.changes > 0;
}

/** 結束所有已經沒有信要送的 campaign */
async function finalizeIdle(db: D1Database, now: Date): Promise<number> {
  await expireUncertain(db, now);
  const { results } = await db
    .prepare(
      `SELECT * FROM mail_campaigns c WHERE status IN ('sending', 'paused')
         AND NOT EXISTS
           (SELECT 1 FROM mail_deliveries
            WHERE campaign_id = c.id AND status IN ('queued', 'sending'))`
    )
    .all<MailCampaignRow>();
  let closed = 0;
  for (const campaign of results ?? []) {
    if (await finalize(db, campaign)) closed++;
  }
  return closed;
}

/** 名單在確認時凍結，送出前把已不該收信的人標為 skipped */
async function skipIneligible(
  db: D1Database,
  campaignId: string,
  status: 'queued' | 'sending'
): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE mail_deliveries SET status = 'skipped', sending_at = NULL, error = 'ineligible'
       WHERE campaign_id = ?1 AND status = ?2 AND (
         NOT EXISTS
           (SELECT 1 FROM uep_subscriptions s JOIN uep_users u ON u.id = s.user_id
            WHERE s.user_id = mail_deliveries.user_id AND s.status = 'active'
              AND s.email = mail_deliveries.email
              AND u.is_active = 1 AND u.deleted_at IS NULL)
         OR email_hash IN (SELECT email_hash FROM uep_mail_suppressions))`
    )
    .bind(campaignId, status)
    .run();
  return result.meta.changes;
}

interface Claim {
  rows: MailDeliveryRow[];
  stamp: string;
  /** 重送結果不明的批次：額度已佔用，失敗也維持 sending */
  retry: boolean;
  day: string;
}

/** 重新認領結果不明的批次；不能認領時回傳原因 */
async function reclaimBatch(
  db: D1Database,
  campaign: MailCampaignRow,
  pending: MailDeliveryRow,
  now: Date
): Promise<Claim | SendReport | null> {
  if (
    pending.sending_at &&
    now.getTime() - Date.parse(pending.sending_at) < SENDING_LEASE_MS
  ) {
    return report('busy');
  }
  await skipIneligible(db, campaign.id, 'sending');

  const stamp = now.toISOString();
  const day = quotaDay(now);
  const { results } = await db
    .prepare(
      `UPDATE mail_deliveries SET sending_at = ?1, attempts = attempts + 1
       WHERE campaign_id = ?2 AND batch_no = ?3 AND status = 'sending' AND sending_at IS ?4
       RETURNING *`
    )
    .bind(stamp, campaign.id, pending.batch_no, pending.sending_at)
    .all<MailDeliveryRow>();
  const rows = (results ?? []).sort((a, b) => a.id - b.id);
  if (rows.length === 0) return null;

  // 原本佔用的是別天的額度時，這次送出要佔今天的
  const stale = rows.filter((row) => row.reserved_day !== day).length;
  if (stale > 0) {
    if (!(await reserveQuota(db, stale, day))) {
      await db
        .prepare(
          `UPDATE mail_deliveries SET sending_at = NULL
           WHERE campaign_id = ? AND batch_no = ? AND status = 'sending'`
        )
        .bind(campaign.id, pending.batch_no)
        .run();
      await pauseSending(db, campaign.id, 'budget');
      return report('budget');
    }
    await db
      .prepare(
        `UPDATE mail_deliveries SET reserved_day = ?
         WHERE campaign_id = ? AND batch_no = ? AND status = 'sending'`
      )
      .bind(day, campaign.id, pending.batch_no)
      .run();
  }
  return { rows, stamp, retry: true, day };
}

/** 認領下一批待送的信 */
async function claimBatch(
  db: D1Database,
  campaign: MailCampaignRow,
  now: Date
): Promise<Claim | SendReport> {
  await skipIneligible(db, campaign.id, 'queued');
  const day = quotaDay(now);
  const queued = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM mail_deliveries WHERE campaign_id = ? AND status = 'queued'"
    )
    .bind(campaign.id)
    .first<{ n: number }>();
  if (!queued?.n) {
    return report((await finalize(db, campaign)) ? 'done' : 'busy');
  }

  const { remaining } = await quotaStatus(db, day);
  const size = Math.min(
    MAIL_BATCH_SIZE,
    NOTIFICATION_DAILY_BUDGET,
    remaining,
    queued.n
  );
  if (size === 0 || !(await reserveQuota(db, size, day))) {
    await pauseSending(db, campaign.id, 'budget');
    return report('budget');
  }

  const stamp = now.toISOString();
  const [claimed] = await db.batch<MailDeliveryRow>([
    db
      .prepare(
        `UPDATE mail_deliveries
         SET status = 'sending', attempts = attempts + 1, sending_at = ?1,
             first_sending_at = ?1, reserved_day = ?2, error = NULL,
             batch_no = (SELECT last_batch_no + 1 FROM mail_campaigns WHERE id = ?3)
         WHERE id IN
             (SELECT id FROM mail_deliveries
              WHERE campaign_id = ?3 AND status = 'queued' ORDER BY id LIMIT ?4)
           AND status = 'queued'
           AND NOT EXISTS
             (SELECT 1 FROM mail_deliveries WHERE campaign_id = ?3 AND status = 'sending')
           AND EXISTS
             (SELECT 1 FROM mail_campaigns WHERE id = ?3 AND status = 'sending')
         RETURNING *`
      )
      .bind(stamp, day, campaign.id, size),
    db
      .prepare(
        `UPDATE mail_campaigns SET last_batch_no = last_batch_no + 1
         WHERE id = ?1 AND EXISTS
           (SELECT 1 FROM mail_deliveries
            WHERE campaign_id = ?1 AND batch_no = mail_campaigns.last_batch_no + 1)`
      )
      .bind(campaign.id),
  ]);
  const rows = (claimed.results ?? []).sort((a, b) => a.id - b.id);
  await releaseQuota(db, size - rows.length, day);
  if (rows.length === 0) return report('busy');
  return { rows, stamp, retry: false, day };
}

async function buildMessages(
  env: Env,
  campaign: MailCampaignRow,
  rows: MailDeliveryRow[]
): Promise<MailMessage[] | null> {
  const site = env.UEP_SITE_URL?.replace(/\/+$/, '');
  const { mail_html: html, mail_text: text, api_origin: api } = campaign;
  if (!site || !api || html === null || text === null) return null;

  const messages: MailMessage[] = [];
  for (const row of rows) {
    const token = await issueUnsubscribeToken(env, row.user_id, row.email!);
    if (!token) return null;
    messages.push({
      to: row.email!,
      subject: campaign.subject,
      ...withUnsubscribeUrl(
        { html, text },
        `${site}/subscription/unsubscribe?token=${token}`
      ),
      headers: {
        'List-Unsubscribe': `<${api}/api/uep/subscription/unsubscribe?token=${token}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      idempotencyKey: `campaign/${campaign.id}/batch/${row.batch_no}`,
    });
  }
  return messages;
}

/** 本次認領的批次；別的呼叫重新認領後，這裡的寫入不再生效 */
const OWN_BATCH = `WHERE campaign_id = ?1 AND batch_no = ?2 AND status = 'sending' AND sending_at = ?3`;

function updateOwnBatch(
  db: D1Database,
  claim: Claim,
  assignments: string,
  ...values: unknown[]
) {
  const { campaign_id, batch_no } = claim.rows[0];
  return db
    .prepare(`UPDATE mail_deliveries SET ${assignments} ${OWN_BATCH}`)
    .bind(campaign_id, batch_no, claim.stamp, ...values)
    .run();
}

/** 確定沒有寄出：首次嘗試的批次退回待送並還額度，重送的批次維持結果不明 */
async function putBack(db: D1Database, claim: Claim): Promise<void> {
  if (claim.retry) {
    await updateOwnBatch(db, claim, 'sending_at = NULL');
    return;
  }
  const result = await updateOwnBatch(
    db,
    claim,
    `status = 'queued', batch_no = NULL, sending_at = NULL,
     first_sending_at = NULL, reserved_day = NULL`
  );
  await releaseQuota(db, result.meta.changes, claim.day);
}

async function recordAccepted(
  db: D1Database,
  claim: Claim,
  results: Extract<BatchResult, { kind: 'accepted' }>['results']
): Promise<SendReport['batch']> {
  const accepted: Array<{ row: number; id: string | null }> = [];
  const blocked: number[] = [];
  claim.rows.forEach((row, i) => {
    if (results[i].allowed) accepted.push({ row: row.id, id: results[i].id });
    else blocked.push(row.id);
  });
  await db.batch([
    // 送出途中被取消而標成 unknown 的信，以實際結果為準
    db
      .prepare(
        `UPDATE mail_deliveries
         SET status = 'sent', sent_at = ?1, sending_at = NULL, error = NULL,
             provider_id =
               (SELECT json_extract(value, '$.id') FROM json_each(?2)
                WHERE json_extract(value, '$.row') = mail_deliveries.id)
         WHERE id IN (SELECT json_extract(value, '$.row') FROM json_each(?2))
           AND status IN ('sending', 'unknown')`
      )
      .bind(new Date().toISOString(), JSON.stringify(accepted)),
    db
      .prepare(
        `UPDATE mail_deliveries
         SET status = 'skipped', sending_at = NULL, error = 'not_allowed'
         WHERE id IN (SELECT value FROM json_each(?)) AND status = 'sending'`
      )
      .bind(JSON.stringify(blocked)),
  ]);
  await releaseQuota(db, blocked.length, claim.day);
  return {
    no: claim.rows[0].batch_no!,
    sent: accepted.length,
    skipped: blocked.length,
    failed: 0,
  };
}

async function recordError(
  db: D1Database,
  campaign: MailCampaignRow,
  claim: Claim,
  error: Extract<BatchResult, { kind: 'error' }>
): Promise<SendReport> {
  const { status, name } = error;
  const batchNo = claim.rows[0].batch_no!;

  // 同一個 key 已用不同內容成功送出過：寄給了誰無法得知
  if (status === 409 && name === 'invalid_idempotent_request') {
    await updateOwnBatch(
      db,
      claim,
      "status = 'unknown', sending_at = NULL, error = ?4",
      name
    );
    return report('uncertain');
  }
  // 同一個 key 的請求還在處理中，保留認領時間讓它先跑完
  // 讀不出代碼的 409 同樣當作處理中，不能當成沒寄出
  if (status === 409) {
    return report('busy');
  }
  // 連線失敗與服務端錯誤不代表沒寄出
  if (status === null || status >= 500) {
    await updateOwnBatch(
      db,
      claim,
      'sending_at = NULL, error = ?4',
      name ?? `http_${status ?? 0}`
    );
    return report('uncertain');
  }
  if (status === 429) {
    await putBack(db, claim);
    if (name === 'daily_quota_exceeded' || name === 'monthly_quota_exceeded') {
      await pauseSending(db, campaign.id, 'provider_quota');
      return report('provider_quota');
    }
    return report('rate_limited');
  }

  /* 其餘 4xx：整批被拒。首次送出確定沒寄出，標 failed 交給人工重試。重送的
     批次第一次可能已被收下，標 unknown 不再寄：重複寄信比漏寄糟。 */
  await pauseSending(db, campaign.id, 'provider_error');
  const result = await updateOwnBatch(
    db,
    claim,
    'status = ?4, sending_at = NULL, error = ?5',
    claim.retry ? 'unknown' : 'failed',
    `${name ?? 'error'} (${status})`
  );
  const failed = claim.retry ? 0 : result.meta.changes;
  await releaseQuota(db, failed, claim.day);
  return report('rejected', { no: batchNo, sent: 0, skipped: 0, failed });
}

/** 送出一批。中斷後再呼叫即可續寄 */
export async function sendNextBatch(
  env: Env,
  id: string,
  mailer: BatchMailer = createMailer(env),
  now = new Date()
): Promise<SendReport> {
  const db = env.CONTENT_DB;
  let campaign = await findCampaign(db, id);
  if (campaign.status === 'draft') throw new MailError('not_confirmed', 409);
  if (campaign.status === 'cancelled') {
    throw new MailError('campaign_cancelled', 409);
  }
  if (campaign.status === 'done') return report('done');
  if (campaign.status === 'paused') {
    if (!isQuotaPause(campaign)) {
      await expireUncertain(db, now);
      if (await finalize(db, campaign)) return report('done');
      throw new MailError('campaign_paused', 409, {
        pauseReason: campaign.pause_reason,
      });
    }
    await db
      .prepare(
        `UPDATE mail_campaigns SET status = 'sending', pause_reason = NULL, updated_at = ?
         WHERE id = ? AND status = 'paused' AND pause_reason = ?`
      )
      .bind(now.toISOString(), id, campaign.pause_reason)
      .run();
    campaign = { ...campaign, status: 'sending', pause_reason: null };
  }

  await expireUncertain(db, now);
  const pending = await db
    .prepare(
      `SELECT * FROM mail_deliveries WHERE campaign_id = ? AND status = 'sending'
       ORDER BY id LIMIT 1`
    )
    .bind(id)
    .first<MailDeliveryRow>();
  let claim = pending
    ? await reclaimBatch(db, campaign, pending, now)
    : await claimBatch(db, campaign, now);
  // 重新認領時整批都被過濾掉或被別人認走
  if (claim === null) claim = await claimBatch(db, campaign, now);
  if ('outcome' in claim) return claim;

  const messages = await buildMessages(env, campaign, claim.rows);
  const result: BatchResult = messages
    ? await mailer.sendBatch(messages, messages[0].idempotencyKey)
    : { kind: 'not_configured' };

  if (result.kind === 'not_configured') {
    await putBack(db, claim);
    await pauseSending(db, id, 'mail_unavailable');
    return report('mail_unavailable');
  }
  if (result.kind === 'error') {
    return recordError(db, campaign, claim, result);
  }
  const batch = await recordAccepted(db, claim, result.results);
  return report((await finalize(db, campaign)) ? 'done' : 'sent', batch);
}

// ===== 暫停、取消、重試 =====

export async function pauseCampaign(db: D1Database, id: string): Promise<void> {
  await findCampaign(db, id);
  const result = await db
    .prepare(
      `UPDATE mail_campaigns SET status = 'paused', pause_reason = 'manual', updated_at = ?
       WHERE id = ? AND status IN ('sending', 'paused')`
    )
    .bind(new Date().toISOString(), id)
    .run();
  if (result.meta.changes === 0) throw new MailError('invalid_state', 409);
}

export async function resumeCampaign(
  db: D1Database,
  id: string
): Promise<void> {
  await findCampaign(db, id);
  const result = await db
    .prepare(
      `UPDATE mail_campaigns SET status = 'sending', pause_reason = NULL, updated_at = ?
       WHERE id = ? AND status = 'paused'`
    )
    .bind(new Date().toISOString(), id)
    .run();
  if (result.meta.changes === 0) throw new MailError('invalid_state', 409);
}

export async function cancelCampaign(
  db: D1Database,
  id: string
): Promise<void> {
  await findCampaign(db, id);
  const now = new Date().toISOString();
  const cancelled =
    "EXISTS (SELECT 1 FROM mail_campaigns WHERE id = ?1 AND status = 'cancelled')";
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE mail_campaigns
         SET status = 'cancelled', pause_reason = NULL, completed_at = ?2, updated_at = ?2
         WHERE id = ?1 AND status IN ('sending', 'paused')`
      )
      .bind(id, now),
    db
      .prepare(
        `UPDATE mail_deliveries SET status = 'skipped', error = 'cancelled'
         WHERE campaign_id = ?1 AND status = 'queued' AND ${cancelled}`
      )
      .bind(id),
    db
      .prepare(
        `UPDATE mail_deliveries SET status = 'unknown', sending_at = NULL, error = 'cancelled'
         WHERE campaign_id = ?1 AND status = 'sending' AND ${cancelled}`
      )
      .bind(id),
  ]);
  if (updated.meta.changes === 0) throw new MailError('invalid_state', 409);
}

/** 把失敗的信放回待送；unknown 不在此列，可能已經寄達 */
export async function retryFailed(db: D1Database, id: string): Promise<number> {
  const campaign = await findCampaign(db, id);
  if (campaign.status === 'draft' || campaign.status === 'cancelled') {
    throw new MailError('invalid_state', 409);
  }
  const retryable =
    "campaign_id = ?1 AND status = 'failed' AND email IS NOT NULL";
  const [, queued] = await db.batch([
    db
      .prepare(
        `UPDATE mail_campaigns
         SET status = CASE WHEN status = 'done' THEN 'sending' ELSE status END,
             completed_at = NULL, updated_at = ?2
         WHERE id = ?1 AND status IN ('sending', 'paused', 'done')
           AND EXISTS (SELECT 1 FROM mail_deliveries WHERE ${retryable})`
      )
      .bind(id, new Date().toISOString()),
    db
      .prepare(
        `UPDATE mail_deliveries
         SET status = 'queued', batch_no = NULL, sending_at = NULL,
             first_sending_at = NULL, reserved_day = NULL, error = NULL
         WHERE ${retryable} AND EXISTS
           (SELECT 1 FROM mail_campaigns
            WHERE id = ?1 AND status IN ('sending', 'paused'))`
      )
      .bind(id),
  ]);
  if (queued.meta.changes === 0) {
    throw new MailError('nothing_to_retry', 409);
  }
  return queued.meta.changes;
}

// ===== 排程 =====

/** 續寄已確認且未完成的 campaign；手動暫停與寄送錯誤的不動 */
export async function resumePendingCampaigns(
  env: Env,
  mailer: BatchMailer = createMailer(env),
  clock: () => Date = () => new Date()
): Promise<number> {
  // test 環境只由後台手動寄送
  if (env.ETERNITY_TEST_ENV === 'true') return 0;
  const db = env.CONTENT_DB;
  const { results } = await db
    .prepare(
      `SELECT id FROM mail_campaigns
       WHERE status = 'sending'
          OR (status = 'paused' AND pause_reason IN ('budget', 'provider_quota'))
       ORDER BY confirmed_at`
    )
    .all<{ id: string }>();

  let batches = 0;
  for (const { id } of results ?? []) {
    let outcome: SendOutcome = 'sent';
    let retried = false;
    while (batches < RESUME_MAX_BATCHES) {
      // 每批取當下時間：認領期限以它起算
      outcome = (await sendNextBatch(env, id, mailer, clock())).outcome;
      batches++;
      // 下一次排程已超過重送期限，結果不明的批次當場再送一次
      if (outcome === 'uncertain' && !retried) retried = true;
      else if (outcome !== 'sent') break;
    }
    // 額度或寄信設定的問題對其他 campaign 一樣成立
    if (
      outcome !== 'done' &&
      outcome !== 'busy' &&
      outcome !== 'uncertain' &&
      outcome !== 'rejected'
    ) {
      break;
    }
  }
  return batches;
}

/**
 * 清掉結束或暫停超過保留期限的收件信箱，狀態與統計保留。暫停的 campaign
 * 沒了信箱就寄不出去，同時取消，之後不能繼續或重試。
 */
export async function purgeDeliveryEmails(
  db: D1Database,
  now = new Date()
): Promise<number> {
  const cutoff = new Date(now.getTime() - EMAIL_RETENTION_MS).toISOString();
  const stale =
    "(SELECT id FROM mail_campaigns WHERE status = 'paused' AND updated_at < ?1)";
  // 同一個交易；campaign 最後才改狀態，前面的陳述式才認得出它們
  const [cleared] = await db.batch([
    db
      .prepare(
        `UPDATE mail_deliveries SET email = NULL
         WHERE email IS NOT NULL AND campaign_id IN
           (SELECT id FROM mail_campaigns
            WHERE (status IN ('done', 'cancelled') AND completed_at < ?1)
               OR (status = 'paused' AND updated_at < ?1))`
      )
      .bind(cutoff),
    db
      .prepare(
        `UPDATE mail_deliveries SET status = 'skipped', error = 'cancelled'
         WHERE status = 'queued' AND campaign_id IN ${stale}`
      )
      .bind(cutoff),
    db
      .prepare(
        `UPDATE mail_deliveries SET status = 'unknown', sending_at = NULL, error = 'cancelled'
         WHERE status = 'sending' AND campaign_id IN ${stale}`
      )
      .bind(cutoff),
    db
      .prepare(
        `UPDATE mail_campaigns
         SET status = 'cancelled', pause_reason = NULL, completed_at = ?2, updated_at = ?2
         WHERE status = 'paused' AND updated_at < ?1`
      )
      .bind(cutoff, now.toISOString()),
  ]);
  return cleared.meta.changes;
}

/** 寄信相關資料表尚未建立 */
export function isMissingMailTable(err: unknown): boolean {
  return [
    'mail_campaigns',
    'mail_deliveries',
    'mail_notified',
    'mail_daily_usage',
    'uep_subscriptions',
    'uep_mail_suppressions',
  ].some((table) => isMissingTable(err, table));
}

/** 每日排程的寄信工作；清理與續寄互不影響，也不讓其他維護失敗 */
export async function runScheduledMail(env: Env): Promise<void> {
  const tasks: Array<[string, () => Promise<number>]> = [
    ['結束', () => finalizeIdle(env.CONTENT_DB, new Date())],
    ['清理收件信箱', () => purgeDeliveryEmails(env.CONTENT_DB)],
    ['續寄', () => resumePendingCampaigns(env)],
  ];
  for (const [label, task] of tasks) {
    try {
      const count = await task();
      if (count > 0) console.log(`[cron] 通知信${label}: ${count}`);
    } catch (error) {
      if (!isMissingMailTable(error)) {
        console.error(`[cron] 通知信${label}失敗:`, error);
      }
    }
  }
}
