/**
 * richText adapter：TipTap 單一富文本頁面（History 全部 pageType，以及其他 zone
 * 共用同一 TipTap schema 的 subcategory／extras 等）。
 *
 * 所有富文本區塊串成一份 HTML 做區塊級 diff；非富文本區塊與 metadata 走通用葉比對。
 */

import type { DiffSection, PageSnapshot, ZoneVersionAdapter } from '../types';
import {
  describeAssetPath,
  diffMetadataLeaves,
  isRichTextBlock,
  joinRichText,
  normalizeSnapshot,
  summarizeSnapshots,
} from './shared';

export function buildCommonSections(
  before: PageSnapshot,
  after: PageSnapshot
): DiffSection[] {
  const sections: DiffSection[] = [];
  if (before.title !== after.title) {
    sections.push({
      id: 'title',
      label: '標題',
      entries: [
        {
          kind: 'changed',
          path: 'title',
          label: '標題',
          before: before.title,
          after: after.title,
          leaf: 'text',
        },
      ],
    });
  }

  // 非富文本區塊（JSON 等）依 id 逐塊比對
  const byId = (s: PageSnapshot) =>
    new Map(
      s.content.filter((b) => !isRichTextBlock(b.type)).map((b) => [b.id, b])
    );
  const a = byId(before);
  const b = byId(after);
  const blockEntries: DiffSection['entries'] = [];
  for (const [id, blk] of b) {
    const old = a.get(id);
    if (!old) {
      blockEntries.push({
        kind: 'added',
        path: `content:${id}`,
        label: `區塊 ${id}`,
        value: blk.content,
        leaf: 'plain',
      });
    } else if (old.content !== blk.content) {
      blockEntries.push({
        kind: 'changed',
        path: `content:${id}`,
        label: `區塊 ${id}`,
        before: old.content,
        after: blk.content,
        leaf: 'plain',
      });
    }
  }
  for (const [id, blk] of a) {
    if (!b.has(id)) {
      blockEntries.push({
        kind: 'removed',
        path: `content:${id}`,
        label: `區塊 ${id}`,
        value: blk.content,
        leaf: 'plain',
      });
    }
  }
  if (blockEntries.length) {
    sections.push({ id: 'blocks', label: '結構化區塊', entries: blockEntries });
  }

  const meta = diffMetadataLeaves(before.metadata, after.metadata);
  if (meta.length) {
    sections.push({ id: 'metadata', label: '頁面設定', entries: meta });
  }
  return sections;
}

export const richTextAdapter: ZoneVersionAdapter = {
  modeId: 'richText',
  normalize: normalizeSnapshot,
  diff(before, after) {
    const b = normalizeSnapshot(before);
    const a = normalizeSnapshot(after);
    const sections: DiffSection[] = [];
    const common = buildCommonSections(b, a);
    const title = common.find((s) => s.id === 'title');
    if (title) sections.push(title);
    sections.push({
      id: 'content',
      label: '內文',
      entries: [],
      richtext: { before: joinRichText(b), after: joinRichText(a) },
    });
    sections.push(...common.filter((s) => s.id !== 'title'));
    return sections;
  },
  summarize: summarizeSnapshots,
  describeAssetRef: describeAssetPath,
};
