import { collectAssetRefs } from './assets';
import { requireJwtOrApiToken } from './auth';
import { isLobbyToken } from './lobby-token';
import { parseNarration } from './narration-keys';
import type { Env, JwtPayload, UpsertPageRequest } from './types';

/**
 * 頁面版本紀錄（編輯器「版本紀錄」P0 後端骨幹）。
 *
 * 設計：`docs/agent/EDITOR_VERSION_HISTORY_DESIGN.md`。
 * - 快照鏡像 `pages` 分欄存在 D1 `page_versions`，由伺服器在各寫入點掛鉤產生。
 * - `recordPageVersions` 以「讀寫入後現況列 → 算 hash → 與最新版相同就略過」
 *   為準，漏接寫入點的後果只是 drift，不是壞資料。
 * - 版本寫入失敗不得讓存檔失敗：寫入點一律走 `*Safe` 包裝。
 * - 復原走 `upsertPage`（由呼叫端注入，避免與 index.ts 循環依賴），
 *   key 唯一性、旗標註冊、互聯索引重建全部沿用。
 */

// ===== 產品參數（集中於此） =====

/** 未命名版本每頁保留筆數；已命名版本不計入 */
export const VERSION_KEEP_UNNAMED = 30;
/** 每頁已命名版本上限 */
export const VERSION_MAX_NAMED = 50;
/**
 * 同人同來源的未命名版本就地合併的窗口。以被合併版本的 created_at 起算
 * （絕對窗口，合併不會延長它），超過就新增版本；連續存檔因此最多把
 * 一個版本疊寫 10 分鐘。
 */
export const VERSION_MERGE_WINDOW_MS = 10 * 60 * 1000;
/** 版本名稱長度上限（去頭尾空白後） */
export const VERSION_NAME_MAX = 60;
/** 頁面第一個版本（Base）的預設名稱 */
export const BASE_VERSION_NAME = 'Base';
/** 版本備註長度上限 */
export const VERSION_NOTE_MAX = 200;
/** 單版素材檢查最多 head 的不重複 key 數 */
const ASSET_CHECK_LIMIT = 200;
/** D1 單句 bind 上限為 100，IN 清單分批 */
const IN_CHUNK = 40;

/** 大廳權杖可操作版本的區塊；與 lobby-token.ts 的 UEP_AREAS 一致 */
const LOBBY_VERSION_AREAS: ReadonlySet<string> = new Set([
  'history',
  'echoes',
  'visuals',
  'concepts',
  'storage',
]);

export type VersionSource =
  | 'editor'
  | 'patch'
  | 'sync'
  | 'restore'
  | 'flag-rename'
  | 'manual'
  | 'pre-restore'
  | 'baseline';

export interface VersionContext {
  source: VersionSource;
  actor: string;
  note?: string;
  /** 一律新增，不與最新版合併（手動建立版本用） */
  noMerge?: boolean;
  /** 新增版本時直接命名（僅新增路徑使用） */
  name?: string;
  /** 新增版本時直接設為 Base（僅 baseline 補種使用，須同時帶 name） */
  isBase?: boolean;
}

export interface VersionRef {
  id: number;
  seq: number;
  /** created＝新增；merged＝就地覆寫最新版；unchanged＝與最新版相同而略過 */
  status: 'created' | 'merged' | 'unchanged';
}

/** 從授權 payload 推導版本的來源與操作者 */
export function versionActorFromPayload(payload: JwtPayload): {
  actor: string;
  source: 'editor' | 'sync';
} {
  if (payload.sub === 'cli') return { actor: 'cli', source: 'sync' };
  if (payload.sub === 'lobby') return { actor: 'lobby', source: 'editor' };
  return {
    actor: `admin:${payload.display_name || payload.sub}`,
    source: 'editor',
  };
}

// ===== hash 與快照 =====

/** 物件 key 排序後序列化，讓 hash 不受鍵順序影響 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function parseJson(raw: string | null | undefined, fallback: unknown): unknown {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** 對 (title, content, metadata) 取 SHA-256（hex） */
export async function computePageContentHash(
  title: string,
  content: string,
  metadata: string
): Promise<string> {
  const text = stableStringify({
    title: title ?? '',
    content: parseJson(content, []),
    metadata: parseJson(metadata, {}),
  });
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** 只含內文的雜湊；判斷掛上音檔後內文有沒有改過 */
export function computeContentOnlyHash(content: string): Promise<string> {
  return computePageContentHash('', content, '{}');
}

interface SnapshotRow {
  id: string;
  title: string;
  content: string;
  metadata: string;
  page_type: string | null;
  parent_id: string | null;
  depth: number | null;
}

interface LatestVersionRow {
  id: number;
  page_id: string;
  seq: number;
  content_hash: string;
  name: string | null;
  source: string;
  actor: string;
  created_at: string;
  updated_at: string;
}

function extractAssetKeys(content: string, metadata: string): string[] {
  const refs = collectAssetRefs({
    content: parseJson(content, []),
    metadata: parseJson(metadata, {}),
  });
  return [...new Set(refs.map((r) => r.key))].sort();
}

function sizeOf(row: SnapshotRow): number {
  const enc = new TextEncoder();
  return (
    enc.encode(row.title ?? '').length +
    enc.encode(row.content ?? '').length +
    enc.encode(row.metadata ?? '').length
  );
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

const SNAPSHOT_COLUMNS =
  'id, title, content, metadata, page_type, parent_id, depth';

const INSERT_SQL = `INSERT INTO page_versions
  (page_id, seq, title, content, metadata, page_type, parent_id, depth,
   content_hash, asset_keys, size_bytes, source, actor, name, note,
   created_at, updated_at, is_base)
  VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM page_versions WHERE page_id = ?),
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  RETURNING id, seq`;

const TRIM_SQL = `DELETE FROM page_versions
  WHERE page_id = ? AND name IS NULL AND id NOT IN (
    SELECT id FROM page_versions WHERE page_id = ? AND name IS NULL
    ORDER BY seq DESC LIMIT ${VERSION_KEEP_UNNAMED}
  )`;

function insertStatement(
  db: D1Database,
  row: SnapshotRow,
  hash: string,
  ctx: VersionContext,
  now: string
): D1PreparedStatement {
  return db
    .prepare(INSERT_SQL)
    .bind(
      row.id,
      row.id,
      row.title ?? '',
      row.content ?? '[]',
      row.metadata ?? '{}',
      row.page_type,
      row.parent_id,
      row.depth,
      hash,
      JSON.stringify(extractAssetKeys(row.content, row.metadata)),
      sizeOf(row),
      ctx.source,
      ctx.actor,
      ctx.name ?? null,
      ctx.note ?? null,
      now,
      now,
      ctx.isBase ? 1 : 0
    );
}

async function loadSnapshotRows(
  db: D1Database,
  ids: string[]
): Promise<SnapshotRow[]> {
  const rows: SnapshotRow[] = [];
  for (const part of chunk(ids, IN_CHUNK)) {
    const result = await db
      .prepare(
        `SELECT ${SNAPSHOT_COLUMNS} FROM pages WHERE id IN (${part.map(() => '?').join(',')})`
      )
      .bind(...part)
      .all<SnapshotRow>();
    rows.push(...(result.results || []));
  }
  return rows;
}

async function loadLatestVersions(
  db: D1Database,
  ids: string[]
): Promise<Map<string, LatestVersionRow>> {
  const map = new Map<string, LatestVersionRow>();
  for (const part of chunk(ids, IN_CHUNK)) {
    const result = await db
      .prepare(
        `SELECT v.id, v.page_id, v.seq, v.content_hash, v.name, v.source, v.actor, v.created_at, v.updated_at
         FROM page_versions v
         WHERE v.page_id IN (${part.map(() => '?').join(',')})
           AND v.seq = (SELECT MAX(seq) FROM page_versions WHERE page_id = v.page_id)`
      )
      .bind(...part)
      .all<LatestVersionRow>();
    for (const row of result.results || []) map.set(row.page_id, row);
  }
  return map;
}

// ===== 寫入：建立／合併版本 =====

/**
 * 寫入點完成後呼叫：把這些頁面的現況存成版本。
 *
 * 逐頁判斷：hash 與最新版相同 → 略過；最新版符合合併條件 → 就地覆寫；
 * 否則新增並淘汰超出 30 筆的未命名舊版。同一批的寫入走單一 `db.batch`
 * （交易），撞到 `UNIQUE(page_id, seq)` 時整批重試一次。
 * 不存在的頁面 id 直接略過。
 */
export async function recordPageVersions(
  db: D1Database,
  pageIds: string[],
  ctx: VersionContext
): Promise<Map<string, VersionRef>> {
  const refs = new Map<string, VersionRef>();
  const ids = [...new Set(pageIds)];

  for (const part of chunk(ids, IN_CHUNK)) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const partRefs = await recordChunk(db, part, ctx);
        for (const [id, ref] of partRefs) refs.set(id, ref);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError !== undefined) throw lastError;
  }
  return refs;
}

async function recordChunk(
  db: D1Database,
  ids: string[],
  ctx: VersionContext
): Promise<Map<string, VersionRef>> {
  const rows = await loadSnapshotRows(db, ids);
  const latest = await loadLatestVersions(db, ids);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();

  const refs = new Map<string, VersionRef>();
  const statements: D1PreparedStatement[] = [];
  /** statements 內 INSERT 的位置 → 頁面 id，用來對應 RETURNING 結果 */
  const insertAt = new Map<number, string>();
  const canMerge = ctx.source !== 'restore' && !ctx.noMerge;

  for (const row of rows) {
    const hash = await computePageContentHash(
      row.title,
      row.content,
      row.metadata
    );
    const prev = latest.get(row.id);

    if (prev && prev.content_hash === hash) {
      refs.set(row.id, { id: prev.id, seq: prev.seq, status: 'unchanged' });
      continue;
    }

    const mergeable =
      canMerge &&
      prev !== undefined &&
      prev.name === null &&
      prev.source === ctx.source &&
      prev.actor === ctx.actor &&
      nowMs - Date.parse(prev.created_at) < VERSION_MERGE_WINDOW_MS &&
      nowMs - Date.parse(prev.created_at) >= 0;

    if (mergeable && prev) {
      statements.push(
        db
          .prepare(
            `UPDATE page_versions SET title = ?, content = ?, metadata = ?,
               page_type = ?, parent_id = ?, depth = ?, content_hash = ?,
               asset_keys = ?, size_bytes = ?, updated_at = ?
             WHERE id = ?`
          )
          .bind(
            row.title ?? '',
            row.content ?? '[]',
            row.metadata ?? '{}',
            row.page_type,
            row.parent_id,
            row.depth,
            hash,
            JSON.stringify(extractAssetKeys(row.content, row.metadata)),
            sizeOf(row),
            now,
            prev.id
          )
      );
      refs.set(row.id, { id: prev.id, seq: prev.seq, status: 'merged' });
      continue;
    }

    insertAt.set(statements.length, row.id);
    // 頁面的第一個版本（任何來源）就是 Base
    const insertCtx: VersionContext = prev
      ? ctx
      : { ...ctx, name: ctx.name ?? BASE_VERSION_NAME, isBase: true };
    statements.push(insertStatement(db, row, hash, insertCtx, now));
    statements.push(db.prepare(TRIM_SQL).bind(row.id, row.id));
  }

  if (statements.length === 0) return refs;
  const results = await db.batch(statements);
  for (const [index, pageId] of insertAt) {
    const returned = results[index]?.results?.[0] as
      | { id: number; seq: number }
      | undefined;
    if (!returned) throw new Error(`版本寫入沒有回傳 id（${pageId}）`);
    refs.set(pageId, {
      id: returned.id,
      seq: returned.seq,
      status: 'created',
    });
  }
  return refs;
}

/** 單頁版本；失敗只記錄並回 null，不影響存檔 */
export async function recordPageVersionSafe(
  db: D1Database,
  pageId: string,
  ctx: VersionContext
): Promise<{ id: number; seq: number } | null> {
  try {
    const ref = (await recordPageVersions(db, [pageId], ctx)).get(pageId);
    return ref ? { id: ref.id, seq: ref.seq } : null;
  } catch (error) {
    console.error(`[page-versions] 版本寫入失敗 ${pageId}:`, error);
    return null;
  }
}

/** 批次版本；失敗只記錄，不影響呼叫端 */
export async function recordPageVersionsSafe(
  db: D1Database,
  pageIds: string[],
  ctx: VersionContext
): Promise<void> {
  try {
    await recordPageVersions(db, pageIds, ctx);
  } catch (error) {
    console.error('[page-versions] 批次版本寫入失敗:', error);
  }
}

/**
 * 寫入「之前」呼叫：尚無任何版本的既有頁面，先把舊內容存成 seq=1
 * （source `baseline`，同時是該頁的 Base 版本），讓第一次存檔就有得比。
 * 頁面不存在或已有版本則略過。
 */
export async function seedBaselineVersions(
  db: D1Database,
  pageIds: string[]
): Promise<void> {
  const ids = [...new Set(pageIds)];
  for (const part of chunk(ids, IN_CHUNK)) {
    const result = await db
      .prepare(
        `SELECT ${SNAPSHOT_COLUMNS.split(', ')
          .map((c) => `p.${c}`)
          .join(', ')}
         FROM pages p
         WHERE p.id IN (${part.map(() => '?').join(',')})
           AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = p.id)`
      )
      .bind(...part)
      .all<SnapshotRow>();
    const rows = result.results || [];
    if (rows.length === 0) continue;
    const now = new Date().toISOString();
    const statements: D1PreparedStatement[] = [];
    for (const row of rows) {
      const hash = await computePageContentHash(
        row.title,
        row.content,
        row.metadata
      );
      statements.push(
        insertStatement(
          db,
          row,
          hash,
          {
            source: 'baseline',
            actor: '',
            name: BASE_VERSION_NAME,
            isBase: true,
          },
          now
        )
      );
    }
    await db.batch(statements);
  }
}

export async function seedBaselineVersionsSafe(
  db: D1Database,
  pageIds: string[]
): Promise<void> {
  try {
    await seedBaselineVersions(db, pageIds);
  } catch (error) {
    console.error('[page-versions] baseline 版本寫入失敗:', error);
  }
}

// ===== 清理與 rename 同步 =====

/** 硬刪除頁面後清掉沒有對應頁面的版本（命名版本不豁免） */
export async function purgeOrphanVersions(db: D1Database): Promise<number> {
  const result = await db
    .prepare(
      'DELETE FROM page_versions WHERE page_id NOT IN (SELECT id FROM pages)'
    )
    .run();
  return result.meta?.changes ?? 0;
}

// ===== 素材 key 置換（renameAsset、版本快照改寫、復原共用） =====

/** 固定三種形狀（原樣、逐段編碼、整串編碼），新舊 key 依序一一對應 */
function encodedVariants(key: string): string[] {
  return [
    key,
    key.split('/').map(encodeURIComponent).join('/'),
    encodeURIComponent(key),
  ];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 素材 key 是否為安全的相對路徑：不得有空段、`.`、`..` */
export function isSafeAssetKey(key: string): boolean {
  if (!/^(images|audio|files|narration)\//.test(key)) return false;
  return key
    .split('/')
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * 對 JSON 內所有字串值置換素材 key，只認兩種形狀：
 * - 裸 key：整個字串值與舊 key 完全相等
 * - URL：`/api/assets/<key>`，key 後須是空白、引號、`<>\?#)` 或字串結尾
 *   （避免 `a.png` 誤改 `a.png.bak`、`old-audio/a.mp3` 這類子字串）
 * 兩者都涵蓋 URL 編碼形狀。所有項目以原字串單次同時置換，
 * `{a→b, b→c}` 不會連跳。
 */
export function applyAssetRemap(
  value: unknown,
  remap: Record<string, string>
): unknown {
  const entries = Object.entries(remap).filter(([from, to]) => from !== to);
  if (entries.length === 0) return value;

  const bare = new Map<string, string>();
  const urls = new Map<string, string>();
  for (const [from, to] of entries) {
    const oldForms = encodedVariants(from);
    const newForms = encodedVariants(to);
    oldForms.forEach((form, i) => {
      if (!bare.has(form)) bare.set(form, newForms[i]);
      const url = `/api/assets/${form}`;
      if (!urls.has(url)) urls.set(url, `/api/assets/${newForms[i]}`);
    });
  }
  const urlRegex = new RegExp(
    `(?:${[...urls.keys()]
      .sort((x, y) => y.length - x.length)
      .map(escapeRegExp)
      .join('|')})(?=[\\s"'<>\\\\?#)]|$)`,
    'g'
  );

  const remapString = (text: string): string => {
    const exact = bare.get(text);
    if (exact !== undefined) return exact;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        const next = JSON.stringify(walk(parsed));
        // 僅在確實有改動時才重新序列化，保留原字串的排版
        return next !== JSON.stringify(parsed) ? next : text;
      } catch {
        // 不是 JSON，照一般字串處理
      }
    }
    return text.replace(urlRegex, (match) => urls.get(match) ?? match);
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return remapString(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node as Record<string, unknown>).map(([k, v]) => [
          k,
          walk(v),
        ])
      );
    }
    return node;
  };
  return walk(value);
}

/**
 * 對 pages／page_versions 儲存的 JSON 文字（content 或 metadata）置換素材 key。
 * 解析失敗時當作純文字處理；沒有任何改動時原樣回傳。
 */
export function remapStoredJson(
  raw: string,
  remap: Record<string, string>
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return applyAssetRemap(raw, remap) as string;
  }
  const next = JSON.stringify(applyAssetRemap(parsed, remap));
  return next === JSON.stringify(parsed) ? raw : next;
}

/** `instr` 預篩用：舊 key 的三種形狀 */
export function assetKeyForms(key: string): string[] {
  return [...new Set(encodedVariants(key))];
}

/**
 * `renameAsset` 後把版本快照內的舊 key 改寫成新 key，避免 rename 之後
 * 所有舊版都誤報「素材遺失」。改寫規則與現行頁面完全相同
 * （`applyAssetRemap`），改寫後重算 asset_keys 與 content_hash。
 * 回傳被改寫的版本數。
 */
export async function rewriteVersionAssetKey(
  db: D1Database,
  oldKey: string,
  newKey: string
): Promise<number> {
  // 預篩與現行頁面端相同：對 content／metadata 以三種形狀 instr，
  // 不依賴 asset_keys（衍生欄位，擷取規則一旦有落差就會漏選）
  const forms = assetKeyForms(oldKey);
  const where = forms
    .map(
      (_, i) =>
        `instr(content, ?${i + 1}) > 0 OR instr(metadata, ?${i + 1}) > 0`
    )
    .join(' OR ');
  const result = await db
    .prepare(
      `SELECT id, title, content, metadata FROM page_versions WHERE ${where}`
    )
    .bind(...forms)
    .all<{ id: number; title: string; content: string; metadata: string }>();

  const remap = { [oldKey]: newKey };
  const statements: D1PreparedStatement[] = [];
  for (const row of result.results || []) {
    const content = remapStoredJson(row.content ?? '', remap);
    const metadata = remapStoredJson(row.metadata ?? '', remap);
    if (content === row.content && metadata === row.metadata) continue;
    const hash = await computePageContentHash(row.title, content, metadata);
    statements.push(
      db
        .prepare(
          `UPDATE page_versions SET content = ?, metadata = ?, content_hash = ?,
             asset_keys = ?, size_bytes = ? WHERE id = ?`
        )
        .bind(
          content,
          metadata,
          hash,
          JSON.stringify(extractAssetKeys(content, metadata)),
          sizeOf({
            id: '',
            title: row.title,
            content,
            metadata,
            page_type: null,
            parent_id: null,
            depth: null,
          }),
          row.id
        )
    );
  }
  for (const part of chunk(statements, 50)) await db.batch(part);
  return statements.length;
}

// ===== HTTP 路由 =====

type UpsertPageFn = (
  area: string,
  slug: string,
  body: UpsertPageRequest,
  db: D1Database,
  cors: Record<string, string>,
  versionOpts?: { source: VersionSource; actor: string; note?: string }
) => Promise<Response>;

interface RouteDeps {
  upsertPage: UpsertPageFn;
}

function json(
  data: Record<string, unknown>,
  status: number,
  cors: Record<string, string>
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...cors,
      'Content-Type': 'application/json',
      'Cache-Control': 'private, no-store',
    },
  });
}

function areaOf(pageId: string): string {
  const slash = pageId.indexOf('/');
  return slash === -1 ? pageId : pageId.slice(0, slash);
}

interface VersionRow {
  id: number;
  page_id: string;
  seq: number;
  title: string;
  content: string;
  metadata: string;
  page_type: string | null;
  parent_id: string | null;
  depth: number | null;
  content_hash: string;
  asset_keys: string;
  size_bytes: number;
  source: string;
  actor: string;
  name: string | null;
  note: string | null;
  is_base: number;
  created_at: string;
  updated_at: string;
}

function summarize(row: VersionRow) {
  return {
    id: row.id,
    seq: row.seq,
    name: row.name,
    note: row.note,
    isBase: row.is_base === 1,
    source: row.source,
    actor: row.actor,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 回 null 代表名稱有效；字串為錯誤訊息 */
function validateName(raw: unknown): { name: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'name 必須是字串' };
  const name = raw.trim();
  if (name.length < 1 || name.length > VERSION_NAME_MAX) {
    return { error: `name 長度須為 1–${VERSION_NAME_MAX} 字` };
  }
  return { name };
}

async function countNamed(db: D1Database, pageId: string): Promise<number> {
  const row = await db
    .prepare(
      'SELECT COUNT(*) AS n FROM page_versions WHERE page_id = ? AND name IS NOT NULL'
    )
    .bind(pageId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

const NAMED_CAP_ERROR = `已命名版本達上限（${VERSION_MAX_NAMED}），請先取消命名舊版本`;

/**
 * `/api/page-versions*` 路由。路徑不符回 null，交給後續路由。
 * 所有端點都要求寫入等級授權（JWT／API_TOKEN／LOBBY_TOKEN），
 * 沒有任何公開讀取；大廳權杖另限 UEP 區塊的頁面。
 */
export async function handlePageVersionRoutes(
  path: string,
  method: string,
  request: Request,
  env: Env,
  cors: Record<string, string>,
  deps: RouteDeps
): Promise<Response | null> {
  const listOrCreate = path === '/api/page-versions';
  const detailMatch = path.match(/^\/api\/page-versions\/(\d+)$/);
  const restoreMatch = path.match(/^\/api\/page-versions\/(\d+)\/restore$/);
  if (!listOrCreate && !detailMatch && !restoreMatch) return null;

  const allowed =
    (listOrCreate && (method === 'GET' || method === 'POST')) ||
    (detailMatch && (method === 'GET' || method === 'PATCH')) ||
    (restoreMatch && method === 'POST');
  if (!allowed) {
    return json({ ok: false, error: 'Method not allowed' }, 405, cors);
  }

  const payload = await requireJwtOrApiToken(request, env);
  if (!payload) return json({ ok: false, error: 'Unauthorized' }, 401, cors);
  const lobby = isLobbyToken(request, env);
  const { actor } = versionActorFromPayload(payload);
  const db = env.CONTENT_DB;

  const forbidden = () =>
    json({ ok: false, error: 'Forbidden: area not in lobby scope' }, 403, cors);
  const areaDenied = (pageId: string) =>
    lobby && !LOBBY_VERSION_AREAS.has(areaOf(pageId));

  if (listOrCreate && method === 'GET') {
    const pageId = new URL(request.url).searchParams.get('page');
    if (!pageId) {
      return json({ ok: false, error: 'page 參數必填' }, 400, cors);
    }
    if (areaDenied(pageId)) return forbidden();
    const withBodyHash =
      new URL(request.url).searchParams.get('bodyHash') === '1';
    return listVersions(db, pageId, cors, withBodyHash);
  }

  if (listOrCreate && method === 'POST') {
    let body: { page?: unknown; name?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ ok: false, error: 'Invalid JSON body' }, 400, cors);
    }
    if (typeof body?.page !== 'string' || !body.page) {
      return json({ ok: false, error: 'page 必填' }, 400, cors);
    }
    if (areaDenied(body.page)) return forbidden();
    return createVersion(db, body.page, body.name, actor, cors);
  }

  if (detailMatch) {
    const id = Number(detailMatch[1]);
    const row = await db
      .prepare('SELECT * FROM page_versions WHERE id = ?')
      .bind(id)
      .first<VersionRow>();
    if (!row) return json({ ok: false, error: 'Version not found' }, 404, cors);
    if (areaDenied(row.page_id)) return forbidden();
    if (method === 'GET') return versionDetail(env, row, cors);
    return patchVersion(db, row, request, cors);
  }

  // restoreMatch：POST /api/page-versions/:id/restore
  const id = Number(restoreMatch![1]);
  const row = await db
    .prepare('SELECT * FROM page_versions WHERE id = ?')
    .bind(id)
    .first<VersionRow>();
  if (!row) return json({ ok: false, error: 'Version not found' }, 404, cors);
  if (areaDenied(row.page_id)) return forbidden();
  return restoreVersion(db, row, request, actor, cors, deps);
}

async function listVersions(
  db: D1Database,
  pageId: string,
  cors: Record<string, string>,
  /** 附上現況與各命名版本的「只算內文」雜湊 */
  withBodyHash = false
): Promise<Response> {
  const page = await db
    .prepare(
      'SELECT title, content, metadata, deleted_at FROM pages WHERE id = ?'
    )
    .bind(pageId)
    .first<{
      title: string;
      content: string;
      metadata: string;
      deleted_at: string | null;
    }>();
  if (!page) return json({ ok: false, error: 'Page not found' }, 404, cors);

  const liveHash = await computePageContentHash(
    page.title,
    page.content,
    page.metadata
  );
  const selectVersions = () =>
    db
      .prepare(
        `SELECT id, page_id, seq, content_hash, size_bytes, source, actor, name,
                note, is_base, created_at, updated_at
         FROM page_versions WHERE page_id = ?
         ORDER BY is_base DESC, (name IS NULL), seq DESC`
      )
      .bind(pageId)
      .all<VersionRow>();
  let rows = (await selectVersions()).results || [];
  // 尚無任何版本的頁面：以現況建立 baseline（同時是 Base），讓第一次開啟就有可比對的基準
  if (rows.length === 0 && page.deleted_at === null) {
    await seedBaselineVersionsSafe(db, [pageId]);
    rows = (await selectVersions()).results || [];
  }

  const latest = rows.reduce<VersionRow | null>(
    (best, row) => (best === null || row.seq > best.seq ? row : best),
    null
  );
  const named = rows.filter((r) => r.name !== null).length;

  const bodyHashes = new Map<number, string>();
  if (withBodyHash) {
    const result = await db
      .prepare(
        'SELECT id, content FROM page_versions WHERE page_id = ? AND name IS NOT NULL'
      )
      .bind(pageId)
      .all<{ id: number; content: string }>();
    for (const row of result.results || []) {
      bodyHashes.set(row.id, await computeContentOnlyHash(row.content));
    }
  }

  return json(
    {
      ok: true,
      data: {
        pageId,
        deleted: page.deleted_at !== null,
        liveHash,
        // 最新版本不等於現況：存在未被任何寫入點記錄的變更；尚無版本不算 drift
        drift: latest !== null && latest.content_hash !== liveHash,
        counts: { unnamed: rows.length - named, named },
        ...(withBodyHash
          ? { liveBodyHash: await computeContentOnlyHash(page.content) }
          : {}),
        versions: rows.map((row) => ({
          ...summarize(row),
          bodyHash: bodyHashes.get(row.id),
          isCurrent:
            latest !== null &&
            row.id === latest.id &&
            row.content_hash === liveHash,
        })),
      },
    },
    200,
    cors
  );
}

async function versionDetail(
  env: Env,
  row: VersionRow,
  cors: Record<string, string>
): Promise<Response> {
  const content = parseJson(row.content, []);
  const metadata = parseJson(row.metadata, {});
  const refs = collectAssetRefs({ content, metadata });
  const uniqueKeys = [...new Set(refs.map((r) => r.key))];
  const checked = uniqueKeys.slice(0, ASSET_CHECK_LIMIT);
  const truncated = uniqueKeys.length > checked.length;

  const exists = new Map<string, boolean>();
  for (const part of chunk(checked, 20)) {
    await Promise.all(
      part.map(async (key) => {
        try {
          exists.set(key, (await env.ASSETS_BUCKET.head(key)) !== null);
        } catch {
          // head 失敗當作無法確認，不當作遺失
        }
      })
    );
  }

  const missing = checked.filter((key) => exists.get(key) === false);
  const deletedAt = new Map<string, string>();
  for (const part of chunk(missing, IN_CHUNK)) {
    const result = await env.CONTENT_DB.prepare(
      `SELECT key, deleted_at FROM deleted_assets WHERE key IN (${part.map(() => '?').join(',')})`
    )
      .bind(...part)
      .all<{ key: string; deleted_at: string }>();
    for (const r of result.results || []) deletedAt.set(r.key, r.deleted_at);
  }

  const live = await env.CONTENT_DB.prepare(
    'SELECT title, content, metadata FROM pages WHERE id = ?'
  )
    .bind(row.page_id)
    .first<{ title: string; content: string; metadata: string }>();
  const liveHash = live
    ? await computePageContentHash(live.title, live.content, live.metadata)
    : null;

  return json(
    {
      ok: true,
      data: {
        ...summarize(row),
        pageId: row.page_id,
        contentHash: row.content_hash,
        liveHash,
        snapshot: {
          title: row.title,
          content,
          metadata,
          pageType: row.page_type,
          parentId: row.parent_id,
          depth: row.depth,
        },
        assets: refs.map((ref) => {
          const known = exists.get(ref.key);
          return {
            key: ref.key,
            path: ref.path,
            // null＝未檢查（超過上限或 head 失敗），UI 不應標為遺失
            exists: known === undefined ? null : known,
            ...(known === false && deletedAt.has(ref.key)
              ? { deletedAt: deletedAt.get(ref.key) }
              : {}),
          };
        }),
        assetsTruncated: truncated,
      },
    },
    200,
    cors
  );
}

async function createVersion(
  db: D1Database,
  pageId: string,
  rawName: unknown,
  actor: string,
  cors: Record<string, string>
): Promise<Response> {
  let name: string | undefined;
  if (rawName !== undefined && rawName !== null) {
    const checked = validateName(rawName);
    if ('error' in checked) {
      return json({ ok: false, error: checked.error }, 400, cors);
    }
    name = checked.name;
  }

  const exists = await db
    .prepare('SELECT id FROM pages WHERE id = ?')
    .bind(pageId)
    .first();
  if (!exists) return json({ ok: false, error: 'Page not found' }, 404, cors);

  await seedBaselineVersions(db, [pageId]);

  // 現況與最新版相同時只是替最新版命名（已命名的不增加命名數），
  // 否則會新增一個命名版本；只有後者或「為未命名版本命名」才檢查上限
  if (name !== undefined) {
    const live = await db
      .prepare('SELECT title, content, metadata FROM pages WHERE id = ?')
      .bind(pageId)
      .first<{ title: string; content: string; metadata: string }>();
    const latest = (await loadLatestVersions(db, [pageId])).get(pageId);
    const liveHash = live
      ? await computePageContentHash(live.title, live.content, live.metadata)
      : null;
    const renamesLatest =
      latest !== undefined && latest.content_hash === liveHash;
    const addsNamed = renamesLatest ? latest.name === null : true;
    if (addsNamed && (await countNamed(db, pageId)) >= VERSION_MAX_NAMED) {
      return json({ ok: false, error: NAMED_CAP_ERROR }, 409, cors);
    }
  }

  const refs = await recordPageVersions(db, [pageId], {
    source: 'manual',
    actor,
    noMerge: true,
    name,
  });
  const ref = refs.get(pageId);
  if (!ref) return json({ ok: false, error: 'Page not found' }, 404, cors);

  // 現況與最新版相同：不新增，直接替該版命名
  if (ref.status === 'unchanged' && name !== undefined) {
    await db
      .prepare('UPDATE page_versions SET name = ? WHERE id = ?')
      .bind(name, ref.id)
      .run();
  }

  const row = await db
    .prepare('SELECT * FROM page_versions WHERE id = ?')
    .bind(ref.id)
    .first<VersionRow>();
  return json(
    {
      ok: true,
      data: { ...(row ? summarize(row) : { id: ref.id, seq: ref.seq }) },
      created: ref.status === 'created',
    },
    ref.status === 'created' ? 201 : 200,
    cors
  );
}

/** 頁面現行的音檔是否指向這一版 */
async function holdsNarration(
  db: D1Database,
  row: VersionRow
): Promise<boolean> {
  const page = await db
    .prepare('SELECT metadata FROM pages WHERE id = ?')
    .bind(row.page_id)
    .first<{ metadata: string }>();
  const meta = parseJson(page?.metadata, {}) as { narration?: unknown } | null;
  const version = parseNarration(meta?.narration)?.version;
  return version?.id === row.id && version.seq === row.seq;
}

async function patchVersion(
  db: D1Database,
  row: VersionRow,
  request: Request,
  cors: Record<string, string>
): Promise<Response> {
  let body: { name?: unknown; note?: unknown; base?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400, cors);
  }
  if (!body || typeof body !== 'object') {
    return json({ ok: false, error: 'Body must be a JSON object' }, 400, cors);
  }
  const hasName = 'name' in body;
  const hasNote = 'note' in body;
  const hasBase = 'base' in body;
  if (!hasName && !hasNote && !hasBase) {
    return json(
      { ok: false, error: 'name、note 或 base 至少要帶一個' },
      400,
      cors
    );
  }
  // Base 只能「設定」不能直接取消：要換就把別的命名版本設為 Base
  if (hasBase && body.base !== true) {
    return json(
      { ok: false, error: 'base 只能設為 true；要換 Base 請改設其他版本' },
      400,
      cors
    );
  }
  const setBase = hasBase;

  let nextName: string | null = row.name;
  if (hasName) {
    if (body.name === null) {
      nextName = null;
    } else {
      const checked = validateName(body.name);
      if ('error' in checked) {
        return json({ ok: false, error: checked.error }, 400, cors);
      }
      nextName = checked.name;
    }
  }

  let nextNote: string | null = row.note;
  if (hasNote) {
    if (body.note === null) {
      nextNote = null;
    } else if (
      typeof body.note === 'string' &&
      body.note.length <= VERSION_NOTE_MAX
    ) {
      nextNote = body.note;
    } else {
      return json(
        {
          ok: false,
          error: `note 必須是不超過 ${VERSION_NOTE_MAX} 字的字串或 null`,
        },
        400,
        cors
      );
    }
  }

  if (row.is_base === 1 && nextName === null) {
    return json(
      {
        ok: false,
        code: 'base_locked',
        error: 'Base 版本不可取消命名；請先把其他命名版本設為 Base',
      },
      409,
      cors
    );
  }
  if (
    row.name !== null &&
    nextName === null &&
    (await holdsNarration(db, row))
  ) {
    return json(
      {
        ok: false,
        code: 'narration_locked',
        error: '這個版本掛著有聲書音檔；請先移除或替換音檔，再取消命名',
      },
      409,
      cors
    );
  }
  if (setBase && nextName === null) {
    return json(
      {
        ok: false,
        code: 'name_required',
        error: '未命名的版本設為 Base 時必須同時帶 name',
      },
      400,
      cors
    );
  }

  if (row.name === null && nextName !== null) {
    if ((await countNamed(db, row.page_id)) >= VERSION_MAX_NAMED) {
      return json({ ok: false, error: NAMED_CAP_ERROR }, 409, cors);
    }
  }

  const update = db
    .prepare(
      `UPDATE page_versions SET name = ?, note = ?${setBase ? ', is_base = 1' : ''} WHERE id = ?`
    )
    .bind(nextName, nextNote, row.id);
  if (setBase && row.is_base !== 1) {
    // 同一個 batch（交易）內先卸除舊 Base 再設定新的，唯一索引不會中途衝突
    await db.batch([
      db
        .prepare(
          'UPDATE page_versions SET is_base = 0 WHERE page_id = ? AND is_base = 1'
        )
        .bind(row.page_id),
      update,
    ]);
  } else {
    await update.run();
  }

  // 取消命名回到未命名池，可能立刻因超出 30 筆而被淘汰
  let evicted = false;
  if (row.name !== null && nextName === null) {
    await db.prepare(TRIM_SQL).bind(row.page_id, row.page_id).run();
    const still = await db
      .prepare('SELECT id FROM page_versions WHERE id = ?')
      .bind(row.id)
      .first();
    evicted = still === null;
  }

  return json(
    {
      ok: true,
      data: {
        id: row.id,
        seq: row.seq,
        name: nextName,
        note: nextNote,
        isBase: setBase || row.is_base === 1,
        evicted,
      },
    },
    200,
    cors
  );
}

async function restoreVersion(
  db: D1Database,
  row: VersionRow,
  request: Request,
  actor: string,
  cors: Record<string, string>,
  deps: RouteDeps
): Promise<Response> {
  let body: { expectedLiveHash?: unknown; assetRemap?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ ok: false, error: 'Invalid JSON body' }, 400, cors);
  }
  if (typeof body?.expectedLiveHash !== 'string' || !body.expectedLiveHash) {
    return json({ ok: false, error: 'expectedLiveHash 必填' }, 400, cors);
  }

  let remap: Record<string, string> = {};
  if (body.assetRemap !== undefined && body.assetRemap !== null) {
    const raw = body.assetRemap;
    const valid =
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      Object.keys(raw as object).length <= 500 &&
      Object.entries(raw as Record<string, unknown>).every(
        ([k, v]) =>
          typeof v === 'string' && isSafeAssetKey(k) && isSafeAssetKey(v)
      );
    if (!valid) {
      return json(
        { ok: false, error: 'assetRemap 必須是 {舊素材 key: 新素材 key} 物件' },
        400,
        cors
      );
    }
    remap = raw as Record<string, string>;
  }

  const live = await db
    .prepare(
      'SELECT title, content, metadata, deleted_at FROM pages WHERE id = ?'
    )
    .bind(row.page_id)
    .first<{
      title: string;
      content: string;
      metadata: string;
      deleted_at: string | null;
    }>();
  if (!live) return json({ ok: false, error: 'Page not found' }, 404, cors);
  if (live.deleted_at) {
    return json(
      {
        ok: false,
        code: 'page_deleted',
        error: '頁面已被刪除，無法復原版本',
      },
      409,
      cors
    );
  }

  const liveHash = await computePageContentHash(
    live.title,
    live.content,
    live.metadata
  );
  if (liveHash !== body.expectedLiveHash) {
    return json(
      {
        ok: false,
        code: 'live_changed',
        error: '頁面在這段期間被修改過，請重新整理後再確認復原',
        liveHash,
      },
      409,
      cors
    );
  }

  // 現況與最新版不同（有 drift）：先把現況存成版本，復原後才找得回來
  const latest = (await loadLatestVersions(db, [row.page_id])).get(row.page_id);
  if (!latest || latest.content_hash !== liveHash) {
    try {
      await recordPageVersions(db, [row.page_id], {
        source: 'pre-restore',
        actor,
        note: '復原前自動保存',
        noMerge: true,
      });
    } catch (error) {
      console.error('[page-versions] 復原前保存現況失敗:', error);
      return json(
        { ok: false, error: '復原前保存現況失敗，未執行復原' },
        500,
        cors
      );
    }
  }

  const content = applyAssetRemap(parseJson(row.content, []), remap);
  const metadata = applyAssetRemap(parseJson(row.metadata, {}), remap);
  const slash = row.page_id.indexOf('/');
  if (slash === -1) {
    return json({ ok: false, error: 'Invalid page id' }, 500, cors);
  }

  // 結構欄位（parentId／depth／pageType／sortOrder）刻意不還原：
  // 樹狀位置是結構操作，舊 parent 可能已被刪除
  return deps.upsertPage(
    row.page_id.slice(0, slash),
    row.page_id.slice(slash + 1),
    {
      title: row.title,
      content: content as UpsertPageRequest['content'],
      metadata: metadata as UpsertPageRequest['metadata'],
    },
    db,
    cors,
    { source: 'restore', actor, note: `復原自 #${row.seq}` }
  );
}
