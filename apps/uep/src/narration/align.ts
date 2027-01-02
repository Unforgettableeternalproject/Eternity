/**
 * 把句子文字對回 DOM。
 *
 * 容器內可朗讀的文字去掉空白後接成一個字串，句子在其中定位：
 * 1. 句子清單與畫面上都只出現一次的句子作為錨點，取順序一致的最長序列
 * 2. 其餘句子只在相鄰錨點之間，找保持順序且對到句數最多的配法
 *
 * 句子不跨區塊，起訖都必須落在斷句位置上，內容被改動的句子因此會回報
 * 找不到。只讀取 DOM，不做任何修改。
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
    const end = at + needle.length;
    if (
      index.boundaries.has(at) &&
      index.boundaries.has(end) &&
      index.blocks[at] === index.blocks[end - 1]
    ) {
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

/** 重複句在一側期望位置附近最多考慮的候選數 */
export const CANDIDATES_PER_SIDE = 64;

/** 計分時一個配對的權重；必須大於所有位移量的總和 */
const MATCH_WEIGHT = 1e12;

/** 第一個不小於 value 的索引 */
function lowerBound(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

interface Placement {
  unit: number;
  start: number;
  end: number;
  /** 從起點到這個配對的最佳累計分數 */
  score: number;
  previous: Placement | null;
}

/**
 * 在 [from, to) 的句子與 [windowStart, windowEnd) 的畫面文字之間，找順序
 * 一致、互不重疊且配對數最多的解。配對數相同時取位移總量最小者；位移量是
 * 與「由區間開頭順排」或「由區間結尾倒排」兩種期望位置中較近者的距離。
 *
 * 以句子為序做加權遞增序列，用 Fenwick tree 查詢「結束位置不超過 p 的最佳
 * 分數」。重複次數超過兩側上限總和的句子只取期望位置附近的候選，候選總數
 * P 因此不超過 句數 × 4 × CANDIDATES_PER_SIDE，時間 O(P log 字數)。
 *
 * 候選被截斷時不保證配對數最多，句子也可能對到另一個文字相同的位置。
 */
function alignGap(
  needles: readonly string[],
  occurrences: ReadonlyMap<string, number[]>,
  from: number,
  to: number,
  windowStart: number,
  windowEnd: number
): Placement[] {
  if (from >= to || windowStart >= windowEnd) return [];
  const size = windowEnd - windowStart;
  const tree: (Placement | null)[] = new Array(size + 1).fill(null);

  const bestEndingBy = (position: number): Placement | null => {
    let best: Placement | null = null;
    for (let i = position - windowStart; i > 0; i -= i & -i) {
      const node = tree[i];
      if (node && (!best || node.score > best.score)) best = node;
    }
    return best;
  };
  const insert = (placement: Placement) => {
    for (let i = placement.end - windowStart; i <= size; i += i & -i) {
      const node = tree[i];
      if (!node || placement.score > node.score) tree[i] = placement;
    }
  };

  let remaining = 0;
  for (let unit = from; unit < to; unit++) remaining += needles[unit].length;

  let best: Placement | null = null;
  let consumed = 0;
  for (let unit = from; unit < to; unit++) {
    const { length } = needles[unit];
    const fromStart = windowStart + consumed;
    const fromEnd = windowEnd - (remaining - consumed);
    consumed += length;

    const positions = occurrences.get(needles[unit])!;
    const low = lowerBound(positions, windowStart);
    const high = lowerBound(positions, windowEnd - length + 1);
    const picked = new Set<number>();
    const pick = (first: number, last: number) => {
      for (let i = Math.max(low, first); i < Math.min(high, last); i++) {
        picked.add(positions[i]);
      }
    };
    if (high - low <= CANDIDATES_PER_SIDE * 4) {
      pick(low, high);
    } else {
      for (const expected of [fromStart, fromEnd]) {
        const at = Math.min(
          Math.max(lowerBound(positions, expected), low),
          high
        );
        pick(at - CANDIDATES_PER_SIDE, at + CANDIDATES_PER_SIDE);
      }
    }

    const placements: Placement[] = [];
    for (const start of picked) {
      const previous = bestEndingBy(start);
      const drift = Math.min(
        Math.abs(start - fromStart),
        Math.abs(start - fromEnd)
      );
      placements.push({
        unit,
        start,
        end: start + length,
        score: (previous?.score ?? 0) + MATCH_WEIGHT - drift,
        previous,
      });
    }
    // 同一句的候選全部算完才寫入，避免彼此串接
    for (const placement of placements) {
      insert(placement);
      if (!best || placement.score > best.score) best = placement;
    }
  }

  const chain: Placement[] = [];
  for (let node = best; node; node = node.previous) chain.push(node);
  return chain.reverse();
}

/**
 * 把句子清單對回畫面。
 *
 * @param root 必須是內文容器本身。頁首的標題與說明文字不在略過規則內，
 * 把更外層的節點當根會讓它們一起被視為可朗讀文字。
 */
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
    for (const { unit, start } of alignGap(
      needles,
      occurrences,
      from,
      to,
      cursor,
      limit
    )) {
      starts[unit] = start;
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
    manifestCoverage: needles.length ? matched / needles.length : 0,
    manifestCharCoverage: totalChars ? matchedChars / totalChars : 0,
    // 配對互不重疊，對到的字數即畫面上被涵蓋的字數
    screenCoverage: index.text.length ? matchedChars / index.text.length : 0,
  };
}
