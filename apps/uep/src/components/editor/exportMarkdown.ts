/**
 * Markdown 匯出的內容與檔名規則——單頁匯出與批次匯出共用。
 */

import { htmlToMarkdown } from './editorHelpers';
import { stripMediaToken } from '../../lib/mediaUrl';

export interface MarkdownExportInput {
  /** 編輯器正規化後的 HTML */
  html: string;
  title: string;
  /** 不含 area 前綴的頁面路徑 */
  slug: string;
  area: string;
  pageType: string;
  icon?: string;
  description?: string;
  exportedAt?: string;
}

export function buildExportFilename(slug: string): string {
  return `${(slug || 'page').replace(/\//g, '_')}.md`;
}

const ASSET_URL_RE = /\/api\/assets\/[^\s"')<>]+/g;

export function buildMarkdownExport({
  html,
  title,
  slug,
  area,
  pageType,
  icon,
  description,
  exportedAt = new Date().toISOString(),
}: MarkdownExportInput): { filename: string; content: string } {
  const frontmatter = [
    '---',
    `title: "${title.replace(/"/g, '\\"')}"`,
    `slug: "${slug}"`,
    `area: "${area}"`,
    `pageType: "${pageType}"`,
    ...(icon ? [`icon: "${icon}"`] : []),
    ...(description
      ? [`description: "${description.replace(/"/g, '\\"')}"`]
      : []),
    `exportedAt: "${exportedAt}"`,
    '---',
    '',
  ].join('\n');

  return {
    filename: buildExportFilename(slug),
    // 匯出檔不帶任何人的 media token
    content:
      frontmatter +
      htmlToMarkdown(html).replace(ASSET_URL_RE, (url) => stripMediaToken(url)),
  };
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
