/* global AbortController */

/** 通知信後台的資料存取 */
import { apiFetch } from '../editorHelpers';

export type CampaignStatus =
  | 'draft'
  | 'sending'
  | 'paused'
  | 'done'
  | 'cancelled';

export type PauseReason =
  | 'manual'
  | 'budget'
  | 'provider_quota'
  | 'provider_error'
  | 'mail_unavailable';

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

export interface DeliveryCounts {
  total: number;
  queued: number;
  sending: number;
  sent: number;
  failed: number;
  skipped: number;
  unknown: number;
}

export interface CampaignSummary {
  id: string;
  subject: string;
  status: CampaignStatus;
  pauseReason: PauseReason | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  confirmedAt: string | null;
  completedAt: string | null;
  counts: DeliveryCounts;
}

export interface PageFlags {
  locked: boolean;
  gated: boolean;
  notPublic: boolean;
}

export interface CampaignItem {
  pageId: string;
  label: string;
  /** 頁面已消失時為 null */
  title: string | null;
  area: string | null;
  url: string | null;
  available: boolean;
  flags: PageFlags | null;
}

export interface DeliveryFailure {
  userId: number;
  username: string | null;
  email: string | null;
  status: 'failed' | 'unknown';
  error: string | null;
  attempts: number;
}

export interface CampaignDetail extends CampaignSummary {
  intro: string;
  items: CampaignItem[];
  failures: DeliveryFailure[];
}

export interface Candidate {
  pageId: string;
  area: string;
  pageType: string;
  title: string;
  slug: string;
  url: string | null;
  updatedAt: string;
  lastNotifiedAt: string | null;
  changed: boolean;
  flags: PageFlags;
}

export interface CandidateList {
  announcements: Candidate[];
  content: Candidate[];
}

export interface Quota {
  day: string;
  limit: number;
  used: number;
  remaining: number;
}

export interface MailOverview {
  recipients: number;
  quota: Quota;
  batchSize: number;
  mailConfigured: boolean;
}

export interface SendReport {
  outcome: SendOutcome;
  batch: { no: number; sent: number; skipped: number; failed: number } | null;
  campaign: CampaignSummary;
  quota: Quota;
}

export interface Suppression {
  hashPrefix: string;
  reason: string;
  createdAt: string;
}

export type SubscriberStatus =
  | 'pending'
  | 'active'
  | 'unsubscribed'
  | 'suppressed';

export interface Subscriber {
  userId: number;
  username: string;
  alias: string;
  accountActive: boolean;
  email: string;
  status: SubscriberStatus;
  verifiedAt: string | null;
  updatedAt: string;
}

export interface SubscriberList {
  counts: Record<SubscriberStatus, number>;
  subscribers: Subscriber[];
}

export interface DraftPayload {
  subject: string;
  intro: string;
  items: Array<{ pageId: string; label?: string }>;
}

export interface MailResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
  details?: { field?: string; pageIds?: string[]; pauseReason?: PauseReason };
}

const call = <T>(path: string, init?: Parameters<typeof apiFetch>[1]) =>
  apiFetch<T>(`/api/admin/mail/${path}`, init) as Promise<MailResult<T>>;

const post = <T>(path: string, body: unknown = {}) =>
  call<T>(path, { method: 'POST', body: JSON.stringify(body) });

export const fetchOverview = () => call<MailOverview>('overview');
export const fetchCandidates = () => call<CandidateList>('candidates');
export const fetchCampaigns = () =>
  call<{ campaigns: CampaignSummary[] }>('campaigns');
export const fetchCampaign = (id: string) =>
  call<CampaignDetail>(`campaigns/${id}`);
export const createCampaign = (draft: DraftPayload) =>
  post<CampaignDetail>('campaigns', draft);
export const updateCampaign = (id: string, draft: DraftPayload) =>
  call<CampaignDetail>(`campaigns/${id}`, {
    method: 'PUT',
    body: JSON.stringify(draft),
  });
export const deleteCampaign = (id: string) =>
  post<{ id: string }>(`campaigns/${id}/delete`);
export const fetchPreview = (id: string) =>
  call<{ subject: string; html: string; text: string }>(
    `campaigns/${id}/preview`
  );
export const sendTest = (id: string, email: string) =>
  post<{ mailSent: boolean }>(`campaigns/${id}/test`, { email });
/** `expectedUpdatedAt` 是畫面上那一版草稿，別處改過時伺服器會拒絕 */
export const confirmCampaign = (id: string, expectedUpdatedAt: string) =>
  post<{ campaign: CampaignSummary }>(`campaigns/${id}/confirm`, {
    expectedUpdatedAt,
  });
export const SEND_TIMEOUT_MS = 30_000;

/** 逾時視同連線失敗，由寄送迴圈決定何時再試 */
export async function sendNext(id: string) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), SEND_TIMEOUT_MS);
  try {
    return await call<SendReport>(`campaigns/${id}/send-next`, {
      method: 'POST',
      body: '{}',
      signal: abort.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}
export const pauseCampaign = (id: string) =>
  post<{ campaign: CampaignSummary }>(`campaigns/${id}/pause`);
export const resumeCampaign = (id: string) =>
  post<{ campaign: CampaignSummary }>(`campaigns/${id}/resume`);
export const cancelCampaign = (id: string) =>
  post<{ campaign: CampaignSummary }>(`campaigns/${id}/cancel`);
export const retryCampaign = (id: string) =>
  post<{ queued: number; campaign: CampaignSummary }>(`campaigns/${id}/retry`);
export const fetchSubscribers = () => call<SubscriberList>('subscribers');
export const fetchSuppressions = () =>
  call<{ suppressions: Suppression[] }>('suppressions');
export const removeSuppression = (email: string) =>
  post<{ removed: boolean }>('suppressions/remove', { email });
