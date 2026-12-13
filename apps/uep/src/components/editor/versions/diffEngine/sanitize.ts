/* global Document */
/**
 * 舊版 HTML 的渲染消毒。
 *
 * 版本內容雖來自管理員，歷史上可能含已不被 schema 允許的節點或貼入的任意
 * 標記，一律視為不可信。DOMParser 產生的文件是惰性的（不執行腳本、不載入
 * 資源），在其上以白名單重建，再輸出 innerHTML。
 *
 * 規則：
 * - 未列入白名單的標籤：script／style／iframe／object／embed／form 等整段刪除，
 *   其餘未知標籤保留子節點（解包）。
 * - 屬性：只留白名單與 `data-*`；一律丟棄 `on*` 與 `style`（避免 url() 外連）。
 * - 網址屬性（href／src／poster）只放行 http(s)、mailto、相對路徑與
 *   `data:image/(png|jpeg|gif|webp)`；其餘整個屬性移除。
 */

import { assetKeyFromUrl } from './htmlAssets';

const ALLOWED_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'caption',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'rp',
  'rt',
  'ruby',
  's',
  'small',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
  'audio',
  'source',
]);

/** 連同內容一起刪除的標籤 */
const DROP_WITH_CONTENT = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'svg',
  'math',
  'template',
  'noscript',
  'video',
  'canvas',
]);

const ALLOWED_ATTRS = new Set([
  'href',
  'src',
  'alt',
  'title',
  'width',
  'height',
  'colspan',
  'rowspan',
  'lang',
  'dir',
  'controls',
  'preload',
  'type',
  'open',
]);

const URL_ATTRS = new Set(['href', 'src']);

/** 編輯器自訂節點輸出的 class（見各 *Node.ts 的 renderHTML） */
const ALLOWED_CLASSES = new Set([
  'tiptap-echo-spot',
  'tiptap-inline-audio',
  'tiptap-progress-marker',
  'tiptap-uep-dialogue',
  'tiptap-visual-clue',
  'is-start',
  'is-gate',
  'is-clear',
]);

function safeUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\u0000- ]+/g, '').toLowerCase();
  if (v === '') return true;
  if (v.startsWith('data:')) {
    return /^data:image\/(png|jpeg|gif|webp);/.test(v);
  }
  if (/^[a-z][a-z0-9+.-]*:/.test(v)) {
    return /^(https?:|mailto:)/.test(v);
  }
  // 相對路徑、`//host/…`、`#hash`
  return true;
}

export interface MissingAssetInfo {
  deletedAt?: string | null;
}

export interface SanitizeOptions {
  /** 已遺失的素材 key（解碼後）；命中的 img／audio／內嵌音訊會換成「素材已失去」徽章 */
  missing?: Map<string, MissingAssetInfo>;
}

function cleanNode(node: Element): void {
  const children = Array.from(node.childNodes);
  for (const child of children) {
    if (child.nodeType === 8) {
      child.parentNode?.removeChild(child);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();

    if (DROP_WITH_CONTENT.has(tag)) {
      el.remove();
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      cleanNode(el);
      while (el.firstChild) el.parentNode?.insertBefore(el.firstChild, el);
      el.remove();
      continue;
    }

    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
      } else if (name === 'class') {
        const safe = attr.value
          .split(/\s+/)
          .filter((c) => ALLOWED_CLASSES.has(c) || /^vh-[\w-]+$/.test(c))
          .join(' ');
        if (safe) el.setAttribute('class', safe);
        else el.removeAttribute('class');
      } else if (name.startsWith('data-')) {
        if (!/^data-[a-z0-9-]+$/.test(name)) el.removeAttribute(attr.name);
      } else if (!ALLOWED_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
      } else if (URL_ATTRS.has(name) && !safeUrl(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
    if (tag === 'a') {
      el.setAttribute('rel', 'noopener noreferrer nofollow');
      el.setAttribute('target', '_blank');
    }
    cleanNode(el);
  }
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 素材遺失徽章：位置顯示「素材已失去」、原 key、刪除時間（皆以 textContent 寫入） */
function buildMissingBadge(
  doc: Document,
  key: string,
  info: MissingAssetInfo,
  kindLabel: string
): HTMLElement {
  const badge = doc.createElement('span');
  badge.setAttribute('class', 'vh-missing');
  badge.setAttribute('data-missing-key', key);
  const title = doc.createElement('strong');
  title.textContent = `${kindLabel}素材已失去`;
  const keyEl = doc.createElement('code');
  keyEl.textContent = key;
  badge.append(title, ' ', keyEl);
  if (info.deletedAt) {
    const when = doc.createElement('em');
    when.textContent = `（已於 ${formatDate(info.deletedAt)} 刪除）`;
    badge.append(' ', when);
  }
  return badge;
}

function annotateMissing(
  doc: Document,
  missing: Map<string, MissingAssetInfo>
): void {
  const targets = Array.from(
    doc.body.querySelectorAll('img, audio, [data-role="audio-player"]')
  );
  for (const el of targets) {
    const tag = el.tagName.toLowerCase();
    const isInline = tag === 'div';
    // <audio> 的來源可能在 src 或子層 <source src>，任一遺失即標示
    const candidates = isInline
      ? [el.getAttribute('data-src')]
      : [
          el.getAttribute('src'),
          ...(tag === 'audio'
            ? Array.from(el.querySelectorAll('source')).map((s) =>
                s.getAttribute('src')
              )
            : []),
        ];
    let key: string | null = null;
    let info: MissingAssetInfo | undefined;
    for (const c of candidates) {
      const k = assetKeyFromUrl(c);
      if (k && missing.has(k)) {
        key = k;
        info = missing.get(k);
        break;
      }
    }
    if (!key || !info) continue;
    const kindLabel = tag === 'img' ? '圖片' : isInline ? '內嵌音訊' : '音訊';
    el.replaceWith(buildMissingBadge(doc, key, info, kindLabel));
  }
}

export function sanitizeHtml(html: string, options?: SanitizeOptions): string {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  cleanNode(doc.body);
  if (options?.missing && options.missing.size > 0) {
    annotateMissing(doc, options.missing);
  }
  return doc.body.innerHTML;
}
