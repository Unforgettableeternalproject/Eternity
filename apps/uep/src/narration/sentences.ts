/** 斷句規則。抽句用它切句，比對用同一組斷點判斷句子的起訖位置。 */

import { compactText } from './walker';

/** 去空白後少於這個字數的句子併入相鄰句 */
export const MIN_SENTENCE_CHARS = 5;

/** 句末標點（可連續）加上緊接的後引號／後括號，或換行 */
const BREAK_PATTERN = /(?:[。！？…⋯]+[」』”’）】》〉〕｝)\]]*)+|\n/g;

/** 依斷點切段；各段相接即原字串 */
export function splitAtBreaks(text: string): string[] {
  const pieces: string[] = [];
  let last = 0;
  for (const match of text.matchAll(BREAK_PATTERN)) {
    const end = match.index + match[0].length;
    pieces.push(text.slice(last, end));
    last = end;
  }
  if (last < text.length) pieces.push(text.slice(last));
  return pieces;
}

/**
 * 過短的段併入下一段；區塊末尾沒有下一段時併入前一段。
 * 只處理單一區塊的文字，句子不跨區塊。
 */
export function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let pending = '';
  for (const piece of splitAtBreaks(text)) {
    pending += piece;
    if (compactText(pending).length >= MIN_SENTENCE_CHARS) {
      sentences.push(pending);
      pending = '';
    }
  }
  if (compactText(pending)) {
    if (sentences.length) sentences[sentences.length - 1] += pending;
    else sentences.push(pending);
  }
  return sentences;
}
