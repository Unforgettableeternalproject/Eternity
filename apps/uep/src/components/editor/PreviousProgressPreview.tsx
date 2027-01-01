/* global AbortController */
/**
 * History 編輯器的「前文預覽」：寫作區塊上方的唯讀區，顯示閱讀順序上
 * 上一個進度頁的最後幾個區塊，方便接著寫。
 *
 * 讀取失敗只影響本區塊，不波及編輯器；渲染的 HTML 一律先經版本紀錄用的
 * 白名單消毒（sanitizeHtml）。
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { isRedactedMetadata, adminRead } from '../../lib/adminPageRead';
import {
  renderHistoryBlocks,
  type HistoryContentBlock,
} from '../history/renderHistoryBlocks';
import { adminHref } from './editorHost';
import {
  extractTailBlocks,
  findPreviousProgressPage,
  type PreviousProgressPage,
} from './previousProgressPage';
import type { ProgressTreeNode } from './ProgressOverview';
import { sanitizeHtml } from './versions/diffEngine/sanitize';
import './PreviousProgressPreview.css';

/** 預設顯示的尾端區塊數 */
export const PREVIEW_BLOCK_LIMIT = 20;
const COLLAPSE_STORAGE_KEY = 'ned-prev-progress-preview-collapsed';

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSE_STORAGE_KEY, value ? '1' : '0');
  } catch {
    // 儲存不可用（隱私模式等）時只是不記住，不影響功能
  }
}

type PreviewState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'error' }
  | {
      status: 'ready';
      source: PreviousProgressPage;
      html: string;
      omitted: number;
    };

interface Props {
  apiBase: string;
  /** 目前編輯頁的 id（canonical，如 `history/ch1-s2`） */
  pageId: string;
  limit?: number;
}

export default function PreviousProgressPreview({
  apiBase,
  pageId,
  limit = PREVIEW_BLOCK_LIMIT,
}: Props) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [state, setState] = useState<PreviewState>({ status: 'loading' });
  const loadedRef = useRef(false);

  // 收合時不抓資料；展開後只抓一次（換頁會整頁重載，不需監聽 pageId 以外的變化）
  useEffect(() => {
    loadedRef.current = false;
    setState({ status: 'loading' });
  }, [apiBase, pageId]);

  useEffect(() => {
    if (collapsed || loadedRef.current) return undefined;
    const ctrl = new AbortController();

    const load = async () => {
      const treeRes = await adminRead(`${apiBase}/api/content/history/tree`, {
        signal: ctrl.signal,
      });
      const treeJson = (await treeRes.json()) as {
        ok?: boolean;
        data?: ProgressTreeNode[];
      };
      if (!treeJson.ok || !Array.isArray(treeJson.data)) {
        throw new Error('tree');
      }

      const prev = findPreviousProgressPage(treeJson.data, pageId);
      if (!prev) {
        if (!ctrl.signal.aborted) {
          loadedRef.current = true;
          setState({ status: 'none' });
        }
        return;
      }

      const pageRes = await adminRead(`${apiBase}/api/content/${prev.id}`, {
        signal: ctrl.signal,
      });
      const pageJson = (await pageRes.json()) as {
        ok?: boolean;
        data?: {
          content?: HistoryContentBlock[] | string;
          metadata?: unknown;
        } | null;
      };
      // 存根（未認證的封存頁替身）內容是空的，不當成前文
      if (
        !pageJson.ok ||
        !pageJson.data ||
        isRedactedMetadata(pageJson.data.metadata)
      ) {
        throw new Error('page');
      }

      // API 回傳內容區塊陣列；與 reader 用同一套轉換取得 HTML
      const raw = pageJson.data.content;
      const html =
        typeof raw === 'string'
          ? raw
          : renderHistoryBlocks(Array.isArray(raw) ? raw : []);
      const tail = extractTailBlocks(html, limit);
      if (ctrl.signal.aborted) return;
      loadedRef.current = true;
      setState({
        status: 'ready',
        source: prev,
        html: tail.html,
        omitted: tail.omitted,
      });
    };

    load().catch((e: unknown) => {
      if (ctrl.signal.aborted) return;
      if (e instanceof Error && e.name === 'AbortError') return;
      setState({ status: 'error' });
    });

    return () => ctrl.abort();
  }, [apiBase, pageId, limit, collapsed]);

  const safeHtml = useMemo(
    () => (state.status === 'ready' ? sanitizeHtml(state.html) : ''),
    [state]
  );

  // 內容超出高度時停在底部：要看的是前文怎麼收尾
  const proseRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = proseRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [safeHtml, collapsed]);

  const toggle = () => {
    setCollapsed((prev) => {
      writeCollapsed(!prev);
      return !prev;
    });
  };

  const source = state.status === 'ready' ? state.source : null;

  return (
    <section className="ned-prevview" aria-label="前文預覽">
      <header className="ned-prevview-head">
        <button
          type="button"
          className="ned-prevview-toggle"
          onClick={toggle}
          aria-expanded={!collapsed}
        >
          <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span> 前文預覽
        </button>
        {source && (
          <a
            className="ned-prevview-source"
            href={adminHref(`/admin/edit/${source.id}`)}
            target="_blank"
            rel="noopener noreferrer"
            title="在新分頁開啟上一個進度頁的編輯器"
          >
            {source.title || source.id}
          </a>
        )}
      </header>
      {!collapsed && (
        <div className="ned-prevview-body">
          {state.status === 'loading' && (
            <p className="ned-prevview-note">載入中…</p>
          )}
          {state.status === 'none' && (
            <p className="ned-prevview-note">
              沒有上一個進度頁（這是第一頁）。
            </p>
          )}
          {state.status === 'error' && (
            <p className="ned-prevview-note">前文預覽載入失敗，不影響編輯。</p>
          )}
          {state.status === 'ready' &&
            (safeHtml ? (
              <>
                {state.omitted > 0 && (
                  <p className="ned-prevview-omitted">
                    … 前方還有 {state.omitted} 個區塊 …
                  </p>
                )}
                <div
                  ref={proseRef}
                  className="ned-prevview-prose"
                  dangerouslySetInnerHTML={{ __html: safeHtml }}
                />
              </>
            ) : (
              <p className="ned-prevview-note">上一個進度頁尚無內容。</p>
            ))}
        </div>
      )}
    </section>
  );
}
