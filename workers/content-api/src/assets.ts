interface ContentLikeBlock {
  type?: string;
  content?: string;
}

// key 擷取到空白、引號、`<>\?#)` 或結尾為止，與 applyAssetRemap 的置換邊界一致
const assetUrlRegex =
  /\/api\/assets\/((?:images|audio|files)\/[^\s"'<>\\?#)]+)/g;
const bareKeyRegex = /^(images|audio|files)\/[^\s"'<>\\]+$/;

function normalizeAssetKey(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

function addAssetKeysFromText(text: string, keys: Set<string>): void {
  if (bareKeyRegex.test(text)) {
    keys.add(normalizeAssetKey(text));
  }

  assetUrlRegex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = assetUrlRegex.exec(text)) !== null) {
    keys.add(normalizeAssetKey(match[1]));
  }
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
}

function collectRefsFromText(
  text: string,
  path: string,
  out: AssetRef[]
): void {
  if (bareKeyRegex.test(text)) {
    out.push({ key: normalizeAssetKey(text), path });
  }
  const urlRegex = new RegExp(assetUrlRegex.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(text)) !== null) {
    out.push({ key: normalizeAssetKey(match[1]), path });
  }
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
