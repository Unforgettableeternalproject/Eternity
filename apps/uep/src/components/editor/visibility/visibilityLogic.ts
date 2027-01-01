/** 公開設定介面的純函式：頁面狀態、提示文字與批次受影響清單 */
import { parseGateCondition } from '../../../progress/gating';
import type { AreaTreeNode, VisibilityPage } from './visibilityApi';

export interface PageFlags {
  draft: boolean;
  hidden: boolean;
  /** 手動鎖定 */
  locked: boolean;
  alwaysLocked: boolean;
  pristineOnly: boolean;
  requiresFlags: boolean;
  /** 劇透鏈從「完全封存」起 */
  sealedSpoiler: boolean;
}

export function pageFlags(
  status: string | undefined,
  metadata: Record<string, unknown> | null | undefined
): PageFlags {
  const meta = metadata ?? {};
  const gate = parseGateCondition(meta);
  const revisions = Array.isArray(meta.spoilerRevisions)
    ? (meta.spoilerRevisions as Array<Record<string, unknown> | null>)
    : [];
  return {
    draft: status === 'draft',
    hidden: meta.hidden === true || meta.hidden === 1,
    locked: meta.locked === true,
    alwaysLocked: meta.alwaysLocked === true || gate?.alwaysLocked === true,
    pristineOnly: meta.pristineOnly === true || gate?.pristineOnly === true,
    requiresFlags: (gate?.requiresFlags?.length ?? 0) > 0,
    sealedSpoiler: revisions.some(
      (r) => !!r?.gate && (r.sourceLevel === 3 || r.targetLevel === 2)
    ),
  };
}

/** Concepts 條目頁沒有頁面層公開 */
export const isDerivedPage = (area: string, pageType: string) =>
  area === 'concepts' && pageType === 'type';

export interface PageRowView extends VisibilityPage {
  /** 樹狀清單中的縮排層級 */
  level: number;
  derived: boolean;
  flags: PageFlags;
}

/** 依上下層關係排出清單，並併入管理端樹上的頁面狀態 */
export function buildRows(
  area: string,
  pages: VisibilityPage[],
  tree: AreaTreeNode[]
): PageRowView[] {
  const info = new Map<string, AreaTreeNode>();
  const collect = (nodes: AreaTreeNode[]) => {
    for (const node of nodes) {
      info.set(node.id, node);
      collect(node.children ?? []);
    }
  };
  collect(tree);

  const ids = new Set(pages.map((p) => p.id));
  const children = new Map<string | null, VisibilityPage[]>();
  for (const page of pages) {
    const key = page.parentId && ids.has(page.parentId) ? page.parentId : null;
    const list = children.get(key);
    if (list) list.push(page);
    else children.set(key, [page]);
  }

  const out: PageRowView[] = [];
  const walk = (parent: string | null, level: number) => {
    const list = [...(children.get(parent) ?? [])].sort(
      (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id)
    );
    for (const page of list) {
      const node = info.get(page.id);
      out.push({
        ...page,
        level,
        derived: isDerivedPage(area, page.pageType),
        flags: pageFlags(node?.status, node?.metadata),
      });
      walk(page.id, level + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function ancestorsOf<T extends VisibilityPage>(
  rows: T[],
  id: string
): T[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const out: T[] = [];
  const seen = new Set([id]);
  let parentId = byId.get(id)?.parentId;
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    out.push(parent);
    parentId = parent.parentId;
  }
  return out;
}

export interface AffectedPage {
  row: PageRowView;
  /** 為何會被這次操作動到 */
  via: 'selected' | 'descendant' | 'ancestor';
  checked: boolean;
}

/** 公開時需要作者特別留意、預設不勾選的狀態 */
export function cautionLabels(flags: PageFlags): string[] {
  return [
    flags.draft && '草稿',
    flags.hidden && '隱藏',
    (flags.locked || flags.alwaysLocked) && '鎖定',
  ].filter((v): v is string => !!v);
}

/**
 * 一次批次操作實際會改變的頁面。恆公開與由條目決定的頁面不列入；公開時，
 * 草稿、隱藏與鎖定頁預設不勾選。
 */
export function computeAffected(
  rows: PageRowView[],
  selected: ReadonlySet<string>,
  options: { isPublic: boolean; descendants: boolean; ancestors: boolean }
): AffectedPage[] {
  const via = new Map<string, AffectedPage['via']>();
  for (const id of selected) via.set(id, 'selected');
  if (options.descendants) {
    for (const row of rows) {
      if (via.has(row.id)) continue;
      if (ancestorsOf(rows, row.id).some((a) => selected.has(a.id))) {
        via.set(row.id, 'descendant');
      }
    }
  }
  if (options.ancestors && options.isPublic) {
    for (const id of selected) {
      for (const parent of ancestorsOf(rows, id)) {
        if (!via.has(parent.id)) via.set(parent.id, 'ancestor');
      }
    }
  }
  return rows.flatMap((row) => {
    const source = via.get(row.id);
    if (!source || row.alwaysPublic || row.derived) return [];
    if (row.isPublic === options.isPublic) return [];
    return [
      {
        row,
        via: source,
        checked: !options.isPublic || cautionLabels(row.flags).length === 0,
      },
    ];
  });
}

/** 單頁直接公開前需要先確認的狀態 */
export const needsPublishConfirm = (flags: PageFlags) =>
  cautionLabels(flags).length > 0 || flags.pristineOnly;

/** 確認視窗內容：這一頁的狀態，以及公開後訪客實際看得到什麼 */
export function publishConfirmText(
  title: string,
  input: HintInput,
  envLabel: string
): string {
  const labels = [
    ...cautionLabels(input.flags),
    ...(input.flags.pristineOnly ? ['純潔者限定'] : []),
  ];
  return [
    `目標：${envLabel}。`,
    `「${title}」目前的狀態：${labels.join('、')}。`,
    ...visibilityHints(input),
    '仍要設為公開嗎？',
  ].join('');
}

export interface HintInput {
  isPublic: boolean;
  alwaysPublic: boolean;
  guestReadable: boolean;
  flags: PageFlags;
  /** 上層各頁，由近到遠 */
  ancestors: Array<{
    guestReadable: boolean;
    alwaysPublic: boolean;
    hidden: boolean;
  }>;
}

export function hintInput(rows: PageRowView[], row: PageRowView): HintInput {
  return {
    isPublic: row.isPublic,
    alwaysPublic: row.alwaysPublic,
    guestReadable: row.guestReadable,
    flags: row.flags,
    ancestors: ancestorsOf(rows, row.id).map((a) => ({
      guestReadable: a.guestReadable,
      alwaysPublic: a.alwaysPublic,
      hidden: a.flags.hidden,
    })),
  };
}

/** 單頁公開開關下方的提示，只列與這一頁有關的 */
export function visibilityHints(input: HintInput): string[] {
  const { flags, isPublic, alwaysPublic, guestReadable } = input;
  const out: string[] = [];
  const blockers = [
    flags.pristineOnly && '純潔者限定的頁面即使公開，訪客也看不到。',
    flags.alwaysLocked && '恆鎖定的頁面即使公開，訪客也看不到。',
    flags.locked && '手動鎖定（Locked）的頁面即使公開，訪客也看不到。',
    flags.draft && '草稿即使公開，訪客也看不到。',
  ].filter((v): v is string => !!v);
  out.push(...blockers);
  if (flags.hidden && blockers.length === 0 && !alwaysPublic) {
    out.push(
      '隱藏頁公開後，網站清單上仍不顯示它，但內容已對訪客開放，直接呼叫資料介面就讀得到。'
    );
  }

  if (flags.requiresFlags && blockers.length === 0 && !alwaysPublic) {
    out.push(
      isPublic
        ? '這一頁設有解鎖條件（例如「需先讀完某頁」）：已公開，所以訪客不受這個條件限制。'
        : '這一頁設有解鎖條件（例如「需先讀完某頁」）：公開後訪客不受這個條件限制。'
    );
  }
  if (blockers.length === 0) {
    if (isPublic && !guestReadable && flags.sealedSpoiler) {
      out.push('劇透設定目前為完全封存，訪客仍看不到這首歌。');
    } else if (!isPublic && flags.sealedSpoiler) {
      out.push('劇透設定若維持完全封存，公開後訪客仍看不到這首歌。');
    }
  }
  // 訪客本來就看不到的頁面，不再說明它在清單與網址上的呈現
  if (blockers.length > 0) return out;
  if (input.ancestors.length > 0 && !alwaysPublic) {
    out.push('公開後，訪客會從網址看到這一頁上層各層的路徑名稱。');
  }
  const closed = input.ancestors.filter(
    (a) => !a.guestReadable && !a.alwaysPublic
  );
  if (closed.some((a) => a.hidden)) {
    out.push('上層有隱藏且未公開的頁面：訪客的清單中不會出現這一頁。');
  } else if (closed.length > 0) {
    out.push('上層尚未公開：訪客在清單中仍看得到這一頁，但上層會以遮罩呈現。');
  }
  return out;
}
