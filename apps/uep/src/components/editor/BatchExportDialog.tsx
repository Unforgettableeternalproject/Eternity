/* global AbortController */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  buildExportTree,
  buildExportZip,
  buildZipFilename,
  collectExportable,
  exportStoredPage,
  runBatchExport,
  toggleSelection,
  type ExportFailure,
  type ExportNode,
  type SourceTreeNode,
} from './batchExport';
import { downloadBlob } from './exportMarkdown';

interface BatchExportDialogProps {
  area: string;
  apiBase: string;
  accent: string;
  tree: SourceTreeNode[];
  /** 目前編輯中的頁面是否有未儲存變更 */
  isDirty: boolean;
  onClose: () => void;
}

type ExportState =
  | { phase: 'idle' }
  | { phase: 'running'; done: number; total: number }
  | { phase: 'done'; succeeded: number; failures: ExportFailure[] }
  | { phase: 'error'; message: string };

export default function BatchExportDialog({
  area,
  apiBase,
  accent,
  tree,
  isDirty,
  onClose,
}: BatchExportDialogProps) {
  const nodes = useMemo(() => buildExportTree(area, tree), [area, tree]);
  const exportable = useMemo(() => collectExportable(nodes), [nodes]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [state, setState] = useState<ExportState>({ phase: 'idle' });
  const abortRef = useRef<AbortController | null>(null);
  const running = state.phase === 'running';
  const pages = exportable.filter((n) => selected.has(n.id));

  // 關閉或卸載即中止，不在對話框消失後觸發下載
  useEffect(() => () => abortRef.current?.abort(), []);

  // 匯出進行中不接受 Escape，避免誤觸丟掉進度；要中止請按取消或關閉
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !running) onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose, running]);

  const handleExport = async () => {
    const abort = new AbortController();
    abortRef.current = abort;
    setState({ phase: 'running', done: 0, total: pages.length });
    try {
      const { files, failures } = await runBatchExport(
        pages,
        (pageSlug) => exportStoredPage(apiBase, area, pageSlug, abort.signal),
        (done) => setState({ phase: 'running', done, total: pages.length }),
        abort.signal
      );
      if (abort.signal.aborted) return;
      if (files.length > 0) {
        const zip = await buildExportZip(files);
        if (abort.signal.aborted) return;
        downloadBlob(
          new Blob([zip], { type: 'application/zip' }),
          buildZipFilename(area, new Date())
        );
      }
      setState({ phase: 'done', succeeded: files.length, failures });
    } catch (e) {
      setState({
        phase: 'error',
        message: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const renderNode = (node: ExportNode, depth: number): React.ReactNode => (
    <React.Fragment key={node.id}>
      <label
        className={`ned-batch-export__row${node.disabledReason ? ' is-disabled' : ''}`}
        style={{ paddingLeft: `${20 + depth * 16}px` }}
      >
        <input
          type="checkbox"
          checked={selected.has(node.id)}
          disabled={running || node.disabledReason !== null}
          onChange={(e) =>
            setSelected((prev) => toggleSelection(prev, node, e.target.checked))
          }
        />
        <span className="ned-batch-export__title">{node.title}</span>
        {node.disabledReason && (
          <span className="ned-batch-export__reason">
            {node.disabledReason}
          </span>
        )}
      </label>
      {node.children.map((child) => renderNode(child, depth + 1))}
    </React.Fragment>
  );

  return createPortal(
    <div
      className="ned-modal-backdrop ned-batch-export-backdrop"
      style={{ '--ned-accent': accent } as React.CSSProperties}
    >
      <div
        className="ned-modal-card ned-batch-export"
        role="dialog"
        aria-modal="true"
        aria-label="批次匯出 Markdown"
      >
        <div className="ned-modal-header">
          <div>
            <strong>批次匯出 Markdown</strong>
            <div className="ned-echo-song-picker__hint">
              匯出的是伺服器上已儲存的內容，打包成單一 zip 下載。
            </div>
          </div>
          <button
            type="button"
            className="ned-media-picker-close"
            onClick={onClose}
            aria-label="關閉批次匯出"
            title="關閉"
          >
            ×
          </button>
        </div>

        {isDirty && (
          <div className="ned-batch-export__warning" role="alert">
            目前編輯中的頁面有未儲存的變更，請先儲存，否則匯出的會是舊內容。
          </div>
        )}

        <div className="ned-batch-export__bar">
          <button
            type="button"
            className="ned-btn-ghost ned-btn-sm"
            disabled={running}
            onClick={() => setSelected(new Set(exportable.map((n) => n.id)))}
          >
            全選
          </button>
          <button
            type="button"
            className="ned-btn-ghost ned-btn-sm"
            disabled={running}
            onClick={() => setSelected(new Set())}
          >
            全不選
          </button>
          <span className="ned-batch-export__count">
            已選 {pages.length} 頁
          </span>
        </div>

        <div className="ned-batch-export__list">
          {nodes.map((node) => renderNode(node, 0))}
        </div>

        {state.phase === 'done' && (
          <div className="ned-batch-export__result" role="status">
            <div>
              {state.succeeded > 0
                ? `已下載 ${state.succeeded} 頁`
                : '沒有任何頁面匯出成功，未產生檔案'}
              {state.failures.length > 0 &&
                `；${state.failures.length} 頁失敗：`}
            </div>
            {state.failures.length > 0 && (
              <ul>
                {state.failures.map((f) => (
                  <li key={f.pageSlug}>
                    {f.title}（{f.pageSlug}）：{f.reason}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {state.phase === 'error' && (
          <div className="ned-batch-export__result" role="alert">
            匯出失敗：{state.message}
          </div>
        )}

        <div className="ned-batch-export__footer">
          {running && (
            <span className="ned-batch-export__count" role="status">
              匯出中 {state.done} / {state.total}
            </span>
          )}
          <button type="button" className="ned-btn-ghost" onClick={onClose}>
            {running ? '取消' : '關閉'}
          </button>
          <button
            type="button"
            className="ned-btn-save"
            disabled={running || pages.length === 0}
            onClick={handleExport}
          >
            匯出
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
