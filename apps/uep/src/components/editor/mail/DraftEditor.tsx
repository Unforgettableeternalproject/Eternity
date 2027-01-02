/** 編輯通知草稿 */
import { useCallback, useEffect, useState } from 'react';

import DraftSend from './DraftSend';
import ItemPicker from './ItemPicker';
import {
  createCampaign,
  deleteCampaign,
  fetchCampaign,
  fetchCandidates,
  updateCampaign,
  type CampaignDetail,
  type CandidateList,
  type DraftPayload,
} from './mailApi';
import { EMPTY_FORM, formErrors, LIMITS, type DraftForm } from './mailLogic';
import { ConfirmButton, ErrorNote, type MailEnv } from './mailShared';

const toForm = (detail: CampaignDetail): DraftForm => ({
  subject: detail.subject,
  intro: detail.intro,
  items: detail.items.map((item) => ({
    pageId: item.pageId,
    label: item.label === item.title ? '' : item.label,
  })),
});

const toPayload = (form: DraftForm): DraftPayload => ({
  subject: form.subject.trim(),
  intro: form.intro,
  items: form.items.map(({ pageId, label }) =>
    label.trim() ? { pageId, label } : { pageId }
  ),
});

export default function DraftEditor({
  env,
  initialId,
  onBack,
  onLeft,
}: {
  env: MailEnv;
  initialId: string | null;
  onBack: () => void;
  /** 這封信已經不是草稿 */
  onLeft: (id: string, note?: string) => void;
}) {
  const [detail, setDetail] = useState<CampaignDetail | null>(null);
  const [form, setForm] = useState<DraftForm>(EMPTY_FORM);
  const [savedForm, setSavedForm] = useState<DraftForm>(EMPTY_FORM);
  const [candidates, setCandidates] = useState<CandidateList | null>(null);
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  /** 儲存時發現草稿在別處改過 */
  const [conflict, setConflict] = useState(false);
  const [loading, setLoading] = useState(!!initialId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [unavailable, setUnavailable] = useState<string[]>([]);
  const [asking, setAsking] = useState<'leave' | 'delete' | null>(null);
  const { report, guard, refreshOverview } = env;

  const apply = useCallback((next: CampaignDetail) => {
    const nextForm = toForm(next);
    setDetail(next);
    setForm(nextForm);
    setSavedForm(nextForm);
    // 存檔後確認區不可留著，否則表單再變動時會自己展開並搶走焦點
    setAsking(null);
  }, []);

  const loadCandidates = useCallback(async () => {
    setCandidatesError(null);
    const res = await fetchCandidates();
    if (res.ok && res.data) setCandidates(res.data);
    else setCandidatesError(`讀取候選項目失敗。${report(res)}`);
  }, [report]);

  useEffect(() => {
    void loadCandidates();
    if (!initialId) return;
    void fetchCampaign(initialId).then((res) => {
      setLoading(false);
      if (!res.ok || !res.data) setError(`讀取草稿失敗。${report(res)}`);
      else if (res.data.status !== 'draft') onLeft(initialId);
      else apply(res.data);
    });
    // 只在開啟時讀一次
  }, []);

  const dirty = JSON.stringify(form) !== JSON.stringify(savedForm);
  const errors = formErrors(form);
  const invalid = !!(errors.subject || errors.intro || errors.items);
  const empty = !form.subject.trim();

  const change = (next: Partial<DraftForm>) => {
    setForm((current) => ({ ...current, ...next }));
    setNotice('');
  };

  const save = async () => {
    if (!guard()) return;
    setBusy(true);
    setError(null);
    setUnavailable([]);
    setConflict(false);
    const res = detail
      ? await updateCampaign(detail.id, toPayload(form))
      : await createCampaign(toPayload(form));
    setBusy(false);
    if (res.ok && res.data) {
      apply(res.data);
      setNotice('已儲存。');
      void refreshOverview();
      return;
    }
    setUnavailable(res.details?.pageIds ?? []);
    setError(`儲存失敗。${report(res)}`);
    setConflict(res.error === 'stale_draft');
    if (res.error === 'not_draft' && detail) onLeft(detail.id);
  };

  const reloadDraft = async () => {
    if (!detail || !guard()) return;
    setBusy(true);
    const res = await fetchCampaign(detail.id);
    setBusy(false);
    if (!res.ok || !res.data) setError(`讀取草稿失敗。${report(res)}`);
    else if (res.data.status !== 'draft') onLeft(detail.id);
    else {
      apply(res.data);
      setError(null);
      setConflict(false);
    }
  };

  const remove = async () => {
    if (!detail || !guard()) return;
    setBusy(true);
    const res = await deleteCampaign(detail.id);
    setBusy(false);
    setAsking(null);
    if (res.ok) onBack();
    else setError(`刪除失敗。${report(res)}`);
  };

  return (
    <>
      <div className="vis-toolbar">
        <div className="vis-actions">
          {dirty ? (
            <ConfirmButton
              label="返回清單"
              question="放棄未儲存的變更？"
              confirmText="放棄並返回"
              open={asking === 'leave'}
              onOpen={() => setAsking('leave')}
              onCancel={() => setAsking(null)}
              onConfirm={onBack}
            />
          ) : (
            <button type="button" className="vis-btn" onClick={onBack}>
              返回清單
            </button>
          )}
        </div>
        {detail && (
          <ConfirmButton
            label="刪除草稿"
            question="確定刪除這份草稿？"
            confirmText="刪除"
            open={asking === 'delete'}
            disabled={busy}
            onOpen={() => setAsking('delete')}
            onCancel={() => setAsking(null)}
            onConfirm={() => void remove()}
          />
        )}
      </div>

      <ErrorNote text={error} />
      {conflict && (
        <div className="vis-actions">
          <button
            type="button"
            className="vis-btn"
            disabled={busy}
            onClick={() => void reloadDraft()}
          >
            重新讀取草稿（放棄目前的變更）
          </button>
        </div>
      )}
      {candidatesError && (
        <div className="vis-error" role="alert">
          {candidatesError}{' '}
          <button
            type="button"
            className="vis-btn"
            onClick={() => void loadCandidates()}
          >
            重試
          </button>
        </div>
      )}
      {loading ? (
        <p className="vis-muted">讀取中…</p>
      ) : initialId && !detail ? null : (
        <>
          <form
            className="vis-card"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy && !invalid && !empty) void save();
            }}
          >
            <h3>{detail ? '編輯草稿' : '新增通知'}</h3>
            {/* 儲存期間鎖住欄位，回覆會覆蓋整份表單 */}
            <fieldset className="mail-form" disabled={busy}>
              <label className="mail-field">
                <span>
                  主旨（{form.subject.trim().length}／{LIMITS.subject}）
                </span>
                <input
                  type="text"
                  value={form.subject}
                  aria-invalid={!!errors.subject}
                  onChange={(e) => change({ subject: e.target.value })}
                />
              </label>
              <label className="mail-field">
                <span>
                  短引言（{form.intro.length}／{LIMITS.intro}）
                </span>
                <textarea
                  rows={4}
                  value={form.intro}
                  aria-invalid={!!errors.intro}
                  onChange={(e) => change({ intro: e.target.value })}
                />
              </label>
              <div aria-live="polite">
                {[errors.subject, errors.intro, errors.items].map(
                  (text) =>
                    text && (
                      <p key={text} className="mail-warn">
                        {text}
                      </p>
                    )
                )}
              </div>
              <ItemPicker
                candidates={candidates}
                failed={!!candidatesError}
                savedItems={detail?.items ?? []}
                form={form}
                unavailable={unavailable}
                onChange={(items) => change({ items })}
              />
            </fieldset>
            <div className="vis-actions">
              <button
                type="submit"
                className="vis-btn vis-btn--primary"
                disabled={busy || invalid || empty || (!dirty && !!detail)}
              >
                {busy ? '處理中…' : '儲存草稿'}
              </button>
              <span className="vis-muted" role="status">
                {empty ? '填寫主旨後才能儲存。' : notice}
              </span>
            </div>
          </form>

          <DraftSend
            env={env}
            detail={detail}
            dirty={dirty}
            onStale={(fresh) => {
              apply(fresh);
              setNotice('草稿在其他地方改過，已重新讀取。');
            }}
            onLeft={onLeft}
          />
        </>
      )}
    </>
  );
}
