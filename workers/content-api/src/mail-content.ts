/**
 * 通知信的內容：只有主旨、作者引言、項目的顯示文字與連結，不含任何頁面內文
 * 與圖片。退訂連結以佔位字串表示，寄出時換成收件人各自的網址。
 */

/** 佔位字串以私用區字元包住，作者輸入與頁面標題裡的同一字元會先移除 */
const MARK = '\uE000';
const UNSUBSCRIBE_PLACEHOLDER = `${MARK}unsubscribe_url${MARK}`;
const withoutMark = (value: string) => value.replaceAll(MARK, '');

export interface MailItem {
  label: string;
  url: string;
}

export interface RenderedMail {
  html: string;
  text: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 站台網址去掉結尾斜線；未設定回 null */
export const trimOrigin = (value: string | undefined) =>
  value?.replace(/\/+$/, '') || null;

/** 與前台的深層連結規則一致：歌曲用 `?song=`，其餘用 `?page=` */
export function pageUrl(
  site: string,
  page: { area: string; slug: string; page_type: string }
): string {
  const param =
    page.area === 'echoes' && page.page_type === 'song' ? 'song' : 'page';
  const slug = encodeURIComponent(page.slug).replace(/%2F/g, '/');
  return `${site}/${page.area}?${param}=${slug}`;
}

const FOOTER =
  '這封信由 U.E.P（Unforgettableeternalproject）寄出，因為你訂閱了更新通知。';

export function renderMail(input: {
  subject: string;
  intro: string;
  items: MailItem[];
}): RenderedMail {
  const subject = withoutMark(input.subject);
  const intro = withoutMark(input.intro);
  const items = input.items.map((item) => ({
    label: withoutMark(item.label),
    url: item.url,
  }));
  const text = [
    subject,
    ...(intro ? ['', intro] : []),
    '',
    ...items.flatMap((item) => [`・${item.label}`, `  ${item.url}`]),
    '',
    '--',
    FOOTER,
    `取消訂閱：${UNSUBSCRIBE_PLACEHOLDER}`,
    '',
  ].join('\n');

  const paragraphs = intro
    ? `<p style="margin:0 0 16px">${escapeHtml(intro).replace(/\r?\n/g, '<br>')}</p>\n`
    : '';
  const list = items
    .map(
      (item) =>
        `<li style="margin:0 0 8px"><a href="${escapeHtml(item.url)}">${escapeHtml(item.label)}</a></li>`
    )
    .join('\n');
  const html = `<!doctype html>
<html lang="zh-Hant">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;font-family:sans-serif;line-height:1.6">
<h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(subject)}</h1>
${paragraphs}<ul style="padding-left:20px;margin:0 0 24px">
${list}
</ul>
<hr>
<p style="font-size:12px;color:#666">${FOOTER}<br>
<a href="${UNSUBSCRIBE_PLACEHOLDER}">取消訂閱</a></p>
</body>
</html>`;

  return { html, text };
}

export function withUnsubscribeUrl(
  mail: RenderedMail,
  url: string
): RenderedMail {
  return {
    html: mail.html.replaceAll(UNSUBSCRIBE_PLACEHOLDER, url),
    text: mail.text.replaceAll(UNSUBSCRIBE_PLACEHOLDER, url),
  };
}
