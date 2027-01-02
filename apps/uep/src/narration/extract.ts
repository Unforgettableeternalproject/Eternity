/** 由內文 HTML 產生朗讀稿。 */

import { splitSentences } from './sentences';
import {
  NARRATION_SCHEMA,
  type NarrationScript,
  type ScriptUnit,
} from './types';
import {
  blockText,
  collectNarratableBlocks,
  compactText,
  normalizeSpacing,
} from './walker';

export function extractScriptUnits(html: string): ScriptUnit[] {
  if (!html || typeof DOMParser === 'undefined') return [];
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  const units: ScriptUnit[] = [];
  collectNarratableBlocks(body).forEach((block, index) => {
    const text = blockText(block);
    for (const sentence of block.dialogue ? [text] : splitSentences(text)) {
      units.push({
        i: units.length,
        block: index,
        text: normalizeSpacing(sentence),
        ...(block.dialogue ? { role: 'uep' as const } : {}),
      });
    }
  });
  return units;
}

/** 朗讀稿的總字數（不含空白，含標點） */
export function countScriptChars(units: readonly { text: string }[]): number {
  return units.reduce((sum, unit) => sum + compactText(unit.text).length, 0);
}

export function buildNarrationScript(
  pageId: string,
  units: ScriptUnit[]
): NarrationScript {
  return { schema: NARRATION_SCHEMA, pageId, units };
}
