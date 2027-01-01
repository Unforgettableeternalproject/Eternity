/**
 * 編輯器的 TipTap extensions。RichEditor 與批次匯出的 headless 轉換共用，
 * schema 一致才能保證兩邊的 getHTML() 輸出相同。
 */

import { Editor, type Extensions } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { Underline } from '@tiptap/extension-underline';
import { TextStyle, FontSize } from '@tiptap/extension-text-style';
import { Color } from '@tiptap/extension-color';
import { FontFamily } from '@tiptap/extension-font-family';
import { Highlight } from '@tiptap/extension-highlight';
import { TextAlign } from '@tiptap/extension-text-align';
import { Placeholder } from '@tiptap/extension-placeholder';
import { Image } from '@tiptap/extension-image';
import { Table } from '@tiptap/extension-table';
import { TableRow } from '@tiptap/extension-table-row';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableCell } from '@tiptap/extension-table-cell';
import { Markdown } from '@tiptap/markdown';
import { MarkdownPaste } from './MarkdownPaste';
import { ClipboardEmptyParagraph } from './ClipboardEmptyParagraph';
import UepDialogueNode from './UepDialogueNode';
import InlineAudioNode from './InlineAudioNode';
import ProgressMarkerNode from './ProgressMarkerNode';
import EchoSpotNode from './EchoSpotNode';
import VisualClueNode from './VisualClueNode';
import { UepEntityMark, UepCueMark } from './UepEmbedMarks';

/** @param extra 只有互動編輯器需要的 plugin（不影響 schema） */
export function buildEditorExtensions(extra: Extensions = []): Extensions {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      horizontalRule: {},
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
      },
    }),
    Underline,
    TextStyle,
    FontSize,
    Color,
    FontFamily,
    Highlight.configure({ multicolor: true }),
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    Placeholder.configure({ placeholder: '開始寫作...' }),
    Image.configure({ inline: false }),
    Table.configure({ resizable: true }),
    TableRow,
    TableHeader,
    TableCell,
    UepDialogueNode,
    InlineAudioNode,
    ProgressMarkerNode,
    EchoSpotNode,
    VisualClueNode,
    UepEntityMark,
    UepCueMark,
    ...extra,
    Markdown,
    MarkdownPaste,
    ClipboardEmptyParagraph,
  ];
}

/** 不掛載畫面，取得內容載入編輯器後的正規化 HTML */
export function normalizeEditorHtml(html: string): string {
  const editor = new Editor({
    element: null,
    extensions: buildEditorExtensions(),
    content: html,
  });
  try {
    return editor.getHTML();
  } finally {
    editor.destroy();
  }
}
