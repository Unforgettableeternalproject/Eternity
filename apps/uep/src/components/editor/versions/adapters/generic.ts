/**
 * generic adapter：未註冊 mode 的 fallback（標題＋逐區塊富文本 diff＋metadata 葉比對）。
 * 讓版本功能能逐 zone 上線而不破碎。
 */

import type { DiffSection, ZoneVersionAdapter } from '../types';
import { buildCommonSections } from './richText';
import {
  describeAssetPath,
  isRichTextBlock,
  normalizeSnapshot,
  summarizeSnapshots,
} from './shared';

export const genericAdapter: ZoneVersionAdapter = {
  modeId: '*',
  normalize: normalizeSnapshot,
  diff(before, after) {
    const b = normalizeSnapshot(before);
    const a = normalizeSnapshot(after);
    const common = buildCommonSections(b, a);
    const sections: DiffSection[] = [];
    const title = common.find((s) => s.id === 'title');
    if (title) sections.push(title);

    // 每個富文本區塊各自一段 richtext，沒有變動的略過
    const beforeById = new Map(
      b.content
        .filter((x) => isRichTextBlock(x.type))
        .map((x) => [x.id, x.content])
    );
    const ids: string[] = [];
    for (const blk of a.content)
      if (isRichTextBlock(blk.type)) ids.push(blk.id);
    for (const id of beforeById.keys()) if (!ids.includes(id)) ids.push(id);
    const afterById = new Map(
      a.content
        .filter((x) => isRichTextBlock(x.type))
        .map((x) => [x.id, x.content])
    );
    for (const id of ids) {
      const oldHtml = beforeById.get(id) ?? '';
      const newHtml = afterById.get(id) ?? '';
      if (oldHtml === newHtml) continue;
      sections.push({
        id: `rich:${id}`,
        label: ids.length > 1 ? `內文（${id}）` : '內文',
        entries: [],
        richtext: { before: oldHtml, after: newHtml },
      });
    }
    sections.push(...common.filter((s) => s.id !== 'title'));
    return sections;
  },
  summarize: summarizeSnapshots,
  describeAssetRef: describeAssetPath,
};
