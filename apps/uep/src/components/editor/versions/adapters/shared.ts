/**
 * generic／richText adapter 共用的快照整理與 metadata 差異
 */

import {
  assetKeyFromUrl,
  describeHtmlAssetKey,
  describeMetadataPath,
} from '../diffEngine/htmlAssets';
import { tokenizeBlocks } from '../diffEngine/htmlBlocks';
import type { DiffEntry, PageSnapshot } from '../types';

/** 由編輯器衍生、或與內容無關的欄位，比對時忽略以免噪音 */
export const IGNORED_METADATA_KEYS = new Set([
  'related',
  'cues',
  'sortOrder',
  'sort_order',
  'updatedAt',
  'updated_at',
  'createdAt',
  'created_at',
]);

export function isRichTextBlock(type: string): boolean {
  return type === 'rich_text' || type === 'richtext' || type === 'html';
}

export function stripIgnoredMetadata(
  metadata: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (!IGNORED_METADATA_KEYS.has(k)) out[k] = v;
  }
  return out;
}

export function normalizeSnapshot(snapshot: PageSnapshot): PageSnapshot {
  return { ...snapshot, metadata: stripIgnoredMetadata(snapshot.metadata) };
}

/** 所有富文本區塊以換行串接 */
export function joinRichText(snapshot: PageSnapshot): string {
  return snapshot.content
    .filter((b) => isRichTextBlock(b.type))
    .map((b) => b.content)
    .join('\n');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function flatten(
  value: unknown,
  path: string,
  out: Map<string, unknown>
): void {
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0 && path) out.set(path, value);
    for (const k of keys) flatten(value[k], path ? `${path}.${k}` : k, out);
  } else if (Array.isArray(value)) {
    if (value.length === 0 && path) out.set(path, value);
    value.forEach((item, i) => flatten(item, `${path}[${i}]`, out));
  } else {
    out.set(path, value);
  }
}

function leafKindOf(value: unknown): 'asset' | 'plain' {
  return typeof value === 'string' && assetKeyFromUrl(value)
    ? 'asset'
    : 'plain';
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** metadata 的逐葉比對（P1 簡化版；結構化 zone 的樹狀 differ 在 P2） */
export function diffMetadataLeaves(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): DiffEntry[] {
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  flatten(stripIgnoredMetadata(before), '', a);
  flatten(stripIgnoredMetadata(after), '', b);
  const entries: DiffEntry[] = [];
  const paths = new Set([...a.keys(), ...b.keys()]);
  for (const p of Array.from(paths).sort()) {
    const path = `metadata.${p}`;
    const hasA = a.has(p);
    const hasB = b.has(p);
    if (hasA && hasB) {
      if (!sameValue(a.get(p), b.get(p))) {
        entries.push({
          kind: 'changed',
          path,
          label: p,
          before: a.get(p),
          after: b.get(p),
          leaf: leafKindOf(b.get(p)),
        });
      }
    } else if (hasB) {
      entries.push({
        kind: 'added',
        path,
        label: p,
        value: b.get(p),
        leaf: leafKindOf(b.get(p)),
      });
    } else {
      entries.push({
        kind: 'removed',
        path,
        label: p,
        value: a.get(p),
        leaf: leafKindOf(a.get(p)),
      });
    }
  }
  return entries;
}

/** `content[2].content` → 2；非 content 路徑回 null */
export function contentIndexOfPath(path: string): number | null {
  const m = /^content\[(\d+)\]/.exec(path);
  return m ? Number(m[1]) : null;
}

export function describeAssetPath(
  path: string,
  snapshot: PageSnapshot,
  key?: string
): string {
  const idx = contentIndexOfPath(path);
  if (idx !== null) {
    if (!key) return '內容中的素材';
    const own = snapshot.content[idx];
    const html =
      own && isRichTextBlock(own.type) ? own.content : joinRichText(snapshot);
    return describeHtmlAssetKey(html, key);
  }
  return describeMetadataPath(path) ?? path;
}

/** 以區塊 key 多重集合差異估算「新增／移除」區塊數（同步、僅供列表摘要） */
export function countBlockDelta(
  beforeHtml: string,
  afterHtml: string
): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const t of tokenizeBlocks(beforeHtml)) {
    counts.set(t.key, (counts.get(t.key) ?? 0) + 1);
  }
  let added = 0;
  for (const t of tokenizeBlocks(afterHtml)) {
    const n = counts.get(t.key) ?? 0;
    if (n > 0) counts.set(t.key, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of counts.values()) removed += n;
  return { added, removed };
}

export function summarizeSnapshots(
  before: PageSnapshot | null,
  after: PageSnapshot
): string {
  const afterHtml = joinRichText(after);
  if (!before) {
    const n = tokenizeBlocks(afterHtml).length;
    return n > 0 ? `最早的紀錄（${n} 個區塊）` : '最早的紀錄';
  }
  const parts: string[] = [];
  if (before.title !== after.title) parts.push('改了標題');
  const { added, removed } = countBlockDelta(joinRichText(before), afterHtml);
  if (added) parts.push(`${added} 個區塊新增或修改`);
  if (removed) parts.push(`${removed} 個區塊移除或修改`);
  if (diffMetadataLeaves(before.metadata, after.metadata).length > 0) {
    parts.push('改了頁面設定');
  }
  return parts.length ? parts.join('、') : '內容無差異';
}
