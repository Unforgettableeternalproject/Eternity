/**
 * 儲存的內容區塊 → 編輯器載入用 HTML。
 * 編輯頁 SSR、TipTap 初始化與批次匯出共用；本模組不得引入瀏覽器或 UI 相依。
 */

/** 內容區塊轉 HTML；單一 rich_text 區塊直接回傳原始 HTML */
export function blocksToHtml(blocks: any[]): string {
  if (!blocks || blocks.length === 0) return '<p></p>';

  // New format: rich_text type returns HTML directly
  if (blocks.length === 1 && blocks[0].type === 'rich_text') {
    return blocks[0].content;
  }

  // Legacy format: convert block by block
  return blocks
    .map((block: any) => {
      switch (block.type) {
        case 'heading': {
          const level = block.attrs?.level || 2;
          return `<h${level}>${block.content}</h${level}>`;
        }
        case 'blockquote':
          return `<blockquote><p>${block.content}</p></blockquote>`;
        case 'divider':
          return '<hr>';
        case 'code':
          return `<pre><code>${block.content}</code></pre>`;
        case 'image':
          return `<img src="${block.content}" alt="${block.attrs?.alt || ''}" />`;
        default:
          return `<p>${block.content}</p>`;
      }
    })
    .join('');
}

/**
 * 依編輯器模式取出 TipTap 要載入的 HTML。
 * concepts.type 的區塊含結構化資料，TipTap 只編輯第一個 rich_text（引言）。
 */
export function resolveEditorSourceHtml(blocks: any[], modeId: string): string {
  if (modeId === 'concepts.type') {
    return blocks?.find((b) => b.type === 'rich_text')?.content || '<p></p>';
  }
  return blocksToHtml(blocks) || '<p></p>';
}
