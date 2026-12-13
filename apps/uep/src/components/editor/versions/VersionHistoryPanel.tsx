/**
 * 版本紀錄面板：編輯器版面右欄的版本列表（取代 Inspector 欄位），
 * 點選版本後在編輯器欄位上疊出唯讀比較檢視。
 *
 * 本元件回傳 fragment，須直接掛在 `.ned-body` grid 內；編輯器與 Inspector
 * 都不卸載（只被遮蓋／隱藏），未存檔狀態與捲動位置因此保留。版本一律對照
 * 伺服器上的現況，不含未存檔草稿；復原前若 dirty 先走 UepDialog 確認。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getDialog, getToast } from '../editorHelpers';
import { navigateAdmin } from '../editorHost';
import type { EditorModeContext } from '../editorModeRegistry';
import { buildMissingMap, groupMissingAssets } from './assetStatus';
import RestoreDialog from './RestoreDialog';
import VersionCompareView from './VersionCompareView';
import VersionList, { formatTime, sourceLabel } from './VersionList';
import {
  createVersion,
  fetchLiveSnapshot,
  getVersion,
  listVersions,
  renameVersion,
  restoreVersion,
  setBaseVersion,
  VersionApiError,
} from './versionApi';
import { resolveVersionAdapter } from './versionAdapterRegistry';
import type {
  PageSnapshot,
  VersionDetail,
  VersionList as VersionListData,
} from './types';
import './versions.css';

/** 命名版本的安全上限（與後端一致，僅用於前端提示） */
export const NAMED_VERSION_LIMIT = 50;
export const UNNAMED_VERSION_LIMIT = 30;

interface Props {
  apiBase: string;
  area: string;
  pageSlug: string;
  /** pages.id（canonicalizePagePath 後的 `area/slug`） */
  pageId: string;
  modeContext: EditorModeContext;
  /** 編輯器是否有未存檔變更 */
  isDirty: boolean;
  onClose(): void;
  /** 復原成功後的收尾；預設重新載入編輯頁 */
  onRestored?(): void;
}

function errMessage(e: unknown): string {
  return e instanceof VersionApiError
    ? e.message
    : e instanceof Error
      ? e.message
      : '發生未知錯誤。';
}

export default function VersionHistoryPanel({
  apiBase,
  area,
  pageSlug,
  pageId,
  modeContext,
  isDirty,
  onClose,
  onRestored,
}: Props) {
  const adapter = useMemo(
    () => resolveVersionAdapter(modeContext),
    [
      modeContext.area,
      modeContext.zoneId,
      modeContext.pageType,
      modeContext.pageSlug,
    ]
  );

  const [list, setList] = useState<VersionListData | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [live, setLive] = useState<PageSnapshot | null>(null);
  const [details, setDetails] = useState<Record<number, VersionDetail>>({});
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [compareTo, setCompareTo] = useState<'live' | 'base' | number>('live');
  const [detailError, setDetailError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<VersionDetail | null>(
    null
  );
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // 窄螢幕：選了版本後列表讓位給比較檢視，按「列表」再叫回
  const [mobileList, setMobileList] = useState(false);
  const mounted = useRef(true);
  const selectedIdRef = useRef<number | null>(null);
  // UepDialog（命名 prompt、確認框）開著時 Esc 屬於該對話框，面板不處理
  const dialogBusy = useRef(0);
  const dialog = useMemo(() => {
    const track = <T,>(p: Promise<T>): Promise<T> => {
      dialogBusy.current += 1;
      // 延後一個 macrotask 才歸零：同一次 Esc 事件中 UepDialog 先關閉，
      // 面板的 keydown 之後才跑，不能在此之前就視為沒有對話框
      return p.finally(() => {
        setTimeout(() => {
          dialogBusy.current -= 1;
        }, 0);
      });
    };
    return {
      confirm: (...a: Parameters<ReturnType<typeof getDialog>['confirm']>) =>
        track(getDialog().confirm(...a)),
      prompt: (...a: Parameters<ReturnType<typeof getDialog>['prompt']>) =>
        track(getDialog().prompt(...a)),
    };
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reloadList = useCallback(async (): Promise<VersionListData | null> => {
    try {
      const data = await listVersions(pageId);
      if (!mounted.current) return null;
      setList(data);
      setListError(null);
      return data;
    } catch (e) {
      if (mounted.current) setListError(errMessage(e));
      return null;
    }
  }, [pageId]);

  const reloadLive = useCallback(async () => {
    try {
      const snap = await fetchLiveSnapshot(apiBase, area, pageSlug);
      if (mounted.current) setLive(snap);
    } catch {
      // 現況讀不到時比較區維持載入中，列表仍可操作
    }
  }, [apiBase, area, pageSlug]);

  useEffect(() => {
    void reloadList();
    void reloadLive();
  }, [reloadList, reloadLive]);

  // 面板開著時編輯器存檔成功（RichEditor 存檔後發出此事件）：自動刷新列表與現況
  useEffect(() => {
    const onSaved = () => {
      void reloadList();
      void reloadLive();
    };
    window.addEventListener('concepts-editor-saved', onSaved);
    return () => window.removeEventListener('concepts-editor-saved', onSaved);
  }, [reloadList, reloadLive]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (restoreTarget || dialogBusy.current > 0) return;
      // 檢視版本中：先回到編輯；已在編輯狀態才關閉整個面板
      if (selectedIdRef.current !== null) setSelectedId(null);
      else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, restoreTarget]);

  const ensureDetail = useCallback(
    async (id: number): Promise<VersionDetail | null> => {
      const cached = details[id];
      if (cached) return cached;
      try {
        const d = await getVersion(id);
        if (mounted.current) setDetails((m) => ({ ...m, [id]: d }));
        return d;
      } catch (e) {
        if (mounted.current) setDetailError(errMessage(e));
        return null;
      }
    },
    [details]
  );

  const select = useCallback(
    async (id: number) => {
      setSelectedId(id);
      setDetailError(null);
      setCompareTo('live');
      setMobileList(false);
      await ensureDetail(id);
    },
    [ensureDetail]
  );

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const selected = selectedId !== null ? details[selectedId] : undefined;
  const baseVersion = list?.versions.find((v) => v.isBase) ?? null;
  // 「Base」選項解析成 Base 版本的 id；之後與一般版本比較走同一條路
  const compareId =
    compareTo === 'base'
      ? (baseVersion?.id ?? null)
      : typeof compareTo === 'number'
        ? compareTo
        : null;
  const compareDetail = compareId !== null ? details[compareId] : undefined;

  useEffect(() => {
    if (compareId !== null && !details[compareId]) {
      void ensureDetail(compareId);
    }
  }, [compareId, details, ensureDetail]);

  const base: PageSnapshot | null =
    compareTo === 'live' ? live : (compareDetail?.snapshot ?? null);
  const baseLabel =
    compareTo === 'live'
      ? '現況'
      : compareTo === 'base'
        ? `Base（版本 #${compareDetail?.seq ?? baseVersion?.seq ?? ''}）`
        : `版本 #${compareDetail?.seq ?? compareTo}`;

  const missingById = useMemo(() => {
    const out: Record<number, boolean> = {};
    for (const [id, d] of Object.entries(details)) {
      out[Number(id)] = buildMissingMap(d.assets).size > 0;
    }
    return out;
  }, [details]);

  const summaries = useMemo(() => {
    const out: Record<number, string> = {};
    if (!list) return out;
    const sorted = [...list.versions].sort((a, b) => a.seq - b.seq);
    sorted.forEach((v, i) => {
      const cur = details[v.id];
      if (!cur) return;
      const prev = i > 0 ? details[sorted[i - 1].id] : undefined;
      if (i === 0) out[v.id] = adapter.summarize(null, cur.snapshot);
      else if (prev) out[v.id] = adapter.summarize(prev.snapshot, cur.snapshot);
    });
    return out;
  }, [list, details, adapter]);

  // ── 命名／取消命名／為現況建立版本 ────────────────────────

  const name = useCallback(
    async (v: { id: number; name: string | null }) => {
      const input = await dialog.prompt('版本名稱（1–60 字）', {
        title: v.name ? '修改版本名稱' : '命名版本',
        defaultValue: v.name ?? '',
        confirmText: '儲存',
      });
      if (input === null) return;
      const trimmed = input.trim();
      if (trimmed.length < 1 || trimmed.length > 60) {
        getToast().error('名稱需為 1–60 字。');
        return;
      }
      if (!v.name && list && list.counts.named >= NAMED_VERSION_LIMIT) {
        getToast().error(
          `已命名版本達上限（${NAMED_VERSION_LIMIT}），請先取消命名舊版本。`
        );
        return;
      }
      setBusyId(v.id);
      try {
        await renameVersion(v.id, trimmed);
        await reloadList();
      } catch (e) {
        getToast().error(errMessage(e));
      } finally {
        if (mounted.current) setBusyId(null);
      }
    },
    [list, reloadList]
  );

  const unname = useCallback(
    async (v: { id: number; seq: number }) => {
      const full = (list?.counts.unnamed ?? 0) >= UNNAMED_VERSION_LIMIT;
      const ok = await dialog.confirm(
        full
          ? `未命名版本已滿 ${UNNAMED_VERSION_LIMIT} 筆，取消命名後版本 #${v.seq} 會立刻被淘汰（若它比最近 ${UNNAMED_VERSION_LIMIT} 筆都舊），無法找回。`
          : `取消命名後版本 #${v.seq} 會回到一般版本，之後可能因超過 ${UNNAMED_VERSION_LIMIT} 筆而被淘汰。`,
        { title: '取消命名', confirmText: '取消命名', cancelText: '保留' }
      );
      if (!ok) return;
      setBusyId(v.id);
      try {
        const r = await renameVersion(v.id, null);
        if (r.evicted) getToast().info(`版本 #${v.seq} 已因超過上限被淘汰。`);
        await reloadList();
      } catch (e) {
        getToast().error(errMessage(e));
      } finally {
        if (mounted.current) setBusyId(null);
      }
    },
    [list, reloadList]
  );

  const setBase = useCallback(
    async (v: { id: number; seq: number; name: string | null }) => {
      let nextName: string | undefined;
      if (v.name) {
        const ok = await dialog.confirm(
          `把版本 #${v.seq}「${v.name}」設為 Base？目前的 Base 會保留為一般命名版本。`,
          { title: '設為 Base', confirmText: '設為 Base', cancelText: '取消' }
        );
        if (!ok) return;
      } else {
        // 未命名的版本需先有名稱才能成為 Base
        const input = await dialog.prompt(
          `版本 #${v.seq} 尚未命名。設為 Base 需要名稱（1–60 字）；目前的 Base 會保留為一般命名版本。`,
          { title: '設為 Base', defaultValue: '', confirmText: '設為 Base' }
        );
        if (input === null) return;
        const trimmed = input.trim();
        if (trimmed.length < 1 || trimmed.length > 60) {
          getToast().error('名稱需為 1–60 字。');
          return;
        }
        if (list && list.counts.named >= NAMED_VERSION_LIMIT) {
          getToast().error(
            `已命名版本達上限（${NAMED_VERSION_LIMIT}），請先取消命名舊版本。`
          );
          return;
        }
        nextName = trimmed;
      }
      setBusyId(v.id);
      try {
        await setBaseVersion(v.id, nextName);
        await reloadList();
        getToast().success(`版本 #${v.seq} 已設為 Base。`);
      } catch (e) {
        getToast().error(errMessage(e));
      } finally {
        if (mounted.current) setBusyId(null);
      }
    },
    [list, reloadList]
  );

  const saveCurrent = useCallback(async () => {
    const input = await dialog.prompt(
      isDirty
        ? '為「伺服器上的現況」建立命名版本。注意：尚未存檔的變更不會包含在內。'
        : '為目前內容建立命名版本',
      {
        title: '保存現況為命名版本',
        placeholder: '例如：第三章初稿',
        confirmText: '保存',
      }
    );
    if (input === null) return;
    const trimmed = input.trim();
    if (trimmed.length < 1 || trimmed.length > 60) {
      getToast().error('名稱需為 1–60 字。');
      return;
    }
    try {
      const created = await createVersion(pageId, trimmed);
      const data = await reloadList();
      if (created && data) await select(created.id);
      getToast().success('已建立命名版本。');
    } catch (e) {
      getToast().error(errMessage(e));
    }
  }, [isDirty, pageId, reloadList, select]);

  // ── 復原 ──────────────────────────────────────────────────

  const finishRestore = useCallback(() => {
    getToast().success('已復原，重新載入頁面…');
    if (onRestored) onRestored();
    else navigateAdmin(`/admin/edit/${area}/${pageSlug}`);
  }, [area, pageSlug, onRestored]);

  const runRestore = useCallback(
    async (detail: VersionDetail, assetRemap: Record<string, string>) => {
      setRestoring(true);
      setRestoreError(null);
      try {
        let liveHash = list?.liveHash ?? null;
        if (!liveHash) liveHash = (await reloadList())?.liveHash ?? null;
        if (!liveHash) {
          throw new VersionApiError(
            '無法確認頁面現況，請先按「保存現況為命名版本」建立目前版本後再復原。',
            0
          );
        }
        await restoreVersion(detail.id, {
          expectedLiveHash: liveHash,
          assetRemap,
        });
        setRestoreTarget(null);
        finishRestore();
      } catch (e) {
        const msg = errMessage(e);
        // 只在一處顯示：對話框開著顯示於對話框內，否則顯示在面板橫幅
        setRestoreError(msg);
        // live hash 過期等情況：重抓列表讓下次嘗試帶新值
        void reloadList();
        void reloadLive();
      } finally {
        if (mounted.current) setRestoring(false);
      }
    },
    [list, reloadList, reloadLive, finishRestore]
  );

  const startRestore = useCallback(
    async (id: number) => {
      const detail = await ensureDetail(id);
      if (!detail) return;
      setRestoreError(null);
      if (isDirty) {
        const ok = await dialog.confirm(
          '編輯器有未存檔的變更，復原後會被捨棄。要繼續嗎？',
          {
            title: '未儲存的變更',
            confirmText: '捨棄未存檔變更並復原',
            cancelText: '取消',
          }
        );
        if (!ok) return;
      }
      const groups = groupMissingAssets(
        detail.assets,
        detail.snapshot,
        adapter
      );
      if (groups.length > 0) {
        setRestoreTarget(detail);
        return;
      }
      const ok = await dialog.confirm(
        `復原到版本 #${detail.seq}（${formatTime(detail.createdAt)}）？復原會產生一筆新版本，目前內容仍可再復原回來。`,
        { title: '復原版本', confirmText: '復原', cancelText: '取消' }
      );
      if (ok) await runRestore(detail, {});
    },
    [ensureDetail, isDirty, adapter, runRestore]
  );

  const missingGroups = restoreTarget
    ? groupMissingAssets(restoreTarget.assets, restoreTarget.snapshot, adapter)
    : [];

  return (
    <>
      <aside
        className={`vh-side${selected && !mobileList ? ' is-covered' : ''}`}
        aria-label="版本紀錄"
      >
        <div className="vh-side-head">
          <span className="ned-inspector-title">history</span>
          <button type="button" className="ned-btn-ghost" onClick={onClose}>
            關閉
          </button>
        </div>
        <div className="vh-side-actions">
          <button
            type="button"
            className="ned-btn-ghost"
            onClick={() => void saveCurrent()}
          >
            保存現況為命名版本
          </button>
          <button
            type="button"
            className="vh-link"
            onClick={() => {
              void reloadList();
              void reloadLive();
            }}
          >
            重新整理
          </button>
        </div>
        {list?.drift && list.versions.length > 0 && (
          <div className="vh-banner">
            目前內容與最新版本不一致（可能有旁路寫入）。可用「保存現況為命名版本」補上。
          </div>
        )}
        <div className="vh-side-body">
          {listError && <div className="vh-error">{listError}</div>}
          {!list && !listError && <div className="vh-muted">載入中…</div>}
          {list && list.versions.length === 0 && (
            <div className="vh-muted">
              這一頁還沒有版本紀錄，下次存檔後就會出現。
            </div>
          )}
          {list && list.versions.length > 0 && (
            <VersionList
              versions={list.versions}
              selectedId={selectedId}
              missingById={missingById}
              summaries={summaries}
              busyId={busyId}
              onSelect={(id) => void select(id)}
              onRename={(v) => void name(v)}
              onUnname={(v) => void unname(v)}
              onSetBase={(v) => void setBase(v)}
            />
          )}
        </div>
        <div className="vh-side-foot">
          此環境的版本紀錄，不會同步到其他環境。每頁保留最近{' '}
          {UNNAMED_VERSION_LIMIT} 個未命名版本，已命名版本不會被淘汰。
        </div>
      </aside>

      {selectedId !== null && (
        <section className="vh-view" aria-label="版本比較">
          <div className="vh-view-bar">
            <button
              type="button"
              className="ned-btn-ghost vh-back"
              onClick={() => setSelectedId(null)}
            >
              ← 返回編輯
            </button>
            <button
              type="button"
              className="ned-btn-ghost vh-mobile-list"
              onClick={() => setMobileList(true)}
            >
              列表
            </button>
            {selected && (
              <>
                <strong className="vh-view-title">
                  版本 #{selected.seq}
                  {selected.name ? `・${selected.name}` : ''}
                  {selected.isBase ? '（Base）' : ''}
                </strong>
                <span className="vh-muted">
                  {formatTime(selected.createdAt)}
                </span>
                <label className="vh-compare-select">
                  比較對象
                  <select
                    value={String(compareTo)}
                    onChange={(e) =>
                      setCompareTo(
                        e.target.value === 'live' || e.target.value === 'base'
                          ? e.target.value
                          : Number(e.target.value)
                      )
                    }
                  >
                    <option value="live">現況（伺服器）</option>
                    {baseVersion && baseVersion.id !== selected.id && (
                      <option value="base">
                        Base（版本 #{baseVersion.seq}
                        {baseVersion.name ? `・${baseVersion.name}` : ''}）
                      </option>
                    )}
                    {list?.versions
                      .filter((v) => v.id !== selected.id && !v.isBase)
                      .sort((a, b) => b.seq - a.seq)
                      .map((v) => (
                        <option key={v.id} value={v.id}>
                          版本 #{v.seq}
                          {v.name ? `・${v.name}` : ''}
                        </option>
                      ))}
                  </select>
                </label>
                <span className="vh-view-spacer" />
                <button
                  type="button"
                  className="ned-btn-ghost"
                  disabled={busyId === selected.id}
                  onClick={() => void name(selected)}
                >
                  {selected.name ? '改名' : '命名'}
                </button>
                <button
                  type="button"
                  className="ned-btn-save is-dirty"
                  disabled={
                    restoring || selected.isCurrent || list?.deleted === true
                  }
                  title={
                    list?.deleted
                      ? '頁面處於刪除狀態，無法復原'
                      : selected.isCurrent
                        ? '這已是目前內容'
                        : undefined
                  }
                  onClick={() => void startRestore(selected.id)}
                >
                  復原此版本
                </button>
              </>
            )}
          </div>
          {isDirty && (
            <div className="vh-banner">
              編輯器有未存檔的變更；版本紀錄只對照伺服器上的現況，不含未存檔內容。
            </div>
          )}
          {list?.deleted && (
            <div className="vh-banner vh-banner--error">
              這個頁面目前處於刪除狀態，可檢視版本但無法復原。
            </div>
          )}
          {selected?.assetsTruncated && (
            <div className="vh-banner">
              此版本引用的素材太多，只檢查了一部分；未檢查的素材不會標示遺失。
            </div>
          )}
          {restoreError && !restoreTarget && (
            <div className="vh-banner vh-banner--error" role="alert">
              {restoreError}
            </div>
          )}
          <div className="vh-view-scroll">
            <div className="vh-paper">
              <div className="ned-breadcrumb">
                {selected
                  ? `版本 #${selected.seq} · ${formatTime(selected.createdAt)} · ${sourceLabel(selected.source)}`
                  : `版本 #${selectedId ?? ''}`}
              </div>
              {detailError && <div className="vh-error">{detailError}</div>}
              {selected && (
                <VersionCompareView
                  detail={selected}
                  base={base}
                  baseLabel={baseLabel}
                  adapter={adapter}
                />
              )}
              {!selected && !detailError && (
                <div className="vh-muted">載入版本內容…</div>
              )}
            </div>
          </div>
        </section>
      )}

      {restoreTarget && (
        <RestoreDialog
          version={restoreTarget}
          missing={missingGroups}
          busy={restoring}
          error={restoreError}
          onCancel={() => {
            setRestoreTarget(null);
            setRestoreError(null);
          }}
          onConfirm={(remap) => void runRestore(restoreTarget, remap)}
        />
      )}
    </>
  );
}
