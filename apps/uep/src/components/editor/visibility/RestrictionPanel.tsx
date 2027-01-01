/** 訪客限制的啟用開關、啟用前檢查與公開檔案清單重建 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

import { apiFetch, getDialog, getToast } from '../editorHelpers';
import {
  cancelPublicRefsRebuild,
  getPublicRefsState,
  requestPublicRefsRebuild,
  schedulePublicRefsRecheck,
  subscribePublicRefs,
} from '../publicRefs';
import { currentTarget } from './targetEnv';
import { fetchVisibility, VISIBILITY_AREAS } from './visibilityApi';

/** 開關在伺服器各節點的快取時間略過之後，再補跑一次 */
export const RECHECK_DELAY_MS = 65_000;

const ENDPOINT = '/api/admin/guest-restriction';

interface RestrictionState {
  enabled: boolean;
  revocation?: { ready: boolean; missing: string[] };
  needsRebuild?: boolean;
}

/** 修復收回機制要跑的腳本，依目前操作的環境 */
const REPAIR_SCRIPT = {
  本機環境: 'pnpm db:repair-public-refs:local',
  測試環境: 'pnpm db:repair-public-refs:test',
  正式環境: 'pnpm db:repair-public-refs:remote',
} as const;

const clock = (at: number) =>
  new Date(at).toLocaleTimeString('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

export default function RestrictionPanel() {
  const refs = useSyncExternalStore(
    subscribePublicRefs,
    getPublicRefsState,
    getPublicRefsState
  );
  const [status, setStatus] = useState<RestrictionState | null>(null);
  const [target, setTarget] = useState(currentTarget);
  const [publicCount, setPublicCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setTarget(currentTarget());
    setStatus(null);
    setPublicCount(null);
    setError(null);
    const [state, ...areas] = await Promise.all([
      apiFetch<RestrictionState>(ENDPOINT),
      ...VISIBILITY_AREAS.map((a) => fetchVisibility(a.id)),
    ]);
    if (state.ok && state.data) setStatus(state.data);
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

  /** 只重讀開關狀態，不清掉畫面；讀不到回 null */
  const refreshStatus = useCallback(async () => {
    const res = await apiFetch<RestrictionState>(ENDPOINT);
    if (!res.ok || !res.data) return null;
    setStatus(res.data);
    return res.data;
  }, []);

  // 重建完成後「需要完整重建」的提示可能已經不成立
  useEffect(() => {
    if (refs.phase === 'done') void refreshStatus();
  }, [refs.phase, refreshStatus]);

  const enabled = status?.enabled ?? null;
  const revocation = status?.revocation;
  const rebuiltAt = refs.lastFullBase === target.base ? refs.lastFullAt : null;
  const rebuilding = refs.phase === 'running';

  /** 環境和畫面上的狀態不是同一個時放棄操作並重讀 */
  const sameTarget = () => {
    if (currentTarget().base === target.base) return true;
    getToast().error('目標環境已經切換，沒有送出任何變更。已重新讀取狀態。');
    void load();
    return false;
  };

  const change = async (next: boolean) => {
    if (!sameTarget()) return;
    const where = `目標：${target.label}。`;
    const dialog = getDialog();
    const first = next
      ? '啟用後，未登入的訪客只看得到標為公開的內容。啟用時會清空公開檔案清單並自動完整重建，完成前訪客看不到公開頁面上的圖片與音檔，請保留這個分頁直到重建完成。請先確認前台網站已部署支援訪客限制的版本，否則已登入的讀者也會看不到內容。'
      : '停用後，未登入的訪客可以看到全部內容。';
    const ok1 = await dialog.confirm(where + first, {
      title: next ? '啟用訪客限制' : '停用訪客限制',
      confirmText: '繼續',
      cancelText: '取消',
    });
    if (!ok1) return;
    const ok2 = await dialog.confirm(
      `${where}再確認一次：現在就要${next ? '啟用' : '停用'}訪客限制嗎？最長約一分鐘後在所有地方生效。`,
      {
        title: '最後確認',
        confirmText: next ? '啟用' : '停用',
        cancelText: '取消',
      }
    );
    if (!ok2 || !sameTarget()) return;

    setSaving(true);
    const res = await apiFetch<RestrictionState>(ENDPOINT, {
      method: 'PUT',
      body: JSON.stringify({ enabled: next }),
    });
    setSaving(false);
    if (!res.ok || !res.data) {
      getToast().error(`切換失敗：${res.error || '未知錯誤'}`);
      // 回覆失敗不代表沒寫入，以伺服器的現況為準
      const now = await refreshStatus();
      if (now && !now.enabled) cancelPublicRefsRebuild();
      return;
    }
    setStatus(res.data);
    getToast().success(`訪客限制已${res.data.enabled ? '啟用' : '停用'}`);
    if (res.data.enabled) {
      void requestPublicRefsRebuild({ full: true, manual: true });
      schedulePublicRefsRecheck(RECHECK_DELAY_MS);
    } else {
      cancelPublicRefsRebuild();
    }
  };

  return (
    <div className="vis-panel">
      {error && <div className="vis-error">讀取失敗：{error}</div>}

      <section className="vis-card">
        <h3>訪客限制</h3>
        <p className="vis-target">目標：{target.label}</p>
        <p>
          目前狀態：
          <strong>
            {enabled === null ? '讀取中…' : enabled ? '已啟用' : '未啟用'}
          </strong>
        </p>
        <p className="vis-muted">切換後最長約一分鐘生效。</p>
        {status && !revocation?.ready && (
          <div className="vis-error" role="alert">
            {revocation
              ? `資料庫裡「內容變動時自動收回公開檔案」的機制不完整（缺少：${revocation.missing.join('、')}）。修復之前不能啟用，訪客也拿不到任何公開檔案。請執行 ${REPAIR_SCRIPT[target.label]}，完成後完整重建公開檔案清單。`
              : '無法確認資料庫的自動收回機制是否完整，暫時不能啟用。'}
          </div>
        )}
        {enabled && status?.needsRebuild && !rebuilding && (
          <div className="vis-error" role="alert">
            公開檔案清單尚未完整重建完成（或目前是空的），訪客可能拿不到部分圖片與音檔。其他分頁或瀏覽器正在重建的話請等它跑完，否則按下方「重建公開檔案清單」。公開內容本來就沒有圖片或音檔時可以忽略。
          </div>
        )}
        {!enabled && (
          <ol className="vis-checklist">
            <li>
              資料庫自動收回機制：
              {revocation ? (revocation.ready ? '完整' : '不完整') : '無法確認'}
            </li>
            <li>
              公開頁面：
              {publicCount === null
                ? '讀取中…'
                : `${publicCount} 頁（各區首頁、三向通道、空白廣場與更新公告固定公開，不需另外標記）`}
            </li>
            <li>公開檔案清單：啟用時會清空，並自動完整重建。</li>
            <li>前台網站需要先部署支援訪客限制的版本（請自行確認）。</li>
          </ol>
        )}
        <button
          type="button"
          className="vis-btn vis-btn--primary"
          disabled={
            enabled === null ||
            saving ||
            // 停用任何時候都可以，重建只擋啟用
            (!enabled && (rebuilding || !revocation?.ready))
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
          訪客只能取得公開內容用到的圖片與音檔。限制啟用期間，從後台存檔或改公開設定會自動維護；未啟用時不會。啟用限制時會自動完整重建；大量匯入、同步，或執行資料庫修復腳本之後，請再完整重建一次。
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
        {rebuiltAt !== null && (
          <p className="vis-muted">
            這個分頁在 {clock(rebuiltAt)} 完整重建過（之後的變動不在內）
          </p>
        )}
        <p className="vis-muted" role="status">
          {rebuilding && `重建中，已處理 ${refs.processed} 頁`}
          {refs.phase === 'done' && `重建完成，本輪處理 ${refs.processed} 頁`}
          {refs.phase === 'error' && `重建失敗：${refs.error}`}
        </p>
      </section>
    </div>
  );
}
