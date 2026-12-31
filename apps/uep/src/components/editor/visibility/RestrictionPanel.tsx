/** 訪客限制的啟用開關、啟用前檢查與公開檔案清單重建 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { apiFetch, getDialog, getToast } from '../editorHelpers';
import {
  cancelPublicRefsRecheck,
  getPublicRefsState,
  requestPublicRefsRebuild,
  schedulePublicRefsRecheck,
  subscribePublicRefs,
} from '../publicRefs';
import { fetchVisibility, VISIBILITY_AREAS } from './visibilityApi';

/** 開關在伺服器各節點的快取時間略過之後，再補跑一次 */
export const RECHECK_DELAY_MS = 65_000;

const ENDPOINT = '/api/admin/guest-restriction';

export default function RestrictionPanel() {
  const refs = useSyncExternalStore(
    subscribePublicRefs,
    getPublicRefsState,
    getPublicRefsState
  );
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [publicCount, setPublicCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);

  const load = useCallback(async () => {
    const [state, ...areas] = await Promise.all([
      apiFetch<{ enabled: boolean }>(ENDPOINT),
      ...VISIBILITY_AREAS.map((a) => fetchVisibility(a.id)),
    ]);
    if (state.ok && state.data) setEnabled(state.data.enabled);
    else setError(state.error || '未知錯誤');
    if (areas.every((a) => a.ok && a.data)) {
      setPublicCount(
        areas.reduce(
          (sum, a) => sum + a.data!.pages.filter((p) => p.isPublic).length,
          0
        )
      );
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rebuilt = refs.lastFullAt !== null;
  const rebuilding = refs.phase === 'running';

  const change = async (next: boolean) => {
    const dialog = getDialog();
    const first = next
      ? rebuilt
        ? '啟用後，未登入的訪客只看得到標為公開的內容。請先確認前台網站已部署支援訪客限制的版本，否則已登入的讀者也會看不到內容。'
        : '公開檔案清單在這次操作中還沒有完整重建，啟用後訪客可能看不到公開頁面上的圖片與音檔。另請確認前台網站已部署支援訪客限制的版本。仍要繼續嗎？'
      : '停用後，未登入的訪客可以看到全部內容。';
    const ok1 = await dialog.confirm(first, {
      title: next ? '啟用訪客限制' : '停用訪客限制',
      confirmText: '繼續',
      cancelText: '取消',
    });
    if (!ok1) return;
    const ok2 = await dialog.confirm(
      `再確認一次：現在就要${next ? '啟用' : '停用'}訪客限制嗎？最長約一分鐘後在所有地方生效。`,
      {
        title: '最後確認',
        confirmText: next ? '啟用' : '停用',
        cancelText: '取消',
      }
    );
    if (!ok2) return;

    setSaving(true);
    const res = await apiFetch<{ enabled: boolean }>(ENDPOINT, {
      method: 'PUT',
      body: JSON.stringify({ enabled: next }),
    });
    setSaving(false);
    if (!res.ok || !res.data) {
      getToast().error(`切換失敗：${res.error || '未知錯誤'}`);
      return;
    }
    setEnabled(res.data.enabled);
    getToast().success(`訪客限制已${res.data.enabled ? '啟用' : '停用'}`);
    setAcknowledged(false);
    if (res.data.enabled) {
      void requestPublicRefsRebuild({ manual: true });
      schedulePublicRefsRecheck(RECHECK_DELAY_MS);
    } else {
      cancelPublicRefsRecheck();
    }
  };

  return (
    <div className="vis-panel">
      {error && <div className="vis-error">讀取失敗：{error}</div>}

      <section className="vis-card">
        <h3>訪客限制</h3>
        <p>
          目前狀態：
          <strong>
            {enabled === null ? '讀取中…' : enabled ? '已啟用' : '未啟用'}
          </strong>
        </p>
        <p className="vis-muted">切換後最長約一分鐘生效。</p>
        {!enabled && (
          <ol className="vis-checklist">
            <li>
              公開頁面：
              {publicCount === null
                ? '讀取中…'
                : `${publicCount} 頁（各區首頁與更新公告另外固定公開）`}
            </li>
            <li>
              公開檔案清單：
              {rebuilt ? '已完整重建' : '尚未在這次操作中完整重建'}
            </li>
            <li>前台網站需要先部署支援訪客限制的版本（請自行確認）。</li>
          </ol>
        )}
        {enabled === false && !rebuilt && (
          <label className="vis-ack">
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            公開檔案清單尚未完整重建（可用下方按鈕重建）。我知道訪客可能看不到部分圖片與音檔，仍要啟用。
          </label>
        )}
        <button
          type="button"
          className="vis-btn vis-btn--primary"
          disabled={
            enabled === null ||
            saving ||
            rebuilding ||
            (!enabled && !rebuilt && !acknowledged)
          }
          onClick={() => void change(!enabled)}
        >
          {enabled ? '停用訪客限制' : '啟用訪客限制'}
        </button>
        {refs.recheckPending && (
          <p className="vis-muted" role="status">
            約一分鐘後會再檢查一次公開檔案清單，請暫時保留這個分頁。
          </p>
        )}
      </section>

      <section className="vis-card">
        <h3>公開檔案清單</h3>
        <p className="vis-muted">
          訪客只能取得公開內容用到的圖片與音檔。平常會自動維護；大量匯入、同步之後
          或啟用限制之前，請完整重建一次。
        </p>
        <button
          type="button"
          className="vis-btn"
          disabled={rebuilding}
          onClick={() =>
            void requestPublicRefsRebuild({ full: true, manual: true })
          }
        >
          重建公開檔案清單
        </button>
        <p className="vis-muted" role="status">
          {rebuilding && `重建中，已處理 ${refs.processed} 頁`}
          {refs.phase === 'done' && `重建完成，本輪處理 ${refs.processed} 頁`}
          {refs.phase === 'error' && `重建失敗：${refs.error}`}
        </p>
      </section>
    </div>
  );
}
