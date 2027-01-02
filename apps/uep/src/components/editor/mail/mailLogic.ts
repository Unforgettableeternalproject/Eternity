/** 通知信後台的文案、上限與選取規則 */
import type {
  Candidate,
  CampaignStatus,
  MailResult,
  PageFlags,
  PauseReason,
  SendOutcome,
  SubscriberStatus,
} from './mailApi';

export const LIMITS = { subject: 150, intro: 1000, label: 200, items: 50 };

/** 稍後再試的等待間隔；總和要超過伺服器認領一批的兩分鐘 */
export const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 60_000];

export const OUTCOME_ACTION: Record<
  SendOutcome,
  'continue' | 'finish' | 'wait' | 'stop'
> = {
  sent: 'continue',
  done: 'finish',
  busy: 'wait',
  rate_limited: 'wait',
  uncertain: 'wait',
  budget: 'stop',
  provider_quota: 'stop',
  rejected: 'stop',
  mail_unavailable: 'stop',
};

export const OUTCOME_TEXT: Record<SendOutcome, string> = {
  sent: '已送出一批。',
  done: '寄送完成。',
  busy: '上一批還在處理中。',
  rate_limited: '寄信服務要求放慢速度。',
  uncertain: '上一批的結果還不確定。',
  budget: '今天的寄信額度用完了，隔天可以直接繼續寄送。',
  provider_quota: '寄信服務的額度用完了，隔天可以直接繼續寄送。',
  rejected:
    '寄信服務退回整批。查明原因後，失敗的先重試放回待寄，再繼續寄送；結果不明的不會重寄。',
  mail_unavailable: '寄信設定不完整。設定好之後再繼續寄送。',
};

const ERROR_TEXT: Record<string, string> = {
  Unauthorized: '登入已失效，請重新登入後再操作。',
  invalid_json: '送出的內容格式不正確。',
  not_found: '找不到這筆資料，可能已經刪除。',
  method_not_allowed: '伺服器不接受這個操作，請確認前後台版本一致。',
  mail_schema_missing: '寄信用的資料表尚未建立。',
  invalid_input: '草稿內容不符合限制。',
  item_unavailable: '有項目已經無法寄出，請移除後儲存。',
  not_draft: '這封信已經不是草稿，無法修改。',
  stale_draft: '草稿已在別處更新。',
  invalid_email: '電子信箱格式不正確。',
  suppressed: '這個信箱在不再寄送名單上。',
  budget_exhausted: '今天的寄信額度已用完。',
  mail_not_configured: '寄信尚未設定。',
  no_items: '至少要選一個項目。',
  no_recipients: '目前沒有會收到信的訂閱者。',
  not_confirmed: '這封信還沒有確認寄出。',
  campaign_cancelled: '這封信已經取消。',
  campaign_paused: '這封信目前是暫停狀態。',
  invalid_state: '目前的狀態不能執行這個操作。',
  nothing_to_retry: '沒有可以重試的信。',
};

const FIELD_TEXT: Record<string, string> = {
  expectedUpdatedAt: '缺少草稿版本，請重新整理後再確認。',
  subject: `主旨不可空白或換行，上限 ${LIMITS.subject} 字。`,
  intro: `引言上限 ${LIMITS.intro} 字。`,
  items: `項目最多 ${LIMITS.items} 個且不可重複，顯示文字各 ${LIMITS.label} 字以內。`,
};

/** 只有正式環境有每日排程 */
export const scheduleNote = (label: string) =>
  label === '正式環境' ? '正式環境的每日排程可能續寄。' : '';

/** 額度用完而暫停的信，正式環境的每日排程會自己續寄 */
export const cronResumes = (
  status: CampaignStatus | undefined,
  pauseReason: PauseReason | null | undefined,
  label: string | undefined
) =>
  label === '正式環境' &&
  status === 'paused' &&
  isQuotaPause(pauseReason ?? null);

export const CRON_NOTE = '每日排程會自動續寄，不想寄要按暫停。';

/** 按下時是等排程續寄的暫停，請求沒成功 */
export const CRON_PAUSE_FAILED_NOTE =
  '正式環境的每日排程仍會續寄，請再試一次。';

/** 伺服器端已經不會再寄；額度暫停仍會由排程續寄，不算 */
export const isSettled = ({
  status,
  pauseReason,
}: {
  status: CampaignStatus;
  pauseReason: PauseReason | null;
}) =>
  status === 'done' ||
  status === 'cancelled' ||
  (status === 'paused' && !isQuotaPause(pauseReason));

/** 暫停請求的回應可能遺失，不能斷定伺服器端的狀態 */
export const pauseFailedNote = (label: string) =>
  `可能仍在寄送，請重新讀取確認。${scheduleNote(label)}`;

/** 額度以 UTC 日計，跨日後先前讀到的剩餘數字不再成立 */
export const todayRemaining = (
  quota: { day: string; remaining: number } | undefined,
  now = new Date()
) => (quota?.day === now.toISOString().slice(0, 10) ? quota.remaining : null);

/** 「繼續寄送」的確認句 */
export function resumeQuestion({
  queued,
  unconfirmed,
  remaining,
  testEnv,
}: {
  queued: number;
  /** 送出中、結果還沒確認的封數 */
  unconfirmed: number;
  /** 今日剩餘額度；還沒讀到時為 null */
  remaining: number | null;
  testEnv: boolean;
}): string {
  if (queued === 0 && unconfirmed === 0) {
    return '沒有待寄的信，繼續後這封通知會直接結束，確定嗎？';
  }
  const mails =
    queued === 0
      ? `有 ${unconfirmed} 封結果未確認，會再確認一次。`
      : `待寄 ${queued} 封${
          unconfirmed > 0
            ? `，另有 ${unconfirmed} 封結果未確認，會再確認一次`
            : ''
        }。`;
  const quota =
    remaining === null
      ? '受每日額度限制，超過的之後再寄。'
      : `今日剩餘額度 ${remaining} 封，超過的之後再寄。`;
  const allow = testEnv ? '只寄給白名單內的信箱。' : '';
  return `${mails}${quota}${allow}確定嗎？`;
}

export const isKnownError = (code: string | undefined) =>
  !!code && code in ERROR_TEXT;

export function errorText(res: MailResult<unknown>): string {
  const code = res.error ?? '';
  const field = res.details?.field;
  if (code === 'invalid_input' && field && FIELD_TEXT[field]) {
    return FIELD_TEXT[field];
  }
  return ERROR_TEXT[code] ?? `操作失敗：${code || '未知錯誤'}`;
}

export const STATUS_LABEL: Record<CampaignStatus, string> = {
  draft: '草稿',
  sending: '寄送中',
  paused: '暫停',
  done: '已完成',
  cancelled: '已取消',
};

export const PAUSE_LABEL: Record<PauseReason, string> = {
  manual: '手動暫停',
  budget: '今日額度用完',
  provider_quota: '寄信服務額度用完',
  provider_error: '寄信服務退回整批',
  mail_unavailable: '寄信設定不完整',
};

/** 額度造成的暫停可以直接送下一批，其他原因要先解除暫停 */
export const isQuotaPause = (reason: PauseReason | null) =>
  reason === 'budget' || reason === 'provider_quota';

export const SUBSCRIBER_LABEL: Record<SubscriberStatus, string> = {
  active: '訂閱中',
  pending: '待驗證',
  unsubscribed: '已取消',
  suppressed: '不再寄送',
};

export const REASON_LABEL: Record<string, string> = {
  rejected: '收件人拒收',
  bounce: '退信',
  complaint: '投訴',
};

export const flagLabels = (flags: PageFlags | null): string[] =>
  flags
    ? [
        flags.locked ? '封存' : '',
        flags.gated ? '有解鎖條件' : '',
        flags.notPublic ? '訪客讀不到' : '',
      ].filter(Boolean)
    : [];

export const formatTime = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false }) : '—';

export interface DraftForm {
  subject: string;
  intro: string;
  /** 空白的顯示文字代表用頁面標題 */
  items: Array<{ pageId: string; label: string }>;
}

export const EMPTY_FORM: DraftForm = { subject: '', intro: '', items: [] };

export function formErrors(form: DraftForm) {
  const subject = form.subject.trim();
  return {
    subject:
      subject.length > LIMITS.subject
        ? `主旨超過 ${LIMITS.subject} 字`
        : /[\r\n]/.test(subject)
          ? '主旨不可換行'
          : null,
    intro:
      form.intro.length > LIMITS.intro ? `引言超過 ${LIMITS.intro} 字` : null,
    items:
      form.items.length > LIMITS.items
        ? `項目超過 ${LIMITS.items} 個`
        : form.items.some((item) => item.label.length > LIMITS.label)
          ? `有顯示文字超過 ${LIMITS.label} 字`
          : null,
  };
}

/** 加入有變動且沒有任何標記的項目；帶標記的只能逐一勾選 */
export function selectChanged(form: DraftForm, candidates: Candidate[]) {
  const selected = new Set(form.items.map((item) => item.pageId));
  const fresh = candidates.filter((c) => c.changed && !selected.has(c.pageId));
  const clean = fresh.filter((c) => flagLabels(c.flags).length === 0);
  return {
    items: [
      ...form.items,
      ...clean.map((c) => ({ pageId: c.pageId, label: '' })),
    ],
    added: clean.length,
    skipped: fresh.length - clean.length,
  };
}
