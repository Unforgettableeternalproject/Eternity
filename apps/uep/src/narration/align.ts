/**
 * 把句子文字對回 DOM。
 *
 * 容器內可朗讀的文字去掉空白後接成一個字串，句子在其中定位：
 * 1. 句子清單與畫面上都只出現一次的句子作為錨點，取順序一致的最長序列
 * 2. 其餘句子只在相鄰錨點之間依序尋找
 *
 * 句子的起訖都必須落在斷句位置上，內容被改動的句子因此會回報找不到。
 * 只讀取 DOM，不做任何修改。
 */

/* global Text */

import { splitAtBreaks } from './sentences';
import type { AlignmentResult, TextRangeBoundary } from './types';
import {
  blockText,
  collectNarratableBlocks,
  compactText,
  isIgnoredChar,
} from './walker';

interface TextIndex {
  text: string;
  /** 以下三個陣列與 text 的每個 code unit 對應 */
  nodes: Text[];
  offsets: number[];
  blocks: number[];
  /** 可作為句子起點或終點的位置 */
  boundaries: Set<number>;
}

function buildTextIndex(root: Node): TextIndex {
  const chars: string[] = [];
  const nodes: Text[] = [];
  const offsets: number[] = [];
  const blocks: number[] = [];
  const boundaries = new Set<number>([0]);

  collectNarratableBlocks(root).forEach((block, blockIndex) => {
    const start = chars.length;
    for (const { node, value } of block.parts) {
      if (!node) continue;
      for (let offset = 0; offset < value.length; offset++) {
        if (isIgnoredChar(value[offset])) continue;
        chars.push(value[offset]);
        nodes.push(node);
        offsets.push(offset);
        blocks.push(blockIndex);
      }
    }
    if (!block.dialogue) {
      let position = start;
      for (const piece of splitAtBreaks(blockText(block))) {
        position += compactText(piece).length;
        boundaries.add(position);
      }
    }
    boundaries.add(chars.length);
  });

  return {
    text: chars.join(''),
    nodes,
    offsets,
    blocks,
    boundaries,
  };
}

function findOccurrences(index: TextIndex, needle: string): number[] {
  const found: number[] = [];
  if (!needle) return found;
  let at = index.text.indexOf(needle);
  while (at !== -1) {
    if (index.boundaries.has(at) && index.boundaries.has(at + needle.length)) {
      found.push(at);
    }
    at = index.text.indexOf(needle, at + 1);
  }
  return found;
}

interface Anchor {
  unit: number;
  start: number;
  end: number;
}

/** 位置遞增且互不重疊的最長錨點序列 */
function longestOrderedChain(anchors: Anchor[]): Anchor[] {
  const length: number[] = [];
  const previous: number[] = [];
  let best = -1;
  for (let i = 0; i < anchors.length; i++) {
    length[i] = 1;
    previous[i] = -1;
    for (let j = 0; j < i; j++) {
      if (anchors[j].end <= anchors[i].start && length[j] + 1 > length[i]) {
        length[i] = length[j] + 1;
        previous[i] = j;
      }
    }
    if (best === -1 || length[i] > length[best]) best = i;
  }
  const chain: Anchor[] = [];
  for (let i = best; i !== -1; i = previous[i]) chain.push(anchors[i]);
  return chain.reverse();
}

export function alignSentences(
  root: Node,
  sentences: readonly { text: string }[]
): AlignmentResult {
  const index = buildTextIndex(root);
  const needles = sentences.map((s) => compactText(s.text));

  const repeats = new Map<string, number>();
  for (const needle of needles) {
    repeats.set(needle, (repeats.get(needle) ?? 0) + 1);
  }
  const occurrences = new Map<string, number[]>();
  for (const needle of repeats.keys()) {
    occurrences.set(needle, findOccurrences(index, needle));
  }

  const candidates: Anchor[] = [];
  needles.forEach((needle, unit) => {
    const found = occurrences.get(needle)!;
    if (repeats.get(needle) === 1 && found.length === 1) {
      candidates.push({
        unit,
        start: found[0],
        end: found[0] + needle.length,
      });
    }
  });

  const starts: (number | null)[] = needles.map(() => null);
  let from = 0;
  let cursor = 0;
  const fillGap = (to: number, limit: number) => {
    for (let unit = from; unit < to; unit++) {
      const needle = needles[unit];
      const at = occurrences
        .get(needle)!
        .find((p) => p >= cursor && p + needle.length <= limit);
      if (at === undefined) continue;
      starts[unit] = at;
      cursor = at + needle.length;
    }
  };
  for (const anchor of longestOrderedChain(candidates)) {
    fillGap(anchor.unit, anchor.start);
    starts[anchor.unit] = anchor.start;
    from = anchor.unit + 1;
    cursor = anchor.end;
  }
  fillGap(needles.length, index.text.length);

  let matched = 0;
  let matchedChars = 0;
  let totalChars = 0;
  const ranges = needles.map((needle, unit): TextRangeBoundary | null => {
    totalChars += needle.length;
    const start = starts[unit];
    if (start === null) return null;
    matched++;
    matchedChars += needle.length;
    const last = start + needle.length - 1;
    return {
      startNode: index.nodes[start],
      startOffset: index.offsets[start],
      endNode: index.nodes[last],
      endOffset: index.offsets[last] + 1,
      block: index.blocks[start],
    };
  });

  return {
    ranges,
    matched,
    total: needles.length,
    coverage: needles.length ? matched / needles.length : 0,
    charCoverage: totalChars ? matchedChars / totalChars : 0,
  };
}
