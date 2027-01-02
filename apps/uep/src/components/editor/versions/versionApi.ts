/* global RequestInit */
/**
 * 版本紀錄 API client（契約見設計文件第 2 節）。
 *
 * fetch 一律走相對路徑 `/api/page-versions`（文件站由 SSR proxy 轉發 JWT，
 * 大廳宿主在 fetch 層轉送）。回應信封沿用 content-api：`{ ok, data | error }`。
 */

import type {
  AssetRefStatus,
  PageSnapshot,
  RestoreErrorCode,
  SnapshotBlock,
  VersionDetail,
  VersionList,
  VersionSummary,
} from './types';
import { trackPublicRefs } from '../publicRefs';
import { adminRead } from '../../../lib/adminPageRead';

const BASE = '/api/page-versions';

export class VersionApiError extends Error {
  status: number;
  code: RestoreErrorCode;
  /** 伺服器回報的衝突對象（如撞名的頁面標題） */
  conflictWith?: string;

  constructor(
    message: string,
    status: number,
    code: RestoreErrorCode = 'unknown',
    conflictWith?: string
  ) {
    super(message);
    this.name = 'VersionApiError';
    this.status = status;
    this.code = code;
    this.conflictWith = conflictWith;
  }
}

type Envelope = {
  ok?: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  version?: { id?: number; seq?: number } | null;
  conflict?: {
    conflictingPageTitle?: string;
    conflictingPageId?: string;
    title?: string;
    slug?: string;
  } | null;
};

async function request(
  url: string,
  init?: RequestInit
): Promise<{ status: number; body: Envelope }> {
  let res: Response;
  try {
    res = await trackPublicRefs(
      fetch(url, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          ...(init?.headers || {}),
        },
      })
    );
  } catch {
    throw new VersionApiError('網路連線失敗，請稍後再試。', 0);
  }
  let body: Envelope = {};
  try {
    body = (await res.json()) as Envelope;
  } catch {
    body = {};
  }
  if (!res.ok || body.ok === false) {
    throw toError(res.status, body);
  }
  return { status: res.status, body };
}

/** 依狀態碼與回應內容轉成使用者讀得懂的錯誤 */
export function toError(status: number, body: Envelope): VersionApiError {
  const raw = typeof body.error === 'string' ? body.error : '';
  if (status === 409) {
    const code = classifyConflict(body);
    const conflictWith =
      body.conflict?.conflictingPageTitle ||
      body.conflict?.title ||
      body.conflict?.conflictingPageId ||
      body.conflict?.slug;
    return new VersionApiError(
      conflictMessage(code, conflictWith, raw),
      409,
      code,
      conflictWith
    );
  }
  if (status === 401) {
    return new VersionApiError('登入已過期，請重新登入後再試。', 401);
  }
  if (status === 403) {
    return new VersionApiError('沒有權限執行這個操作。', 403);
  }
  if (status === 404) {
    return new VersionApiError('找不到這個版本，可能已被淘汰。', 404);
  }
  return new VersionApiError(raw || `操作失敗（${status}）`, status);
}

function classifyConflict(body: Envelope): RestoreErrorCode {
  const code = (body.code || '').toLowerCase();
  if (code === 'live_changed') return 'live_changed';
  if (code === 'page_deleted') return 'page_deleted';
  if (code === 'base_locked') return 'base_locked';
  if (code === 'narration_locked') return 'narration_locked';
  // upsertPage 的 key 唯一性衝突沿用 `conflict` 形狀（無 code）
  if (body.conflict) return 'key_conflict';
  const text = `${code} ${body.error || ''}`.toLowerCase();
  if (/live|hash|stale|expected/.test(text)) return 'live_changed';
  if (/delet/.test(text)) return 'page_deleted';
  if (/key|entity|story|conflict|duplicate|衝突/.test(text)) {
    return body.conflict || /key|entity|story/.test(text)
      ? 'key_conflict'
      : 'conflict';
  }
  return 'conflict';
}

function conflictMessage(
  code: RestoreErrorCode,
  conflictWith: string | undefined,
  raw: string
): string {
  switch (code) {
    case 'live_changed':
      return '頁面在你開啟版本紀錄後又被修改了。請重新整理版本列表，確認現況後再復原。';
    case 'page_deleted':
      return '這個頁面目前處於刪除狀態，無法復原版本。請先還原頁面。';
    case 'base_locked':
      return 'Base 版本不可取消命名。要取消的話，請先把其他命名版本設為 Base。';
    case 'narration_locked':
      return '這個版本掛著有聲書音檔；請先移除或替換音檔，再取消命名。';
    case 'key_conflict':
      return conflictWith
        ? `這個版本使用的識別 key 已被〈${conflictWith}〉佔用，無法復原。`
        : '這個版本使用的識別 key 已被其他頁面佔用，無法復原。';
    default:
      return raw ? `操作發生衝突：${raw}` : '操作發生衝突，請重新整理後再試。';
  }
}

// ── 回應解析（對欄位形狀保持容錯） ──────────────────────────────

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asNumber(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

export function parseSummary(raw: Record<string, unknown>): VersionSummary {
  const name = raw.name;
  const note = raw.note;
  return {
    id: asNumber(raw.id),
    seq: asNumber(raw.seq),
    name: typeof name === 'string' && name ? name : null,
    note: typeof note === 'string' && note ? note : null,
    isBase: raw.isBase === true,
    source: asString(raw.source),
    actor: asString(raw.actor),
    createdAt: asString(raw.createdAt ?? raw.created_at),
    updatedAt: asString(raw.updatedAt ?? raw.updated_at),
    sizeBytes: asNumber(raw.sizeBytes ?? raw.size_bytes),
    isCurrent: raw.isCurrent === true,
    hasMissingAssets:
      typeof raw.hasMissingAssets === 'boolean'
        ? raw.hasMissingAssets
        : undefined,
    contentHash: asString(raw.contentHash ?? raw.content_hash) || undefined,
    bodyHash: asString(raw.bodyHash) || undefined,
  };
}

function parseJsonField<T>(v: unknown, fallback: T): T {
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return (v ?? fallback) as T;
}

export function parseSnapshot(raw: Record<string, unknown>): PageSnapshot {
  const content = parseJsonField<unknown>(raw.content, []);
  const metadata = parseJsonField<unknown>(raw.metadata, {});
  const blocks: SnapshotBlock[] = Array.isArray(content)
    ? content.map((b, i) => {
        const o = (b ?? {}) as Record<string, unknown>;
        return {
          id: asString(o.id, `block-${i}`),
          type: asString(o.type, 'rich_text'),
          content: asString(o.content),
        };
      })
    : [];
  return {
    title: asString(raw.title),
    content: blocks,
    metadata:
      metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? (metadata as Record<string, unknown>)
        : {},
    pageType: typeof raw.pageType === 'string' ? raw.pageType : null,
    parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
    depth: typeof raw.depth === 'number' ? raw.depth : null,
  };
}

function parseAssets(v: unknown): AssetRefStatus[] {
  if (!Array.isArray(v)) return [];
  return v.map((a) => {
    const o = (a ?? {}) as Record<string, unknown>;
    return {
      key: asString(o.key),
      path: asString(o.path),
      // 伺服器回 null＝無法確認，不當作遺失
      exists: typeof o.exists === 'boolean' ? o.exists : null,
      deletedAt: typeof o.deletedAt === 'string' ? o.deletedAt : null,
    };
  });
}

// ── API ─────────────────────────────────────────────────────────

export async function listVersions(
  pageId: string,
  options: { bodyHash?: boolean } = {}
): Promise<VersionList> {
  const { body } = await request(
    `${BASE}?page=${encodeURIComponent(pageId)}${options.bodyHash ? '&bodyHash=1' : ''}`
  );
  const data = (body.data ?? {}) as Record<string, unknown>;
  const rows = data.versions as unknown;
  const versions = Array.isArray(rows)
    ? rows.map((r) => parseSummary((r ?? {}) as Record<string, unknown>))
    : [];
  const counts = (data.counts ?? {}) as Record<string, unknown>;
  const liveHashRaw = data.liveHash ?? data.live_hash;
  const current = versions.find((v) => v.isCurrent);
  return {
    versions,
    deleted: data.deleted === true,
    drift: data.drift === true,
    counts: {
      unnamed: asNumber(counts.unnamed),
      named: asNumber(counts.named),
    },
    ...(typeof data.liveBodyHash === 'string'
      ? { liveBodyHash: data.liveBodyHash }
      : {}),
    liveHash:
      typeof liveHashRaw === 'string' && liveHashRaw
        ? liveHashRaw
        : (current?.contentHash ?? null),
  };
}

export async function getVersion(id: number): Promise<VersionDetail> {
  const { body } = await request(`${BASE}/${id}`);
  const data = (body.data ?? {}) as Record<string, unknown>;
  const inner = (data.version ?? data) as Record<string, unknown>;
  const snap = (data.snapshot ?? inner.snapshot ?? inner) as Record<
    string,
    unknown
  >;
  return {
    ...parseSummary(inner),
    snapshot: parseSnapshot(snap),
    assets: parseAssets(data.assets ?? inner.assets),
    assetsTruncated: data.assetsTruncated === true,
  };
}

/** 把目前內容存成版本（可附名稱）。回傳版本摘要；伺服器未回傳版本時為 null */
export async function createVersion(
  pageId: string,
  name?: string
): Promise<VersionSummary | null> {
  const { body } = await request(BASE, {
    method: 'POST',
    body: JSON.stringify({ page: pageId, ...(name ? { name } : {}) }),
  });
  const data = (body.data ?? {}) as Record<string, unknown>;
  const v = (data.version ?? data) as Record<string, unknown>;
  return typeof v.id === 'number' ? parseSummary(v) : null;
}

/** 回傳 evicted：取消命名後該版本是否已立刻被淘汰 */
export async function renameVersion(
  id: number,
  name: string | null,
  note?: string
): Promise<{ evicted: boolean }> {
  const { body } = await request(`${BASE}/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ name, ...(note !== undefined ? { note } : {}) }),
  });
  const data = (body.data ?? {}) as Record<string, unknown>;
  return { evicted: data.evicted === true };
}

/** 把命名版本設為該頁的 Base；未命名的版本須同時帶 name（會一併命名） */
export async function setBaseVersion(id: number, name?: string): Promise<void> {
  await request(`${BASE}/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ base: true, ...(name ? { name } : {}) }),
  });
}

export interface RestoreResult {
  version: { id: number; seq: number } | null;
}

export async function restoreVersion(
  id: number,
  opts: { expectedLiveHash: string; assetRemap?: Record<string, string> }
): Promise<RestoreResult> {
  const remap = opts.assetRemap;
  const { body } = await request(`${BASE}/${id}/restore`, {
    method: 'POST',
    body: JSON.stringify({
      expectedLiveHash: opts.expectedLiveHash,
      ...(remap && Object.keys(remap).length > 0 ? { assetRemap: remap } : {}),
    }),
  });
  // 復原走 upsertPage，版本資訊在回應頂層 `version`（不在 data 內）
  const data = (body.data ?? {}) as Record<string, unknown>;
  const v = (body.version ?? data.version ?? null) as Record<
    string,
    unknown
  > | null;
  return {
    version:
      v && typeof v.id === 'number' ? { id: v.id, seq: asNumber(v.seq) } : null,
  };
}

/** 讀取目前（伺服器上的）頁面，作為「選中版 vs 目前」的比對基準 */
export async function fetchLiveSnapshot(
  apiBase: string,
  area: string,
  pageSlug: string
): Promise<PageSnapshot> {
  let res: Response;
  try {
    res = await adminRead(`${apiBase}/api/content/${area}/${pageSlug}`);
  } catch {
    throw new VersionApiError('網路連線失敗，請稍後再試。', 0);
  }
  if (!res.ok) throw toError(res.status, {});
  const json = (await res.json()) as { data?: Record<string, unknown> };
  return parseSnapshot(json.data ?? {});
}
