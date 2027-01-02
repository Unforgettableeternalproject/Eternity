/**
 * 內文 DOM 的可朗讀文字走訪。
 *
 * 抽句（解析內文 HTML）與比對（讀者端渲染出的 DOM）共用這一份規則，
 * 因此必須同時認得兩種形狀：
 * - U.E.P 對話：原始標記 `[data-role="uep"]`，或渲染後的氣泡 `.uep-voice`
 * - 內嵌播放器：原始標記 `[data-role="audio-player"]`，或渲染後的
 *   `.inline-audio-player`
 */

/* global Text */

export interface TextPart {
  /** null = 換行（br），不對應任何文字節點 */
  node: Text | null;
  /** 有文字節點時，長度與節點內容相同（偏移可直接互用） */
  value: string;
}

export interface NarratableBlock {
  /** U.E.P 對話氣泡：整個區塊是一句 */
  dialogue: boolean;
  parts: TextPart[];
}

const SKIP_SELECTOR = [
  'h1, h2, h3, h4, h5, h6',
  'pre, figcaption, script, style, template',
  // 掃描線標記、回聲點、視覺線索、內嵌播放器等功能節點
  '[data-role]:not([data-role="uep"])',
  '.inline-audio-player',
  // 讀者端在空內容頁顯示的佔位句
  '.empty-notice',
].join(', ');

const DIALOGUE_SELECTOR = '[data-role="uep"], .uep-voice';

const BLOCK_SELECTOR = [
  'address, article, aside, blockquote, caption, dd, details, div, dl, dt',
  'fieldset, figure, footer, header, li, main, nav, ol, p, section, summary',
  'table, tbody, td, tfoot, th, thead, tr, ul',
].join(', ');

/** 比對與計字時忽略的空白（含全形空白、不換行空白與零寬空白） */
const IGNORED_CHAR = /[\s\u200B]/;
const IGNORED_CHARS = /[\s\u200B]+/g;

export function isIgnoredChar(char: string): boolean {
  return IGNORED_CHAR.test(char);
}

export function compactText(text: string): string {
  return text.replace(IGNORED_CHARS, '');
}

export function normalizeSpacing(text: string): string {
  return text.replace(IGNORED_CHARS, ' ').trim();
}

/**
 * 依文件順序收集有可朗讀文字的區塊；陣列索引即區塊序號。
 *
 * @param root 必須是內文容器（或解析內文 HTML 得到的 body）。頁首的標題
 * 與說明文字不在略過規則內。
 */
export function collectNarratableBlocks(root: Node): NarratableBlock[] {
  const blocks: NarratableBlock[] = [];
  let current: NarratableBlock = { dialogue: false, parts: [] };

  const flush = (dialogue = false) => {
    if (current.parts.some((p) => p.node && compactText(p.value))) {
      blocks.push(current);
    }
    current = { dialogue, parts: [] };
  };

  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        const text = child as Text;
        // 原始碼裡的換行在畫面上只是空白；等長替換讓偏移維持不變
        current.parts.push({
          node: text,
          value: text.data.replace(/[\r\n]/g, ' '),
        });
        continue;
      }
      if (child.nodeType !== 1) continue;
      const el = child as Element;
      if (el.matches(SKIP_SELECTOR)) continue;

      if (el.tagName === 'BR') {
        // 氣泡渲染後不保留換行，抽句時只視為空白
        current.parts.push({
          node: null,
          value: current.dialogue ? ' ' : '\n',
        });
      } else if (!current.dialogue && el.matches(DIALOGUE_SELECTOR)) {
        flush(true);
        walk(el);
        flush();
      } else if (!current.dialogue && el.matches(BLOCK_SELECTOR)) {
        flush();
        walk(el);
        flush();
      } else if (current.dialogue && el.matches(BLOCK_SELECTOR)) {
        // 氣泡內的段落不另成區塊，但段落之間要留空白，文字才不會黏在一起
        current.parts.push({ node: null, value: ' ' });
        walk(el);
        current.parts.push({ node: null, value: ' ' });
      } else {
        walk(el);
      }
    }
  };

  walk(root);
  flush();
  return blocks;
}

export function blockText(block: NarratableBlock): string {
  return block.parts.map((p) => p.value).join('');
}
