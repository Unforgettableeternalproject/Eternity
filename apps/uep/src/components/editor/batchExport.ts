/**
 * 批次匯出：勾選樹、逐頁抓取轉換、失敗彙整與 zip 打包。
 */

/* global AbortSignal */
import {
  isRedactedMetadata,
  REDACTED_STUB_ERROR,
  adminRead,
} from '../../lib/adminPageRead';
import { normalizeEditorHtml } from './editorExtensions';
import { resolveEditorMode, TREE_HIDDEN_TYPES } from './editorModeRegistry';
import { buildExportFilename, buildMarkdownExport } from './exportMarkdown';
import { resolveEditorSourceHtml } from './pageContent';

export interface SourceTreeNode {
  id: string;
  title: string;
  slug: string;
  pageType: string;
  children?: SourceTreeNode[];
}

export interface ExportNode {
  id: string;
  title: string;
  /** 不含 area 前綴的頁面路徑（即編輯器的 pageSlug） */
  pageSlug: string;
  /** 不支援匯出的原因；null 表示可匯出 */
  disabledReason: string | null;
  children: ExportNode[];
}

/**
 * 頁面樹 → 匯出勾選樹。可見範圍與 EditorPageTree 一致：
 * page／homepage 節點略過本身但保留子層，隱藏型別整支不列。
 */
export function buildExportTree(
  area: string,
  nodes: SourceTreeNode[]
): ExportNode[] {
  return nodes.flatMap((node) => {
    const children = node.children ?? [];
    if (node.pageType === 'page' || node.pageType === 'homepage') {
      return buildExportTree(area, children);
    }
    if (TREE_HIDDEN_TYPES[area]?.has(node.pageType)) return [];

    const pageSlug = node.id.startsWith(`${area}/`)
      ? node.id.slice(area.length + 1)
      : '';
    const mode = resolveEditorMode({
      area,
      zoneId: area,
      pageType: node.pageType || 'section',
      pageSlug,
    });
    return [
      {
        id: node.id,
        title: node.title || node.slug,
        pageSlug,
        disabledReason: !pageSlug
          ? '區域入口頁不支援匯出'
          : mode.needsTipTap
            ? null
            : `${mode.toolbarLabel} 沒有可匯出的文章內容`,
        children: buildExportTree(area, children),
      },
    ];
  });
}

/** 節點本身與所有後代中可匯出者（依樹狀順序） */
export function collectExportable(nodes: ExportNode[]): ExportNode[] {
  return nodes.flatMap((node) => [
    ...(node.disabledReason ? [] : [node]),
    ...collectExportable(node.children),
  ]);
}

/** 勾選／取消節點時連動所有後代；不反向改動祖先 */
export function toggleSelection(
  selected: ReadonlySet<string>,
  node: ExportNode,
  checked: boolean
): Set<string> {
  const next = new Set(selected);
  for (const { id } of collectExportable([node])) {
    if (checked) next.add(id);
    else next.delete(id);
  }
  return next;
}

/**
 * 沿用單頁匯出的檔名；撞名（含大小寫不同，解壓後會互相覆蓋）時加序號。
 */
export function assignZipFilenames(slugs: string[]): string[] {
  const used = new Set<string>();
  return slugs.map((slug) => {
    const base = buildExportFilename(slug);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      name = base.replace(/\.md$/, `_${n}.md`);
    }
    used.add(name.toLowerCase());
    return name;
  });
}

/** 抓取已儲存的單頁並轉成匯出內容；任何無法忠實匯出的情況都拋錯 */
export async function exportStoredPage(
  apiBase: string,
  area: string,
  pageSlug: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  // 走同源 proxy，管理員認證由 cookie 轉發
  const res = await adminRead(
    `${apiBase}/api/content/${area}/${pageSlug}`,
    { cache: 'no-store', signal },
    fetchImpl
  );
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.ok || !json.data) {
    throw new Error(json?.error || `讀取失敗（HTTP ${res.status}）`);
  }
  const page = json.data;
  if (isRedactedMetadata(page.metadata)) throw new Error(REDACTED_STUB_ERROR);
  if (!Array.isArray(page.content)) throw new Error('頁面內容格式不符');

  const pageType = page.pageType || 'section';
  const mode = resolveEditorMode({
    area,
    zoneId: area,
    pageType,
    pageSlug,
  });
  return buildMarkdownExport({
    html: normalizeEditorHtml(resolveEditorSourceHtml(page.content, mode.id)),
    title: page.title || '',
    slug: pageSlug,
    area,
    pageType,
    icon: page.metadata?.icon || '',
    description: page.metadata?.description || '',
  }).content;
}

export interface ExportFile {
  filename: string;
  content: string;
}

export interface ExportFailure {
  title: string;
  pageSlug: string;
  reason: string;
}

export const EXPORT_CONCURRENCY = 4;

/**
 * 限制並行數逐頁匯出；單頁失敗記入 failures，不中斷其他頁。
 * 回傳順序與輸入一致。
 */
export async function runBatchExport(
  pages: Pick<ExportNode, 'title' | 'pageSlug'>[],
  exportPage: (pageSlug: string) => Promise<string>,
  onProgress?: (done: number) => void,
  signal?: AbortSignal,
  concurrency = EXPORT_CONCURRENCY
): Promise<{ files: ExportFile[]; failures: ExportFailure[] }> {
  const filenames = assignZipFilenames(pages.map((p) => p.pageSlug));
  const results: (ExportFile | ExportFailure)[] = new Array(pages.length);
  let cursor = 0;
  let done = 0;

  const worker = async () => {
    while (cursor < pages.length && !signal?.aborted) {
      const index = cursor++;
      const { title, pageSlug } = pages[index];
      try {
        results[index] = {
          filename: filenames[index],
          content: await exportPage(pageSlug),
        };
      } catch (e) {
        results[index] = {
          title,
          pageSlug,
          reason: e instanceof Error ? e.message : String(e),
        };
      }
      onProgress?.(++done);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, pages.length) }, worker)
  );

  const files: ExportFile[] = [];
  const failures: ExportFailure[] = [];
  for (const result of results) {
    if (!result) continue;
    if ('content' in result) files.push(result);
    else failures.push(result);
  }
  return { files, failures };
}

export async function buildExportZip(files: ExportFile[]) {
  // 只有匯出時才載入壓縮套件
  const { zipSync, strToU8 } = await import('fflate');
  return zipSync(
    Object.fromEntries(files.map((f) => [f.filename, strToU8(f.content)]))
  );
}

export function buildZipFilename(area: string, now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${area}_${date}-${time}.zip`;
}
