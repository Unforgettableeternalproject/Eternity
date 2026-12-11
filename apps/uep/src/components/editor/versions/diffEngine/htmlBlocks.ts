/* global Text, AbortSignal */
/**
 * 富文本兩層 diff（設計文件 3.2／ADR-9）
 *
 * 1. 區塊級：HTML → 頂層區塊 → 正規化 outerHTML 當 token → `diffArrays`。
 * 2. 配對區塊內詞級：相鄰的刪／增區塊以文字相似度配成「修改」，textContent 以
 *    `Intl.Segmenter('zh')` 斷詞後 diff；缺席或建構失敗時退回 `diffChars`。
 *
 * 自訂 atomic 節點（圖片、音訊、對話、echo-spot、progress-marker、visual-clue…）
 * 只做整塊新增／刪除／屬性變更，不做內部 diff。
 *
 * `diff` 套件以動態 import 載入，成為獨立 chunk，不增加編輯器首載體積。
 */

export interface BlockToken {
  /** 正規化 outerHTML，作為比對 token */
  key: string;
  /** 原始 outerHTML（渲染用，使用前必須消毒） */
  html: string;
  text: string;
  tag: string;
  role: string | null;
  atomic: boolean;
}

export type TextPart = { type: 'equal' | 'added' | 'removed'; value: string };

export type BlockDiffItem =
  | { type: 'equal'; block: BlockToken }
  | { type: 'added'; block: BlockToken }
  | { type: 'removed'; block: BlockToken }
  | { type: 'moved-from'; block: BlockToken }
  | { type: 'moved-to'; block: BlockToken }
  | {
      type: 'modified';
      before: BlockToken;
      after: BlockToken;
      /** 文字區塊：套回新版結構的 ins／del 標記 HTML；atomic 為 null */
      html: string | null;
    };

export interface BlockDiffStats {
  added: number;
  removed: number;
  modified: number;
  moved: number;
}

type DiffModule = typeof import('diff');
let diffModulePromise: Promise<DiffModule> | null = null;

/** 動態載入 jsdiff（獨立 chunk） */
export function loadDiff(): Promise<DiffModule> {
  if (!diffModulePromise) {
    diffModulePromise = import('diff').catch((err) => {
      diffModulePromise = null;
      throw err;
    });
  }
  return diffModulePromise;
}

// ── 區塊切分與正規化 ─────────────────────────────────────────

const ATOMIC_TAGS = new Set([
  'img',
  'audio',
  'video',
  'hr',
  'iframe',
  'object',
  'embed',
]);
const MEDIA_SELECTOR = 'img, audio, video';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isEmptyParagraph(el: Element): boolean {
  if (el.tagName.toLowerCase() !== 'p') return false;
  if (el.querySelector(MEDIA_SELECTOR)) return false;
  return (el.textContent ?? '').replace(/[\s\u00a0]+/g, '') === '';
}

/** 屬性排序、去 class、文字空白收斂 → 穩定字串 */
function normalizeNode(node: Node): string {
  if (node.nodeType === 3) {
    return escapeHtml((node.textContent ?? '').replace(/[\s\u00a0]+/g, ' '));
  }
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  const attrs = Array.from(el.attributes)
    .filter((a) => a.name !== 'class')
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((a) => ` ${a.name}="${a.value.replace(/"/g, '&quot;')}"`)
    .join('');
  const inner = Array.from(el.childNodes).map(normalizeNode).join('');
  if (['br', 'hr', 'img', 'source', 'col'].includes(tag)) {
    return `<${tag}${attrs}>`;
  }
  return `<${tag}${attrs}>${inner}</${tag}>`;
}

function toToken(el: Element): BlockToken {
  const tag = el.tagName.toLowerCase();
  const role = el.getAttribute('data-role');
  // 只包著單一媒體的段落（<p><img></p>）也視為 atomic
  const onlyMedia =
    !!el.querySelector(MEDIA_SELECTOR) &&
    (el.textContent ?? '').replace(/[\s\u00a0]+/g, '') === '';
  const atomic = ATOMIC_TAGS.has(tag) || role !== null || onlyMedia;
  return {
    key: normalizeNode(el),
    html: el.outerHTML,
    text: el.textContent ?? '',
    tag,
    role,
    atomic,
  };
}

/** 頂層區塊切分；空段落與純空白節點略過 */
export function tokenizeBlocks(html: string): BlockToken[] {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const tokens: BlockToken[] = [];
  doc.body.childNodes.forEach((node) => {
    if (node.nodeType === 3) {
      const text = (node.textContent ?? '').trim();
      if (!text) return;
      const p = doc.createElement('p');
      p.textContent = text;
      tokens.push(toToken(p));
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isEmptyParagraph(el)) return;
    tokens.push(toToken(el));
  });
  return tokens;
}

// ── 詞級 diff ────────────────────────────────────────────────

export interface WordDiffOptions {
  /** 測試用：明確指定斷詞器；`null` 代表視為缺席 */
  segmenter?: { segment(input: string): Iterable<{ segment: string }> } | null;
}

function resolveSegmenter(
  options?: WordDiffOptions
): { segment(input: string): Iterable<{ segment: string }> } | null {
  if (options && 'segmenter' in options) return options.segmenter ?? null;
  const Seg = (
    Intl as unknown as { Segmenter?: new (l: string, o: object) => unknown }
  ).Segmenter;
  if (typeof Seg !== 'function') return null;
  try {
    return new Seg('zh', { granularity: 'word' }) as {
      segment(input: string): Iterable<{ segment: string }>;
    };
  } catch {
    return null;
  }
}

/**
 * 兩段文字的詞級 diff。以自訂 segment 序列跑 `diffArrays`，保證各 part 串接
 * 後與原文逐字相同（jsdiff 的 diffWords 會吞空白，無法對回 DOM 文字節點）。
 * 斷詞器缺席時退回 `diffChars`。
 */
export async function diffText(
  before: string,
  after: string,
  options?: WordDiffOptions
): Promise<TextPart[]> {
  if (before === after) return before ? [{ type: 'equal', value: before }] : [];
  const { diffArrays, diffChars } = await loadDiff();
  const seg = resolveSegmenter(options);

  if (!seg) {
    return diffChars(before, after).map(toPart);
  }
  const split = (s: string) => Array.from(seg.segment(s), (x) => x.segment);
  return diffArrays(split(before), split(after)).map((c) => ({
    type: c.added ? 'added' : c.removed ? 'removed' : 'equal',
    value: (c.value as string[]).join(''),
  }));
}

function toPart(c: {
  added?: boolean;
  removed?: boolean;
  value: string;
}): TextPart {
  return {
    type: c.added ? 'added' : c.removed ? 'removed' : 'equal',
    value: c.value,
  };
}

// ── 把 ins／del 套回新版區塊結構 ─────────────────────────────

/**
 * 在新版區塊的文字節點上標記：added 區段包 `<ins>`，removed 區段以 `<del>`
 * 插在對應位置。保留新版的行內結構（粗體、連結等）。
 */
export function applyTextMarkup(afterHtml: string, parts: TextPart[]): string {
  const doc = new DOMParser().parseFromString(afterHtml, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) return afterHtml;

  const walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const nodes: { node: Text; start: number; end: number }[] = [];
  let total = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    const len = t.data.length;
    nodes.push({ node: t, start: total, end: total + len });
    total += len;
  }

  // 展開成新版全域座標：ins 範圍與 del 插入點
  const ins: Array<[number, number]> = [];
  const dels: Array<{ at: number; text: string }> = [];
  let pos = 0;
  for (const p of parts) {
    if (p.type === 'equal') pos += p.value.length;
    else if (p.type === 'added') {
      ins.push([pos, pos + p.value.length]);
      pos += p.value.length;
    } else dels.push({ at: pos, text: p.value });
  }
  // 文字總量對不上（HTML 實體正規化等）時放棄細標，整段退回新版原樣
  if (pos !== total || nodes.length === 0) return root.outerHTML;

  for (const { node, start, end } of nodes) {
    const cuts = new Set<number>([start, end]);
    for (const [s, e] of ins) {
      if (s > start && s < end) cuts.add(s);
      if (e > start && e < end) cuts.add(e);
    }
    const nodeDels = dels.filter(
      (d) =>
        (d.at >= start && d.at < end) ||
        (d.at === end && end === total && node === nodes[nodes.length - 1].node)
    );
    for (const d of nodeDels) cuts.add(d.at);
    const sorted = Array.from(cuts).sort((a, b) => a - b);

    const frag = doc.createDocumentFragment();
    const emitDels = (at: number) => {
      for (const d of nodeDels) {
        if (d.at === at) {
          const del = doc.createElement('del');
          del.textContent = d.text;
          frag.appendChild(del);
        }
      }
    };
    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i];
      emitDels(a);
      const b = sorted[i + 1];
      if (b === undefined || b === a) continue;
      const text = node.data.slice(a - start, b - start);
      const isIns = ins.some(([s, e]) => a >= s && b <= e);
      if (isIns) {
        const el = doc.createElement('ins');
        el.textContent = text;
        frag.appendChild(el);
      } else {
        frag.appendChild(doc.createTextNode(text));
      }
    }
    node.parentNode?.replaceChild(frag, node);
  }
  return root.outerHTML;
}

// ── 區塊配對 ─────────────────────────────────────────────────

interface Grams {
  map: Map<string, number>;
  /** bigram 總數（= 去空白後字數 - 1） */
  total: number;
}

function buildGrams(text: string): Grams {
  const t = text.replace(/\s+/g, '');
  const map = new Map<string, number>();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    map.set(g, (map.get(g) ?? 0) + 1);
  }
  return { map, total: Math.max(0, t.length - 1) };
}

/** 每個區塊的 bigram 只算一次；配對是 O(刪×增)，不能每次比對都重新切字 */
const gramsCache = new WeakMap<BlockToken, Grams>();
function gramsOf(block: BlockToken): Grams {
  let g = gramsCache.get(block);
  if (!g) {
    g = buildGrams(block.text);
    gramsCache.set(block, g);
  }
  return g;
}

function diceOf(a: Grams, b: Grams): number {
  if (a.total === 0 || b.total === 0) return 0;
  // 上界：交集不可能超過較小者，長度差太多直接略過
  if ((2 * Math.min(a.total, b.total)) / (a.total + b.total) < 0.3) return 0;
  const [small, large] = a.map.size <= b.map.size ? [a, b] : [b, a];
  let inter = 0;
  for (const [g, n] of small.map) {
    const m = large.map.get(g);
    if (m) inter += Math.min(n, m);
  }
  return (2 * inter) / (a.total + b.total);
}

/** 文字相似度（字元 bigram Dice）；過短的文字只認完全相同 */
export function textSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ga = buildGrams(a);
  const gb = buildGrams(b);
  if (ga.total < 3 || gb.total < 3) return 0;
  return diceOf(ga, gb);
}

function blockSimilarity(a: BlockToken, b: BlockToken): number {
  if (a.text === b.text) return 1;
  const ga = gramsOf(a);
  const gb = gramsOf(b);
  if (ga.total < 3 || gb.total < 3) return 0;
  return diceOf(ga, gb);
}

const SAME_TAG_THRESHOLD = 0.4;
const DIFF_TAG_THRESHOLD = 0.7;
/** 一個變更區段的刪×增超過此乘積就不嘗試配對（寧可整塊刪增） */
const MAX_PAIR_WORK = 40_000;

function canPair(a: BlockToken, b: BlockToken): number {
  if (a.atomic || b.atomic) {
    // atomic 只在同 tag 且同 role 時視為屬性變更
    return a.atomic && b.atomic && a.tag === b.tag && a.role === b.role ? 1 : 0;
  }
  const sim = blockSimilarity(a, b);
  const threshold = a.tag === b.tag ? SAME_TAG_THRESHOLD : DIFF_TAG_THRESHOLD;
  return sim >= threshold ? sim : 0;
}

type RawOp =
  | { t: 'equal'; b: BlockToken }
  | { t: 'removed'; b: BlockToken }
  | { t: 'added'; b: BlockToken };

type PairOut =
  | { t: 'removed'; b: BlockToken }
  | { t: 'added'; b: BlockToken }
  | { t: 'pair'; before: BlockToken; after: BlockToken };

async function pairRun(
  removed: BlockToken[],
  added: BlockToken[],
  sched: Scheduler
): Promise<PairOut[]> {
  const out: PairOut[] = [];
  if (
    removed.length === 0 ||
    added.length === 0 ||
    removed.length * added.length > MAX_PAIR_WORK
  ) {
    removed.forEach((b) => out.push({ t: 'removed', b }));
    added.forEach((b) => out.push({ t: 'added', b }));
    return out;
  }
  let cursor = 0;
  for (const r of removed) {
    await sched.checkpoint();
    let best = -1;
    let bestScore = 0;
    for (let j = cursor; j < added.length; j++) {
      const s = canPair(r, added[j]);
      if (s > bestScore) {
        bestScore = s;
        best = j;
      }
    }
    if (best < 0) {
      out.push({ t: 'removed', b: r });
      continue;
    }
    for (let j = cursor; j < best; j++) out.push({ t: 'added', b: added[j] });
    out.push({ t: 'pair', before: r, after: added[best] });
    cursor = best + 1;
  }
  for (let j = cursor; j < added.length; j++)
    out.push({ t: 'added', b: added[j] });
  return out;
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function abortError(): Error {
  const e = new Error('Aborted');
  e.name = 'AbortError';
  return e;
}

export function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

export interface DiffBlocksOptions extends WordDiffOptions {
  /** 連續同步運算超過此毫秒數就讓出主執行緒（預設 12） */
  sliceMs?: number;
  /** 取消：下一個檢查點拋出 AbortError */
  signal?: AbortSignal;
  /** 每次讓出時呼叫（測試用） */
  onYield?: () => void;
}

/** 時間片排程：長章節 diff 不阻塞輸入，並在檢查點響應取消 */
class Scheduler {
  private last = now();
  constructor(private opts?: DiffBlocksOptions) {}
  async checkpoint(): Promise<void> {
    if (this.opts?.signal?.aborted) throw abortError();
    if (now() - this.last >= (this.opts?.sliceMs ?? 12)) {
      this.opts?.onYield?.();
      await yieldToMain();
      if (this.opts?.signal?.aborted) throw abortError();
      this.last = now();
    }
  }
}

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/** 兩份 HTML 的區塊級 diff（含配對區塊的詞級標記與移動偵測） */
export async function diffHtmlBlocks(
  beforeHtml: string,
  afterHtml: string,
  options?: DiffBlocksOptions
): Promise<BlockDiffItem[]> {
  const sched = new Scheduler(options);
  const { diffArrays } = await loadDiff();
  if (options?.signal?.aborted) throw abortError();
  const before = tokenizeBlocks(beforeHtml);
  const after = tokenizeBlocks(afterHtml);
  const changes = diffArrays(
    before.map((b) => b.key),
    after.map((b) => b.key)
  );

  // 還原成 token（jsdiff 只回 key；依序消耗）
  let bi = 0;
  let ai = 0;
  const raw: RawOp[] = [];
  for (const c of changes) {
    const n = (c.value as string[]).length;
    for (let i = 0; i < n; i++) {
      if (c.added) raw.push({ t: 'added', b: after[ai++] });
      else if (c.removed) raw.push({ t: 'removed', b: before[bi++] });
      else {
        raw.push({ t: 'equal', b: after[ai++] });
        bi++;
      }
    }
  }

  // 相鄰的刪／增區段配對
  type Mid =
    | { t: 'equal'; b: BlockToken }
    | { t: 'removed'; b: BlockToken }
    | { t: 'added'; b: BlockToken }
    | { t: 'pair'; before: BlockToken; after: BlockToken };
  const mid: Mid[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i].t === 'equal') {
      mid.push(raw[i] as Mid);
      i++;
      continue;
    }
    const removed: BlockToken[] = [];
    const added: BlockToken[] = [];
    while (i < raw.length && raw[i].t !== 'equal') {
      (raw[i].t === 'removed' ? removed : added).push(raw[i].b);
      i++;
    }
    mid.push(...(await pairRun(removed, added, sched)));
  }

  // 移動偵測：全域找 key 完全相同的刪／增
  const removedByKey = new Map<string, number[]>();
  mid.forEach((m, idx) => {
    if (m.t === 'removed') {
      const list = removedByKey.get(m.b.key) ?? [];
      list.push(idx);
      removedByKey.set(m.b.key, list);
    }
  });
  const movedFrom = new Set<number>();
  const movedTo = new Set<number>();
  mid.forEach((m, idx) => {
    if (m.t !== 'added') return;
    const list = removedByKey.get(m.b.key);
    if (list && list.length > 0) {
      movedFrom.add(list.shift() as number);
      movedTo.add(idx);
    }
  });

  const result: BlockDiffItem[] = [];
  for (let idx = 0; idx < mid.length; idx++) {
    const m = mid[idx];
    if (m.t === 'equal') result.push({ type: 'equal', block: m.b });
    else if (m.t === 'removed') {
      result.push(
        movedFrom.has(idx)
          ? { type: 'moved-from', block: m.b }
          : { type: 'removed', block: m.b }
      );
    } else if (m.t === 'added') {
      result.push(
        movedTo.has(idx)
          ? { type: 'moved-to', block: m.b }
          : { type: 'added', block: m.b }
      );
    } else {
      let html: string | null = null;
      if (!m.before.atomic && !m.after.atomic) {
        await sched.checkpoint();
        const parts = await diffText(m.before.text, m.after.text, options);
        html = applyTextMarkup(m.after.html, parts);
      }
      result.push({ type: 'modified', before: m.before, after: m.after, html });
    }
  }
  return result;
}

export function summarizeBlockDiff(items: BlockDiffItem[]): BlockDiffStats {
  const s: BlockDiffStats = { added: 0, removed: 0, modified: 0, moved: 0 };
  for (const it of items) {
    if (it.type === 'added') s.added++;
    else if (it.type === 'removed') s.removed++;
    else if (it.type === 'modified') s.modified++;
    else if (it.type === 'moved-to') s.moved++;
  }
  return s;
}

/** 供顯示用的人話摘要：「新增 2、刪除 1、修改 3、移動 1」 */
export function formatBlockStats(s: BlockDiffStats): string {
  const parts: string[] = [];
  if (s.added) parts.push(`新增 ${s.added} 個區塊`);
  if (s.removed) parts.push(`刪除 ${s.removed} 個區塊`);
  if (s.modified) parts.push(`修改 ${s.modified} 個區塊`);
  if (s.moved) parts.push(`移動 ${s.moved} 個區塊`);
  return parts.length ? parts.join('、') : '內容無差異';
}
