/**
 * 更新通知信的後台端點（/api/admin/mail/*）
 *
 * 只收 admin JWT：API_TOKEN、LOBBY_TOKEN 與讀者 token 一律拒絕。回應含收件
 * 信箱，一律不快取。寫入只用 POST 與 PUT。
 */

import { requireJwt } from './auth';
import {
  campaignDetail,
  campaignSummary,
  confirmCampaign,
  createCampaign,
  currentRecipients,
  deleteCampaign,
  listCampaigns,
  previewCampaign,
  sendTestMail,
  updateCampaign,
} from './mail-campaigns';
import { listCandidates } from './mail-candidates';
import {
  cancelCampaign,
  isMissingMailTable,
  MAIL_BATCH_SIZE,
  pauseCampaign,
  resumeCampaign,
  retryFailed,
  sendNextBatch,
} from './mail-delivery';
import { trimOrigin } from './mail-content';
import { MailError } from './mail-error';
import { quotaStatus } from './mail-quota';
import { createMailer, type BatchMailer } from './mailer';
import type { Env, JwtPayload } from './types';
import { emailHash, parseEmail } from './uep-subscription';

type Cors = Record<string, string>;

const PREFIX = '/api/admin/mail/';
const CAMPAIGN_PATH =
  /^\/api\/admin\/mail\/campaigns\/([0-9a-f-]{36})(?:\/(preview|test|confirm|send-next|pause|resume|cancel|retry|delete))?$/;
const HASH_PREFIX_LENGTH = 12;

function respond(body: unknown, status: number, cors: Cors): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    },
  });
}

async function readBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new MailError('invalid_json', 400);
  }
}

async function readAddress(request: Request): Promise<string> {
  const body = (await readBody(request)) as { email?: unknown } | null;
  const email = parseEmail(body?.email);
  if (!email) throw new MailError('invalid_email', 400);
  return email;
}

function requireMethod(request: Request, method: string): void {
  if (request.method !== method) {
    throw new MailError('method_not_allowed', 405);
  }
}

// ===== 概況、抑制名單與訂閱者 =====

async function overview(env: Env) {
  const [recipients, quota] = await Promise.all([
    currentRecipients(env.CONTENT_DB),
    quotaStatus(env.CONTENT_DB),
  ]);
  return {
    recipients: recipients.length,
    quota,
    batchSize: MAIL_BATCH_SIZE,
    mailConfigured: !!(env.RESEND_API_KEY && env.MAIL_FROM),
  };
}

async function listSuppressions(db: D1Database) {
  const { results } = await db
    .prepare(
      'SELECT email_hash, reason, created_at FROM uep_mail_suppressions ORDER BY created_at DESC'
    )
    .all<{ email_hash: string; reason: string; created_at: string }>();
  return (results ?? []).map((row) => ({
    hashPrefix: row.email_hash.slice(0, HASH_PREFIX_LENGTH),
    reason: row.reason,
    createdAt: row.created_at,
  }));
}

async function removeSuppression(db: D1Database, email: string) {
  const result = await db
    .prepare('DELETE FROM uep_mail_suppressions WHERE email_hash = ?')
    .bind(await emailHash(email))
    .run();
  return { removed: result.meta.changes > 0 };
}

async function listSubscribers(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT s.user_id, u.username, u.alias, u.is_active, s.email, s.status, s.verified_at,
              s.updated_at, m.email_hash IS NOT NULL AS suppressed
       FROM uep_subscriptions s
       JOIN uep_users u ON u.id = s.user_id AND u.deleted_at IS NULL
       LEFT JOIN uep_mail_suppressions m ON m.email_hash = s.email_hash
       ORDER BY s.updated_at DESC`
    )
    .all<{
      user_id: number;
      username: string;
      alias: string;
      is_active: number;
      email: string;
      status: 'pending' | 'active' | 'unsubscribed';
      verified_at: string | null;
      updated_at: string;
      suppressed: number;
    }>();
  const counts = { pending: 0, active: 0, unsubscribed: 0, suppressed: 0 };
  const subscribers = (results ?? []).map((row) => {
    const status = row.suppressed ? ('suppressed' as const) : row.status;
    counts[status]++;
    return {
      userId: row.user_id,
      username: row.username,
      alias: row.alias,
      accountActive: row.is_active === 1,
      email: row.email,
      status,
      verifiedAt: row.verified_at,
      updatedAt: row.updated_at,
    };
  });
  return { counts, subscribers };
}

// ===== 路由分派 =====

async function campaignRoute(
  id: string,
  action: string | undefined,
  request: Request,
  env: Env,
  mailer: BatchMailer
): Promise<unknown> {
  const db = env.CONTENT_DB;
  if (!action) {
    if (request.method === 'PUT') {
      await updateCampaign(db, id, await readBody(request));
    } else {
      requireMethod(request, 'GET');
    }
    return campaignDetail(env, id);
  }
  if (action === 'preview') {
    requireMethod(request, 'GET');
    return previewCampaign(env, id);
  }
  requireMethod(request, 'POST');
  switch (action) {
    case 'delete':
      await deleteCampaign(db, id);
      return { id };
    case 'test':
      return sendTestMail(env, id, await readAddress(request), mailer);
    case 'confirm':
      await confirmCampaign(env, id, await readBody(request));
      break;
    case 'send-next': {
      const result = await sendNextBatch(env, id, mailer);
      return {
        ...result,
        campaign: await campaignSummary(db, id),
        quota: await quotaStatus(db),
      };
    }
    case 'pause':
      await pauseCampaign(db, id);
      break;
    case 'resume':
      await resumeCampaign(db, id);
      break;
    case 'cancel':
      await cancelCampaign(db, id);
      break;
    case 'retry': {
      const queued = await retryFailed(db, id);
      return { queued, campaign: await campaignSummary(db, id) };
    }
  }
  return { campaign: await campaignSummary(db, id) };
}

async function dispatch(
  path: string,
  request: Request,
  env: Env,
  admin: JwtPayload,
  mailer: BatchMailer
): Promise<unknown> {
  const db = env.CONTENT_DB;
  if (path === '/api/admin/mail/candidates') {
    requireMethod(request, 'GET');
    return listCandidates(db, trimOrigin(env.UEP_SITE_URL));
  }
  if (path === '/api/admin/mail/overview') {
    requireMethod(request, 'GET');
    return overview(env);
  }
  if (path === '/api/admin/mail/subscribers') {
    requireMethod(request, 'GET');
    return listSubscribers(db);
  }
  if (path === '/api/admin/mail/suppressions') {
    requireMethod(request, 'GET');
    return { suppressions: await listSuppressions(db) };
  }
  if (path === '/api/admin/mail/suppressions/remove') {
    requireMethod(request, 'POST');
    return removeSuppression(db, await readAddress(request));
  }
  if (path === '/api/admin/mail/campaigns') {
    if (request.method === 'POST') {
      const id = await createCampaign(db, await readBody(request), admin.sub);
      return campaignDetail(env, id);
    }
    requireMethod(request, 'GET');
    return { campaigns: await listCampaigns(db) };
  }
  const match = CAMPAIGN_PATH.exec(path);
  if (!match) throw new MailError('not_found', 404);
  return campaignRoute(match[1], match[2], request, env, mailer);
}

/** 非本模組的路徑回 null（交回主路由繼續） */
export async function handleAdminMailRoutes(
  path: string,
  request: Request,
  env: Env,
  cors: Cors,
  mailer: BatchMailer = createMailer(env)
): Promise<Response | null> {
  if (!path.startsWith(PREFIX)) return null;
  const admin = await requireJwt(request, env);
  if (!admin) return respond({ ok: false, error: 'Unauthorized' }, 401, cors);
  try {
    const data = await dispatch(path, request, env, admin, mailer);
    return respond({ ok: true, data }, 200, cors);
  } catch (err) {
    if (err instanceof MailError) {
      return respond(
        {
          ok: false,
          error: err.code,
          ...(err.details ? { details: err.details } : {}),
        },
        err.status,
        cors
      );
    }
    // Worker 先於 migration 部署時資料表還不存在
    if (isMissingMailTable(err)) {
      return respond({ ok: false, error: 'mail_schema_missing' }, 503, cors);
    }
    throw err;
  }
}
