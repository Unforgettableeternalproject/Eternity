/** Inspector 的「有聲書」區塊：匯出朗讀稿。 */

import type { Editor } from '@tiptap/core';
import React, { useEffect, useMemo, useState } from 'react';

import {
  buildNarrationScript,
  countScriptChars,
  extractScriptUnits,
} from '../../narration/extract';
import { findScriptLimitIssues } from '../../narration/manifest';
import { Section } from './EditorInspector';
import { downloadBlob } from './exportMarkdown';

/** 停止輸入多久後重新計算句數（ms） */
const RECOUNT_DELAY_MS = 400;

export function narrationScriptFilename(pageId: string, now: Date): string {
  const safeId = pageId.replace(/[\\/:*?"<>|\s]+/g, '-');
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '');
  return `narration-script_${safeId}_${stamp}.json`;
}

export default function NarrationSection({
  editor,
  pageId,
}: {
  editor: Editor;
  pageId: string;
}) {
  const [html, setHtml] = useState(() => editor.getHTML());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setHtml(editor.getHTML()), RECOUNT_DELAY_MS);
    };
    setHtml(editor.getHTML());
    editor.on('update', schedule);
    return () => {
      clearTimeout(timer);
      editor.off('update', schedule);
    };
  }, [editor]);

  const units = useMemo(() => extractScriptUnits(html), [html]);
  const chars = useMemo(() => countScriptChars(units), [units]);
  const issues = useMemo(() => findScriptLimitIssues(units), [units]);

  const handleExport = () => {
    // 下載當下重新抽句，不沿用延遲更新的計數結果
    const script = buildNarrationScript(
      pageId,
      extractScriptUnits(editor.getHTML())
    );
    downloadBlob(
      new Blob([JSON.stringify(script, null, 2)], {
        type: 'application/json;charset=utf-8',
      }),
      narrationScriptFilename(pageId, new Date())
    );
  };

  return (
    <Section label="有聲書">
      <div className="ned-inspector-info">
        {units.length ? `${units.length} 句 · ${chars} 字` : '沒有可朗讀的內容'}
      </div>
      {issues.length > 0 && (
        <div className="ned-inspector-info" role="alert">
          {issues.map((issue) => (
            <div key={issue}>{issue}</div>
          ))}
          <div>仍可匯出，但合成回來的對照檔會被拒絕。</div>
        </div>
      )}
      <button
        type="button"
        className="ned-btn-ghost"
        onClick={handleExport}
        disabled={units.length === 0}
        title="依目前編輯器內容（含未儲存的變更）產生朗讀稿"
      >
        匯出朗讀稿
      </button>
    </Section>
  );
}
