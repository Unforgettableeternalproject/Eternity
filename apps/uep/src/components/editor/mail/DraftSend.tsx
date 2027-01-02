/** 草稿的預覽、測試信與確認寄出 */
import { useEffect, useId, useState, useSyncExternalStore } from 'react';

import {
  confirmCampaign,
  fetchCampaign,
  fetchPreview,
  sendTest,
  type CampaignDetail,
  type MailOverview,
} from './mailApi';
import { flagLabels, isKnownError } from './mailLogic';
import { ErrorNote, useConfirmFocus, type MailEnv } from './mailShared';
import {
  getRunnerState,
  isSending,
  startSending,
  subscribeRunner,
} from './sendRunner';

interface Preview {
  subject: string;
  html: string;
  text: string;
}

interface Review {
  detail: CampaignDetail;
  overview: MailOverview;
}

export default function DraftSend({
  env,
  detail,
  dirty,
  onStale,
  onLeft,
}: {
  env: MailEnv;
  detail: CampaignDetail | null;
  dirty: boolean;
  onStale: (fresh: CampaignDetail) => void;
  onLeft: (id: string, note?: string) => void;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [email, setEmail] = useState('');
  const [testResult, setTestResult] = useState('');
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState<'preview' | 'test' | 'confirm' | null>(null);
  /** 草稿在別處被改過，重新預覽前不能確認 */
  const [outdated, setOutdated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { report, guard, arrived, target, refreshOverview } = env;
  const mailReady = !env.blocked;
  const summaryId = useId();
  const { trigger, back } = useConfirmFocus(!!review);
  const runner = useSyncExternalStore(
    subscribeRunner,
    getRunnerState,
    getRunnerState
  );
  const otherSending = isSending(runner) && runner.campaignId !== detail?.id;

  // 草稿一有變動，之前的預覽與確認畫面就不再對應
  useEffect(() => {
    setPreview(null);
    setReview(null);
    setTestResult('');
  }, [detail?.updatedAt, dirty]);

  const blocked = !detail || dirty || busy !== null;

  const showPreview = async () => {
    if (!detail) return;
    setBusy('preview');
    setError(null);
    const res = await fetchPreview(detail.id);
    setBusy(null);
    if (res.ok && res.data) {
      setPreview(res.data);
      setOutdated(false);
    } else setError(`預覽失敗。${report(res)}`);
  };

  const test = async () => {
    if (!detail || !guard()) return;
    setBusy('test');
    setError(null);
    setTestResult('');
    const res = await sendTest(detail.id, email.trim());
    setBusy(null);
    if (!res.ok || !res.data) {
      setError(`測試信失敗。${report(res)}`);
    } else if (res.data.mailSent) {
      setTestResult('測試信已送出。');
    } else {
      setTestResult(
        target.label === '測試環境'
          ? '無法確認測試信是否寄出。測試環境只寄給白名單內的信箱。'
          : '無法確認測試信是否寄出，收件匣可能仍會收到。'
      );
    }
    void refreshOverview();
  };

  const reloadStale = (fresh: CampaignDetail) => {
    setOutdated(true);
    onStale(fresh);
  };

  const openReview = async () => {
    if (!detail || !guard()) return;
    setBusy('confirm');
    setError(null);
    const [fresh, overview] = await Promise.all([
      fetchCampaign(detail.id),
      refreshOverview(),
    ]);
    setBusy(null);
    if (!fresh.ok || !fresh.data) {
      setError(`無法取得最新內容。${report(fresh)}`);
      return;
    }
    if (fresh.data.status !== 'draft') return onLeft(detail.id);
    if (fresh.data.updatedAt !== detail.updatedAt) {
      return reloadStale(fresh.data);
    }
    if (!overview) {
      setError('無法取得收件人數，請稍後再試。');
      return;
    }
    setReview({ detail: fresh.data, overview });
  };

  const confirm = async () => {
    if (!detail || !review || !guard()) return;
    setBusy('confirm');
    setError(null);
    const id = detail.id;
    const { subject, updatedAt } = review.detail;
    const res = await confirmCampaign(id, updatedAt);
    // 回覆到達時可能已經切到另一個環境
    const stillHere = () =>
      arrived(target, {
        id,
        subject,
        state: res.ok ? 'accepted' : isKnownError(res.error) ? null : 'maybe',
      });
    if (!stillHere()) return;
    if (res.ok) {
      startSending(id, target, subject);
      onLeft(id);
      return;
    }
    const stale = res.error === 'stale_draft';
    if (stale) setOutdated(true);
    else setError(`確認寄出失敗。${report(res)}`);
    // 回覆失敗不代表沒寫入，以伺服器的現況為準
    const now = await fetchCampaign(id);
    if (!stillHere()) return;
    setBusy(null);
    setReview(null);
    if (!now.data) return;
    if (now.data.status === 'sending') {
      const later =
        target.label === '正式環境' ? '正式環境的每日排程之後也會寄出。' : '';
      onLeft(
        id,
        `這封通知已經確認寄出，但目前沒有在逐批寄送，要按「繼續寄送」才會接著寄。${later}`
      );
    } else if (now.data.status !== 'draft') onLeft(id);
    else if (stale) reloadStale(now.data);
  };

  const flagged =
    review?.detail.items.filter((item) => flagLabels(item.flags).length > 0) ??
    [];

  return (
    <section className="vis-card" aria-labelledby="mail-send">
      <h3 id="mail-send">預覽與寄送</h3>
      {(!detail || dirty) && (
        <p className="vis-muted">儲存草稿後才能預覽與寄送。</p>
      )}
      {env.blocked && <p className="mail-warn">{env.blocked}</p>}
      <ErrorNote text={error} />
      <ErrorNote
        text={outdated ? '草稿已在別處更新，請重新預覽後再確認。' : null}
      />

      <div className="vis-actions">
        <button
          type="button"
          className="vis-btn"
          disabled={blocked}
          onClick={() => void showPreview()}
        >
          {busy === 'preview' ? '讀取中…' : '預覽'}
        </button>
      </div>
      {preview && (
        <div className="mail-preview">
          <p>
            主旨：<strong>{preview.subject}</strong>
          </p>
          <iframe
            className="vis-frame"
            title="信件 HTML 預覽"
            sandbox=""
            srcDoc={preview.html}
          />
          <h4>純文字版本</h4>
          <pre className="mail-text">{preview.text}</pre>
        </div>
      )}

      <form
        className="mail-test"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!blocked && mailReady && email.trim()) void test();
        }}
      >
        <label className="mail-field">
          <span>測試信收件信箱</span>
          <input
            type="email"
            value={email}
            autoComplete="off"
            onChange={(e) => {
              setEmail(e.target.value);
              setTestResult('');
            }}
          />
        </label>
        <button
          type="submit"
          className="vis-btn"
          disabled={blocked || !mailReady || !email.trim()}
        >
          {busy === 'test' ? '寄送中…' : '寄測試信'}
        </button>
      </form>
      <p className="vis-muted" role="status">
        {testResult}
      </p>

      <button
        ref={trigger}
        type="button"
        className="vis-btn vis-btn--primary"
        aria-expanded={!!review}
        disabled={
          !!review ||
          blocked ||
          !mailReady ||
          outdated ||
          detail?.items.length === 0
        }
        onClick={() => void openReview()}
      >
        確認寄出…
      </button>
      {review && (
        <div className="vis-notice" role="group" aria-label="確認寄出">
          <div id={summaryId}>
            <p>確定要寄出嗎？</p>
            <p className="vis-target">目標：{target.label}</p>
            <p>主旨：{review.detail.subject}</p>
            <p>收件人數：{review.overview.recipients}</p>
            <p className="vis-muted">
              這是目前的人數，實際名單以按下確認當下為準。
            </p>
          </div>
          {otherSending && (
            <p className="mail-warn">
              另一封通知正在寄送中，這一封確認後需要自己按繼續。
            </p>
          )}
          <p>
            項目數：{review.detail.items.length} · 今日剩餘額度：
            {review.overview.quota.remaining}
          </p>
          {review.overview.recipients > review.overview.quota.remaining && (
            <p className="mail-warn">
              收件人數超過今日額度，剩下的要隔天續寄。
            </p>
          )}
          {flagged.length > 0 && (
            <p className="mail-warn">
              有 {flagged.length} 個項目帶有標記：
              {flagged.map((item) => item.label).join('、')}
            </p>
          )}
          {target.label === '測試環境' && (
            <p className="vis-muted">
              測試環境只寄給白名單內的信箱，其餘記為略過。
            </p>
          )}
          <p className="vis-muted">確認後名單與內容即凍結，不能再修改。</p>
          <div className="vis-actions">
            <button
              ref={back}
              type="button"
              className="vis-btn"
              aria-describedby={summaryId}
              disabled={busy !== null}
              onClick={() => setReview(null)}
            >
              返回
            </button>
            <button
              type="button"
              className="vis-btn vis-btn--primary"
              disabled={
                blocked || !mailReady || review.overview.recipients === 0
              }
              onClick={() => void confirm()}
            >
              {busy === 'confirm'
                ? '處理中…'
                : `寄給 ${review.overview.recipients} 人`}
            </button>
          </div>
          {review.overview.recipients === 0 && (
            <p className="mail-warn">目前沒有會收到信的訂閱者。</p>
          )}
        </div>
      )}
    </section>
  );
}
