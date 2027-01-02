/**
 * 編輯器用：目前頁面從上層頁面連帶到的狀態說明。判定規則與
 * content-api 的公開回應一致；本頁自己的勾選不列在這裡。
 */

export interface AncestorNode {
  id: string;
  status?: string | null;
  metadata?: Record<string, unknown> | null;
  children?: AncestorNode[] | null;
}

/**
 * @param tree 管理端頁面樹（不含已刪除的頁面；節點不帶 parentId，所以只認得出
 *   直接父頁已刪除）
 * @param parentId 目前表單上的父頁 id
 */
export function ancestorVisibilityNotes(
  tree: readonly AncestorNode[],
  parentId: string | null | undefined
): string[] {
  if (!parentId || tree.length === 0) return [];

  const chains = new Map<string, AncestorNode[]>();
  const walk = (nodes: readonly AncestorNode[], above: AncestorNode[]) => {
    for (const node of nodes) {
      const chain = [...above, node];
      chains.set(node.id, chain);
      walk(node.children ?? [], chain);
    }
  };
  walk(tree, []);

  const chain = chains.get(parentId);
  if (!chain) return ['上層頁面已刪除，此頁不會出現在前台'];
  if (chain.some((node) => node.status === 'draft')) {
    return ['上層頁面是草稿，此頁不會出現在前台'];
  }

  const notes: string[] = [];
  if (chain.some((node) => node.metadata?.locked === true)) {
    notes.push('上層頁面已鎖定，此頁一併鎖定');
  }
  if (
    chain.some(
      (node) => node.metadata?.hidden === true || node.metadata?.hidden === 1
    )
  ) {
    notes.push('上層頁面已隱藏，此頁一併不列出');
  }
  return notes;
}
