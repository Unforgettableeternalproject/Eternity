/* global AbortController */
import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  applyTextMarkup,
  diffHtmlBlocks,
  diffText,
  summarizeBlockDiff,
  textSimilarity,
  tokenizeBlocks,
  type BlockDiffItem,
} from '../diffEngine/htmlBlocks';

const types = (items: BlockDiffItem[]) =>
  items.filter((i) => i.type !== 'equal').map((i) => i.type);

describe('tokenizeBlocks', () => {
  it('忽略空段落與空白節點，屬性順序不影響 key', () => {
    const a = tokenizeBlocks('<p></p><p>你好</p><p><br></p>');
    expect(a).toHaveLength(1);
    const x = tokenizeBlocks('<p data-a="1" data-b="2">字</p>')[0];
    const y = tokenizeBlocks('<p data-b="2" data-a="1" class="foo">字</p>')[0];
    expect(x.key).toBe(y.key);
  });

  it('自訂節點與媒體標為 atomic', () => {
    const t = tokenizeBlocks(
      '<div data-role="uep" data-side="left"><p>嗨</p></div><div data-role="audio-player" data-src="audio/a.mp3"></div><img src="/api/assets/images/a.png"><p><img src="/api/assets/images/b.png"></p><p>文字</p>'
    );
    expect(t.map((b) => b.atomic)).toEqual([true, true, true, true, false]);
  });
});

describe('diffHtmlBlocks 四類區塊變化', () => {
  it('新增', async () => {
    const r = await diffHtmlBlocks(
      '<p>第一段內容很長很長</p>',
      '<p>第一段內容很長很長</p><p>全新的第二段</p>'
    );
    expect(types(r)).toEqual(['added']);
  });

  it('刪除', async () => {
    const r = await diffHtmlBlocks(
      '<p>保留的一段文字</p><p>即將被刪掉的段落</p>',
      '<p>保留的一段文字</p>'
    );
    expect(types(r)).toEqual(['removed']);
  });

  it('修改：配對後產生 ins／del 詞級標記，且保留新版行內結構', async () => {
    const r = await diffHtmlBlocks(
      '<p>他走進了<strong>古老的</strong>圖書館，翻開一本書。</p>',
      '<p>他走進了<strong>古老的</strong>圖書館，翻開一張地圖。</p>'
    );
    expect(types(r)).toEqual(['modified']);
    const m = r.find((i) => i.type === 'modified');
    expect(m && m.type === 'modified' && m.html).toContain(
      '<strong>古老的</strong>'
    );
    expect(m && m.type === 'modified' && m.html).toMatch(
      /<ins>[^<]*地圖[^<]*<\/ins>/
    );
    expect(m && m.type === 'modified' && m.html).toMatch(
      /<del>[^<]*書[^<]*<\/del>/
    );
  });

  it('移動：相同區塊換位置不算刪增', async () => {
    const A = '<p>甲區塊的內容在這裡</p>';
    const B = '<p>乙區塊的內容在這裡</p>';
    const C = '<p>丙區塊的內容在這裡</p>';
    const r = await diffHtmlBlocks(A + B + C, B + C + A);
    expect(types(r)).toEqual(['moved-from', 'moved-to']);
    expect(summarizeBlockDiff(r)).toEqual({
      added: 0,
      removed: 0,
      modified: 0,
      moved: 1,
    });
  });

  it('文字差太多時不配對，寧可整塊刪增', async () => {
    const r = await diffHtmlBlocks(
      '<p>完全不一樣的舊內容文字</p>',
      '<p>This is something else entirely.</p>'
    );
    expect(types(r).sort()).toEqual(['added', 'removed']);
  });

  it('空段落與屬性順序雜訊不產生差異', async () => {
    const r = await diffHtmlBlocks(
      '<p>內容</p><p></p>',
      '<p class="x">內容</p>'
    );
    expect(types(r)).toEqual([]);
  });
});

describe('自訂節點整塊標示', () => {
  it('atomic 區塊屬性變更：modified 且無內部 diff', async () => {
    const r = await diffHtmlBlocks(
      '<div data-role="uep" data-side="left"><p>你好</p></div>',
      '<div data-role="uep" data-side="right"><p>你好</p></div>'
    );
    const m = r[0];
    expect(m.type).toBe('modified');
    expect(m.type === 'modified' && m.html).toBeNull();
  });

  it('inline-audio 新增／刪除為整塊', async () => {
    const r = await diffHtmlBlocks(
      '<p>前文</p>',
      '<p>前文</p><div data-role="audio-player" data-src="/api/assets/audio/x.mp3"></div>'
    );
    expect(types(r)).toEqual(['added']);
    const added = r.find((i) => i.type === 'added');
    expect(added && added.type === 'added' && added.block.atomic).toBe(true);
  });

  it('不同 role 的 atomic 不配對', async () => {
    const r = await diffHtmlBlocks(
      '<div data-role="uep"><p>a</p></div>',
      '<div data-role="progress-marker" data-id="1"></div>'
    );
    expect(types(r).sort()).toEqual(['added', 'removed']);
  });
});

describe('中文詞級 diff', () => {
  afterEach(() => vi.unstubAllGlobals());

  const joined = (parts: { type: string; value: string }[], t: string) =>
    parts.filter((p) => p.type === t).map((p) => p.value);

  it('只標出被改的詞', async () => {
    const parts = await diffText('我喜歡蘋果和香蕉。', '我喜歡橘子和香蕉。');
    expect(joined(parts, 'removed').join('')).toContain('蘋果');
    expect(joined(parts, 'added').join('')).toContain('橘子');
    expect(joined(parts, 'equal').join('')).toContain('香蕉');
  });

  it('串接各 part 還原新舊原文', async () => {
    const a = '今天天氣很好，我們去 Taipei 101 看看。';
    const b = '今天天氣不錯，我們去 Taipei 101 逛逛！';
    const parts = await diffText(a, b);
    expect(
      parts
        .filter((p) => p.type !== 'added')
        .map((p) => p.value)
        .join('')
    ).toBe(a);
    expect(
      parts
        .filter((p) => p.type !== 'removed')
        .map((p) => p.value)
        .join('')
    ).toBe(b);
  });

  it('純標點修改（全形）', async () => {
    const parts = await diffText('他說：好的。', '他說：好的！');
    expect(joined(parts, 'removed').join('')).toBe('。');
    expect(joined(parts, 'added').join('')).toBe('！');
  });

  it('中英混排', async () => {
    const parts = await diffText('使用 React 開發介面', '使用 Vue 開發介面');
    expect(joined(parts, 'removed').join('').trim()).toBe('React');
    expect(joined(parts, 'added').join('').trim()).toBe('Vue');
  });

  it('Intl.Segmenter 缺席時退回 diffChars 不拋錯', async () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined });
    const parts = await diffText('蘋果派', '蘋果塔');
    expect(joined(parts, 'removed').join('')).toBe('派');
    expect(joined(parts, 'added').join('')).toBe('塔');
  });

  it('Segmenter 建構失敗時同樣退回', async () => {
    class Boom {
      constructor() {
        throw new RangeError('no zh');
      }
    }
    vi.stubGlobal('Intl', { ...Intl, Segmenter: Boom });
    await expect(diffText('甲乙', '甲丙')).resolves.toBeTruthy();
  });

  it('applyTextMarkup：新增段以 ins、刪除段以 del 標在新版結構上', () => {
    const html = applyTextMarkup('<p>AB<em>CD</em></p>', [
      { type: 'equal', value: 'A' },
      { type: 'removed', value: 'X' },
      { type: 'added', value: 'B' },
      { type: 'equal', value: 'CD' },
    ]);
    expect(html).toBe('<p>A<del>X</del><ins>B</ins><em>CD</em></p>');
  });
});

describe('textSimilarity', () => {
  it('相同為 1、過短不同為 0', () => {
    expect(textSimilarity('相同的文字內容', '相同的文字內容')).toBe(1);
    expect(textSimilarity('a', 'b')).toBe(0);
  });
});

describe('大文件', () => {
  it('300 個區塊、少量修改能完成並只標出差異', async () => {
    const mk = (n: number, edit = false) =>
      Array.from(
        { length: n },
        (_, i) =>
          `<p>第 ${i} 段：${'這是一段用來測試效能的中文內容。'.repeat(3)}${edit && i % 50 === 0 ? '被修改' : ''}</p>`
      ).join('');
    const r = await diffHtmlBlocks(mk(300), mk(300, true));
    expect(summarizeBlockDiff(r).modified).toBe(6);
  });
});

describe('空白正規式不誤傷字元 a／0（NBSP 逸出）', () => {
  it('段落只有 a 或只有 0 不被當空段落丟掉', () => {
    expect(tokenizeBlocks('<p>a</p>')).toHaveLength(1);
    expect(tokenizeBlocks('<p>0</p>')).toHaveLength(1);
    expect(tokenizeBlocks('<p> </p>')).toHaveLength(0);
  });

  it('Baal→Bal、100→10 仍偵測為修改', async () => {
    const r1 = await diffHtmlBlocks('<p>Baal</p>', '<p>Bal</p>');
    expect(r1.some((i) => i.type !== 'equal')).toBe(true);
    const r2 = await diffHtmlBlocks('<p>100</p>', '<p>10</p>');
    expect(r2.some((i) => i.type !== 'equal')).toBe(true);
  });

  it('圖片加上 a 段落不當純媒體；只有圖片才是 atomic', () => {
    const t = tokenizeBlocks(
      '<p><img src="/api/assets/images/x.png">a</p><p><img src="/api/assets/images/x.png"></p>'
    );
    expect(t.map((b) => b.atomic)).toEqual([false, true]);
  });

  it('文字節點正規化保留 a 與 0', () => {
    const k = tokenizeBlocks('<p>a  0 a</p>')[0].key;
    expect(k).toBe('<p>a 0 a</p>');
  });
});

describe('效能與取消', () => {
  const big = (tag: string) =>
    Array.from(
      { length: 200 },
      (_, i) =>
        `<p>${tag}${i}：${'這是用來測試配對效能的一段很長的中文內容文字。'.repeat(14)}${i}</p>`
    ).join('');

  it('200×200 個各 300 字的刪／增配對：定期讓出主執行緒，bigram 每區塊只算一次', async () => {
    const before = big('甲');
    const after = big('乙');
    const blocks = [...tokenizeBlocks(before), ...tokenizeBlocks(after)];
    const texts = new Set(blocks.map((b) => b.text));

    // 假時鐘：每讀一次前進 1ms，讓出次數只取決於檢查點數，與機器負載無關
    let clock = 0;
    const nowSpy = vi
      .spyOn(performance, 'now')
      .mockImplementation(() => ++clock);
    // 建立 bigram 時會對區塊文字做一次 replace(/\s+/g)，以此計算建立次數
    const replaceSpy = vi.spyOn(String.prototype, 'replace');

    let yields = 0;
    let macrotasks = 0;
    try {
      const r = await diffHtmlBlocks(before, after, {
        sliceMs: 8,
        onYield: () => {
          yields++;
          setTimeout(() => macrotasks++, 0);
        },
      });
      const gramBuilds = replaceSpy.mock.calls.filter(
        ([pattern], i) =>
          String(pattern) === String(/\s+/g) &&
          texts.has(String(replaceSpy.mock.contexts[i]))
      ).length;

      // 200 組全部配對成功，下面的次數才有意義
      expect(summarizeBlockDiff(r).modified).toBe(200);
      // 配對與詞級標記各 200 個檢查點，每 8 個至少讓出一次
      expect(yields).toBeGreaterThanOrEqual(400 / 8);
      expect(yields).toBeLessThan(400);
      // 每次讓出都是真正的巨任務，其他排程工作得以執行
      expect(macrotasks).toBe(yields);
      // 下限避免計數落空後斷言失去意義
      expect(gramBuilds).toBeGreaterThan(0);
      expect(gramBuilds).toBeLessThanOrEqual(blocks.length);
    } finally {
      nowSpy.mockRestore();
      replaceSpy.mockRestore();
    }
  });

  it('sliceMs 很小時一定讓出', async () => {
    let yields = 0;
    await diffHtmlBlocks(big('甲'), big('乙'), {
      sliceMs: 0,
      onYield: () => yields++,
    });
    expect(yields).toBeGreaterThan(0);
  });

  it('AbortSignal：取消後拋 AbortError 並停止', async () => {
    const ctrl = new AbortController();
    const p = diffHtmlBlocks(big('甲'), big('乙'), {
      sliceMs: 0,
      signal: ctrl.signal,
      onYield: () => ctrl.abort(),
    });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    const pre = new AbortController();
    pre.abort();
    await expect(
      diffHtmlBlocks('<p>a</p>', '<p>b</p>', { signal: pre.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
