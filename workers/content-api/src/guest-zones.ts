/**
 * Echoes 與 Visuals 的訪客視圖：頁內鎖定求值，以及索引／反查端點。
 *
 * 頁面可讀與否由 `isReadableRow` 決定；這裡只處理可讀頁內部
 * 哪些部分可以送出。
 */

import { gateVerdict, type GuestFlags } from './guest-gate';
import { guestSpoilerLevel, isReadableRow, NO_GATES } from './guest-readable';

export { guestSpoilerLevel };
import {
  applyCascade,
  isHiddenMeta,
  loadCascade,
  parseMetadata,
} from './visibility';

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// ===== Visuals：單張圖片 =====

function imagePasses(image: Dict, flags: GuestFlags): boolean {
  const initial = image.initialState;
  if (initial === 'unlocked') return true;
  const hasSettings = !!image.lockGate || !!image.partialGate;
  if (initial === undefined && !hasSettings) return true;
  if (initial !== undefined && initial !== 'locked' && initial !== 'partial') {
    return false;
  }

  const lock = gateVerdict(image.lockGate, flags);
  const partial = gateVerdict(image.partialGate, flags);
  if (initial === 'partial') {
    const exit = partial !== 'none' ? partial : lock;
    return exit === 'pass';
  }
  // 鎖定：沒有 lockGate 即永遠鎖著
  return lock === 'pass' && (partial === 'none' || partial === 'pass');
}

/** 第一張圖恆隨畫廊開放；其餘只留完全解鎖者 */
export function guestImages(images: unknown[], flags: GuestFlags): Dict[] {
  return images
    .filter(isDict)
    .sort((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0))
    .filter((image, index) => index === 0 || imagePasses(image, flags));
}

// ===== 索引與反查 =====

export interface ZoneRow {
  id: string;
  area: string;
  slug: string;
  title: string;
  page_type: string;
  status: string;
  deleted_at: string | null;
  is_public: number;
  metadata: string;
}

export interface GuestZonePage {
  row: ZoneRow;
  meta: Dict;
}

type Zone = 'echoes' | 'visuals';

const LEAF_TYPE: Record<Zone, string> = {
  echoes: 'song',
  visuals: 'gallery',
};

/** 訪客可讀的歌曲或畫廊 */
async function loadZonePages(
  db: D1Database,
  zone: Zone,
  flags: GuestFlags = NO_GATES.flags
): Promise<GuestZonePage[]> {
  const { results } = await db
    .prepare(
      `SELECT id, area, slug, title, page_type, status, deleted_at, is_public, metadata
       FROM pages
       WHERE area = ? AND page_type = ? AND deleted_at IS NULL AND is_public = 1
       ORDER BY sort_order ASC, id ASC`
    )
    .bind(zone, LEAF_TYPE[zone])
    .all<ZoneRow>();
  const gates = { concepts: NO_GATES.concepts, flags };
  const rows = applyCascade(results || [], await loadCascade(db, zone));
  return rows.flatMap((row) => {
    const meta = parseMetadata(row.metadata);
    return meta && isReadableRow(row, gates) ? [{ row, meta }] : [];
  });
}

/** 兩種 key 是獨立命名空間，不可混比；隱藏頁不參與反查 */
function findKeyInRows(
  pages: GuestZonePage[],
  key: string,
  keyType: 'entity' | 'story'
): GuestZonePage | undefined {
  return pages.find(
    (page) =>
      !isHiddenMeta(page.meta) &&
      (keyType === 'entity' ? page.meta.entityKey : page.meta.storyKey) === key
  );
}

const textOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

const segment = (id: string): string | null => id.split('/')[1] ?? null;

/** 呼叫端已排除等級 3 的歌曲 */
function songPayload(page: GuestZonePage, flags: GuestFlags) {
  const { row, meta } = page;
  const level = guestSpoilerLevel(meta, flags);
  const audioMeta = isDict(meta.audioMeta) ? meta.audioMeta : {};
  return {
    id: row.id,
    title: row.title,
    audioFile: textOrNull(meta.audioFile),
    entityKey: textOrNull(meta.entityKey),
    storyKey: textOrNull(meta.storyKey),
    songType: textOrNull(meta.category),
    subtitle: level <= 1 ? textOrNull(meta.subtitle) : null,
    duration:
      typeof audioMeta.duration === 'number' ? audioMeta.duration : null,
    spoilerLevel: level,
    locked: false,
    clusterId: segment(row.id),
  };
}

function galleryPayload({ row, meta }: GuestZonePage, flags: GuestFlags) {
  const images = Array.isArray(meta.images) ? meta.images : [];
  return {
    id: row.id,
    title: row.title,
    entityKey: textOrNull(meta.entityKey),
    storyKey: textOrNull(meta.storyKey),
    divisionId: segment(row.id),
    locked: false,
    images: guestImages(images, flags).flatMap((image) =>
      typeof image.file === 'string' && image.file
        ? [
            {
              id: typeof image.id === 'string' ? image.id : '',
              file: image.file,
              caption: typeof image.caption === 'string' ? image.caption : '',
              sortOrder:
                typeof image.sortOrder === 'number' ? image.sortOrder : 0,
              ...(image.isSpriteSheet === true ? { isSpriteSheet: true } : {}),
            },
          ]
        : []
    ),
  };
}

export async function guestZoneIndex(
  db: D1Database,
  zone: Zone,
  flags: GuestFlags
) {
  const pages = await loadZonePages(db, zone, flags);
  return pages.flatMap(({ row, meta }) => {
    const entityKey = textOrNull(meta.entityKey);
    const storyKey = textOrNull(meta.storyKey);
    if (!entityKey && !storyKey) return [];
    return [
      {
        id: row.id,
        title: row.title || '',
        ...(entityKey ? { entityKey } : {}),
        ...(storyKey ? { storyKey } : {}),
        locked: false,
        ...(isHiddenMeta(meta) ? { hidden: true } : {}),
      },
    ];
  });
}

export async function guestSongById(
  db: D1Database,
  id: string,
  flags: () => Promise<GuestFlags>
) {
  const value = await flags();
  const pages = await loadZonePages(db, 'echoes', value);
  const page = pages.find((item) => item.row.id === id);
  return page ? songPayload(page, value) : null;
}

export async function guestSongByKey(
  db: D1Database,
  key: string,
  keyType: 'entity' | 'story',
  flags: GuestFlags
) {
  const pages = await loadZonePages(db, 'echoes', flags);
  const page = findKeyInRows(pages, key, keyType);
  return page ? songPayload(page, flags) : null;
}

export async function guestGalleryById(
  db: D1Database,
  id: string,
  flags: () => Promise<GuestFlags>
) {
  const pages = await loadZonePages(db, 'visuals');
  const page = pages.find((item) => item.row.id === id);
  return page ? galleryPayload(page, await flags()) : null;
}

export async function guestGalleryByStory(
  db: D1Database,
  storyKey: string,
  flags: () => Promise<GuestFlags>
) {
  const pages = await loadZonePages(db, 'visuals');
  const page = pages.find((item) => item.meta.storyKey === storyKey);
  return page ? galleryPayload(page, await flags()) : null;
}

export async function guestGalleryByKey(
  db: D1Database,
  key: string,
  keyType: 'entity' | 'story',
  flags: () => Promise<GuestFlags>
) {
  const page = findKeyInRows(await loadZonePages(db, 'visuals'), key, keyType);
  return page ? galleryPayload(page, await flags()) : null;
}
