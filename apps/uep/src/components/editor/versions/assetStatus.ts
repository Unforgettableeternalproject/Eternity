/**
 * 遺失素材的整理：伺服器回的 `assets[]` → 顯示用清單／徽章用 Map／復原的 assetRemap。
 */

import type { MissingAssetInfo } from './diffEngine/sanitize';
import type { AssetRefStatus, PageSnapshot, ZoneVersionAdapter } from './types';

export type MissingAssetType = 'image' | 'audio' | 'file';

export interface MissingAssetGroup {
  key: string;
  type: MissingAssetType;
  /** 人話描述（「第 2 張圖片」「內嵌音訊」），同 key 多處以頓號串接 */
  description: string;
  deletedAt: string | null;
  paths: string[];
}

export function assetTypeOfKey(key: string): MissingAssetType {
  if (key.startsWith('images/')) return 'image';
  if (key.startsWith('audio/')) return 'audio';
  return 'file';
}

export function buildMissingMap(
  assets: AssetRefStatus[]
): Map<string, MissingAssetInfo> {
  const map = new Map<string, MissingAssetInfo>();
  for (const a of assets) {
    if (a.exists === false && !map.has(a.key))
      map.set(a.key, { deletedAt: a.deletedAt });
  }
  return map;
}

export function groupMissingAssets(
  assets: AssetRefStatus[],
  snapshot: PageSnapshot,
  adapter: ZoneVersionAdapter
): MissingAssetGroup[] {
  const groups = new Map<string, MissingAssetGroup>();
  for (const a of assets) {
    if (a.exists !== false) continue;
    const g = groups.get(a.key);
    if (g) {
      if (!g.paths.includes(a.path)) g.paths.push(a.path);
    } else {
      groups.set(a.key, {
        key: a.key,
        type: assetTypeOfKey(a.key),
        description: '',
        deletedAt: a.deletedAt ?? null,
        paths: [a.path],
      });
    }
  }
  for (const g of groups.values()) {
    // 富文本路徑不帶節點索引，同 key 的描述只需算一次
    const labels = new Set<string>();
    for (const p of g.paths)
      labels.add(adapter.describeAssetRef(p, snapshot, g.key));
    g.description = Array.from(labels).join('、');
  }
  return Array.from(groups.values());
}

/** 只保留已選替代素材且與原 key 不同的項目 */
export function buildAssetRemap(
  selections: Record<string, string | null | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [oldKey, newKey] of Object.entries(selections)) {
    if (newKey && newKey !== oldKey) out[oldKey] = newKey;
  }
  return out;
}
