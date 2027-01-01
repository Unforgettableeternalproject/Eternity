import { Editor } from '@tiptap/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildEditorExtensions } from '../editorExtensions';
import { htmlToMarkdown } from '../editorHelpers';

let editor: Editor;
let element: HTMLElement;

beforeAll(() => {
  element = document.createElement('div');
  document.body.appendChild(element);
  editor = new Editor({ element, extensions: buildEditorExtensions() });
});

afterAll(() => {
  editor.destroy();
  element.remove();
});

const E = '<p></p>';
const H = '<h2>標題</h2>';
const HR = '<hr>';
const IMG = '<img src="/api/assets/a.png" alt="圖">';
const BQ = '<blockquote><p>引</p></blockquote>';
const UL = '<ul><li><p>甲</p></li></ul>';
const OL = '<ol><li><p>一</p></li></ol>';
const UEP = '<div data-role="uep">對話</div>';
const A = '<p>甲段</p>';
const B = '<p>乙段</p>';

/** 節點型別序列；空段落記為 ∅ */
function shape(doc: { content?: any[] }) {
  return (doc.content ?? []).map((n) =>
    n.type === 'paragraph' && !n.content?.length ? '∅' : n.type
  );
}

function roundTrip(html: string) {
  editor.commands.setContent(html);
  const markdown = htmlToMarkdown(editor.getHTML());
  const original = shape(editor.getJSON());
  // 編輯器會在非段落結尾後自動補一個空段落，匯出時文尾空段一律去除
  while (original.at(-1) === '∅') original.pop();
  const parsed = shape(editor.storage.markdown!.manager.parse(markdown));
  return { markdown, original, parsed };
}

describe('空段落的 Markdown 往返', () => {
  const cases: [string, string[]][] = [
    ['單一空段', [A, E, B]],
    ['連續兩個空段', [A, E, E, B]],
    ['連續三個空段', [A, E, E, E, B]],
    ['長文零星空段', [A, B, E, A, B, A, E, E, B, A]],
    ['標題前後', [A, E, H, E, B]],
    ['標題後多個空段', [H, E, E, E, B]],
    ['標題、空段、標題', [H, E, H, E, HR]],
    ['分隔線前後', [A, E, HR, E, E, B]],
    ['圖片前後', [A, E, IMG, E, E, B]],
    ['圖片直接接段落', [A, IMG, B, IMG, IMG, E, B]],
    ['blockquote 前後', [A, E, BQ, E, E, B]],
    ['清單前後', [A, E, UL, E, E, B]],
    ['有序清單之前', [A, E, E, OL]],
    ['清單與分隔線之間', [UL, E, HR, E, B]],
  ];

  it.each(cases)('%s', (_name, blocks) => {
    const { original, parsed } = roundTrip(blocks.join(''));
    expect(parsed).toEqual(original);
  });

  it('uep-dialogue 前後的空段保留，對話本身在 Markdown 只能讀回段落', () => {
    const { original, parsed } = roundTrip([A, E, UEP, E, E, B].join(''));
    expect(original).toEqual([
      'paragraph',
      '∅',
      'uepDialogue',
      '∅',
      '∅',
      'paragraph',
    ]);
    expect(parsed).toEqual(
      original.map((type) => (type === 'uepDialogue' ? 'paragraph' : type))
    );
  });

  // Markdown 解析器的限制：有序清單吞掉後面所有空行，相鄰的同類清單會合併
  it.each([
    ['有序清單之後', [OL, E, B], ['orderedList', 'paragraph']],
    ['兩個無序清單之間', [UL, E, UL], ['bulletList']],
    ['兩個有序清單之間', [OL, E, OL], ['orderedList']],
  ])('已知無法往返：%s', (_name, blocks, expected) => {
    expect(roundTrip(blocks.join('')).parsed).toEqual(expected);
  });

  it('只有一個空行的匯出檔讀回時不產生空段落', () => {
    const doc = editor.storage.markdown!.manager.parse('## 標題\n\n甲\n\n乙\n');
    expect(shape(doc)).toEqual(['heading', 'paragraph', 'paragraph']);
  });
});

describe('htmlToMarkdown 的空段落輸出', () => {
  it.each([0, 1, 2, 3])('%i 個空段落輸出 2(k+1) 個換行', (k) => {
    expect(htmlToMarkdown(`${A}${E.repeat(k)}${B}`)).toBe(
      `甲段${'\n'.repeat(2 * (k + 1))}乙段\n`
    );
  });

  it('只含 <br> 或空白的段落視為空段落', () => {
    expect(htmlToMarkdown(`${A}<p><br></p><p>  </p>${B}`)).toBe(
      `甲段${'\n'.repeat(6)}乙段\n`
    );
  });

  it('標題後的空段以不換行空格行佔位', () => {
    expect(htmlToMarkdown(`${H}${E}${E}${B}`)).toBe(
      '## 標題\n\n\u00a0\n\n\u00a0\n\n乙段\n'
    );
  });

  it('不輸出內容的區塊不拆開空段計數', () => {
    const marker = '<div data-role="progress-marker"></div>';
    expect(htmlToMarkdown(`${A}${E}${marker}${E}${B}`)).toBe(
      `甲段${'\n'.repeat(6)}乙段\n`
    );
  });

  it('巢狀區塊內的空段落維持原本輸出', () => {
    const html = [
      '<blockquote><p>引一</p><p></p><p>引二</p></blockquote>',
      '<ul><li><p>甲</p><p></p></li><li><p>乙</p></li></ul>',
      '<table><tbody><tr><td><p></p></td><td><p>格</p></td></tr></tbody></table>',
    ].join('');
    expect(htmlToMarkdown(html)).toBe('> 引一\n> 引二\n\n- 甲\n- 乙\n\n格\n');
  });

  it('文首與文尾的空段落去除', () => {
    expect(htmlToMarkdown(`${E}${E}${A}${E}${E}`)).toBe('甲段\n');
    expect(htmlToMarkdown(`${E}${E}`)).toBe('\n');
  });
});

describe('htmlToMarkdown 的區塊斷段', () => {
  const exported = (blocks: string[]) => {
    editor.commands.setContent(blocks.join(''));
    return htmlToMarkdown(editor.getHTML());
  };
  const image = '![圖](/api/assets/a.png)';
  const uep = (text: string) => `<div data-role="uep">${text}</div>`;

  it.each([
    ['圖片接段落', [IMG, B], `${image}\n\n乙段\n`],
    ['段落、圖片、段落', [A, IMG, B], `甲段\n\n${image}\n\n乙段\n`],
    ['連續圖片', [IMG, IMG, B], `${image}\n\n${image}\n\n乙段\n`],
    ['對話接段落', [A, uep('一'), B], '甲段\n\n一\n\n乙段\n'],
    ['連續對話', [uep('一'), uep('二'), B], '一\n\n二\n\n乙段\n'],
    ['圖片與對話相鄰', [IMG, uep('一'), IMG], `${image}\n\n一\n\n${image}\n`],
    [
      '音訊以標籤代表並自成一段',
      [
        A,
        '<div data-role="audio-player" data-src="/a.mp3" data-label="雨聲"></div>',
        B,
      ],
      '甲段\n\n🎵 雨聲\n\n乙段\n',
    ],
    [
      '音訊沒有標籤時用預設字樣',
      [A, '<div data-role="audio-player" data-src="/a.mp3"></div>', B],
      '甲段\n\n🎵 音訊\n\n乙段\n',
    ],
  ])('%s', (_name, blocks, expected) => {
    expect(exported(blocks)).toBe(expected);
  });

  it.each([
    ['進度標記', '<div data-role="progress-marker"></div>'],
    ['回聲點', '<div data-role="echo-spot" data-spot-id="s1"></div>'],
    ['視覺線索', '<div data-role="visual-clue-start" data-clue-id="c1"></div>'],
    ['表格', '<table><tbody><tr><td><p>格</p></td></tr></tbody></table>'],
  ])('%s前後的文字不相黏', (_name, block) => {
    expect(exported([A, block, B])).toMatch(/^甲段\n\n(格\n\n)?乙段\n$/);
  });
});

describe('剪貼簿的空段落', () => {
  const html = `${A}${E}${BQ.replace('<p>引</p>', '<p>引</p><p></p>')}${B}`;

  function copyAll() {
    editor.commands.setContent(html);
    const view = editor.view as any;
    return view.serializeForClipboard(editor.state.doc.slice(0));
  }

  it('HTML 的空段落帶 <br>，純文字與 getHTML() 不變', () => {
    const { dom, text } = copyAll();
    const paragraphs = Array.from<Element>(dom.querySelectorAll('p'));
    expect(paragraphs.filter((p) => p.innerHTML === '')).toHaveLength(0);
    expect(paragraphs.filter((p) => p.innerHTML === '<br>')).toHaveLength(2);
    expect(text).toBe(
      editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n\n')
    );
    expect(editor.getHTML()).toContain('甲段</p><p></p>');
    expect(editor.getHTML()).not.toContain('<br');
  });

  it('空段落在純文字裡保留為空行', () => {
    editor.commands.setContent([A, E, B].join(''));
    const view = editor.view as any;
    const { text } = view.serializeForClipboard(editor.state.doc.slice(0));
    expect(text).toBe('甲段\n\n\n\n乙段');
  });

  it('貼回編輯器仍是空段落', () => {
    const copied = copyAll().dom.innerHTML;
    const before = editor.getJSON();
    editor.commands.clearContent();
    (editor.view as any).pasteHTML(copied, new Event('paste'));
    expect(editor.getJSON()).toEqual(before);
    expect(editor.getHTML()).not.toContain('<br');
  });
});
