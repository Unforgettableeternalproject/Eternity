/**
 * HTML 內的 R2 素材引用（img／audio／內嵌音訊節點）。
 *
 * 伺服器的 collectAssetRefs 對 HTML 字串只回 `content[n].content` 路徑，
 * 「第 N 張圖片」這類人話由這裡在客戶端依出現順序推導。
 */

export type HtmlAssetKind = 'image' | 'audio' | 'inline-audio';

export interface HtmlAssetRef {
  key: string;
  kind: HtmlAssetKind;
  /** 同 kind 內第幾個（1 起算，依文件順序） */
  ordinal: number;
}

const BARE_KEY = /^(images|audio|files)\/[^\s"'<>\\]+$/;
const ASSET_URL = /\/api\/assets\/((?:images|audio|files)\/[^\s"'<>\\?#]+)/;

function decode(key: string): string {
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

/** 裸 key 或 `/api/assets/<key>`（含站外 origin 前綴）轉成解碼後的 key；非素材回 null */
export function assetKeyFromUrl(
  value: string | null | undefined
): string | null {
  if (!value) return null;
  const v = value.trim();
  if (BARE_KEY.test(v)) return decode(v);
  const m = ASSET_URL.exec(v);
  return m ? decode(m[1]) : null;
}

/** 文件順序列出 HTML 內所有素材引用（同 key 多處會多筆） */
export function extractHtmlAssets(html: string): HtmlAssetRef[] {
  if (!html) return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const refs: HtmlAssetRef[] = [];
  const counters: Record<HtmlAssetKind, number> = {
    image: 0,
    audio: 0,
    'inline-audio': 0,
  };
  const push = (kind: HtmlAssetKind, raw: string | null) => {
    const key = assetKeyFromUrl(raw);
    if (!key) return;
    counters[kind] += 1;
    refs.push({ key, kind, ordinal: counters[kind] });
  };
  doc.body
    .querySelectorAll('img, audio, source, [data-role="audio-player"]')
    .forEach((el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === 'img') push('image', el.getAttribute('src'));
      else if (tag === 'audio') push('audio', el.getAttribute('src'));
      else if (tag === 'source') {
        // <audio><source> 才算音訊，<picture><source> 不處理
        if (el.parentElement?.tagName.toLowerCase() === 'audio') {
          push('audio', el.getAttribute('src'));
        }
      } else push('inline-audio', el.getAttribute('data-src'));
    });
  return refs;
}

const KIND_LABEL: Record<HtmlAssetKind, (n: number, total: number) => string> =
  {
    image: (n) => `第 ${n} 張圖片`,
    audio: (n, total) => (total > 1 ? `第 ${n} 個音訊` : '音訊'),
    'inline-audio': (n, total) =>
      total > 1 ? `第 ${n} 個內嵌音訊` : '內嵌音訊',
  };

/** 以 key 在 HTML 中的出現位置描述素材；同 key 多處以頓號串接 */
export function describeHtmlAssetKey(html: string, key: string): string {
  const refs = extractHtmlAssets(html);
  const hits = refs.filter((r) => r.key === key);
  if (hits.length === 0) return key;
  return hits
    .map((r) => {
      const total = refs.filter((x) => x.kind === r.kind).length;
      return KIND_LABEL[r.kind](r.ordinal, total);
    })
    .join('、');
}

const META_LABELS: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^metadata\.images\[(\d+)\]\.file$/, (m) => `第 ${Number(m[1]) + 1} 張圖片`],
  [/^metadata\.audioFile$/, () => '音檔'],
  [/^metadata\.coverImage$/, () => '封面圖'],
];

/** 非 HTML 路徑（metadata 欄位）的人話；P1 僅為容錯，P2 結構化 zone 才會大量用到 */
export function describeMetadataPath(path: string): string | null {
  for (const [re, fn] of META_LABELS) {
    const m = re.exec(path);
    if (m) return fn(m);
  }
  return null;
}
