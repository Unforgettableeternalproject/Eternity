/** History 頁面內容區塊（API 回傳的 content 陣列元素） */
export interface HistoryContentBlock {
  id: string;
  type: string;
  content: string;
  attrs?: Record<string, unknown>;
}

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/** 將內容區塊轉成 HTML；rich_text 直接回傳，舊格式逐塊轉換 */
export function renderHistoryBlocks(
  blocks: HistoryContentBlock[] | undefined
): string {
  if (!blocks?.length) return '';

  return blocks
    .map((block) => {
      const content = block.content || '';
      switch (block.type) {
        case 'rich_text':
          return content;
        case 'paragraph':
          return /<\/?[a-z][\s\S]*>/i.test(content)
            ? content
            : `<p>${escapeHtml(content)}</p>`;
        case 'heading': {
          const rawLevel = Number(block.attrs?.level ?? 2);
          const level = Math.min(6, Math.max(1, rawLevel));
          return `<h${level}>${escapeHtml(content)}</h${level}>`;
        }
        case 'blockquote':
          return `<blockquote><p>${escapeHtml(content)}</p></blockquote>`;
        case 'code':
          return `<pre><code>${escapeHtml(content)}</code></pre>`;
        case 'divider':
          return '<hr />';
        case 'image':
          return `<img src="${escapeHtml(content)}" alt="${escapeHtml(String(block.attrs?.alt ?? ''))}" />`;
        default:
          return content;
      }
    })
    .join('\n');
}
