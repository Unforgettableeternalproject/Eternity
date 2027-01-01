import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  applyPendingOrder,
  beginRowDrag,
  getDialog,
  getToast,
  sameOrder,
} from './editorHelpers';
import { adminHref } from './editorHost';
import { trackPublicRefs } from './publicRefs';
import { adminRead } from '../../lib/adminPageRead';

interface GalleryItem {
  id: string;
  title: string;
  slug: string;
  sortOrder: number;
  metadata: Record<string, unknown>;
}

interface VisualsSubcatEditorProps {
  area: string;
  apiBase: string;
  pageId: string;
  pageSlug: string;
  accent: string;
  onDirty: () => void;
  refreshKey?: number;
  /** 暫存中尚未儲存的排序（id 陣列）；null 表示與伺服器一致 */
  pendingOrder: string[] | null;
  /** 回報暫存排序；與伺服器順序一致時回報 null */
  onPendingOrderChange: (order: string[] | null) => void;
}

export default function VisualsSubcatEditor({
  area,
  apiBase,
  pageId,
  pageSlug,
  accent,
  onDirty,
  refreshKey,
  pendingOrder,
  onPendingOrderChange,
}: VisualsSubcatEditorProps) {
  const [serverGalleries, setServerGalleries] = useState<GalleryItem[]>([]);
  // 顯示順序 = 伺服器清單套用暫存排序；拖曳只改暫存，儲存時才送出
  const galleries = useMemo(
    () => applyPendingOrder(serverGalleries, pendingOrder),
    [serverGalleries, pendingOrder]
  );
  const [loading, setLoading] = useState(true);

  // 新增畫廊表單
  const [showAdd, setShowAdd] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const addInputRef = useRef<HTMLInputElement>(null);

  // 拖曳
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  // 拖曳來源以 ref 記錄：is-dragging 樣式延一幀才套，drop 判定不能等它
  const dragFromRef = useRef<number | null>(null);

  // 載入子畫廊頁面
  const fetchGalleries = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminRead(`${apiBase}/api/content/${area}/tree`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json.ok) return;

      // 從 tree 中遞迴找到目標節點
      function findNode(nodes: any[]): any {
        for (const n of nodes) {
          if (n.id === pageId) return n;
          const found = findNode(n.children || []);
          if (found) return found;
        }
        return null;
      }

      const node = findNode(json.data || []);
      if (node) {
        const galleryChildren = (node.children || [])
          .filter((c: any) => c.pageType === 'gallery')
          .sort((a: GalleryItem, b: GalleryItem) => a.sortOrder - b.sortOrder);
        setServerGalleries(galleryChildren);
      }
    } catch (err) {
      console.error('載入畫廊清單失敗:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase, area, pageId]);

  useEffect(() => {
    void fetchGalleries();
  }, [fetchGalleries, refreshKey]);

  // 重抓後校正暫存：新增項目已接在尾端、刪除項目已略過；
  // 結果與伺服器一致就清除暫存
  useEffect(() => {
    if (loading || !pendingOrder) return;
    const ids = galleries.map((item) => item.id);
    if (
      sameOrder(
        ids,
        serverGalleries.map((item) => item.id)
      )
    ) {
      onPendingOrderChange(null);
    } else if (!sameOrder(ids, pendingOrder)) {
      onPendingOrderChange(ids);
    }
  }, [loading, galleries, serverGalleries, pendingOrder, onPendingOrderChange]);

  // 新增畫廊
  const handleAddGallery = async () => {
    if (!newTitle.trim()) return;
    setCreating(true);

    const title = newTitle.trim();
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
        .replace(/^-|-$/g, '') || `gallery-${Date.now()}`;

    const gallerySlug = `${pageSlug}/${slug}`;
    try {
      const res = await trackPublicRefs(
        fetch(`${apiBase}/api/content/${area}/${gallerySlug}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            content: [{ id: 'content', type: 'rich_text', content: '' }],
            parentId: pageId,
            depth: pageId.split('/').length,
            pageType: 'gallery',
            sortOrder: galleries.length,
            metadata: {
              images: [],
              group: '',
            },
            createOnly: true,
          }),
        })
      );
      const json = await res.json();
      if (json.ok) {
        setNewTitle('');
        setShowAdd(false);
        await fetchGalleries();
      } else {
        getToast().error(`新增失敗: ${json.error}`);
      }
    } catch (e: any) {
      getToast().error(`錯誤: ${e.message}`);
    } finally {
      setCreating(false);
    }
  };

  // 拖曳排序
  const handleDragStart = (e: React.DragEvent<HTMLElement>, idx: number) => {
    beginRowDrag(e, idx);
    dragFromRef.current = idx;
    requestAnimationFrame(() => {
      if (dragFromRef.current === idx) setDragIdx(idx);
    });
  };

  const handleDragOver = (e: React.DragEvent, idx: number) => {
    e.preventDefault();
    setDropIdx(idx);
  };

  const handleDrop = () => {
    const from = dragFromRef.current;
    dragFromRef.current = null;
    setDragIdx(null);
    setDropIdx(null);
    if (from === null || dropIdx === null || from === dropIdx) return;

    const reordered = galleries.map((item) => item.id);
    const [moved] = reordered.splice(from, 1);
    reordered.splice(dropIdx, 0, moved);
    onPendingOrderChange(
      sameOrder(
        reordered,
        serverGalleries.map((item) => item.id)
      )
        ? null
        : reordered
    );
  };

  // 刪除畫廊
  const handleDeleteGallery = async (gallery: GalleryItem) => {
    if (!(await getDialog().confirm(`確定刪除畫廊「${gallery.title}」?`)))
      return;
    const gSlug = gallery.id.replace(`${area}/`, '');
    try {
      await trackPublicRefs(
        fetch(`${apiBase}/api/content/${area}/${gSlug}`, {
          method: 'DELETE',
        })
      );
      await fetchGalleries();
    } catch (e: any) {
      getToast().error(`刪除失敗: ${e.message}`);
    }
  };

  return (
    <div className="ned-subcat-editor">
      <div className="ned-subcat-section">
        <div className="ned-subcat-list-header">
          <label className="ned-field-label" style={{ margin: 0 }}>
            畫廊頁面
          </label>
          <span className="ned-subcat-list-count">{galleries.length} 個</span>
          <button
            className="ned-btn-ghost ned-btn-sm"
            type="button"
            onClick={() => {
              setShowAdd(true);
              setTimeout(() => addInputRef.current?.focus(), 50);
            }}
            style={{ marginLeft: 'auto', color: accent }}
          >
            + 新增畫廊
          </button>
        </div>

        {loading && <div className="ned-subcat-loading">載入中...</div>}

        {!loading && galleries.length === 0 && !showAdd && (
          <div className="ned-subcat-empty">尚無畫廊頁面</div>
        )}

        <div className="ned-subcat-song-list">
          {galleries.map((gallery, i) => {
            const meta = gallery.metadata || {};
            const group = (meta.group as string) || '';
            const images = Array.isArray(meta.images) ? meta.images : [];
            const isDragging = dragIdx === i;
            const isDropTarget = dropIdx === i;

            return (
              <div
                key={gallery.id}
                className={`ned-subcat-song-row ${isDragging ? 'is-dragging' : ''} ${isDropTarget ? 'is-drop-target' : ''}`}
                draggable
                onDragStart={(e) => handleDragStart(e, i)}
                onDragOver={(e) => handleDragOver(e, i)}
                onDrop={(e) => {
                  // 拖曳帶 text/plain，未擋預設行為時 Firefox 會把它當網址開啟
                  e.preventDefault();
                  handleDrop();
                }}
                onDragEnd={() => {
                  dragFromRef.current = null;
                  setDragIdx(null);
                  setDropIdx(null);
                }}
              >
                <span className="ned-subcat-song-grip" title="拖曳排序">
                  ⠿
                </span>
                <span className="ned-subcat-song-num" style={{ color: accent }}>
                  {String(i + 1).padStart(2, '0')}
                </span>
                <div className="ned-subcat-song-info">
                  <a
                    href={adminHref(`/admin/edit/${gallery.id}`)}
                    className="ned-subcat-song-title"
                  >
                    {gallery.title || '(無標題)'}
                  </a>
                  <span className="ned-subcat-song-sub">
                    {images.length} 張圖片
                    {group && ` · ${group}`}
                  </span>
                </div>
                <span
                  style={{
                    display: 'inline-flex',
                    gap: 4,
                    flexShrink: 0,
                  }}
                >
                  {meta.hidden === true ? (
                    <span
                      className="ned-subcat-song-spoiler"
                      style={{ color: 'var(--ink-mute, #888)' }}
                    >
                      隱藏
                    </span>
                  ) : meta.locked === true ? (
                    <span
                      className="ned-subcat-song-spoiler"
                      style={{ color: 'var(--ink-mute, #888)' }}
                    >
                      鎖定
                    </span>
                  ) : null}
                </span>
                <a
                  href={adminHref(`/admin/edit/${gallery.id}`)}
                  className="ned-subcat-song-edit"
                  style={{ color: accent }}
                  title="編輯畫廊"
                >
                  →
                </a>
                <button
                  type="button"
                  className="ned-subcat-song-delete"
                  onClick={() => handleDeleteGallery(gallery)}
                  title="刪除畫廊"
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        {/* 新增畫廊表單 */}
        {showAdd && (
          <div className="ned-subcat-add-form">
            <input
              ref={addInputRef}
              className="ned-field ned-subcat-add-input"
              type="text"
              value={newTitle}
              placeholder="輸入畫廊標題..."
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddGallery();
                }
                if (e.key === 'Escape') {
                  setShowAdd(false);
                  setNewTitle('');
                }
              }}
              disabled={creating}
            />
            <button
              type="button"
              className="ned-btn-ghost ned-btn-sm"
              onClick={() => void handleAddGallery()}
              disabled={creating || !newTitle.trim()}
              style={{ color: accent }}
            >
              {creating ? '建立中...' : '確認'}
            </button>
            <button
              type="button"
              className="ned-btn-ghost ned-btn-sm"
              onClick={() => {
                setShowAdd(false);
                setNewTitle('');
              }}
            >
              取消
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
