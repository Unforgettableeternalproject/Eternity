/** 以訪客身分預覽：清單與單頁的資料內容 */
import { useEffect, useState } from 'react';

import {
  collectAssetKeys,
  countNodes,
  fetchAsGuest,
  isMasked,
  previewDocument,
  type GuestNode,
  type GuestPageData,
  type GuestResult,
} from './guestPreview';
import { setDevGuestPreview } from '../../../lib/devGuestPreview';
import { fetchVisibility, VISIBILITY_AREAS } from './visibilityApi';

const DIRECT_LABEL = '直接用頁面路徑查看';

export default function PreviewPanel() {
  const [area, setArea] = useState<string>(VISIBILITY_AREAS[0].id);
  const [tree, setTree] = useState<GuestResult<GuestNode[]> | null>(null);
  const [pages, setPages] = useState<Array<{ id: string; title: string }>>([]);
  const [pageId, setPageId] = useState('');
  const [page, setPage] = useState<GuestResult<GuestPageData> | null>(null);

  useEffect(() => {
    let cancelled = false;
    setTree(null);
    setPage(null);
    setPageId('');
    setPages([]);
    void fetchAsGuest<GuestNode[]>(`/api/content/${area}/tree`).then((res) => {
      if (!cancelled) setTree(res);
    });
    void fetchVisibility(area).then((res) => {
      if (!cancelled) setPages(res.data?.pages ?? []);
    });
    return () => {
      cancelled = true;
    };
  }, [area]);

  const open = async (id: string) => {
    setPageId(id);
    setPage(null);
    if (id) setPage(await fetchAsGuest<GuestPageData>(`/api/content/${id}`));
  };

  const counts = tree?.status === 'ok' ? countNodes(tree.data) : null;

  const renderNodes = (nodes: GuestNode[]) => (
    <ul className="vis-tree">
      {nodes.map((node) => (
        <li key={node.id}>
          {isMasked(node) ? (
            <span className="vis-masked">遮罩（需登入）</span>
          ) : (
            <button
              type="button"
              className={`vis-tree-item${pageId === node.id ? ' active' : ''}`}
              onClick={() => void open(node.id)}
            >
              {node.title || '（無標題）'}
            </button>
          )}
          {node.children && node.children.length > 0 && (
            <>{renderNodes(node.children)}</>
          )}
        </li>
      ))}
    </ul>
  );

  const assets = page?.status === 'ok' ? collectAssetKeys(page.data) : [];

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
        {import.meta.env.DEV ? (
          <button
            type="button"
            className="vis-btn"
            title="開新分頁以訪客身分看前台；在 DevTools（Ctrl+Shift+D）或左下角結束"
            data-testid="reader-preview-entry"
            onClick={() => {
              setDevGuestPreview(true);
              window.open('/', '_blank', 'noopener');
            }}
          >
            用前台畫面預覽（開發模式）
          </button>
        ) : (
          <button
            type="button"
            className="vis-btn"
            disabled
            title="尚未開放"
            data-testid="reader-preview-entry"
          >
            用前台畫面預覽（尚未開放）
          </button>
        )}
      </div>
      <p className="vis-muted">
        這裡顯示訪客（未登入）實際拿到的資料，不是前台的版面。
      </p>

      <div className="vis-preview">
        <div>
          {!tree && <div className="vis-muted">載入中…</div>}
          {tree?.status === 'error' && (
            <div className="vis-error">預覽失敗：{tree.error}</div>
          )}
          {tree?.status === 'ok' && counts && (
            <>
              <div className="vis-notice">
                這一區共 {pages.length} 頁：訪客看得到內容 {counts.real}
                、遮罩 {counts.masked}、清單中省略{' '}
                {Math.max(0, pages.length - counts.real - counts.masked)}
              </div>
              {tree.data.length === 0 ? (
                <div className="vis-muted">訪客的清單是空的</div>
              ) : (
                renderNodes(tree.data)
              )}
            </>
          )}
        </div>
        <div>
          <label className="vis-muted">
            {DIRECT_LABEL}
            <select
              className="vis-select"
              value={pageId}
              onChange={(e) => void open(e.target.value)}
            >
              <option value="">選擇頁面…</option>
              {pages.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title || p.id}
                </option>
              ))}
            </select>
          </label>
          {pageId && !page && <div className="vis-muted">載入中…</div>}
          {page?.status === 'login' && (
            <div className="vis-notice">
              訪客看不到這一頁，會被要求註冊或登入。
            </div>
          )}
          {page?.status === 'error' && (
            <div className="vis-error">預覽失敗：{page.error}</div>
          )}
          {page?.status === 'ok' && (
            <>
              <h3>{page.data.title}</h3>
              <iframe
                className="vis-frame"
                title="訪客看到的內文"
                sandbox=""
                srcDoc={previewDocument(page.data.content)}
              />
              <h4>回應中提到的檔案（{assets.length}）</h4>
              {assets.length === 0 ? (
                <div className="vis-muted">沒有</div>
              ) : (
                <ul className="vis-assets">
                  {assets.map((key) => (
                    <li key={key}>{key}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
