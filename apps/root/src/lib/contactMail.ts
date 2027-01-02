/** 聯絡表單信件內容的跳脫與清理 */

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'hr',
]);

const VOID_TAGS = new Set(['br', 'hr']);

/** 只有長得像標籤、註解或宣告的片段才當成標記；其餘角括號視為文字 */
const TAG_PATTERN = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^<>]*>|<![^<>]*>/g;
const SIMPLE_TAG = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?\/?>$/;
const HREF_ATTR = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const SAFE_HREF = /^(?:https?:\/\/|mailto:)[^\s<>"'`]+$/i;
/** 控制字元與會改變文字方向的字元 */
const UNSAFE_URL_CHARS = new Set([
  ...Array.from({ length: 0x20 }, (_, code) => code),
  0x7f,
  0x202a,
  0x202b,
  0x202c,
  0x202d,
  0x202e,
  0x2066,
  0x2067,
  0x2068,
  0x2069,
]);

function isSafeHref(url: string): boolean {
  if (!SAFE_HREF.test(url)) return false;
  for (let i = 0; i < url.length; i += 1) {
    if (UNSAFE_URL_CHARS.has(url.charCodeAt(i))) return false;
  }
  return true;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 文字段落只需擋住會被當成標記的字元；既有的實體字元保留 */
function escapeText(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function rebuildTag(raw: string): string {
  const match = SIMPLE_TAG.exec(raw);
  if (!match) return '';
  const closing = match[1] === '/';
  const name = match[2].toLowerCase();

  if (name === 'a') {
    if (closing) return '</a>';
    const href = HREF_ATTR.exec(raw);
    const url = href ? (href[1] ?? href[2] ?? '') : '';
    // 位址已是屬性值的寫法，且不含引號與角括號，原樣放回
    if (!isSafeHref(url)) return '';
    return `<a href="${url}" rel="noopener noreferrer nofollow">`;
  }

  if (!ALLOWED_TAGS.has(name)) return '';
  if (VOID_TAGS.has(name)) return closing ? '' : `<${name}>`;
  return closing ? `</${name}>` : `<${name}>`;
}

/**
 * 表單的訊息是編輯器輸出的 HTML。只保留排版用的標籤並丟掉所有屬性；
 * 連結只留 http、https、mailto 的位址。其餘標記一律移除，文字保留。
 */
export function sanitizeMessageHtml(html: string): string {
  let output = '';
  let cursor = 0;
  const openLinks: string[] = [];
  // 連結文字可以偽裝成別的網址，所以在連結後面把實際位址以文字列出
  const closeLink = (url: string) => `</a> (${url})`;

  for (const match of html.matchAll(TAG_PATTERN)) {
    const index = match.index ?? 0;
    output += escapeText(html.slice(cursor, index));
    cursor = index + match[0].length;

    const tag = rebuildTag(match[0]);
    if (tag.startsWith('<a ')) {
      openLinks.push(tag.slice('<a href="'.length, tag.indexOf('" rel=')));
      output += tag;
    } else if (tag === '</a>') {
      // 開頭被丟掉的連結，結尾也不留
      const url = openLinks.pop();
      if (url !== undefined) output += closeLink(url);
    } else {
      output += tag;
    }
  }

  output += escapeText(html.slice(cursor));
  while (openLinks.length > 0) output += closeLink(openLinks.pop() as string);
  return output;
}

/** 去掉標記後的純文字，用來判斷訊息是否其實是空的 */
export function messagePlainText(html: string): string {
  return html
    .replace(TAG_PATTERN, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
}
