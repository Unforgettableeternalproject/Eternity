/**
 * Concepts 條目的訪客攤平：套完 revision、只留可見條目，再按白名單重建。
 *
 * 輸出不含 `gate`、`revisions`、patch 與 `sourcePageIds`；空的群組、分類與
 * variant 移除。`content_html` 保留原文，由呼叫端清洗。
 *
 * 條目可見的條件：
 * - 有手動來源（`sourcePageIds` 非空）時只看來源：任一頁訪客可讀即可見，
 *   條件不再參與推導。
 * - 沒有手動來源時，條目自己的條件要被滿足，且各層容器沒有未滿足的條件。
 * 任一層帶 `pristineOnly`／`alwaysLocked` 一律不可見。
 *
 * revision 依序套用，遇到第一個不通過即停止。
 */

import { gateVerdict, type GuestFlags } from './guest-gate';
import {
  applyRevisions,
  createInitialState,
  type ConceptsRevision,
} from './shared-rules';

export type ConceptsStackStyle = 'dossier' | 'browser' | 'chrono' | 'diff';

export const CONCEPTS_BLOCK_STACKS: readonly ConceptsStackStyle[] = [
  'dossier',
  'browser',
  'chrono',
  'diff',
];

export interface ConceptsGuestContext {
  flags: GuestFlags;
  /** 手動來源指向的頁面是否訪客可讀 */
  isReadableSource: (pageId: string) => boolean;
}

export interface FlattenedConcepts {
  data: Record<string, unknown>;
  /** 需要清洗的 HTML 欄位（就地改寫 `content_html`） */
  htmlHolders: Array<{ content_html: string }>;
  entryCount: number;
}

type Dict = Record<string, unknown>;

function asDict(value: unknown): Dict | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Dict)
    : null;
}

function dicts(value: unknown): Dict[] {
  return Array.isArray(value)
    ? value.map(asDict).filter((v): v is Dict => v !== null)
    : [];
}

const str = (value: unknown): string =>
  typeof value === 'string' ? value : '';

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : [];

/** 手動來源；沒有填回 null。填了但沒有任何有效 id 時回空陣列（不可見） */
function manualSources(value: unknown): string[] | null {
  const raw = asDict(value)?.sourcePageIds;
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw) && raw.length === 0) return null;
  return strings(raw).filter(Boolean);
}

/** 只套用從頭開始連續通過的 revision */
function applyGuestRevisions(entry: Dict, ctx: ConceptsGuestContext): Dict {
  let current: Dict = { ...entry };
  if (!Array.isArray(entry.revisions)) return current;
  const state = createInitialState();
  for (const raw of entry.revisions) {
    const revision = asDict(raw);
    if (!revision) break;
    const verdict = gateVerdict(revision.gate, ctx.flags);
    if (verdict === 'blocked') break;
    const sources = manualSources(revision);
    const applies = sources
      ? sources.some(ctx.isReadableSource)
      : verdict === 'pass' || verdict === 'none';
    if (!applies) break;
    current = applyRevisions(
      current,
      [{ ...revision, gate: null } as unknown as ConceptsRevision],
      state
    );
  }
  return current;
}

/** 條目對訪客不可見的原因 */
export type ConceptsHiddenReason =
  /** 條目或其群組帶「純潔者限定」或「恆鎖定」 */
  | 'restricted'
  /** 指定了來源頁，但沒有任何一頁對訪客公開 */
  | 'source_private'
  /** 沒有解鎖條件，也沒有指定來源頁 */
  | 'no_gate_no_source'
  /** 只有群組或分類有解鎖條件，條目本身沒有 */
  | 'group_gate_only'
  /** 解鎖條件尚未被任何公開頁滿足 */
  | 'gate_unmet'
  /** 套用版本後條目被設為隱藏 */
  | 'hidden';

export type ConceptsEntryVerdict =
  | { entry: Dict; reason?: undefined }
  | { reason: ConceptsHiddenReason };

/** 可見條目回傳套完 revision 的物件，否則回傳原因 */
export function judgeEntry(
  entry: Dict,
  containers: Dict[],
  ctx: ConceptsGuestContext
): ConceptsEntryVerdict {
  const own = gateVerdict(entry.gate, ctx.flags);
  const outer = containers.map((c) => gateVerdict(c.gate, ctx.flags));
  if (own === 'blocked' || outer.includes('blocked')) {
    return { reason: 'restricted' };
  }
  const sources = manualSources(entry);
  if (sources) {
    if (!sources.some(ctx.isReadableSource)) {
      return { reason: 'source_private' };
    }
  } else if (own === 'none') {
    return {
      reason: outer.some((v) => v !== 'none')
        ? 'group_gate_only'
        : 'no_gate_no_source',
    };
  } else if (own !== 'pass' || outer.includes('fail')) {
    return { reason: 'gate_unmet' };
  }
  const resolved = applyGuestRevisions(entry, ctx);
  return resolved.hidden === true ? { reason: 'hidden' } : { entry: resolved };
}

/** 訪客清單只收有名稱的條目；時間軸的時期沒有名稱欄位 */
export function isListable(entry: Dict, stack: ConceptsStackStyle): boolean {
  if (stack === 'chrono') return true;
  return !!str(stack === 'diff' ? entry.term : entry.name);
}

function resolveEntry(
  entry: Dict,
  containers: Dict[],
  ctx: ConceptsGuestContext
): Dict | null {
  const verdict = judgeEntry(entry, containers, ctx);
  return verdict.reason ? null : verdict.entry;
}

/** 身分欄位與劇透等級（dossier／browser 共用） */
function identity(entry: Dict): Dict {
  const aliases = strings(entry.aliases);
  return {
    name: str(entry.name),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(str(entry.entityKey) ? { entityKey: entry.entityKey } : {}),
    ...(typeof entry.spoiler === 'number' ? { spoiler: entry.spoiler } : {}),
  };
}

function flattenDossier(
  data: Dict,
  ctx: ConceptsGuestContext
): FlattenedConcepts {
  const htmlHolders: FlattenedConcepts['htmlHolders'] = [];
  let entryCount = 0;

  const variants = dicts(data.variants).flatMap((variant) => {
    const subcategories = dicts(variant.subcategories).flatMap((subcat) => {
      const groups = dicts(subcat.groups);
      const open = groups.map((group) => {
        const verdict = gateVerdict(group.gate, ctx.flags);
        return verdict === 'none' || verdict === 'pass';
      });
      const buckets: Dict[][] = groups.map(() => []);
      const movedIn: Dict[][] = groups.map(() => []);

      groups.forEach((group, sourceIndex) => {
        for (const entry of dicts(group.entries)) {
          const resolved = resolveEntry(entry, [variant, subcat, group], ctx);
          if (!resolved || !isListable(resolved, 'dossier')) continue;
          // `group` 只決定顯示在哪個群組；目標群組未開放時留在原群組
          let target = sourceIndex;
          const wanted = resolved.group;
          if (
            typeof wanted === 'string' &&
            !(wanted !== '' && group.label === wanted)
          ) {
            const index =
              wanted === '' ? 0 : groups.findIndex((g) => g.label === wanted);
            if (index >= 0 && open[index]) target = index;
          }
          const out: Dict = identity(resolved);
          if (typeof resolved.content_html === 'string') {
            out.content_html = resolved.content_html;
            htmlHolders.push(out as { content_html: string });
          }
          (target === sourceIndex ? buckets : movedIn)[target].push(out);
          entryCount++;
        }
      });

      const outGroups = groups.flatMap((group, index) => {
        const entries = [...buckets[index], ...movedIn[index]];
        if (entries.length === 0) return [];
        // 憑手動來源可見、但群組本身未開放時，群組標題不送
        return [{ label: open[index] ? str(group.label) : '', entries }];
      });
      return outGroups.length > 0
        ? [{ label: str(subcat.label), groups: outGroups }]
        : [];
    });
    return subcategories.length > 0
      ? [{ id: str(variant.id), label: str(variant.label), subcategories }]
      : [];
  });

  return { data: { variants }, htmlHolders, entryCount };
}

function pruneTagTree(nodes: unknown, paths: string[][], depth = 0): Dict[] {
  return dicts(nodes).flatMap((node) => {
    const matching = paths.filter((path) => path[depth] === node.label);
    if (matching.length === 0) return [];
    const children = pruneTagTree(node.children, matching, depth + 1);
    return [
      {
        label: str(node.label),
        ...(children.length > 0 ? { children } : {}),
      },
    ];
  });
}

function flattenBrowser(
  data: Dict,
  ctx: ConceptsGuestContext
): FlattenedConcepts {
  const htmlHolders: FlattenedConcepts['htmlHolders'] = [];
  const paths: string[][] = [];

  const profiles = dicts(data.profiles).flatMap((entry): Dict[] => {
    const resolved = resolveEntry(entry, [], ctx);
    if (!resolved || !isListable(resolved, 'browser')) return [];
    const categories = strings(resolved.categories);
    paths.push(categories);
    if (resolved.placeholder === true) {
      return [{ name: str(resolved.name), placeholder: true, categories }];
    }
    const basic = Object.fromEntries(
      Object.entries(asDict(resolved.basic) ?? {}).filter(
        ([, value]) => typeof value === 'string'
      )
    );
    const sections = dicts(resolved.sections).map((section) => {
      const out = {
        label: str(section.label),
        content_html: str(section.content_html),
      };
      htmlHolders.push(out);
      return out;
    });
    return [
      {
        ...identity(resolved),
        categories,
        ...(str(resolved.avatar) ? { avatar: resolved.avatar } : {}),
        basic,
        sections,
      },
    ];
  });

  const tree = pruneTagTree(data.category_tree, paths);
  return {
    data: {
      ...(tree.length > 0 ? { category_tree: tree } : {}),
      profiles,
    },
    htmlHolders,
    entryCount: profiles.length,
  };
}

function flattenChrono(
  data: Dict,
  ctx: ConceptsGuestContext
): FlattenedConcepts {
  const usedFields = new Set<string>();

  const periods = dicts(data.periods).flatMap((entry) => {
    const resolved = resolveEntry(entry, [], ctx);
    if (!resolved) return [];
    const fields: Dict = {};
    for (const [id, raw] of Object.entries(asDict(resolved.fields) ?? {})) {
      const field = asDict(raw);
      if (!field) continue;
      const items = strings(field.items);
      const groups = dicts(field.groups)
        .map((group) => ({
          label: str(group.label),
          items: strings(group.items),
        }))
        .filter((group) => group.items.length > 0);
      if (items.length === 0 && groups.length === 0) continue;
      fields[id] = {
        ...(items.length > 0 ? { items } : {}),
        ...(groups.length > 0 ? { groups } : {}),
      };
      usedFields.add(id);
    }
    // 舊格式：時期自帶 sections
    const sections = dicts(resolved.sections).map((section) => ({
      icon: str(section.icon),
      label: str(section.label),
      events: strings(section.events),
    }));
    return [
      {
        era: str(resolved.era),
        ...(typeof resolved.yearNum === 'number'
          ? { yearNum: resolved.yearNum }
          : {}),
        year: str(resolved.year),
        ...(str(resolved.title) ? { title: resolved.title } : {}),
        ...(str(resolved.subtitle) ? { subtitle: resolved.subtitle } : {}),
        ...(sections.length > 0 ? { sections } : { fields }),
      },
    ];
  });

  const fieldDefs = dicts(data.fieldDefs)
    .filter((def) => usedFields.has(str(def.id)))
    .map((def) => ({
      id: str(def.id),
      icon: str(def.icon),
      label: str(def.label),
      style: str(def.style),
    }));

  return {
    data: { fieldDefs, periods },
    htmlHolders: [],
    entryCount: periods.length,
  };
}

function flattenDiff(data: Dict, ctx: ConceptsGuestContext): FlattenedConcepts {
  let entryCount = 0;
  const subcategories = dicts(data.subcategories).flatMap((subcat) => {
    const sections = dicts(subcat.sections).flatMap((section) => {
      const entries = dicts(section.entries).flatMap((entry) => {
        const resolved = resolveEntry(entry, [subcat, section], ctx);
        if (!resolved || !isListable(resolved, 'diff')) return [];
        const locked = resolved.locked === true;
        return [
          {
            term: str(resolved.term),
            // 尚未解釋的詞條只送詞本身
            values: locked ? [] : strings(resolved.values),
            ...(typeof resolved.spoiler === 'number'
              ? { spoiler: resolved.spoiler }
              : {}),
            ...(locked ? { locked: true } : {}),
          },
        ];
      });
      if (entries.length === 0) return [];
      entryCount += entries.length;
      const valueLabels = strings(section.valueLabels);
      return [
        {
          label: str(section.label),
          ...(valueLabels.length > 0 ? { valueLabels } : {}),
          entries,
        },
      ];
    });
    return sections.length > 0 ? [{ label: str(subcat.label), sections }] : [];
  });
  return { data: { subcategories }, htmlHolders: [], entryCount };
}

export function flattenConcepts(
  data: Dict,
  stack: ConceptsStackStyle,
  ctx: ConceptsGuestContext
): FlattenedConcepts {
  switch (stack) {
    case 'dossier':
      return flattenDossier(data, ctx);
    case 'browser':
      return flattenBrowser(data, ctx);
    case 'chrono':
      return flattenChrono(data, ctx);
    case 'diff':
      return flattenDiff(data, ctx);
  }
}
