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

interface SongItem {
  id: string;
  title: string;
  slug: string;
  sortOrder: number;
  metadata: Record<string, unknown>;
}

interface EchoesSubcatEditorProps {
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

export default function EchoesSubcatEditor({
  area,
  apiBase,
  pageId,
  pageSlug,
  accent,
  onDirty,
  refreshKey,
  pendingOrder,
  onPendingOrderChange,
}: EchoesSubcatEditorProps) {
  const [serverSongs, setServerSongs] = useState<SongItem[]>([]);
  // 顯示順序 = 伺服器清單套用暫存排序；拖曳只改暫存，儲存時才送出
  const songs = useMemo(
    () => applyPendingOrder(serverSongs, pendingOrder),
    [serverSongs, pendingOrder]
  );
  const [loading, setLoading] = useState(true);

  // 新增歌曲表單
  const [showAdd, setShowAdd] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const addInputRef = useRef<HTMLInputElement>(null);

  // 拖曳
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  // 拖曳來源以 ref 記錄：is-dragging 樣式延一幀才套，drop 判定不能等它
  const dragFromRef = useRef<number | null>(null);

  // 載入子歌曲
  const fetchSongs = useCallback(async () => {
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
        // 收集所有 song 類型的直接子節點
        const songChildren = (node.children || [])
          .filter((c: any) => c.pageType === 'song')
          .sort((a: SongItem, b: SongItem) => a.sortOrder - b.sortOrder);
        setServerSongs(songChildren);
      }
    } catch (err) {
      console.error('載入歌曲清單失敗:', err);
    } finally {
      setLoading(false);
    }
  }, [apiBase, area, pageId]);

  useEffect(() => {
    void fetchSongs();
  }, [fetchSongs, refreshKey]);

  // 重抓後校正暫存：新增項目已接在尾端、刪除項目已略過；
  // 結果與伺服器一致就清除暫存
  useEffect(() => {
    if (loading || !pendingOrder) return;
    const ids = songs.map((item) => item.id);
    if (
      sameOrder(
        ids,
        serverSongs.map((item) => item.id)
      )
    ) {
      onPendingOrderChange(null);
    } else if (!sameOrder(ids, pendingOrder)) {
      onPendingOrderChange(ids);
    }
  }, [loading, songs, serverSongs, pendingOrder, onPendingOrderChange]);

  // 新增歌曲
  const handleAddSong = async () => {
    if (!newTitle.trim()) return;
    setCreating(true);

    const title = newTitle.trim();
    const slug =
      title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
        .replace(/^-|-$/g, '') || `song-${Date.now()}`;

    const songSlug = `${pageSlug}/${slug}`;
    try {
      const res = await trackPublicRefs(
        fetch(`${apiBase}/api/content/${area}/${songSlug}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            content: [{ id: 'content', type: 'rich_text', content: '' }],
            parentId: pageId,
            depth: pageId.split('/').length,
            pageType: 'song',
            sortOrder: songs.length,
            metadata: {
              subtitle: '',
              category: 'area',
              spoilerLevel: 0,
              gate: '',
              audioFile: null,
              audioMeta: null,
              appreciation: [''],
              appreciationLocked: '',
            },
            createOnly: true,
          }),
        })
      );
      const json = await res.json();
      if (json.ok) {
        setNewTitle('');
        setShowAdd(false);
        await fetchSongs();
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

    const reordered = songs.map((item) => item.id);
    const [moved] = reordered.splice(from, 1);
    reordered.splice(dropIdx, 0, moved);
    onPendingOrderChange(
      sameOrder(
        reordered,
        serverSongs.map((item) => item.id)
      )
        ? null
        : reordered
    );
  };

  // 刪除歌曲
  const handleDeleteSong = async (song: SongItem) => {
    if (!(await getDialog().confirm(`確定刪除「${song.title}」?`))) return;
    const songSlug = song.id.replace(`${area}/`, '');
    try {
      await trackPublicRefs(
        fetch(`${apiBase}/api/content/${area}/${songSlug}`, {
          method: 'DELETE',
        })
      );
      await fetchSongs();
    } catch (e: any) {
      getToast().error(`刪除失敗: ${e.message}`);
    }
  };

  return (
    <div className="ned-subcat-editor">
      {/* 曲目列表 */}
      <div className="ned-subcat-section">
        <div className="ned-subcat-list-header">
          <label className="ned-field-label" style={{ margin: 0 }}>
            曲目列表
          </label>
          <span className="ned-subcat-list-count">{songs.length} 首</span>
          <button
            className="ned-btn-ghost ned-btn-sm"
            type="button"
            onClick={() => {
              setShowAdd(true);
              setTimeout(() => addInputRef.current?.focus(), 50);
            }}
            style={{ marginLeft: 'auto', color: accent }}
          >
            + 新增歌曲
          </button>
        </div>

        {loading && <div className="ned-subcat-loading">載入中...</div>}

        {!loading && songs.length === 0 && !showAdd && (
          <div className="ned-subcat-empty">尚無曲目</div>
        )}

        <div className="ned-subcat-song-list">
          {songs.map((song, i) => {
            const meta = song.metadata || {};
            const spoiler = (meta.spoilerLevel as number) || 0;
            const subtitle = (meta.subtitle as string) || '';
            const isDragging = dragIdx === i;
            const isDropTarget = dropIdx === i;

            return (
              <div
                key={song.id}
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
                    href={adminHref(`/admin/edit/${song.id}`)}
                    className="ned-subcat-song-title"
                  >
                    {song.title || '(無標題)'}
                  </a>
                  {subtitle && (
                    <span className="ned-subcat-song-sub">{subtitle}</span>
                  )}
                </div>
                <span style={{ display: 'inline-flex', gap: 4, flexShrink: 0 }}>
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
                  {spoiler > 0 && (
                    <span
                      className="ned-subcat-song-spoiler"
                      style={{
                        color: spoiler === 3 ? 'crimson' : 'goldenrod',
                      }}
                    >
                      L{spoiler}
                    </span>
                  )}
                </span>
                <a
                  href={adminHref(`/admin/edit/${song.id}`)}
                  className="ned-subcat-song-edit"
                  style={{ color: accent }}
                  title="編輯歌曲"
                >
                  →
                </a>
                <button
                  type="button"
                  className="ned-subcat-song-delete"
                  onClick={() => handleDeleteSong(song)}
                  title="刪除歌曲"
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>

        {/* 新增歌曲表單 */}
        {showAdd && (
          <div className="ned-subcat-add-form">
            <input
              ref={addInputRef}
              className="ned-field ned-subcat-add-input"
              type="text"
              value={newTitle}
              placeholder="輸入歌曲標題..."
              onChange={(e) => setNewTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddSong();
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
              onClick={() => void handleAddSong()}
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
