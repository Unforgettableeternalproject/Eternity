/**
 * 有聲書素材的 key 與 `metadata.narration` 形狀。
 *
 * 音檔與對照檔放在專屬前綴：對照檔含整頁原文、音檔等同全文朗讀，一般資產
 * 端點一律不送，只能走以頁面為鍵的有聲書端點。key 裡帶頁面 id 的雜湊，
 * 一頁的指標因此無法指到另一頁的檔案。
 */

import { canonicalizePagePath } from './shared-rules';

export const NARRATION_PREFIX = 'narration/';

const KEY_PATTERN = /^narration\/[0-9a-f]{32}\/[a-z0-9]+\.(mp3|json)$/;

export interface PageNarration {
  audioKey: string;
  manifestKey: string;
  durationMs: number;
  /** 音檔對應版本的內文雜湊，由伺服器寫入 */
  contentHash?: string;
  /** 音檔對應的命名版本；id／seq 只在寫入它的那個資料庫有意義 */
  version?: NarrationVersionRef;
}

export interface NarrationVersionRef {
  id: number;
  seq: number;
}

function parseVersionRef(value: unknown): NarrationVersionRef | null {
  const { id, seq } = (value ?? {}) as Record<string, unknown>;
  return Number.isInteger(id) && Number.isInteger(seq)
    ? { id: id as number, seq: seq as number }
    : null;
}

export function isNarrationKey(key: string): boolean {
  return key.startsWith(NARRATION_PREFIX);
}

/** 符合上傳端點產生格式的 key */
export function isWellFormedNarrationKey(key: string): boolean {
  return KEY_PATTERN.test(key);
}

/** 單一頁面的素材目錄（含結尾斜線） */
export async function narrationDir(pageId: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonicalizePagePath(pageId))
  );
  const hex = [...new Uint8Array(digest).slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${NARRATION_PREFIX}${hex}/`;
}

/** 只檢查形狀；是否屬於某一頁用 `parsePageNarration` */
export function parseNarration(value: unknown): PageNarration | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { audioKey, manifestKey, durationMs, contentHash, version } =
    value as Record<string, unknown>;
  if (
    typeof audioKey !== 'string' ||
    typeof manifestKey !== 'string' ||
    !isWellFormedNarrationKey(audioKey) ||
    !isWellFormedNarrationKey(manifestKey) ||
    !audioKey.endsWith('.mp3') ||
    !manifestKey.endsWith('.json') ||
    !Number.isInteger(durationMs) ||
    (durationMs as number) < 1
  ) {
    return null;
  }
  return {
    audioKey,
    manifestKey,
    durationMs: durationMs as number,
    ...(typeof contentHash === 'string' ? { contentHash } : {}),
    ...(parseVersionRef(version) ? { version: parseVersionRef(version)! } : {}),
  };
}

/** 形狀正確且兩個 key 都在本頁目錄下才回傳 */
export async function parsePageNarration(
  value: unknown,
  pageId: string
): Promise<PageNarration | null> {
  const narration = parseNarration(value);
  if (!narration) return null;
  const dir = await narrationDir(pageId);
  return narration.audioKey.startsWith(dir) &&
    narration.manifestKey.startsWith(dir)
    ? narration
    : null;
}

/**
 * 指標不屬於本頁的列去掉 `narration`，專用端點讀不到的東西不能對外標成有音檔。
 * 公開投影之前呼叫。
 */
export async function dropForeignNarration<
  T extends { id: string; metadata?: unknown },
>(row: T): Promise<T> {
  const raw = row.metadata;
  let meta: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.includes('"narration"')) return row;
    try {
      meta = JSON.parse(raw);
    } catch {
      return row;
    }
  }
  if (!meta || typeof meta !== 'object' || !('narration' in meta)) return row;
  const { narration, ...rest } = meta as Record<string, unknown>;
  if (await parsePageNarration(narration, row.id)) return row;
  return {
    ...row,
    metadata: typeof raw === 'string' ? JSON.stringify(rest) : rest,
  };
}

/** 非管理端回應用：只留「有音檔」與長度，不送 key */
export function publicNarrationMeta(
  meta: Record<string, unknown>
): Record<string, unknown> {
  if (!meta || !('narration' in meta)) return meta;
  const { narration, ...rest } = meta;
  const parsed = parseNarration(narration);
  return parsed
    ? {
        ...rest,
        narration: { hasAudio: true, durationMs: parsed.durationMs },
      }
    : rest;
}
