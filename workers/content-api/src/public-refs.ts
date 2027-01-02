/**
 * 公開資產引用（`public_asset_refs`）：訪客看得到的頁面用到哪些檔案。
 *
 * 引用一律從「訪客實際會收到的回應」抽取。表裡查不到的 key 視為非公開。
 *
 * 保證的分工：
 * - 收回：資料庫 trigger（migration 0036、0037）在資料變更的同一個語句內刪掉
 *   相關 owner 的列，因此之後任何一步失敗都只會少放行。
 * - 重建：本模組。同一 owner 的刪除與寫入在同一個 batch，且只有在讀取後
 *   沒有新的失效（generation 未變）時才寫入。
 * - 信任：放行紀錄只有在 trigger 從清單清空後一直都在時才算數，見
 *   `public_refs_epoch`。
 *
 * 寫入路徑只重建變更的那幾頁；相依頁面由 backfill 補齊。
 */

import { collectAssetRefs } from './assets';
import { createGuestContext } from './guest-context';
import {
  guestPageBody,
  guestRefsFromRows,
  isReadableRow,
  NO_GATES,
  readableConceptsIds,
} from './guest-view';
import { isNarrationKey } from './narration-keys';
import type { Env, PageRow } from './types';
import { ALWAYS_PUBLIC_SQL, isGuestRestrictionEnabled } from './viewer-access';
import { loadCascade, type Cascade } from './visibility';

/** 資料變動時收回放行紀錄的 trigger（migration 0036、0037） */
export const REVOCATION_TRIGGERS = [
  'pages_public_refs_insert',
  'pages_public_refs_update',
  'pages_public_refs_delete',
  'homepage_public_refs_insert',
  'homepage_public_refs_update',
  'homepage_public_refs_delete',
] as const;

export interface RevocationStatus {
  ready: boolean;
  /** 缺少的 trigger 名稱；狀態列缺少時為 `public_refs_state` */
  missing: string[];
}

/**
 * 紀錄「清單上次清空時的 schema 位置」的表，由 migration 0036 在所有受監看
 * 物件之後建立。位置的意義見該檔。
 */
const EPOCH_TABLE = 'public_refs_epoch';
const WATCHED = [...REVOCATION_TRIGGERS, 'public_refs_state'];

/**
 * trigger 定義必須含有的片段。恆公開的 History 頁若不在例外清單裡，改它的
 * 內文不會收回相依頁面，缺少片段的舊定義視同沒有這個 trigger。
 */
const REQUIRED_SQL: Record<string, string> = {
  pages_public_refs_update: "NEW.slug NOT IN ('homepage', 'passage')",
};

/**
 * 同名物件掛在別的表上（例如表改名保留後另建新表），或定義是舊版，
 * 都等同不存在
 */
function isExpected(row: {
  name: string;
  type: string;
  tbl_name: string;
  sql: string | null;
}) {
  if (row.name === 'public_refs_state' || row.name === EPOCH_TABLE) {
    return row.type === 'table';
  }
  const table = row.name.startsWith('pages_') ? 'pages' : 'site_homepage';
  const required = REQUIRED_SQL[row.name];
  return (
    row.type === 'trigger' &&
    row.tbl_name === table &&
    (!required || !!row.sql?.includes(required))
  );
}
/** `missing` 裡表示起算表存在、但排在某個受監看物件之前 */
const EPOCH_OUTDATED = `${EPOCH_TABLE} 需重建`;

export interface Revocation extends RevocationStatus {
  /** 清單裡的紀錄是否全部寫於 trigger 連續存在的期間 */
  trusted: boolean;
  /** 起算後是否已有一次涵蓋全站的重建跑到完成 */
  complete: boolean;
  fingerprint: string;
}

const noSuchTable = (error: unknown) =>
  error instanceof Error && /no such table/i.test(error.message);

/** 查不到表時回 null，其他錯誤往外拋 */
async function firstOrNull<T>(db: D1Database, sql: string): Promise<T | null> {
  try {
    return await db.prepare(sql).first<T>();
  } catch (error) {
    if (noSuchTable(error)) return null;
    throw error;
  }
}

async function inspectRevocation(db: D1Database): Promise<Revocation> {
  const { results } = await db
    .prepare(
      `SELECT rowid AS position, name, type, tbl_name, sql FROM sqlite_master
       WHERE name IN (${marks([...WATCHED, EPOCH_TABLE])})`
    )
    .bind(...WATCHED, EPOCH_TABLE)
    .all<{
      position: number;
      name: string;
      type: string;
      tbl_name: string;
      sql: string | null;
    }>();
  const positions = new Map(
    (results || []).filter(isExpected).map((row) => [row.name, row.position])
  );
  const missing: string[] = REVOCATION_TRIGGERS.filter(
    (name) => !positions.has(name)
  );
  const state = await firstOrNull(
    db,
    'SELECT 1 AS ok FROM public_refs_state WHERE id = 1'
  );
  if (!state) missing.push('public_refs_state');
  const epoch = positions.get(EPOCH_TABLE);
  if (epoch === undefined) missing.push(EPOCH_TABLE);
  else if (WATCHED.some((name) => (positions.get(name) ?? 0) > epoch)) {
    missing.push(EPOCH_OUTDATED);
  }
  const ready = missing.length === 0;
  const fingerprint = WATCHED.map(
    (name) => `${name}:${positions.get(name)}`
  ).join(',');
  const stored = ready
    ? await firstOrNull<{ fingerprint: string; complete: number }>(
        db,
        `SELECT fingerprint, complete FROM ${EPOCH_TABLE} WHERE id = 1`
      )
    : null;
  return {
    ready,
    missing,
    trusted: stored?.fingerprint === fingerprint,
    complete: stored?.complete === 1,
    fingerprint,
  };
}

/**
 * 收回機制的現況。確定不完整時順手清空放行紀錄：缺 trigger 期間的內容變動
 * 沒有收回它們。查詢本身失敗時往外拋，不清任何東西。
 */
export async function checkRevocation(db: D1Database): Promise<Revocation> {
  const status = await inspectRevocation(db);
  if (!status.ready) {
    try {
      await db.prepare('DELETE FROM public_asset_refs').run();
    } catch (error) {
      console.error('清空公開資產引用失敗：', error);
    }
  }
  return status;
}

/** 清空清單並以目前的 schema 位置重新起算；需與其他寫入同一個 batch */
export function trustResetStatements(
  db: D1Database,
  { fingerprint }: Revocation
): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM public_asset_refs'),
    // 進行中的重建要看得出清單被清過，否則會把只剩後半的清單當成跑完
    db.prepare(
      'UPDATE public_refs_state SET generation = generation + 1 WHERE id = 1'
    ),
    db.prepare(`DELETE FROM ${EPOCH_TABLE}`),
    db
      .prepare(`INSERT INTO ${EPOCH_TABLE} (id, fingerprint) VALUES (1, ?)`)
      .bind(fingerprint),
  ];
}

export class RevocationIncompleteError extends Error {
  constructor(readonly missing: string[]) {
    super(
      `資料庫裡「內容變動時自動收回公開檔案」的機制不完整（缺少：${missing.join('、')}）。請依目前環境執行修復腳本 pnpm db:repair-public-refs:local、:test 或 :remote，完成後到公開設定完整重建公開檔案清單`
    );
    this.name = 'RevocationIncompleteError';
  }
}

async function requireComplete(db: D1Database): Promise<Revocation> {
  const status = await checkRevocation(db);
  if (!status.ready) throw new RevocationIncompleteError(status.missing);
  return status;
}

/** 寫入放行紀錄前的檢查 */
export async function assertRevocation(db: D1Database): Promise<void> {
  const { trusted } = await requireComplete(db);
  if (!trusted) {
    throw new Error('公開檔案清單需要完整重建後才能寫入');
  }
}

/** 清單不可信時清空並重新起算；回傳是否清過 */
export async function ensureTrust(db: D1Database): Promise<boolean> {
  const status = await requireComplete(db);
  if (status.trusted) return false;
  await db.batch(trustResetStatements(db, status));
  resetRevocationCache();
  return true;
}

const READY_TTL_MS = 60_000;
/** 不放行的結果快取短一些，修復後很快恢復 */
const NOT_READY_TTL_MS = 10_000;
let revocationCache: { ready: boolean; at: number } | null = null;

export function resetRevocationCache(): void {
  revocationCache = null;
}

/**
 * 資產端點用：放行紀錄現在能不能採信。isolate 內快取，避免每個請求都查
 * `sqlite_master`；檢查本身失敗時不採信，且不快取。
 */
export async function isRevocationReady(db: D1Database): Promise<boolean> {
  const now = Date.now();
  if (revocationCache) {
    const ttl = revocationCache.ready ? READY_TTL_MS : NOT_READY_TTL_MS;
    if (now - revocationCache.at < ttl) return revocationCache.ready;
  }
  try {
    const status = await checkRevocation(db);
    const ready = status.ready && status.trusted;
    if (!ready) {
      console.error('公開檔案放行紀錄不可採信：', status.missing);
    }
    revocationCache = { ready, at: now };
    return ready;
  } catch (error) {
    console.error('檢查公開檔案收回機制失敗：', error);
    return false;
  }
}

/** 站台首頁的 owner 鍵；頁面 id 一律是 `area/slug`，不會重疊 */
export const HOMEPAGE_OWNER = 'site:homepage';

/** 單一寫入請求最多就地重建幾頁 */
const INLINE_LIMIT = 5;
const CHUNK = 90;
/** 每列兩個參數，另留一個給 generation */
const INSERT_ROWS = 45;

/** 可能持有引用的頁面：訪客有機會讀到，且內容或 metadata 提到資產 */
const CANDIDATE = `deleted_at IS NULL
  AND (is_public = 1 OR ${ALWAYS_PUBLIC_SQL}
    OR (area = 'concepts' AND page_type = 'type'))
  AND (instr(content, 'images') > 0 OR instr(content, 'audio') > 0
    OR instr(content, 'files') > 0 OR instr(metadata, 'images') > 0
    OR instr(metadata, 'audio') > 0 OR instr(metadata, 'files') > 0)`;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

const marks = (items: unknown[]) => items.map(() => '?').join(', ');

/** 路由用資產端點同一套解碼後的 key；裸 key 含百分號編碼時兩種都收 */
function assetKeys(snapshot: {
  content: unknown;
  metadata: unknown;
}): string[] {
  const keys = new Set<string>();
  for (const ref of collectAssetRefs(snapshot)) {
    // 有聲書檔案不走資產端點，不進放行紀錄
    if (isNarrationKey(ref.key)) continue;
    keys.add(ref.key);
    if (ref.literal) keys.add(ref.literal);
  }
  return [...keys];
}

async function homepageRefs(db: D1Database): Promise<Array<[string, string]>> {
  const { results } = await db
    .prepare('SELECT content FROM site_homepage')
    .all<{ content: string }>();
  const keys = new Set<string>();
  for (const row of results || []) {
    let content: unknown;
    try {
      content = JSON.parse(row.content);
    } catch {
      continue;
    }
    for (const key of assetKeys({ content, metadata: null })) keys.add(key);
  }
  return [...keys].map((key) => [HOMEPAGE_OWNER, key]);
}

async function generation(db: D1Database): Promise<number> {
  const row = await db
    .prepare('SELECT generation FROM public_refs_state WHERE id = 1')
    .first<{ generation: number }>();
  if (!row) throw new Error('public_refs_state 缺少狀態列');
  return row.generation;
}

interface RebuildResult {
  refs: number;
  /** 期間有新的失效時為 false：舊列已刪、新列未寫入 */
  applied: boolean;
}

/** 重算指定 owner */
async function rebuildOwners(
  env: Env,
  owners: string[]
): Promise<RebuildResult> {
  const db = env.CONTENT_DB;
  const unique = [...new Set(owners)];
  if (unique.length === 0) return { refs: 0, applied: true };
  await assertRevocation(db);
  const seen = await generation(db);

  const context = createGuestContext(db);
  const refs = guestRefsFromRows([], env.ALLOWED_ORIGINS);
  const found: Array<[string, string]> = unique.includes(HOMEPAGE_OWNER)
    ? await homepageRefs(db)
    : [];

  const pageIds = unique.filter((id) => id !== HOMEPAGE_OWNER);
  for (const slice of chunks(pageIds, CHUNK)) {
    const { results } = await db
      .prepare(
        `SELECT * FROM pages WHERE deleted_at IS NULL AND id IN (${marks(slice)})`
      )
      .bind(...slice)
      .all<PageRow>();
    for (const row of results || []) {
      const gates = {
        concepts:
          row.area === 'concepts' && row.page_type === 'type'
            ? await readableConceptsIds(context)
            : NO_GATES.concepts,
        flags:
          row.area === 'echoes' && row.metadata.includes('spoilerRevisions')
            ? await context.flags()
            : NO_GATES.flags,
      };
      if (!isReadableRow(row, gates)) continue;
      const body = await guestPageBody(row, context, refs);
      for (const key of assetKeys(body)) found.push([row.id, key]);
    }
  }

  const statements = [
    ...chunks(unique, CHUNK).map((slice) =>
      db
        .prepare(
          `DELETE FROM public_asset_refs WHERE owner_id IN (${marks(slice)})`
        )
        .bind(...slice)
    ),
    ...chunks(found, INSERT_ROWS).map((slice) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO public_asset_refs (owner_id, asset_key)
           SELECT column1, column2
           FROM (VALUES ${slice.map(() => '(?, ?)').join(', ')})
           WHERE (SELECT generation FROM public_refs_state WHERE id = 1) = ?`
        )
        .bind(...slice.flat(), seen)
    ),
    db.prepare('SELECT generation FROM public_refs_state WHERE id = 1'),
  ];
  const results = await db.batch<{ generation: number }>(statements);
  const applied = results[results.length - 1].results[0]?.generation === seen;
  return { refs: applied ? found.length : 0, applied };
}

/** `dependentsMark` 在寫入前留下的對照基準 */
export interface RefsMark {
  /** trigger 累計的相依收回次數 */
  dependents: number;
  /** 各頁由祖先連帶到的條件 */
  ancestors: Cascade;
}

async function dependentsCount(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare('SELECT dependents FROM public_refs_state WHERE id = 1')
    .first<{ dependents: number }>();
  return row?.dependents ?? null;
}

/**
 * 寫入前取得對照基準，交給 `refreshPublicRefs` 比對。限制關閉或讀不到時回
 * null。
 */
export async function dependentsMark(env: Env): Promise<RefsMark | null> {
  if (!(await isGuestRestrictionEnabled(env.CONTENT_DB))) return null;
  try {
    const dependents = await dependentsCount(env.CONTENT_DB);
    if (dependents === null) return null;
    return { dependents, ancestors: await loadCascade(env.CONTENT_DB) };
  } catch (error) {
    console.error('讀取引用狀態失敗：', error);
    return null;
  }
}

/**
 * 因祖先條件變動（鎖定、隱藏、草稿、刪除、還原、搬移）而要一併重建的頁面。
 * `pages` 是條件有變的子孫；`referrers` 是以它們為手動來源的條目頁——來源
 * 不是 History 時 trigger 不會收回這些頁的引用。
 */
async function cascadeAffected(
  db: D1Database,
  before: Cascade
): Promise<{ pages: string[]; referrers: string[] }> {
  const after = await loadCascade(db);
  const moved: string[] = [];
  for (const [id, state] of after) {
    const old = before.get(id);
    if (
      old &&
      (old.excluded !== state.excluded ||
        old.locked !== state.locked ||
        old.hidden !== state.hidden)
    ) {
      moved.push(id);
    }
  }
  if (moved.length === 0) return { pages: [], referrers: [] };

  const pages: string[] = [];
  for (const slice of chunks(moved, CHUNK)) {
    const { results } = await db
      .prepare(
        `SELECT id FROM pages WHERE ${CANDIDATE} AND id IN (${marks(slice)})`
      )
      .bind(...slice)
      .all<{ id: string }>();
    pages.push(...(results || []).map((row) => row.id));
  }

  const { results } = await db
    .prepare(
      `SELECT id, content FROM pages
       WHERE area = 'concepts' AND page_type = 'type' AND deleted_at IS NULL
         AND instr(content, 'sourcePageIds') > 0`
    )
    .all<{ id: string; content: string }>();
  const referrers = (results || [])
    .filter((row) => moved.some((id) => row.content.includes(id)))
    .map((row) => row.id);

  return { pages, referrers };
}

/**
 * 頁面寫入、刪除或公開狀態變更後呼叫。限制關閉時不做任何事（trigger 已
 * 收回過期的列，啟用前由 backfill 建立）。
 *
 * 回傳 true 表示還有 owner 的引用被收回而尚未重建，需要跑 backfill。哪些
 * 寫入會收回相依頁面由 trigger 決定，這裡只比對 `before`（寫入前的
 * `dependentsMark`）。祖先條件有變的子孫與引用它們的條目頁一併重建，超出
 * 就地重建上限的部分由 backfill 補。寫入本身已經成功，這裡失敗不往外拋。
 */
export async function refreshPublicRefs(
  env: Env,
  changedIds: string[],
  before: RefsMark | null
): Promise<boolean> {
  if (changedIds.length === 0) return false;
  if (!(await isGuestRestrictionEnabled(env.CONTENT_DB))) return false;
  try {
    const affected = before
      ? await cascadeAffected(env.CONTENT_DB, before.ancestors)
      : { pages: [], referrers: [] };
    const owners = [
      ...new Set([...changedIds, ...affected.referrers, ...affected.pages]),
    ];
    // 引用它們的條目頁先全部收回：超出上限沒重建到時不得沿用舊的放行紀錄
    for (const slice of chunks(affected.referrers, CHUNK)) {
      await env.CONTENT_DB.prepare(
        `DELETE FROM public_asset_refs WHERE owner_id IN (${marks(slice)})`
      )
        .bind(...slice)
        .run();
    }
    const stale =
      owners.length > INLINE_LIMIT ||
      before === null ||
      (await dependentsCount(env.CONTENT_DB)) !== before.dependents;
    const { applied } = await rebuildOwners(env, owners.slice(0, INLINE_LIMIT));
    return stale || !applied;
  } catch (error) {
    console.error('公開資產引用重建失敗（受影響的檔案暫不公開）：', error);
    return true;
  }
}

export async function refreshHomepageRefs(env: Env): Promise<boolean> {
  if (!(await isGuestRestrictionEnabled(env.CONTENT_DB))) return false;
  try {
    return !(await rebuildOwners(env, [HOMEPAGE_OWNER])).applied;
  } catch (error) {
    console.error('首頁資產引用重建失敗：', error);
    return true;
  }
}

/** 在成功的寫入回應上標記「引用需要 backfill」 */
export async function withStaleFlag(
  response: Response,
  stale: boolean
): Promise<Response> {
  if (!stale || !response.ok) return response;
  const body = (await response.json()) as Record<string, unknown>;
  return new Response(JSON.stringify({ ...body, publicRefsStale: true }), {
    status: response.status,
    headers: response.headers,
  });
}

/** 清掉已不存在或已刪除頁面留下的列 */
export async function purgeOrphanRefs(db: D1Database): Promise<void> {
  try {
    await db
      .prepare(
        `DELETE FROM public_asset_refs
         WHERE owner_id <> ? AND owner_id NOT IN
           (SELECT id FROM pages WHERE deleted_at IS NULL)`
      )
      .bind(HOMEPAGE_OWNER)
      .run();
  } catch (error) {
    console.error('清理孤兒資產引用失敗：', error);
  }
}

export interface BackfillOptions {
  /** 上一批回傳的值；首批不帶 */
  cursor: string | null;
  limit: number;
  /** 只處理某一區 */
  area: string | null;
  /** 只處理目前沒有任何引用的 owner */
  onlyMissing: boolean;
}

export interface BackfillResult {
  processed: number;
  refs: number;
  cursor: string | null;
  done: boolean;
  /** 期間有寫入使本批作廢，帶同一個 cursor 再呼叫一次 */
  retry?: true;
  /** 本輪期間有寫入收回過引用，回傳的 cursor 會再跑一輪補缺 */
  restarted?: true;
}

/** cursor 記本輪起點的 generation、是否只補缺、上一批最後的頁面 id */
const CURSOR = /^(\d+)\|([01])\|(.*)$/s;

/**
 * 重建的一批；呼叫端持續帶回 `cursor` 直到 `done`。首批另清掉不可能持有
 * 引用的 owner，未指定區域時一併處理站台首頁。重複執行結果相同。
 *
 * 跨批次期間的寫入可能收回已處理頁面的引用，因此最後一批若發現 generation
 * 與起點不同，回傳只補缺的新一輪而不是 `done`。
 */
export async function backfillPublicRefs(
  env: Env,
  { cursor, limit, area, onlyMissing }: BackfillOptions
): Promise<BackfillResult> {
  const db = env.CONTENT_DB;
  // 清單剛清空時，已處理過的批次也沒了，從頭開始
  const reset = await ensureTrust(db);
  const parsed = !reset && cursor ? CURSOR.exec(cursor) : null;
  const started = parsed ? Number(parsed[1]) : await generation(db);
  const missing = parsed ? parsed[2] === '1' : onlyMissing;
  const after = parsed ? parsed[3] : '';
  const encode = (at: number, only: boolean, last: string) =>
    `${at}|${only ? 1 : 0}|${last}`;

  if (!after) {
    await db
      .prepare(
        `DELETE FROM public_asset_refs
         WHERE owner_id <> ? AND owner_id NOT IN
           (SELECT id FROM pages WHERE ${CANDIDATE})`
      )
      .bind(HOMEPAGE_OWNER)
      .run();
  }
  const conditions = [CANDIDATE, 'id > ?'];
  const binds: unknown[] = [after];
  if (area) {
    conditions.push('area = ?');
    binds.push(area);
  }
  if (missing) {
    conditions.push('id NOT IN (SELECT owner_id FROM public_asset_refs)');
  }
  const { results } = await db
    .prepare(
      `SELECT id FROM pages WHERE ${conditions.join(' AND ')}
       ORDER BY id ASC LIMIT ?`
    )
    .bind(...binds, limit)
    .all<{ id: string }>();
  const ids = (results || []).map((row) => row.id);
  const { refs, applied } = await rebuildOwners(
    env,
    !after && !area ? [HOMEPAGE_OWNER, ...ids] : ids
  );
  if (!applied) {
    return {
      processed: 0,
      refs: 0,
      cursor: encode(started, missing, after),
      done: false,
      retry: true,
    };
  }
  const result = { processed: ids.length, refs };
  if (ids.length >= limit) {
    const cursor = encode(started, missing, ids[ids.length - 1]);
    return { ...result, cursor, done: false };
  }
  const current = await generation(db);
  if (current === started) {
    if (!area) {
      await db
        .prepare(
          `UPDATE ${EPOCH_TABLE} SET complete = 1 WHERE id = 1
           AND (SELECT generation FROM public_refs_state WHERE id = 1) = ?`
        )
        .bind(started)
        .run();
    }
    return { ...result, cursor: null, done: true };
  }
  return {
    ...result,
    cursor: encode(current, true, ''),
    done: false,
    restarted: true,
  };
}
