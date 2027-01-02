/**
 * 通知信的草稿、預覽、測試信與確認寄出。
 *
 * 確認寄出時凍結收件名單、項目與信件內容，之後的寄送不再讀頁面資料。
 */

import {
  candidateFlags,
  findPages,
  isNotifiable,
  pageContentHashes,
  type CandidateFlags,
  type CandidateRow,
} from './mail-candidates';
import {
  pageUrl,
  renderMail,
  trimOrigin,
  withUnsubscribeUrl,
  type RenderedMail,
} from './mail-content';
import { MailError } from './mail-error';
import { quotaDay, releaseQuota, reserveQuota } from './mail-quota';
import type { BatchMailer } from './mailer';
import type { Env, MailCampaignRow } from './types';
import { emailHash, issueUnsubscribeToken } from './uep-subscription';

const SUBJECT_MAX = 150;
const INTRO_MAX = 1000;
const LABEL_MAX = 200;
const ITEMS_MAX = 50;
const TEST_SUBJECT_PREFIX = '[測試] ';

interface DraftItem {
  pageId: string;
  label: string;
}

export interface FrozenItem extends DraftItem {
  url: string;
  area: string;
  contentHash: string;
}

export interface DeliveryCounts {
  total: number;
  queued: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
  unknown: number;
}

const emptyCounts = (): DeliveryCounts => ({
  total: 0,
  queued: 0,
  sending: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  unknown: 0,
});

export async function findCampaign(
  db: D1Database,
  id: string
): Promise<MailCampaignRow> {
  const row = await db
    .prepare('SELECT * FROM mail_campaigns WHERE id = ?')
    .bind(id)
    .first<MailCampaignRow>();
  if (!row) throw new MailError('not_found', 404);
  return row;
}

async function deliveryCounts(
  db: D1Database,
  campaignId?: string
): Promise<Map<string, DeliveryCounts>> {
  const statement = db.prepare(
    `SELECT campaign_id, status, COUNT(*) AS n FROM mail_deliveries
     ${campaignId ? 'WHERE campaign_id = ?' : ''}
     GROUP BY campaign_id, status`
  );
  const { results } = await (
    campaignId ? statement.bind(campaignId) : statement
  ).all<{
    campaign_id: string;
    status: keyof Omit<DeliveryCounts, 'total'>;
    n: number;
  }>();
  const map = new Map<string, DeliveryCounts>();
  for (const row of results ?? []) {
    const counts = map.get(row.campaign_id) ?? emptyCounts();
    counts[row.status] = row.n;
    counts.total += row.n;
    map.set(row.campaign_id, counts);
  }
  return map;
}

function summary(row: MailCampaignRow, counts?: DeliveryCounts) {
  return {
    id: row.id,
    subject: row.subject,
    status: row.status,
    pauseReason: row.pause_reason,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    confirmedAt: row.confirmed_at,
    completedAt: row.completed_at,
    counts: counts ?? emptyCounts(),
  };
}

export async function campaignSummary(db: D1Database, id: string) {
  const row = await findCampaign(db, id);
  return summary(row, (await deliveryCounts(db, id)).get(id));
}

export async function listCampaigns(db: D1Database) {
  const [{ results }, counts] = await Promise.all([
    db
      .prepare('SELECT * FROM mail_campaigns ORDER BY created_at DESC')
      .all<MailCampaignRow>(),
    deliveryCounts(db),
  ]);
  return (results ?? []).map((row) => summary(row, counts.get(row.id)));
}

export async function campaignDetail(env: Env, id: string) {
  const db = env.CONTENT_DB;
  const site = trimOrigin(env.UEP_SITE_URL);
  const row = await findCampaign(db, id);
  const stored = JSON.parse(row.items_json) as Array<DraftItem & FrozenItem>;
  const pages = await findPages(
    db,
    stored.map((item) => item.pageId)
  );
  const flags = await candidateFlags(db, [...pages.values()]);
  const { results } = await db
    .prepare(
      `SELECT d.status, d.error, d.attempts, d.user_id, d.email, u.username
       FROM mail_deliveries d LEFT JOIN uep_users u ON u.id = d.user_id
       WHERE d.campaign_id = ? AND d.status IN ('failed', 'unknown')
       ORDER BY d.id`
    )
    .bind(id)
    .all<{
      status: string;
      error: string | null;
      attempts: number;
      user_id: number;
      email: string | null;
      username: string | null;
    }>();

  return {
    ...summary(row, (await deliveryCounts(db, id)).get(id)),
    intro: row.intro,
    items: stored.map((item) => {
      const page = pages.get(item.pageId);
      return {
        pageId: item.pageId,
        label: item.label,
        title: page?.title ?? null,
        area: page?.area ?? item.area ?? null,
        url: item.url ?? (site && page ? pageUrl(site, page) : null),
        available: !!page && isNotifiable(page),
        flags: (flags.get(item.pageId) ?? null) as CandidateFlags | null,
      };
    }),
    failures: (results ?? []).map((failure) => ({
      userId: failure.user_id,
      username: failure.username,
      email: failure.email,
      status: failure.status,
      error: failure.error,
      attempts: failure.attempts,
    })),
  };
}

// ===== 草稿 =====

interface DraftInput {
  subject: string;
  intro: string;
  items: DraftItem[];
}

const invalid = (field: string) =>
  new MailError('invalid_input', 400, { field });

const singleLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim();

/** 頁面標題作為顯示文字時截到上限，不讓代理字元被切成一半 */
const titleLabel = (title: string) =>
  singleLine(title)
    .slice(0, LABEL_MAX)
    .replace(/[\uD800-\uDBFF]$/, '');

/** 檢查草稿內容與項目頁面；顯示文字省略時用頁面標題 */
async function readDraft(db: D1Database, body: unknown): Promise<DraftInput> {
  const input = (body ?? {}) as Record<string, unknown>;
  const subject =
    typeof input.subject === 'string' ? input.subject.trim() : null;
  if (!subject || subject.length > SUBJECT_MAX || /[\r\n]/.test(subject)) {
    throw invalid('subject');
  }
  const intro = input.intro === undefined ? '' : input.intro;
  if (typeof intro !== 'string' || intro.length > INTRO_MAX) {
    throw invalid('intro');
  }
  const raw = input.items === undefined ? [] : input.items;
  if (!Array.isArray(raw) || raw.length > ITEMS_MAX) throw invalid('items');

  const entries = raw.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    if (typeof item.pageId !== 'string' || !item.pageId) throw invalid('items');
    const label = item.label === undefined ? '' : item.label;
    if (typeof label !== 'string' || label.length > LABEL_MAX) {
      throw invalid('items');
    }
    return {
      pageId: item.pageId,
      label: singleLine(label),
    };
  });
  if (new Set(entries.map((item) => item.pageId)).size !== entries.length) {
    throw invalid('items');
  }

  const pages = await findPages(
    db,
    entries.map((item) => item.pageId)
  );
  assertAvailable(entries, pages);
  const items = entries.map((item) => ({
    pageId: item.pageId,
    label: item.label || titleLabel(pages.get(item.pageId)!.title),
  }));
  return { subject, intro: intro.trim(), items };
}

function assertAvailable(
  items: DraftItem[],
  pages: Map<string, CandidateRow>
): void {
  const unavailable = items
    .map((item) => item.pageId)
    .filter((id) => !pages.has(id) || !isNotifiable(pages.get(id)!));
  if (unavailable.length > 0) {
    throw new MailError('item_unavailable', 409, { pageIds: unavailable });
  }
}

/** 帶版本條件的寫入沒有命中時，分辨是草稿被改過還是已經不是草稿 */
async function throwDraftConflict(db: D1Database, id: string): Promise<never> {
  const latest = await findCampaign(db, id);
  throw new MailError(
    latest.status === 'draft' ? 'stale_draft' : 'not_draft',
    409
  );
}

export async function createCampaign(
  db: D1Database,
  body: unknown,
  createdBy: string
): Promise<string> {
  const draft = await readDraft(db, body);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO mail_campaigns
         (id, subject, intro, items_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?)`
    )
    .bind(
      id,
      draft.subject,
      draft.intro,
      JSON.stringify(draft.items),
      createdBy,
      now,
      now
    )
    .run();
  return id;
}

export async function updateCampaign(
  db: D1Database,
  id: string,
  body: unknown
): Promise<void> {
  const current = await findCampaign(db, id);
  const draft = await readDraft(db, body);
  // updatedAt 兼作草稿版本，同一毫秒內的兩次儲存也要分得開
  const updatedAt = new Date(
    Math.max(Date.now(), Date.parse(current.updated_at) + 1)
  ).toISOString();
  const result = await db
    .prepare(
      `UPDATE mail_campaigns SET subject = ?, intro = ?, items_json = ?, updated_at = ?
       WHERE id = ? AND status = 'draft' AND updated_at = ?`
    )
    .bind(
      draft.subject,
      draft.intro,
      JSON.stringify(draft.items),
      updatedAt,
      id,
      current.updated_at
    )
    .run();
  if (result.meta.changes === 0) await throwDraftConflict(db, id);
}

export async function deleteCampaign(
  db: D1Database,
  id: string
): Promise<void> {
  await findCampaign(db, id);
  const result = await db
    .prepare("DELETE FROM mail_campaigns WHERE id = ? AND status = 'draft'")
    .bind(id)
    .run();
  if (result.meta.changes === 0) throw new MailError('not_draft', 409);
}

// ===== 信件內容 =====

function requireSite(env: Env): string {
  const site = trimOrigin(env.UEP_SITE_URL);
  if (!site) throw new MailError('mail_not_configured', 503);
  return site;
}

/** 會真的寄信的操作另需寄信服務的設定 */
function requireMailSettings(env: Env): void {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) {
    throw new MailError('mail_not_configured', 503);
  }
}

/** 草稿項目對到目前的頁面，組出連結；有不可用的頁面時拋錯 */
async function resolveItems(env: Env, campaign: MailCampaignRow) {
  const site = requireSite(env);
  const items = JSON.parse(campaign.items_json) as DraftItem[];
  const pages = await findPages(
    env.CONTENT_DB,
    items.map((item) => item.pageId)
  );
  assertAvailable(items, pages);
  return items.map((item) => {
    const page = pages.get(item.pageId)!;
    return {
      pageId: item.pageId,
      label: item.label,
      url: pageUrl(site, page),
      area: page.area,
    };
  });
}

/** 草稿即時組版；確認後回凍結的內容 */
async function campaignMail(
  env: Env,
  campaign: MailCampaignRow
): Promise<RenderedMail> {
  if (campaign.mail_html !== null && campaign.mail_text !== null) {
    return { html: campaign.mail_html, text: campaign.mail_text };
  }
  return renderMail({
    subject: campaign.subject,
    intro: campaign.intro,
    items: await resolveItems(env, campaign),
  });
}

/** 預覽與測試信沒有收件帳號，退訂連結指向落點頁但不能退訂任何人 */
const sampleUnsubscribeUrl = (env: Env) =>
  `${requireSite(env)}/subscription/unsubscribe?token=preview`;

export async function previewCampaign(env: Env, id: string) {
  const campaign = await findCampaign(env.CONTENT_DB, id);
  const mail = withUnsubscribeUrl(
    await campaignMail(env, campaign),
    sampleUnsubscribeUrl(env)
  );
  return { subject: campaign.subject, ...mail };
}

export async function sendTestMail(
  env: Env,
  id: string,
  email: string,
  mailer: BatchMailer
): Promise<{ mailSent: boolean }> {
  const db = env.CONTENT_DB;
  const campaign = await findCampaign(db, id);
  requireMailSettings(env);
  const suppressed = await db
    .prepare('SELECT 1 AS ok FROM uep_mail_suppressions WHERE email_hash = ?')
    .bind(await emailHash(email))
    .first();
  if (suppressed) throw new MailError('suppressed', 409);

  const mail = withUnsubscribeUrl(
    await campaignMail(env, campaign),
    sampleUnsubscribeUrl(env)
  );
  const day = quotaDay();
  if (!(await reserveQuota(db, 1, day))) {
    throw new MailError('budget_exhausted', 429);
  }
  const key = `campaign-test/${crypto.randomUUID()}`;
  // 用批次呼叫寄單封，才分得出確定沒寄與結果不明
  const result = await mailer.sendBatch(
    [
      {
        to: email,
        subject: `${TEST_SUBJECT_PREFIX}${campaign.subject}`,
        ...mail,
        idempotencyKey: key,
      },
    ],
    key
  );
  const mailSent = result.kind === 'accepted' && result.results[0].allowed;
  // 逾時與服務端錯誤可能已經寄出，額度不退
  const uncertain =
    result.kind === 'error' && (result.status === null || result.status >= 500);
  if (!mailSent && !uncertain) await releaseQuota(db, 1, day);
  return { mailSent };
}

// ===== 收件名單與確認寄出 =====

export interface Recipient {
  user_id: number;
  email: string;
  email_hash: string;
}

/** 目前會收到信的人：啟用中、帳號有效、未被抑制，同一收件匣只算一次 */
export async function currentRecipients(db: D1Database): Promise<Recipient[]> {
  const { results } = await db
    .prepare(
      `SELECT s.user_id, s.email, s.email_hash
       FROM uep_subscriptions s JOIN uep_users u ON u.id = s.user_id
       WHERE s.status = 'active' AND u.is_active = 1 AND u.deleted_at IS NULL
         AND s.email_hash NOT IN (SELECT email_hash FROM uep_mail_suppressions)
       ORDER BY s.user_id`
    )
    .all<Recipient>();
  const byHash = new Map<string, Recipient>();
  for (const row of results ?? []) {
    if (!byHash.has(row.email_hash)) byHash.set(row.email_hash, row);
  }
  return [...byHash.values()];
}

export async function confirmCampaign(
  env: Env,
  id: string,
  body: unknown
): Promise<void> {
  const db = env.CONTENT_DB;
  const campaign = await findCampaign(db, id);
  if (campaign.status !== 'draft') throw new MailError('not_draft', 409);
  const expected = (body as { expectedUpdatedAt?: unknown } | null)
    ?.expectedUpdatedAt;
  if (typeof expected !== 'string') throw invalid('expectedUpdatedAt');
  if (expected !== campaign.updated_at) {
    throw new MailError('stale_draft', 409);
  }
  requireMailSettings(env);

  const apiOrigin = trimOrigin(env.API_PUBLIC_URL);
  // 簽不出退訂 token 就不能寄
  if (!apiOrigin || (await issueUnsubscribeToken(env, 0, '')) === null) {
    throw new MailError('mail_not_configured', 503);
  }
  const resolved = await resolveItems(env, campaign);
  if (resolved.length === 0) throw new MailError('no_items', 409);
  const recipients = await currentRecipients(db);
  if (recipients.length === 0) throw new MailError('no_recipients', 409);

  const hashes = await pageContentHashes(
    db,
    resolved.map((item) => item.pageId)
  );
  const items: FrozenItem[] = resolved.map((item) => ({
    ...item,
    contentHash: hashes.get(item.pageId)!,
  }));
  const mail = renderMail({
    subject: campaign.subject,
    intro: campaign.intro,
    items,
  });
  const nonce = crypto.randomUUID();
  const now = new Date().toISOString();

  /* 同一個交易：草稿轉為寄送中，名單只在本次轉換成功時寫入。updated_at
     相符才轉換，期間被改過的草稿不會以舊內容寄出。 */
  const [updated] = await db.batch([
    db
      .prepare(
        `UPDATE mail_campaigns
         SET status = 'sending', confirmed_at = ?1, updated_at = ?1, items_json = ?2,
             mail_html = ?3, mail_text = ?4, api_origin = ?5, confirm_nonce = ?6
         WHERE id = ?7 AND status = 'draft' AND updated_at = ?8`
      )
      .bind(
        now,
        JSON.stringify(items),
        mail.html,
        mail.text,
        apiOrigin,
        nonce,
        id,
        campaign.updated_at
      ),
    db
      .prepare(
        `INSERT OR IGNORE INTO mail_deliveries
           (campaign_id, user_id, email, email_hash, status)
         SELECT ?1, json_extract(value, '$.user_id'), json_extract(value, '$.email'),
                json_extract(value, '$.email_hash'), 'queued'
         FROM json_each(?2)
         WHERE EXISTS (SELECT 1 FROM mail_campaigns WHERE id = ?1 AND confirm_nonce = ?3)
         ORDER BY key`
      )
      .bind(id, JSON.stringify(recipients), nonce),
  ]);
  if (updated.meta.changes === 0) await throwDraftConflict(db, id);
}
