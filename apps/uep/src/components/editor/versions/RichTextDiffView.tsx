/* global AbortController */
/**
 * 富文本區塊 diff 的渲染。
 *
 * 所有送進 dangerouslySetInnerHTML 的字串都先經 `sanitizeHtml`，且在
 * `.vh-prose` 隔離容器內渲染。長章節預設只顯示有變動的區塊，未變動的折疊成
 * 一行摘要，避免一次渲染數百個區塊。
 */

import { useEffect, useMemo, useState } from 'react';

import {
  diffHtmlBlocks,
  formatBlockStats,
  isAbortError,
  summarizeBlockDiff,
  tokenizeBlocks,
  type BlockDiffItem,
  type BlockToken,
} from './diffEngine/htmlBlocks';
import { sanitizeHtml, type MissingAssetInfo } from './diffEngine/sanitize';

interface Props {
  before: string;
  after: string;
  missing: Map<string, MissingAssetInfo>;
}

const ATOMIC_LABELS: Record<string, string> = {
  uep: 'UEP 對話',
  'audio-player': '內嵌音訊',
  'echo-spot': '回聲標記',
  'progress-marker': '進度標記',
  'visual-clue-start': '視覺線索（起）',
  'visual-clue-gate': '視覺線索（閘）',
  'visual-clue-end': '視覺線索（止）',
};

export function atomicLabel(block: BlockToken): string | null {
  if (!block.atomic) return null;
  if (block.role && ATOMIC_LABELS[block.role]) return ATOMIC_LABELS[block.role];
  if (block.tag === 'img') return '圖片';
  if (block.tag === 'audio') return '音訊';
  if (block.tag === 'hr') return '分隔線';
  return block.role ? `嵌入（${block.role}）` : '嵌入內容';
}

function Html({
  html,
  missing,
}: {
  html: string;
  missing: Map<string, MissingAssetInfo>;
}) {
  const safe = useMemo(() => sanitizeHtml(html, { missing }), [html, missing]);
  return (
    <div className="vh-prose" dangerouslySetInnerHTML={{ __html: safe }} />
  );
}

function Block({
  cls,
  block,
  caption,
  html,
  missing,
}: {
  cls: string;
  block: BlockToken;
  caption?: string;
  html?: string;
  missing: Map<string, MissingAssetInfo>;
}) {
  const label = atomicLabel(block);
  return (
    <div className={`vh-block ${cls}${label ? ' is-atomic' : ''}`}>
      {(caption || label) && (
        <div className="vh-block-caption">
          {caption && <span className="vh-tag">{caption}</span>}
          {label && <span className="vh-atomic">{label}</span>}
        </div>
      )}
      <Html html={html ?? block.html} missing={missing} />
    </div>
  );
}

function renderItem(
  item: BlockDiffItem,
  i: number,
  missing: Map<string, MissingAssetInfo>
) {
  switch (item.type) {
    case 'equal':
      return <Block key={i} cls="vh-eq" block={item.block} missing={missing} />;
    case 'added':
      return (
        <Block
          key={i}
          cls="vh-add"
          caption="新增"
          block={item.block}
          missing={missing}
        />
      );
    case 'removed':
      return (
        <Block
          key={i}
          cls="vh-del"
          caption="刪除"
          block={item.block}
          missing={missing}
        />
      );
    case 'moved-from':
      return (
        <Block
          key={i}
          cls="vh-moved-from"
          caption="移出（原位置）"
          block={item.block}
          missing={missing}
        />
      );
    case 'moved-to':
      return (
        <Block
          key={i}
          cls="vh-moved-to"
          caption="移入（新位置）"
          block={item.block}
          missing={missing}
        />
      );
    case 'modified':
      return item.html !== null ? (
        <Block
          key={i}
          cls="vh-mod"
          caption="修改"
          block={item.after}
          html={item.html}
          missing={missing}
        />
      ) : (
        <div key={i} className="vh-block vh-mod is-atomic">
          <div className="vh-block-caption">
            <span className="vh-tag">屬性變更</span>
            <span className="vh-atomic">{atomicLabel(item.after)}</span>
          </div>
          <div className="vh-pair">
            <Block
              cls="vh-del"
              block={item.before}
              caption="舊"
              missing={missing}
            />
            <Block
              cls="vh-add"
              block={item.after}
              caption="新"
              missing={missing}
            />
          </div>
        </div>
      );
  }
}

export default function RichTextDiffView({ before, after, missing }: Props) {
  const [items, setItems] = useState<BlockDiffItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyChanged, setOnlyChanged] = useState(true);

  useEffect(() => {
    const ctrl = new AbortController();
    setItems(null);
    setError(null);
    diffHtmlBlocks(before, after, { signal: ctrl.signal })
      .then((r) => {
        if (!ctrl.signal.aborted) setItems(r);
      })
      .catch((e) => {
        if (isAbortError(e) || ctrl.signal.aborted) return;
        setError('比較載入失敗，請重新開啟面板後再試。');
      });
    return () => {
      ctrl.abort();
    };
  }, [before, after]);

  const stats = useMemo(
    () => (items ? summarizeBlockDiff(items) : null),
    [items]
  );

  if (error) return <div className="vh-error">{error}</div>;
  if (!items || !stats) return <div className="vh-muted">比對中…</div>;

  const hasChange = items.some((i) => i.type !== 'equal');
  if (!hasChange) {
    return (
      <div className="vh-muted">
        內文沒有差異（{tokenizeBlocks(after).length} 個區塊）。
      </div>
    );
  }

  const nodes: React.ReactNode[] = [];
  let run = 0;
  const flush = (key: string) => {
    if (run > 0) {
      nodes.push(
        <div key={key} className="vh-collapsed">
          … {run} 個未變動的區塊 …
        </div>
      );
      run = 0;
    }
  };
  items.forEach((item, i) => {
    if (onlyChanged && item.type === 'equal') {
      run++;
      return;
    }
    flush(`c${i}`);
    nodes.push(renderItem(item, i, missing));
  });
  flush('c-end');

  return (
    <div className="vh-rich">
      <div className="vh-rich-bar">
        <span>{formatBlockStats(stats)}</span>
        <label className="vh-check">
          <input
            type="checkbox"
            checked={onlyChanged}
            onChange={(e) => setOnlyChanged(e.target.checked)}
          />
          只顯示有變動的區塊
        </label>
      </div>
      {nodes}
    </div>
  );
}

/** 唯讀預覽單一版本（與現況相同時使用） */
export function RichTextPreview({
  html,
  missing,
}: {
  html: string;
  missing: Map<string, MissingAssetInfo>;
}) {
  return <Html html={html} missing={missing} />;
}
