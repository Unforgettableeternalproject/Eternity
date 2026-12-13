import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { findEntityKeyUsage, formatEntityKeyUsage } from '../entityKeyUsage';

const fetchMock = vi.fn();

function ok(data: unknown) {
  return { ok: true, json: async () => ({ ok: true, data }) };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('findEntityKeyUsage', () => {
  it('空 key 不發查詢', async () => {
    expect(await findEntityKeyUsage(['', ''])).toEqual({
      refs: [],
      failed: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('彙整定義端、錨點端與旗標，排除本頁', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      String(url).includes('/usage')
        ? ok({
            definitions: [
              { area: 'visuals', pageId: 'v1', pageTitle: '畫廊' },
              { area: 'concepts', pageId: 'self', pageTitle: '本頁' },
              { area: 'concepts', pageId: 'other', pageTitle: '別頁' },
            ],
            anchors: [
              {
                pageId: 'h1',
                pageTitle: '章',
                anchorKind: 'marker',
                label: null,
              },
            ],
          })
        : ok({
            flags: [
              {
                name: 'k:01',
                grantedBy: [{ pageId: 'self', pageTitle: '本頁' }],
                requiredBy: [{ pageId: 'h2', pageTitle: '章二' }],
              },
              {
                name: 'k-other:01',
                grantedBy: [],
                requiredBy: [{ pageId: 'h3', pageTitle: '不相干' }],
              },
            ],
          })
    );

    const usage = await findEntityKeyUsage(['k'], 'self');
    expect(usage.failed).toBe(false);
    expect(usage.refs.map((r) => `${r.source}|${r.title}`)).toEqual([
      'Visuals 綁定|畫廊',
      'Concepts 其他頁定義|別頁',
      'History marker|章',
      '旗標 k:01 要求|章二',
    ]);
  });

  it('任一端點失敗 → failed，但不丟例外', async () => {
    fetchMock.mockRejectedValue(new Error('boom'));
    expect(await findEntityKeyUsage(['k'])).toEqual({
      refs: [],
      failed: true,
    });
  });
});

describe('formatEntityKeyUsage', () => {
  it('無引用且成功 → 空字串', () => {
    expect(formatEntityKeyUsage({ refs: [], failed: false })).toBe('');
  });

  it('最多列 5 筆，其餘以「另有 N 筆」帶過', () => {
    const refs = Array.from({ length: 8 }, (_, i) => ({
      key: 'k',
      source: 'Echoes 綁定',
      title: `歌${i}`,
    }));
    const text = formatEntityKeyUsage({ refs, failed: false });
    expect(text).toContain('共 8 筆');
    expect(text).toContain('歌4');
    expect(text).not.toContain('歌5');
    expect(text).toContain('另有 3 筆');
  });

  it('失敗時註明無法確認引用', () => {
    expect(formatEntityKeyUsage({ refs: [], failed: true })).toContain(
      '無法確認引用'
    );
  });
});
