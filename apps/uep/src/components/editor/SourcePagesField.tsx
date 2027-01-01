/** Concepts 條目與版本的「來源頁」設定（內容的 `sourcePageIds`） */
import { useEffect, useState } from 'react';

import HistoryPagePicker, {
  useHistoryTree,
  type PickerPageNode,
} from './HistoryPagePicker';

function findTitle(nodes: PickerPageNode[], id: string): string | null {
  for (const node of nodes) {
    if (node.id === id) return node.title;
    const found = findTitle(node.children ?? [], id);
    if (found !== null) return found;
  }
  return null;
}

export default function SourcePagesField({
  value,
  onChange,
  apiBase,
  target = '條目',
}: {
  value: string[] | undefined;
  /** 清空時回傳 undefined，讓欄位整個從內容移除 */
  onChange: (next: string[] | undefined) => void;
  apiBase: string;
  target?: '條目' | '版本';
}) {
  const [open, setOpen] = useState(false);
  const { tree, loading, load } = useHistoryTree(apiBase);
  const ids = value ?? [];
  const needsTitles = ids.length > 0;

  useEffect(() => {
    if (needsTitles) void load();
  }, [needsTitles, load]);

  const update = (next: string[]) => onChange(next.length ? next : undefined);

  return (
    <div className="ned-gate ced-sources">
      <div className="ced-section-header">
        <span className="ced-section-title">訪客來源頁</span>
      </div>
      <div className="ned-gate-scope-hint">
        {target === '版本'
          ? 'ⓘ 有指定來源頁時，訪客是否套用這個版本只看來源頁是否公開（任一頁公開即可）。沒指定時依解鎖條件，由已公開的小說頁推得。'
          : 'ⓘ 有指定來源頁時，訪客是否看得到這個條目只看來源頁是否公開（任一頁公開即可），解鎖條件不再用於訪客。沒指定時，依解鎖條件由已公開的小說頁推得；兩者都沒有的條目訪客看不到。'}
        純潔者限定與恆鎖定的{target}
        訪客一律看不到。已登入的讀者不受這個設定影響。
        這項設定要按頁面的「儲存」才生效，也會跟著版本還原與同步走
        （和整頁的「對訪客公開」開關相反）。
      </div>
      {ids.length > 0 && (
        <div className="ned-gate-flags">
          {ids.map((id) => {
            const title = findTitle(tree, id) ?? id;
            return (
              <span className="ned-gate-flag" key={id} title={id}>
                <span className="ned-gate-flag-name">{title}</span>
                <button
                  type="button"
                  className="ned-gate-flag-remove"
                  aria-label={`移除來源頁 ${title}`}
                  onClick={() => update(ids.filter((item) => item !== id))}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}
      <button
        type="button"
        className="ned-gate-add-page"
        onClick={() => {
          setOpen((v) => !v);
          if (!open) void load();
        }}
      >
        {open ? '－ 收合清單' : '＋ 指定來源頁…'}
      </button>
      {open && (
        <HistoryPagePicker
          tree={tree}
          loading={loading}
          onPick={(node) => {
            if (!ids.includes(node.id)) update([...ids, node.id]);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}
