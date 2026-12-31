/** 逐區設定頁面公開：單頁切換與批次 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { adminHref } from '../editorHost';
import { getToast } from '../editorHelpers';
import {
  fetchAreaTree,
  fetchVisibility,
  putVisibility,
  VISIBILITY_AREAS,
} from './visibilityApi';
import {
  buildRows,
  cautionLabels,
  computeAffected,
  type AffectedPage,
  type PageRowView,
} from './visibilityLogic';

const VIA_LABELS = {
  selected: '你勾選的',
  descendant: '底下的頁面',
  ancestor: '上層',
} as const;

interface Pending {
  isPublic: boolean;
  items: AffectedPage[];
}

export default function PagesPanel() {
  const [area, setArea] = useState<string>(VISIBILITY_AREAS[0].id);
  const [rows, setRows] = useState<PageRowView[] | null>(null);
  const [underPrivate, setUnderPrivate] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [descendants, setDescendants] = useState(false);
  const [ancestors, setAncestors] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    const [list, tree] = await Promise.all([
      fetchVisibility(area),
      fetchAreaTree(area),
    ]);
    if (!list.ok || !list.data || !tree.ok) {
      setError(list.error || tree.error || '未知錯誤');
      return;
    }
    setRows(buildRows(area, list.data.pages, tree.data ?? []));
    setUnderPrivate(list.data.publicUnderPrivate);
  }, [area]);

  useEffect(() => {
    setRows(null);
    setSelected(new Set());
    void load();
  }, [load]);

  const byId = useMemo(
    () => new Map((rows ?? []).map((row) => [row.id, row])),
    [rows]
  );
  const selectable = (row: PageRowView) => !row.derived;

  const apply = async (ids: string[], isPublic: boolean) => {
    setSaving(true);
    const res = await putVisibility(ids, isPublic);
    if (res.ok) {
      getToast().success(
        `已將 ${res.data?.changed.length ?? 0} 頁設為${isPublic ? '公開' : '未公開'}`
      );
      setSelected(new Set());
      setPending(null);
    } else {
      getToast().error(
        `設定失敗，沒有任何頁面被變更：${res.error || '未知錯誤'}`
      );
    }
    await load();
    setSaving(false);
  };

  const prepare = (isPublic: boolean) => {
    const items = computeAffected(rows ?? [], selected, {
      isPublic,
      descendants,
      ancestors,
    });
    if (items.length === 0) {
      getToast().error(
        `選取的範圍沒有需要改成${isPublic ? '公開' : '未公開'}的頁面`
      );
      return;
    }
    setPending({ isPublic, items });
  };

  const toggleSelected = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const allSelectable = (rows ?? []).filter(selectable);
  const chosen = pending?.items.filter((i) => i.checked) ?? [];

  return (
    <div className="vis-panel">
      <div className="vis-toolbar">
        <div className="vis-segments">
          {VISIBILITY_AREAS.map((a) => (
            <button
              key={a.id}
              type="button"
              className={`vis-segment${area === a.id ? ' active' : ''}`}
              onClick={() => setArea(a.id)}
            >
              {a.label}
            </button>
          ))}
        </div>
        <div className="vis-actions">
          <span className="vis-muted">已勾選 {selected.size} 頁</span>
          <label>
            <input
              type="checkbox"
              checked={descendants}
              onChange={(e) => setDescendants(e.target.checked)}
            />
            套用到底下所有頁
          </label>
          <label>
            <input
              type="checkbox"
              checked={ancestors}
              onChange={(e) => setAncestors(e.target.checked)}
            />
            同時公開上層
          </label>
          <button
            type="button"
            className="vis-btn vis-btn--primary"
            disabled={selected.size === 0 || saving}
            onClick={() => prepare(true)}
          >
            設為公開…
          </button>
          <button
            type="button"
            className="vis-btn"
            disabled={selected.size === 0 || saving}
            onClick={() => prepare(false)}
          >
            設為未公開…
          </button>
        </div>
      </div>

      {error && <div className="vis-error">讀取失敗：{error}</div>}

      {underPrivate.length > 0 && (
        <details className="vis-notice">
          <summary>{underPrivate.length} 個公開頁掛在未公開的上層之下</summary>
          <ul>
            {underPrivate.map((id) => (
              <li key={id}>{byId.get(id)?.title || id}</li>
            ))}
          </ul>
        </details>
      )}

      {!rows ? (
        !error && <div className="vis-muted">載入中…</div>
      ) : rows.length === 0 ? (
        <div className="vis-muted">這一區還沒有任何頁面</div>
      ) : (
        <ul className="vis-list">
          <li className="vis-row vis-row--head">
            <input
              type="checkbox"
              aria-label="全部勾選"
              checked={
                selected.size > 0 && selected.size === allSelectable.length
              }
              onChange={(e) =>
                setSelected(
                  new Set(
                    e.target.checked ? allSelectable.map((r) => r.id) : []
                  )
                )
              }
            />
            <span className="vis-row-title">頁面</span>
            <span>訪客</span>
          </li>
          {rows.map((row) => (
            <li className="vis-row" key={row.id}>
              <input
                type="checkbox"
                aria-label={`勾選 ${row.title || row.id}`}
                disabled={!selectable(row)}
                checked={selected.has(row.id)}
                onChange={() => toggleSelected(row.id)}
              />
              <span
                className="vis-row-title"
                style={{ paddingLeft: `${row.level * 18}px` }}
              >
                <a href={adminHref(`/admin/edit/${row.id}`)}>
                  {row.title || row.id}
                </a>
                {cautionLabels(row.flags).map((label) => (
                  <span className="vis-tag" key={label}>
                    {label}
                  </span>
                ))}
                {row.flags.pristineOnly && (
                  <span className="vis-tag">純潔者限定</span>
                )}
              </span>
              {row.derived ? (
                <span className="vis-muted">由條目來源決定</span>
              ) : row.alwaysPublic ? (
                <span className="vis-muted">固定公開</span>
              ) : (
                <span className="vis-state">
                  {row.isPublic && !row.guestReadable && (
                    <span className="vis-muted">訪客仍看不到</span>
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={row.isPublic}
                    aria-label={`${row.title || row.id} 對訪客公開`}
                    className={`vis-chip${row.isPublic ? ' vis-chip--on' : ''}`}
                    disabled={saving}
                    onClick={() => void apply([row.id], !row.isPublic)}
                  >
                    {row.isPublic ? '公開' : '未公開'}
                  </button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {pending && (
        <div className="vis-modal-backdrop">
          <div className="vis-modal" role="dialog" aria-modal="true">
            <h3>
              確認設為{pending.isPublic ? '公開' : '未公開'}（{chosen.length} /{' '}
              {pending.items.length} 頁）
            </h3>
            {pending.isPublic && pending.items.some((i) => !i.checked) && (
              <p className="vis-muted">
                草稿、隱藏與鎖定的頁面預設不勾選，需要的話再自行勾起。
              </p>
            )}
            <ul>
              {pending.items.map((item, index) => (
                <li key={item.row.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={item.checked}
                      onChange={(e) =>
                        setPending({
                          ...pending,
                          items: pending.items.map((other, i) =>
                            i === index
                              ? { ...other, checked: e.target.checked }
                              : other
                          ),
                        })
                      }
                    />
                    <span>{item.row.title || item.row.id}</span>
                    <span className="vis-muted">{VIA_LABELS[item.via]}</span>
                    {cautionLabels(item.row.flags).map((label) => (
                      <span className="vis-tag" key={label}>
                        {label}
                      </span>
                    ))}
                  </label>
                </li>
              ))}
            </ul>
            <div className="vis-modal-actions">
              <button
                type="button"
                className="vis-btn"
                onClick={() => setPending(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="vis-btn vis-btn--primary"
                disabled={chosen.length === 0 || saving}
                onClick={() =>
                  void apply(
                    chosen.map((i) => i.row.id),
                    pending.isPublic
                  )
                }
              >
                確認（{chosen.length} 頁）
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
