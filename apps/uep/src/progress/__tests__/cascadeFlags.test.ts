import { describe, expect, it } from 'vitest';

import vectors from '../../../../../workers/content-api/src/__tests__/fixtures/cascade-vectors.json';
import { ancestorVisibilityNotes } from '../../components/editor/ancestorVisibility';
import { cascadeVisibilityFlags } from '../cascadeFlags';
import { buildProgressTreeAdapter, type AdapterTreeNode } from '../tree';

function node(
  id: string,
  metadata: Record<string, unknown> = {},
  children: AdapterTreeNode[] = []
): AdapterTreeNode {
  return { id, pageType: 'section', metadata, children };
}

const find = (nodes: AdapterTreeNode[], id: string): AdapterTreeNode =>
  buildProgressTreeAdapter(nodes).getNode(id) as AdapterTreeNode;

describe('cascadeVisibilityFlags', () => {
  const tree = [
    node('lk', { locked: true }, [node('lk/c', {}, [node('lk/c/g')])]),
    node('hd', { hidden: true }, [node('hd/c')]),
    node('open', {}, [node('open/c')]),
  ];
  const result = cascadeVisibilityFlags(tree);

  it('鎖定與隱藏套到整支子孫，其他分支不動', () => {
    expect(find(result, 'lk/c/g').metadata).toEqual({ locked: true });
    expect(find(result, 'hd/c').metadata).toEqual({ hidden: true });
    expect(find(result, 'open/c').metadata).toEqual({});
  });

  it('不改動輸入，重複套用結果相同', () => {
    expect(find(tree, 'lk/c/g').metadata).toEqual({});
    expect(cascadeVisibilityFlags(result)).toEqual(result);
  });

  it('子孫不再被算進進度葉，與父頁的判定一致', () => {
    const progress = cascadeVisibilityFlags([
      node('arc', { progressPage: true }, [
        node('arc/lk', { locked: true }, [
          node('arc/lk/s', { progressPage: true }),
        ]),
        node('arc/s', { progressPage: true }),
      ]),
    ]);
    const adapter = buildProgressTreeAdapter(progress);
    expect(adapter.getProgressDescendantIds('arc')).toEqual(['arc/s']);
    expect(adapter.getPreviousProgressSiblingId('arc/s')).toBeUndefined();
  });
});

describe('ancestorVisibilityNotes（編輯器說明）', () => {
  const tree = [
    node('lk', { locked: true }, [node('lk/c', { hidden: true })]),
    node('open'),
  ];

  it('依父頁的整條鏈列出連帶狀態', () => {
    expect(ancestorVisibilityNotes(tree, 'lk/c')).toEqual([
      '上層頁面已鎖定，此頁一併鎖定',
      '上層頁面已隱藏，此頁一併不列出',
    ]);
    expect(ancestorVisibilityNotes(tree, 'open')).toEqual([]);
    expect(ancestorVisibilityNotes(tree, '')).toEqual([]);
  });

  it('父頁不在樹裡視為已刪除；樹未載入時不顯示', () => {
    expect(ancestorVisibilityNotes(tree, 'gone')).toEqual([
      '上層頁面已刪除，此頁不會出現在前台',
    ]);
    expect(ancestorVisibilityNotes([], 'gone')).toEqual([]);
  });
});

// 與 Worker 的連帶規則讀同一份案例
describe('連帶規則的共用案例', () => {
  it.each(vectors)('$name', ({ nodes, expected }) => {
    const childrenOf = (parent: string | null): AdapterTreeNode[] =>
      nodes
        .filter((n) => n.parent === parent)
        .map((n) => node(n.id, n.metadata, childrenOf(n.id)));
    const adapter = buildProgressTreeAdapter(
      cascadeVisibilityFlags(childrenOf(null))
    );
    const got = nodes.map(({ id }) => {
      const meta = adapter.getNode(id)!.metadata ?? {};
      const flags = [
        ...(meta.hidden === true ? ['hidden'] : []),
        ...(meta.locked === true ? ['locked'] : []),
      ];
      return [id, flags];
    });
    expect(Object.fromEntries(got)).toEqual(expected);
  });
});
