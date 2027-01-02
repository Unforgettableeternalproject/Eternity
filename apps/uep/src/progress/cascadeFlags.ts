/** `metadata.hidden` 認 `true` 與 `1`，與 Worker 同一口徑 */
function isHiddenFlag(meta: Record<string, unknown>): boolean {
  return meta.hidden === true || meta.hidden === 1;
}

/**
 * 樹節點的鎖定／隱藏連帶：父層的 `metadata.locked`、`metadata.hidden` 套到整支
 * 子孫，之後的判定只看節點自己的旗標。
 *
 * Worker 的公開回應已經套過，管理員身分讀到的是各頁真實的設定，前台取樹後
 * 一律再套一次（重複套用結果相同）。編輯器不使用。
 */

interface FlagNode {
  metadata?: Record<string, unknown> | null;
  children?: FlagNode[] | null;
}

export function cascadeVisibilityFlags<T extends FlagNode>(
  nodes: readonly T[],
  inherited: { locked?: boolean; hidden?: boolean } = {}
): T[] {
  return nodes.map((node) => {
    const meta = node.metadata ?? {};
    const locked = inherited.locked || meta.locked === true;
    const hidden = inherited.hidden || isHiddenFlag(meta);
    const next = { ...node };
    // 隱藏一律寫成 `true`，消費端只需比對布林值
    if (inherited.locked || (hidden && meta.hidden !== true)) {
      next.metadata = {
        ...meta,
        ...(inherited.locked ? { locked: true } : {}),
        ...(hidden ? { hidden: true } : {}),
      };
    }
    if (node.children?.length) {
      next.children = cascadeVisibilityFlags(node.children, { locked, hidden });
    }
    return next;
  });
}

/**
 * 拿掉整棵樹的鎖定與隱藏旗標，得到「沒有任何頁面被暫時收起」的樹。
 * 只供清理讀者紀錄時判斷用，不可拿來決定畫面顯示。
 */
export function withoutVisibilityFlags<T extends FlagNode>(
  nodes: readonly T[]
): T[] {
  return nodes.map((node) => {
    const meta = { ...(node.metadata ?? {}) };
    delete meta.locked;
    delete meta.hidden;
    const next = { ...node, metadata: meta };
    if (node.children?.length) {
      next.children = withoutVisibilityFlags(node.children);
    }
    return next;
  });
}
