/** Inspector 的「對訪客公開」開關：直接寫入，與頁面存檔無關 */
import { useCallback, useEffect, useState } from 'react';

import { adminHref } from '../editorHost';
import { getToast } from '../editorHelpers';
import {
  fetchAreaTree,
  fetchVisibility,
  putVisibility,
  type VisibilityPage,
} from './visibilityApi';
import {
  ancestorsOf,
  buildRows,
  isDerivedPage,
  visibilityHints,
  type PageFlags,
  type PageRowView,
} from './visibilityLogic';
import './PageVisibilityControl.css';

interface Props {
  pageId: string;
  area: string;
  pageType: string;
  /** 編輯器上目前的頁面狀態（提示用） */
  flags: PageFlags;
  /** 變動時重新讀取（例如存檔之後） */
  refreshKey?: number;
}

export default function PageVisibilityControl({
  pageId,
  area,
  pageType,
  flags,
  refreshKey,
}: Props) {
  const [rows, setRows] = useState<PageRowView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const derived = isDerivedPage(area, pageType);

  const load = useCallback(async () => {
    const [list, tree] = await Promise.all([
      fetchVisibility(area),
      fetchAreaTree(area),
    ]);
    if (!list.ok || !list.data?.pages) {
      setFailed(true);
      return;
    }
    setFailed(false);
    setRows(
      buildRows(area, list.data.pages as VisibilityPage[], tree.data ?? [])
    );
  }, [area]);

  useEffect(() => {
    setRows(null);
    if (!derived) void load();
  }, [load, derived, pageId, refreshKey]);

  if (derived) {
    return (
      <div className="pvc">
        <div className="pvc-hint">
          此頁的可見內容由條目的來源決定，沒有整頁的公開開關。
        </div>
        <a
          className="pvc-link"
          href={adminHref('/admin/visibility?tab=concepts')}
        >
          查看訪客看不到的條目
        </a>
        <div className="pvc-hint">來源頁可在各條目的詳情欄指定。</div>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="pvc">
        <div className="pvc-hint">讀不到公開狀態，請確認登入身分。</div>
        <button type="button" className="pvc-link" onClick={() => void load()}>
          重新讀取
        </button>
      </div>
    );
  }

  const row = rows?.find((r) => r.id === pageId);
  if (!rows || !row) {
    return (
      <div className="pvc">
        <div className="pvc-hint">
          {rows ? '這一頁還沒有公開狀態。' : '載入中…'}
        </div>
      </div>
    );
  }

  const toggle = async (next: boolean) => {
    setSaving(true);
    const res = await putVisibility([pageId], next);
    if (res.status === 'rejected') {
      getToast().error(`公開設定失敗：${res.error}`);
    }
    await load();
    if (res.status === 'unconfirmed') {
      getToast().error('結果未確認，已重新讀取目前狀態');
    }
    setSaving(false);
  };

  const hints = visibilityHints({
    isPublic: row.isPublic,
    alwaysPublic: row.alwaysPublic,
    guestReadable: row.guestReadable,
    flags,
    ancestors: ancestorsOf(rows, pageId).map((a) => ({
      guestReadable: a.guestReadable,
      alwaysPublic: a.alwaysPublic,
      hidden: a.flags.hidden,
    })),
  });

  return (
    <div className="pvc">
      <label className="ned-inspector-toggle">
        <span>對訪客公開</span>
        <input
          type="checkbox"
          checked={row.alwaysPublic || row.isPublic}
          disabled={row.alwaysPublic || saving}
          onChange={(e) => void toggle(e.target.checked)}
        />
      </label>
      <div className="pvc-hint">
        {row.alwaysPublic
          ? '各區首頁（含三向通道、空白廣場）與更新公告固定公開，無法切換。'
          : '立即寫入，不需要按儲存，也不會跟著版本還原或同步。限制啟用時，訪客看到的清單最長約一分鐘後才更新；取消公開後，已快取的圖片與音檔最長約五分鐘內仍開得到。'}
      </div>
      <div
        className={`pvc-state${row.guestReadable ? ' pvc-state--open' : ''}`}
      >
        目前訪客（未登入）{row.guestReadable ? '看得到' : '看不到'}這一頁
      </div>
      {hints.map((hint) => (
        <div className="pvc-hint" key={hint}>
          ⓘ {hint}
        </div>
      ))}
    </div>
  );
}
