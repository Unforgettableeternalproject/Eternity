/** 訪客看不到的 Concepts 條目清單（判定由伺服器提供） */
import { useEffect, useState } from 'react';

import { apiFetch } from '../editorHelpers';
import { adminHref } from '../editorHost';

export const REASON_LABELS: Record<string, string> = {
  no_gate_no_source: '沒有解鎖條件，也沒有指定來源頁',
  group_gate_only: '只有群組或分類有解鎖條件，條目本身沒有',
  gate_unmet: '解鎖條件尚未被任何公開頁滿足',
  source_private: '指定的來源頁未公開',
  restricted: '純潔者限定或恆鎖定',
  hidden: '最新版本把條目設為隱藏',
  page_closed: '整個條目頁未對訪客開放（草稿、鎖定或頁面解鎖條件）',
  block_hidden: '條目區塊被設為隱藏',
  unnamed: '條目沒有名稱，訪客清單不顯示',
};

interface ReportPage {
  id: string;
  title: string;
  total: number;
  hidden: Array<{
    label: string;
    path: string[];
    reason: string;
    focus: number[];
  }>;
}

export default function ConceptsPanel() {
  const [pages, setPages] = useState<ReportPage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');

  useEffect(() => {
    void apiFetch<{ pages: ReportPage[] }>(
      '/api/admin/concepts-visibility'
    ).then((res) => {
      if (res.ok && res.data) setPages(res.data.pages);
      else setError(res.error || '未知錯誤');
    });
  }, []);

  if (error) return <div className="vis-error">讀取失敗：{error}</div>;
  if (!pages) return <div className="vis-muted">載入中…</div>;

  const total = pages.reduce((sum, p) => sum + p.total, 0);
  const hidden = pages.reduce((sum, p) => sum + p.hidden.length, 0);

  return (
    <div className="vis-panel">
      <div className="vis-toolbar">
        <span>
          全部 {total} 個條目，訪客看不到 {hidden}{' '}
          個。依目前的公開設定與已儲存的 內容計算。
        </span>
        <select
          className="vis-select"
          aria-label="依原因篩選"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        >
          <option value="">全部原因</option>
          {Object.entries(REASON_LABELS).map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {pages.map((page) => {
        const entries = page.hidden.filter(
          (e) => !reason || e.reason === reason
        );
        if (entries.length === 0) return null;
        return (
          <details className="vis-group" key={page.id} open>
            <summary>
              {page.title || page.id}（{entries.length} / {page.total}）
            </summary>
            <ul className="vis-list">
              {entries.map((entry) => (
                <li className="vis-row" key={entry.focus.join('.')}>
                  <span className="vis-row-title">
                    <a
                      href={adminHref(
                        `/admin/edit/${page.id}?focus=${entry.focus.join('.')}`
                      )}
                    >
                      {entry.label || '（未命名條目）'}
                    </a>
                    {entry.path.length > 0 && (
                      <span className="vis-muted">
                        {entry.path.join(' › ')}
                      </span>
                    )}
                  </span>
                  <span className="vis-muted">
                    {REASON_LABELS[entry.reason] ?? entry.reason}
                  </span>
                </li>
              ))}
            </ul>
          </details>
        );
      })}
    </div>
  );
}
