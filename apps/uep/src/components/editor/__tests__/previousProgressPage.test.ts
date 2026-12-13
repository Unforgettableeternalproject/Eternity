import { describe, expect, it } from 'vitest';

import type { ProgressTreeNode } from '../ProgressOverview';
import {
  extractTailBlocks,
  findPreviousProgressPage,
} from '../previousProgressPage';

function node(
  id: string,
  pageType: string,
  metadata: Record<string, unknown> | null = null,
  children: ProgressTreeNode[] = []
): ProgressTreeNode {
  return { id, title: `T-${id}`, pageType, metadata, children };
}

describe('findPreviousProgressPage', () => {
  it('第一個進度頁沒有上一頁', () => {
    const tree = [
      node('history/c1', 'chapter', { progressPage: true }, [
        node('history/c1-s1', 'section'),
        node('history/c1-s2', 'section'),
      ]),
    ];
    expect(findPreviousProgressPage(tree, 'history/c1-s1')).toBeNull();
  });

  it('同容器內取前一節', () => {
    const tree = [
      node('history/c1', 'chapter', { progressPage: true }, [
        node('history/c1-s1', 'section'),
        node('history/c1-s2', 'section'),
      ]),
    ];
    expect(findPreviousProgressPage(tree, 'history/c1-s2')?.id).toBe(
      'history/c1-s1'
    );
  });

  it('跨章節：下一章首節的上一頁是前一章最後一節，而非章節容器', () => {
    const tree = [
      node('history/c1', 'chapter', { progressPage: true }, [
        node('history/c1-s1', 'section'),
        node('history/c1-s2', 'section'),
      ]),
      node('history/c2', 'chapter', { progressPage: true }, [
        node('history/c2-s1', 'section'),
      ]),
    ];
    expect(findPreviousProgressPage(tree, 'history/c2-s1')?.id).toBe(
      'history/c1-s2'
    );
  });

  it('三層巢狀：chapter 自標、arc 被動繼承、section 繼承，跨 arc 取前一 arc 最後一節', () => {
    const tree = [
      node('history/c1', 'chapter', { progressPage: true }, [
        node('history/a1', 'arc', null, [
          node('history/a1-s1', 'section'),
          node('history/a1-s2', 'section'),
        ]),
        node('history/a2', 'arc', null, [node('history/a2-s1', 'section')]),
      ]),
    ];
    expect(findPreviousProgressPage(tree, 'history/a2-s1')?.id).toBe(
      'history/a1-s2'
    );
  });

  it('略過非進度頁（番外）與 gateExempt 的繼承頁', () => {
    const tree = [
      node('history/c1', 'chapter', { progressPage: true }, [
        node('history/s1', 'section'),
        node('history/extra', 'section', { gateExempt: true }),
        node('history/s2', 'section'),
      ]),
    ];
    expect(findPreviousProgressPage(tree, 'history/s2')?.id).toBe('history/s1');
  });

  it('不在進度容器內的頁面不算進度頁', () => {
    const tree = [
      node('history/s1', 'section', { progressPage: true }),
      node('history/note', 'section'),
      node('history/s2', 'section', { progressPage: true }),
    ];
    expect(findPreviousProgressPage(tree, 'history/s2')?.id).toBe('history/s1');
  });

  it('略過 hidden／locked 的頁面與其整段子樹', () => {
    const tree = [
      node('history/s1', 'section', { progressPage: true }),
      node(
        'history/c-hidden',
        'chapter',
        { progressPage: true, hidden: true },
        [node('history/h1', 'section')]
      ),
      node('history/s-locked', 'section', {
        progressPage: true,
        locked: true,
      }),
      node('history/s2', 'section', { progressPage: true }),
    ];
    expect(findPreviousProgressPage(tree, 'history/s2')?.id).toBe('history/s1');
  });

  it('略過草稿與軟刪除的頁面與其整段子樹', () => {
    const tree = [
      node('history/s1', 'section', { progressPage: true }),
      {
        ...node('history/c-draft', 'chapter', { progressPage: true }, [
          node('history/d1', 'section'),
        ]),
        status: 'draft',
      },
      {
        ...node('history/s-deleted', 'section', { progressPage: true }),
        deletedAt: '2026-12-01T00:00:00.000Z',
      },
      node('history/s2', 'section', { progressPage: true }),
    ];
    expect(findPreviousProgressPage(tree, 'history/s2')?.id).toBe('history/s1');
  });

  it('目前頁本身是容器時，上一頁取其前方最近的葉頁', () => {
    const tree = [
      node('history/c1', 'chapter', { progressPage: true }, [
        node('history/c1-s1', 'section'),
      ]),
      node('history/c2', 'chapter', { progressPage: true }, [
        node('history/c2-s1', 'section'),
      ]),
    ];
    expect(findPreviousProgressPage(tree, 'history/c2')?.id).toBe(
      'history/c1-s1'
    );
  });

  it('zone／page 型別不當作來源', () => {
    const tree = [
      node('history/passage', 'page', { progressPage: true }),
      node('history/s1', 'section', { progressPage: true }),
    ];
    expect(findPreviousProgressPage(tree, 'history/s1')).toBeNull();
  });

  it('找不到目前頁時回 null；id 以 percent-encoding 比對', () => {
    const tree = [
      node('history/%E7%AB%A01', 'section', { progressPage: true }),
      node('history/%E7%AB%A02', 'section', { progressPage: true }),
    ];
    expect(findPreviousProgressPage(tree, 'history/missing')).toBeNull();
    expect(findPreviousProgressPage(tree, 'history/章2')?.id).toBe(
      'history/%E7%AB%A01'
    );
  });
});

describe('extractTailBlocks', () => {
  const paras = (n: number) =>
    Array.from({ length: n }, (_, i) => `<p>段${i + 1}</p>`).join('');

  it('取最後 N 個區塊並回報省略數', () => {
    const out = extractTailBlocks(paras(8), 5);
    expect(out.count).toBe(5);
    expect(out.omitted).toBe(3);
    expect(out.html).toBe('<p>段4</p><p>段5</p><p>段6</p><p>段7</p><p>段8</p>');
  });

  it('區塊不足時全部取出', () => {
    const out = extractTailBlocks(paras(2), 5);
    expect(out).toMatchObject({ count: 2, omitted: 0 });
  });

  it('以區塊為單位：長段落不被截斷，標題與清單算一個區塊', () => {
    const long = 'あ'.repeat(500);
    const out = extractTailBlocks(
      `<h2>標題</h2><p>${long}</p><ul><li>a</li><li>b</li></ul>`,
      2
    );
    expect(out.html).toBe(`<p>${long}</p><ul><li>a</li><li>b</li></ul>`);
  });

  it('空段落與編輯器專用標記不計入', () => {
    const html =
      '<p>前</p><p></p><div data-role="progress-marker"></div>' +
      '<div data-role="visual-clue-start"></div><p>後</p><p>&nbsp;</p>';
    const out = extractTailBlocks(html, 5);
    expect(out.html).toBe('<p>前</p><p>後</p>');
    expect(out.omitted).toBe(0);
  });

  it('空內容回空結果', () => {
    expect(extractTailBlocks('', 5)).toEqual({
      html: '',
      count: 0,
      omitted: 0,
    });
  });
});
