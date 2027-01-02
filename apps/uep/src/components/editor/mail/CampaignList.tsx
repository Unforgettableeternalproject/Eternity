/** 草稿與寄送歷史 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { fetchCampaigns, type CampaignSummary } from './mailApi';
import { formatTime, isSettled, PAUSE_LABEL, STATUS_LABEL } from './mailLogic';
import { ErrorNote, type MailEnv } from './mailShared';
import { markSettled } from './sendRunner';

export default function CampaignList({
  env,
  onNew,
  onOpen,
  reloadKey,
}: {
  env: MailEnv;
  /** 變動時重讀清單 */
  reloadKey: number;
  onNew: () => void;
  onOpen: (campaign: CampaignSummary) => void;
}) {
  const [campaigns, setCampaigns] = useState<CampaignSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { report, target } = env;

  /** 只有最後一次讀取可以更新畫面 */
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setError(null);
    const res = await fetchCampaigns();
    if (seq !== loadSeq.current) return;
    if (!res.ok || !res.data) {
      setError(`讀取清單失敗。${report(res)}`);
      return;
    }
    setCampaigns(res.data.campaigns);
    res.data.campaigns
      .filter(isSettled)
      .forEach((c) => markSettled(target.base, c.id));
  }, [report, target.base]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  return (
    <section className="vis-card" aria-labelledby="mail-campaigns">
      <div className="vis-toolbar">
        <h3 id="mail-campaigns">草稿與歷史</h3>
        <div className="vis-actions">
          <button type="button" className="vis-btn" onClick={() => void load()}>
            重新讀取
          </button>
          <button
            type="button"
            className="vis-btn vis-btn--primary"
            onClick={onNew}
          >
            新增通知
          </button>
        </div>
      </div>
      <ErrorNote text={error} />
      {!campaigns && !error && <p className="vis-muted">讀取中…</p>}
      {campaigns?.length === 0 && <p className="vis-muted">還沒有任何通知。</p>}
      <ul className="vis-list">
        {campaigns?.map((c) => (
          <li key={c.id} className="vis-row">
            <span className="vis-row-title">
              <button
                type="button"
                className="vis-tree-item"
                onClick={() => onOpen(c)}
              >
                {c.subject}
              </button>
              <span className="vis-tag">{STATUS_LABEL[c.status]}</span>
              {c.pauseReason && (
                <span className="vis-tag">{PAUSE_LABEL[c.pauseReason]}</span>
              )}
            </span>
            <span className="vis-muted">
              {c.status === 'draft'
                ? `更新於 ${formatTime(c.updatedAt)}`
                : `確認於 ${formatTime(c.confirmedAt)} · 寄出 ${c.counts.sent}／${c.counts.total} · 失敗 ${c.counts.failed}`}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
