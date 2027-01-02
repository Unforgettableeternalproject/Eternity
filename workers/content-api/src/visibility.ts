/**
 * visibility.ts — 公開讀取端點的靜態可見度判定（伺服器端單一事實來源）
 *
 * 只處理「不需讀者進度即可判定、對所有讀者（含觀測者）一律成立」的條件。
 * 三種條件都沿容器向子孫連帶，在讀取時依祖先鏈判定、不改寫子頁的設定：
 *
 * 1. 排除：軟刪除（deleted_at）與 status='draft'——完全不出現。父頁不在
 *    判定集合裡（已被查詢濾掉）視同排除
 * 2. 靜態鎖：`metadata.locked === true`（手動封存）——節點以存根保留
 *    （前端仍需要知道「這裡有東西但鎖著」），內容欄位剝除。
 *    前端 contentVisibility.getLockKind／echoesVisibility／visualsVisibility
 *    對靜態鎖都不給觀測者 bypass，因此屬於對所有人皆鎖的條件。
 *
 * 依讀者身分或進度可解的條件（requiresFlags／pristineOnly／alwaysLocked／
 * progressPage 鏈）一律原樣送出：公開回應走 CDN 共用快取，後端不知道誰
 * 解鎖了，在這裡剝除等於讓可解鎖的讀者永遠拿不回內容。alwaysLocked 對
 * 觀測者放行，同屬此類。
 *
 * 3. hidden：列表排除、by-id 反查保留；這裡只負責連帶，排不排除由各端點決定
 *
 * 公開端點先用 `applyCascade` 把祖先的條件併進列的 metadata，之後的逐列判定
 * 只看列本身即可。管理端回應不套用。
 */

import { publicNarrationMeta } from './narration-keys';

type Dict = Record<string, unknown>;

function asDict(value: unknown): Dict | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Dict)
    : null;
}

/** 解析 metadata 欄位；壞 JSON 回 null（呼叫端決定要跳過還是當空物件） */
export function parseMetadata(raw: unknown): Dict | null {
  if (raw && typeof raw === 'object') return asDict(raw);
  if (typeof raw !== 'string') return null;
  try {
    return asDict(JSON.parse(raw || '{}'));
  } catch {
    return null;
  }
}

// ===== 頁面層判定 =====

/** 完全不對公開讀取出現的列：軟刪除或草稿 */
export function isExcludedRow(row: {
  status?: string | null;
  deleted_at?: string | null;
}): boolean {
  return !!row.deleted_at || row.status === 'draft';
}

/** 頁面是否靜態鎖定（手動封存） */
export function isStaticallyLocked(meta: Dict | null | undefined): boolean {
  return !!meta && meta.locked === true;
}

/** 從列表排除的 hidden（沿用既有 `=== true || === 1` 口徑） */
export function isHiddenMeta(meta: Dict | null | undefined): boolean {
  return !!meta && (meta.hidden === true || meta.hidden === 1);
}

/**
 * 統計／最近更新這類「公開清單」口徑：排除草稿、hidden 與靜態鎖。
 * 壞 metadata 也排除（無法確認是否公開時不計入）。
 */
export function isPubliclyListed(row: {
  status?: string | null;
  deleted_at?: string | null;
  metadata?: unknown;
}): boolean {
  if (isExcludedRow(row)) return false;
  const meta = parseMetadata(row.metadata);
  if (!meta) return false;
  return !isHiddenMeta(meta) && !isStaticallyLocked(meta);
}

// ===== 祖先連帶 =====

/** 判定祖先鏈需要的欄位 */
export interface VisibilityNode {
  id: string;
  parent_id?: string | null;
  status?: string | null;
  deleted_at?: string | null;
  metadata?: unknown;
}

/** 由祖先（不含頁面本身）連帶下來的條件 */
export interface AncestorState {
  excluded: boolean;
  locked: boolean;
  hidden: boolean;
}

export type Cascade = ReadonlyMap<string, AncestorState>;

const OPEN: AncestorState = { excluded: false, locked: false, hidden: false };
const EXCLUDED: AncestorState = { ...OPEN, excluded: true };

/** 祖先鏈查詢的深度上限，同時擋住 parent_id 成環 */
const MAX_DEPTH = 32;

/** 集合內每一頁由祖先連帶到的條件；父頁不在集合裡或成環視為排除 */
export function resolveAncestors(nodes: readonly VisibilityNode[]): Cascade {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const states = new Map<string, AncestorState>();
  const visiting = new Set<string>();

  const resolve = (node: VisibilityNode): AncestorState => {
    const known = states.get(node.id);
    if (known) return known;
    if (!node.parent_id) {
      states.set(node.id, OPEN);
      return OPEN;
    }
    const parent = byId.get(node.parent_id);
    if (!parent || visiting.has(node.id)) return EXCLUDED;
    visiting.add(node.id);
    const above = resolve(parent);
    visiting.delete(node.id);
    const meta = parseMetadata(parent.metadata);
    const state: AncestorState = {
      excluded: above.excluded || isExcludedRow(parent),
      locked: above.locked || isStaticallyLocked(meta),
      hidden: above.hidden || isHiddenMeta(meta),
    };
    states.set(node.id, state);
    return state;
  };

  for (const node of nodes) states.set(node.id, resolve(node));
  return states;
}

/**
 * 把祖先的條件套到列上：祖先已排除的列整列拿掉；祖先鎖定或隱藏的列在
 * metadata 補上與自己勾選相同的標記。不在 `cascade` 裡的列原樣保留。
 * 輸入的列不會被改動。
 */
export function applyCascade<T extends { id: string; metadata?: unknown }>(
  rows: readonly T[],
  cascade: Cascade
): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const state = cascade.get(row.id);
    if (state?.excluded) continue;
    if (!state || (!state.locked && !state.hidden)) {
      out.push(row);
      continue;
    }
    const own = parseMetadata(row.metadata);
    // 只是上層隱藏、自己的 metadata 又解析失敗：原樣保留。換成只帶隱藏標記
    // 的物件會讓原本因此讀不到的頁變成可讀。上層鎖定仍照樣套上。
    if (!own && typeof row.metadata === 'string' && !state.locked) {
      out.push(row);
      continue;
    }
    const meta: Dict = {
      ...(own ?? {}),
      ...(state.locked ? { locked: true } : {}),
      ...(state.hidden ? { hidden: true } : {}),
    };
    out.push({
      ...row,
      metadata: typeof row.metadata === 'string' ? JSON.stringify(meta) : meta,
    });
  }
  return out;
}

/** 列集合本身含完整父子結構時使用 */
export function cascadeRows<T extends VisibilityNode>(rows: readonly T[]): T[] {
  return applyCascade(rows, resolveAncestors(rows));
}

const NODE_COLS = 'id, parent_id, status, deleted_at, metadata';

/** 整區（不指定則全站）的連帶條件；給只查葉子頁的端點用 */
export async function loadCascade(
  db: D1Database,
  area?: string
): Promise<Cascade> {
  const query = `SELECT ${NODE_COLS} FROM pages`;
  const statement = area
    ? db.prepare(`${query} WHERE area = ?`).bind(area)
    : db.prepare(query);
  const { results } = await statement.all<VisibilityNode>();
  return resolveAncestors(results || []);
}

/** 單一頁面的連帶條件，一次查詢取回整條祖先鏈；頁面不存在時回空集合 */
export async function loadPageCascade(
  db: D1Database,
  id: string
): Promise<Cascade> {
  const { results } = await db
    .prepare(
      `WITH RECURSIVE chain(id, parent_id, status, deleted_at, metadata, level) AS (
         SELECT ${NODE_COLS}, 0 FROM pages WHERE id = ?
         UNION ALL
         SELECT p.id, p.parent_id, p.status, p.deleted_at, p.metadata, c.level + 1
         FROM pages p JOIN chain c ON p.id = c.parent_id
         WHERE c.level < ${MAX_DEPTH}
       )
       SELECT ${NODE_COLS} FROM chain`
    )
    .bind(id)
    .all<VisibilityNode>();
  return resolveAncestors(results || []);
}

// ===== 存根 =====

/**
 * 存根保留的 metadata 鍵——只留前端判斷「鎖著、怎麼鎖、在進度鏈哪裡」
 * 需要的結構欄位：
 * - locked / hidden：鎖定與列表語意
 * - gate 與平鋪的 requiresFlags / pristineOnly / alwaysLocked：鎖定分類
 *   （getLockKind 先求值 gate，再落到 static；拿掉會改變前端的鎖定呈現）
 * - progressPage / gateExempt：進度鏈與容器繼承的結構
 * - category（Echoes songType）、stack_style（Concepts 頁型）：決定
 *   前端走哪套判定，本身不是內容
 *
 * 標題、內文、音檔、圖片、spoilerRevisions、entityKey／storyKey、
 * 封面、說明等一律不留。
 */
const STUB_METADATA_KEYS = [
  'locked',
  'hidden',
  'gate',
  'requiresFlags',
  'pristineOnly',
  'alwaysLocked',
  'progressPage',
  'gateExempt',
  'category',
  'stack_style',
] as const;

export function stubMetadata(meta: Dict): Dict {
  const out: Dict = {};
  for (const key of STUB_METADATA_KEYS) {
    if (key in meta) out[key] = meta[key];
  }
  out.redacted = true;
  return out;
}

// ===== 快取 =====

/**
 * 依讀者身分決定的快取標頭。
 *
 * 同一個 URL 對管理員與訪客的回應不同：管理員回應一律 `private, no-store`
 * （絕不進任何共用快取），公開回應加 `Vary: Authorization`，讓瀏覽器
 * 不會把未認證的快取副本回給帶認證的請求。
 */
export function viewerCacheHeaders(
  admin: boolean,
  cacheablePublic = true
): Record<string, string> {
  if (admin) {
    return { 'Cache-Control': 'private, no-store', Vary: 'Authorization' };
  }
  return cacheablePublic
    ? {
        'Cache-Control':
          'public, s-maxage=60, max-age=10, stale-while-revalidate=300',
        Vary: 'Authorization',
      }
    : { Vary: 'Authorization' };
}

// ===== 回應形狀轉換 =====

/**
 * 頁面存根：保留結構欄位（id／area／slug／parentId／depth／pageType／
 * sortOrder／status／時間戳）與 stubMetadata，title 清空、content 清空、
 * 同步追蹤欄位（sourceFile／baseContentHash）不外流。
 *
 * ⚠️ id 與 slug 無法剝除：進度鏈旗標 `completed:<id>`、父子結構都靠它，
 * 而 slug 常即歌名／畫廊名——這是存根已知的殘留洩漏面。
 */
export function stubPage<
  T extends {
    title: string;
    content: unknown;
    metadata: Record<string, unknown>;
    sourceFile: string | null;
    baseContentHash: string | null;
  },
>(page: T): T {
  return {
    ...page,
    title: '',
    content: [],
    sourceFile: null,
    baseContentHash: null,
    metadata: stubMetadata(page.metadata),
  };
}

/** 樹節點／列表項的 metadata 與 title：靜態鎖 → 存根，否則原樣 */
export function publicNodeFields(
  title: string,
  meta: Dict
): { title: string; metadata: Dict } {
  return isStaticallyLocked(meta)
    ? { title: '', metadata: stubMetadata(meta) }
    : { title, metadata: publicNarrationMeta(meta) };
}
