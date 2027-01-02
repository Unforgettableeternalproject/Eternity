import { describe, it, expect } from 'vitest';

import {
  findScriptLimitIssues,
  MANIFEST_LIMITS,
  parseNarrationManifest,
  validateNarrationManifest,
} from '../manifest';

const unit = (startMs: number, endMs: number, block = 0) => ({
  text: '假句子。',
  startMs,
  endMs,
  block,
});
const base = () => ({
  schema: 1,
  pageId: 'history/fake',
  durationMs: 3000,
  units: [unit(0, 1000), unit(1200, 3000, 1)],
});
const ok = (data: unknown) => validateNarrationManifest(data).ok;

describe('對照檔驗證', () => {
  it('合法資料通過，且只保留已知欄位', () => {
    const data = { ...base(), extra: 1 };
    (data.units[0] as Record<string, unknown>).other = 'x';
    const result = parseNarrationManifest(JSON.stringify(data));
    expect(result).toEqual({ ok: true, manifest: base() });
  });

  it('帶了 role 不拒絕，但不寫進輸出', () => {
    const data = base();
    Object.assign(data.units[0], { role: 'uep' });
    expect(validateNarrationManifest(data)).toEqual({
      ok: true,
      manifest: base(),
    });
  });

  it.each([
    ['非物件', [] as unknown],
    ['null', null],
    ['schema 不符', { ...base(), schema: 2 }],
    ['pageId 缺少', { ...base(), pageId: '' }],
    ['durationMs 非整數', { ...base(), durationMs: 3000.5 }],
    ['units 非陣列', { ...base(), units: {} }],
    ['units 為空', { ...base(), units: [] }],
    ['unit 非物件', { ...base(), units: [null] }],
    ['text 空白', { ...base(), units: [{ ...unit(0, 1), text: ' ' }] }],
    [
      'text 只有零寬字元',
      { ...base(), units: [{ ...unit(0, 1), text: '\u200B' }] },
    ],
    ['block 超過上限', { ...base(), units: [unit(0, 1, 100_001)] }],
    ['text 非字串', { ...base(), units: [{ ...unit(0, 1), text: 1 }] }],
    ['startMs 為負', { ...base(), units: [unit(-1, 10)] }],
    ['startMs 為字串', { ...base(), units: [{ ...unit(0, 1), startMs: '0' }] }],
    ['endMs 早於 startMs', { ...base(), units: [unit(10, 5)] }],
    ['超出音檔長度', { ...base(), units: [unit(0, 3001)] }],
    ['與前句重疊', { ...base(), units: [unit(0, 1000), unit(999, 2000)] }],
    ['時間倒退', { ...base(), units: [unit(2000, 2500), unit(0, 100)] }],
    ['block 倒退', { ...base(), units: [unit(0, 1, 2), unit(2, 3, 1)] }],
  ])('拒絕：%s', (_name, data) => {
    expect(ok(data)).toBe(false);
  });

  it('超大輸入被拒', () => {
    expect(
      parseNarrationManifest(' '.repeat(MANIFEST_LIMITS.rawLength + 1))
    ).toEqual({ ok: false, error: '對照檔過大' });
    const many = Array.from({ length: MANIFEST_LIMITS.units + 1 }, () =>
      unit(0, 0)
    );
    expect(ok({ ...base(), units: many })).toBe(false);
    const longText = {
      ...unit(0, 0),
      text: '假'.repeat(MANIFEST_LIMITS.textLength + 1),
    };
    expect(ok({ ...base(), units: [longText] })).toBe(false);
    const bulk = Array.from({ length: 41 }, () => ({
      ...unit(0, 0),
      text: '假'.repeat(MANIFEST_LIMITS.textLength),
    }));
    expect(ok({ ...base(), units: bulk })).toBe(false);
  });

  it('匯出端列出超過上限的句子', () => {
    const long = { text: '假'.repeat(MANIFEST_LIMITS.textLength + 1) };
    expect(findScriptLimitIssues([{ text: '假。' }, long])).toEqual([
      '1 句超過單句上限 5000 字（第 2 句）',
    ]);
    expect(findScriptLimitIssues([{ text: '假。' }])).toEqual([]);
    expect(
      findScriptLimitIssues(Array.from({ length: 41 }, () => long))
    ).toHaveLength(2);
    expect(
      findScriptLimitIssues(
        Array.from({ length: MANIFEST_LIMITS.units + 1 }, () => ({ text: '' }))
      )
    ).toEqual(['句數超過上限 5000']);
  });

  it('不是 JSON', () => {
    expect(parseNarrationManifest('{').ok).toBe(false);
  });
});
