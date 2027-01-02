/* global FileReader */
import { Editor } from '@tiptap/core';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

import { isNarratablePage } from '../../../narration/pages';
import { buildEditorExtensions } from '../editorExtensions';
import { downloadBlob } from '../exportMarkdown';
import NarrationSection, { narrationScriptFilename } from '../NarrationSection';

vi.mock('../exportMarkdown', () => ({ downloadBlob: vi.fn() }));

const editors: Editor[] = [];
function makeEditor(content: string) {
  const editor = new Editor({
    element: null,
    extensions: buildEditorExtensions(),
    content,
  });
  editors.push(editor);
  return editor;
}

const readBlob = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });

beforeEach(() => {
  vi.mocked(downloadBlob).mockClear();
});

afterEach(() => {
  cleanup();
  editors.splice(0).forEach((e) => e.destroy());
  vi.useRealTimers();
});

describe('頁型判斷', () => {
  it('只有 history 的故事內文頁', () => {
    expect(isNarratablePage('history', 'section')).toBe(true);
    expect(isNarratablePage('history', 'arc')).toBe(true);
    for (const type of ['zone', 'chapter', 'page', 'homepage']) {
      expect(isNarratablePage('history', type)).toBe(false);
    }
    expect(isNarratablePage('storage', 'section')).toBe(false);
    expect(isNarratablePage('concepts', 'section')).toBe(false);
  });
});

describe('NarrationSection', () => {
  it('顯示句數與字數，內容變更後更新', () => {
    vi.useFakeTimers();
    const editor = makeEditor('<p>第一個假句子。第二個假句子。</p>');
    render(<NarrationSection editor={editor} pageId="history/fake" />);
    expect(screen.getByText('2 句 · 14 字')).toBeInTheDocument();

    act(() => {
      editor.commands.setContent('<p>換成一個假句子。</p>');
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByText('1 句 · 8 字')).toBeInTheDocument();
  });

  it('沒有可朗讀內容時停用並說明', () => {
    const editor = makeEditor('<h2>只有標題</h2><p></p>');
    render(<NarrationSection editor={editor} pageId="history/fake" />);
    expect(screen.getByText('沒有可朗讀的內容')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: '匯出朗讀稿' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('下載目前編輯器內容的朗讀稿', async () => {
    const editor = makeEditor('<p>原本的假句子。</p>');
    render(<NarrationSection editor={editor} pageId="history/fake/sect.1" />);
    // 計數尚未更新時按下匯出，內容仍以編輯器為準
    act(() => {
      editor.commands.setContent(
        '<h2>假標題</h2><p>還沒儲存的假句子。</p><div data-role="uep">假台詞。</div>'
      );
    });
    fireEvent.click(screen.getByRole('button', { name: '匯出朗讀稿' }));

    expect(downloadBlob).toHaveBeenCalledTimes(1);
    const [blob, filename] = vi.mocked(downloadBlob).mock.calls[0];
    expect(filename).toMatch(
      /^narration-script_history-fake-sect\.1_\d{8}T\d{6}\.json$/
    );
    expect(JSON.parse(await readBlob(blob))).toEqual({
      schema: 1,
      pageId: 'history/fake/sect.1',
      units: [
        { i: 0, block: 0, text: '還沒儲存的假句子。' },
        { i: 1, block: 1, text: '假台詞。' },
      ],
    });
  });

  it('檔名含頁面識別與時間', () => {
    expect(
      narrationScriptFilename('history/a b', new Date('2000-01-02T03:04:05Z'))
    ).toBe('narration-script_history-a-b_20000102T030405.json');
  });
});
