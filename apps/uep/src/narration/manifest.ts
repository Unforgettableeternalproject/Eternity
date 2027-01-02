/** 對照檔的執行期驗證。對照檔由外部程式產生後上傳，一律視為不可信輸入。 */

import {
  NARRATION_SCHEMA,
  type ManifestUnit,
  type NarrationManifest,
} from './types';
import { compactText } from './walker';

export const MANIFEST_LIMITS = {
  /** JSON 原文長度上限（UTF-16 code unit） */
  rawLength: 2_000_000,
  units: 5_000,
  textLength: 5_000,
  totalTextLength: 200_000,
  blockIndex: 100_000,
  pageIdLength: 500,
  durationMs: 6 * 60 * 60 * 1000,
} as const;

export type ManifestParseResult =
  | { ok: true; manifest: NarrationManifest }
  | { ok: false; error: string };

const fail = (error: string): ManifestParseResult => ({ ok: false, error });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIntegerBetween(
  value: unknown,
  min: number,
  max: number
): value is number {
  return Number.isInteger(value) && (value as number) >= min
    ? (value as number) <= max
    : false;
}

/** 驗證已解析的資料；回傳的物件只含已知欄位 */
export function validateNarrationManifest(data: unknown): ManifestParseResult {
  if (!isRecord(data)) return fail('對照檔不是物件');
  if (data.schema !== NARRATION_SCHEMA) return fail('不支援的 schema 版本');

  const { pageId, durationMs, units } = data;
  if (
    typeof pageId !== 'string' ||
    !pageId ||
    pageId.length > MANIFEST_LIMITS.pageIdLength
  ) {
    return fail('pageId 無效');
  }
  if (!isIntegerBetween(durationMs, 1, MANIFEST_LIMITS.durationMs)) {
    return fail('durationMs 無效');
  }
  if (!Array.isArray(units) || units.length === 0) {
    return fail('units 必須是非空陣列');
  }
  if (units.length > MANIFEST_LIMITS.units) return fail('句數超過上限');

  const parsed: ManifestUnit[] = [];
  let totalText = 0;
  let previousEnd = 0;
  let previousBlock = 0;
  for (let i = 0; i < units.length; i++) {
    const unit: unknown = units[i];
    if (!isRecord(unit)) return fail(`units[${i}] 不是物件`);
    const { text, startMs, endMs, block } = unit;
    if (
      typeof text !== 'string' ||
      !compactText(text) ||
      text.length > MANIFEST_LIMITS.textLength
    ) {
      return fail(`units[${i}].text 無效`);
    }
    totalText += text.length;
    if (totalText > MANIFEST_LIMITS.totalTextLength) {
      return fail('文字總量超過上限');
    }
    if (!isIntegerBetween(startMs, previousEnd, durationMs)) {
      return fail(`units[${i}].startMs 無效或與前一句重疊`);
    }
    if (!isIntegerBetween(endMs, startMs, durationMs)) {
      return fail(`units[${i}].endMs 無效`);
    }
    if (!isIntegerBetween(block, previousBlock, MANIFEST_LIMITS.blockIndex)) {
      return fail(`units[${i}].block 無效`);
    }
    previousEnd = endMs;
    previousBlock = block;
    parsed.push({ text, startMs, endMs, block });
  }

  return {
    ok: true,
    manifest: {
      schema: NARRATION_SCHEMA,
      pageId,
      durationMs,
      units: parsed,
    },
  };
}

/**
 * 朗讀稿中超出對照檔上限的部分；有任何一項，合成回來的對照檔會被拒絕。
 */
export function findScriptLimitIssues(
  units: readonly { text: string }[]
): string[] {
  const issues: string[] = [];
  const overlong = units.flatMap((unit, i) =>
    unit.text.length > MANIFEST_LIMITS.textLength ? [i + 1] : []
  );
  if (overlong.length) {
    const listed = overlong.slice(0, 5).join('、');
    const more = overlong.length > 5 ? '等' : '';
    issues.push(
      `${overlong.length} 句超過單句上限 ${MANIFEST_LIMITS.textLength} 字（第 ${listed} 句${more}）`
    );
  }
  if (units.length > MANIFEST_LIMITS.units) {
    issues.push(`句數超過上限 ${MANIFEST_LIMITS.units}`);
  }
  const total = units.reduce((sum, unit) => sum + unit.text.length, 0);
  if (total > MANIFEST_LIMITS.totalTextLength) {
    issues.push(`總字數超過上限 ${MANIFEST_LIMITS.totalTextLength}`);
  }
  return issues;
}

/** 從 JSON 原文解析並驗證 */
export function parseNarrationManifest(raw: string): ManifestParseResult {
  if (raw.length > MANIFEST_LIMITS.rawLength) return fail('對照檔過大');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return fail('對照檔不是合法的 JSON');
  }
  return validateNarrationManifest(data);
}
