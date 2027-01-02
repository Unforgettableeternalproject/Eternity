import { decodeEntities } from './content-scan';

interface ContentLikeBlock {
  type?: string;
  content?: string;
}

// key 可能含空白、括號與中文（上傳保留原檔名），因此邊界一律由外層決定：
// 整個字串、HTML 屬性的引號，最後才是純文字裡的空白。
const KEY_PREFIX = '(?:images|audio|files|narration)(?:/|%2[Ff])';
/** 整個字串就是一個裸 key */
const bareKeyRegex = new RegExp(`^${KEY_PREFIX}[^<>"\\n]+$`);
/** 整個字串就是一個資產網址 */
const wholeUrlRegex = new RegExp(
  `^\\s*(?:https?://[^/\\s"'<>]+)?/api/assets/(${KEY_PREFIX}[^<>"\\n?#]+)(?:[?#]\\S*)?\\s*$`
);
const attributeRegex =
  /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const inlineUrlRegex = new RegExp(
  `/api/assets/(${KEY_PREFIX}[^\\s"'<>\\\\?#)]+)`,
  'g'
);
/** 與資產端點對網址路徑的解碼一致 */
function normalizeAssetKey(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

interface FoundKey {
  key: string;
  /** 裸 key 含百分號編碼時的原字串（前台可能原樣當成 key 使用） */
  literal?: string;
}

/** 屬性值裡的資產網址；`srcset` 以逗號分隔並帶倍率描述 */
function keysInAttribute(name: string, raw: string): string[] {
  const value = decodeEntities(raw);
  const candidates =
    name.toLowerCase() === 'srcset'
      ? value
          .split(',')
          .map((item) => item.trim().replace(/\s+[\d.]+[wx]$/, ''))
      : [value];
  return candidates.flatMap((candidate) => {
    const whole = wholeUrlRegex.exec(candidate);
    if (whole && !whole[1].includes('/api/assets/')) {
      return [normalizeAssetKey(whole[1].trim())];
    }
    return [...candidate.matchAll(inlineUrlRegex)].map((match) =>
      normalizeAssetKey(match[1])
    );
  });
}

function findKeysInText(text: string): FoundKey[] {
  if (bareKeyRegex.test(text)) {
    const key = normalizeAssetKey(text);
    return [key === text ? { key } : { key, literal: text }];
  }
  const whole = wholeUrlRegex.exec(text);
  if (whole && !whole[1].includes('/api/assets/')) {
    return [{ key: normalizeAssetKey(whole[1].trim()) }];
  }
  if (!text.includes('/api/assets/')) return [];

  const out: FoundKey[] = [];
  const rest = text.replace(
    attributeRegex,
    (
      matched,
      name: string,
      double?: string,
      single?: string,
      bare?: string
    ) => {
      const value = double ?? single ?? bare ?? '';
      if (!value.includes('/api/assets/')) return matched;
      for (const key of keysInAttribute(name, value)) out.push({ key });
      return ' ';
    }
  );
  for (const match of rest.matchAll(inlineUrlRegex)) {
    out.push({ key: normalizeAssetKey(match[1]) });
  }
  return out;
}

function addAssetKeysFromText(text: string, keys: Set<string>): void {
  for (const { key } of findKeysInText(text)) keys.add(key);
}

function addAssetKeysFromJson(value: unknown, keys: Set<string>): void {
  if (typeof value === 'string') {
    addAssetKeysFromText(value, keys);
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) addAssetKeysFromJson(item, keys);
    return;
  }

  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) addAssetKeysFromJson(item, keys);
  }
}

export function extractAssetKeysFromContentBlock(
  block: ContentLikeBlock
): Set<string> {
  const keys = new Set<string>();
  if (typeof block.content !== 'string') return keys;

  addAssetKeysFromText(block.content, keys);

  try {
    addAssetKeysFromJson(JSON.parse(block.content), keys);
  } catch {
    // content 不一定是 JSON；一般 rich_text 會直接存 HTML。
  }

  return keys;
}

export interface AssetRef {
  key: string;
  /** 快照內的 JSON 路徑，例如 `metadata.images[2].file`、`content[0].content` */
  path: string;
  /** 見 FoundKey.literal */
  literal?: string;
}

function collectRefsFromText(
  text: string,
  path: string,
  out: AssetRef[]
): void {
  for (const found of findKeysInText(text)) out.push({ ...found, path });
}

function collectRefsFromValue(
  value: unknown,
  path: string,
  out: AssetRef[]
): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    // 區塊 content 可能是序列化的 JSON（Echoes／Visuals／Concepts）：
    // 解開後以結構路徑走訪，與純 HTML 文字掃描二選一，避免同一個 key 重複記錄
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        collectRefsFromValue(JSON.parse(trimmed), path, out);
        return;
      } catch {
        // 不是 JSON，退回文字掃描
      }
    }
    collectRefsFromText(value, path, out);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) =>
      collectRefsFromValue(item, `${path}[${i}]`, out)
    );
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      collectRefsFromValue(v, path ? `${path}.${k}` : k, out);
    }
  }
}

/**
 * 掃描頁面快照（content 區塊陣列與 metadata）引用的 R2 素材。
 * 規則與 `extractAssetKeysFromContentBlock` 相同（裸 key 與
 * `/api/assets/<key>` URL），額外記下每個引用的 JSON 路徑。
 */
export function collectAssetRefs(snapshot: {
  content: unknown;
  metadata: unknown;
}): AssetRef[] {
  const out: AssetRef[] = [];
  collectRefsFromValue(snapshot.content, 'content', out);
  collectRefsFromValue(snapshot.metadata, 'metadata', out);
  const seen = new Set<string>();
  return out.filter((ref) => {
    const id = `${ref.key}\u0000${ref.path}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
