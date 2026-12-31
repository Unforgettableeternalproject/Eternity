/** History 頁面挑選清單：解鎖條件的「需先讀完」與條目的「來源頁」共用 */
import React, { useCallback, useRef, useState } from 'react';
import { adminRead } from '../../lib/adminPageRead';

export interface PickerPageNode {
  id: string;
  title: string;
  pageType?: string;
  children?: PickerPageNode[];
}

export function useHistoryTree(apiBase: string) {
  const [tree, setTree] = useState<PickerPageNode[]>([]);
  const [loading, setLoading] = useState(false);
  const loaded = useRef(false);

  const load = useCallback(async () => {
    if (loaded.current) return;
    loaded.current = true;
    setLoading(true);
    try {
      const res = await adminRead(`${apiBase}/api/content/history/tree`);
      const json = await res.json();
      if (json.ok) setTree(json.data || []);
    } catch {
      // 清單留空，下次開啟再試
      loaded.current = false;
    } finally {
      setLoading(false);
    }
  }, [apiBase]);

  return { tree, loading, load };
}

export default function HistoryPagePicker({
  tree,
  loading,
  onPick,
}: {
  tree: PickerPageNode[];
  loading: boolean;
  onPick: (node: PickerPageNode) => void;
}) {
  function renderTree(nodes: PickerPageNode[], depth = 0): React.ReactNode {
    return nodes.map((node) => (
      <React.Fragment key={node.id}>
        {node.pageType !== 'page' && node.pageType !== 'homepage' && (
          <button
            type="button"
            className="ned-gate-page-item"
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            onClick={() => onPick(node)}
          >
            <span className="ned-gate-page-type">
              {(node.pageType || 'P')[0].toUpperCase()}
            </span>
            {node.title}
          </button>
        )}
        {node.children && node.children.length > 0 && (
          <>{renderTree(node.children, depth + 1)}</>
        )}
      </React.Fragment>
    ));
  }

  return (
    <div className="ned-gate-picker">
      {loading ? (
        <div className="ned-gate-picker-empty">載入中…</div>
      ) : tree.length === 0 ? (
        <div className="ned-gate-picker-empty">無法載入頁面清單</div>
      ) : (
        renderTree(tree)
      )}
    </div>
  );
}
