/** 朗讀文字的空白處理。不依賴 DOM，Worker 端的對照檔驗證也引用。 */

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
