/**
 * 編輯器共用工具——統一 API 存取、asset 操作、dialog/toast helper
 */
/* global RequestInit */

import type { DragEvent as ReactDragEvent } from 'react';

import type { uepDialog as UepDialogType } from '../ui/UepDialog';
import type { uepToast as UepToastType } from '../ui/UepToast';
// Singleton fallback：island hydration 順序不保證，全域 manager 可能尚未掛載
import { uepDialog as dialogSingleton } from '../ui/UepDialog';
import { uepToast as toastSingleton } from '../ui/UepToast';
import { assetOrigin } from './editorHost';
import { notePublicRefs } from './publicRefs';
import { adminRead } from '../../lib/adminPageRead';
// ── API Base ──────────────────────────────────────────────────

/** 編輯器 API 請求的前綴：一律同源相對路徑 `/api/...`（非同源的宿主自行在 fetch 層轉送） */
export const API_BASE = '';

// ── Dialog / Toast（跨 React island 安全取法）─────────────────

export function getDialog(): typeof UepDialogType {
  return (window as any).__uepDialogManager ?? dialogSingleton;
}

export function getToast(): typeof UepToastType {
  return (window as any).__uepToastManager ?? toastSingleton;
}

// ── Admin API 存取 ──────────────────────────────────────────

/**
 * 呼叫同源 SSR proxy 的 JSON API，認證由 proxy 從 httpOnly cookie 轉發。
 * 網路錯誤收斂成 `{ ok: false, error }`，呼叫端不需要各自 try/catch。
 */
export async function apiFetch<T>(
  url: string,
  opts?: RequestInit
): Promise<{ ok: boolean; data?: T; error?: string }> {
  try {
    const res = await adminRead(url, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts?.headers || {}) },
    });
    const body = (await res.json()) as {
      ok: boolean;
      data?: T;
      error?: string;
    };
    notePublicRefs(body);
    return body;
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/**
 * 同層子頁批次排序：一次送出最終順序。逐筆 PUT sortOrder 會讓後端每次
 * 重排同層，中間暫態同號被拉回原順序，排序存不住。
 */
export function reorderPages(
  apiBase: string,
  area: string,
  parentId: string | null,
  order: string[]
): Promise<{ ok: boolean; error?: string }> {
  return apiFetch(`${apiBase}/api/content/${area}/reorder`, {
    method: 'PUT',
    body: JSON.stringify({ parentId, order }),
  });
}

/** 編輯器暫存中、尚未送出的子頁排序 */
export interface PendingReorder {
  parentId: string;
  order: string[];
}

/**
 * 送出暫存排序；失敗時提示並回傳 false，呼叫端應保留暫存以便重試。
 */
export async function commitPendingReorder(
  apiBase: string,
  area: string,
  pending: PendingReorder
): Promise<boolean> {
  const result = await reorderPages(
    apiBase,
    area,
    pending.parentId,
    pending.order
  );
  if (!result.ok) {
    getToast().error(`排序儲存失敗: ${result.error ?? '未知錯誤'}`);
    return false;
  }
  return true;
}

/**
 * 依暫存排序排列伺服器清單：暫存中仍存在的項目依暫存順序，
 * 暫存之後新增的項目依伺服器順序接在後面，已刪除的項目略過。
 */
export function applyPendingOrder<T extends { id: string }>(
  items: T[],
  pendingOrder: string[] | null
): T[] {
  if (!pendingOrder) return items;
  const byId = new Map(items.map((item) => [item.id, item]));
  const ordered: T[] = [];
  for (const id of pendingOrder) {
    const item = byId.get(id);
    if (item) {
      ordered.push(item);
      byId.delete(id);
    }
  }
  for (const item of items) {
    if (byId.has(item.id)) ordered.push(item);
  }
  return ordered;
}

export function sameOrder(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * 清單列拖曳起手：以整列為拖曳影像並寫入 dataTransfer（Firefox 沒有
 * setData 不會啟動拖曳）。呼叫端的 is-dragging 樣式要延到下一幀再套，
 * 否則瀏覽器截取拖曳影像時會連同變淡的樣式一起拍進去。
 */
export function beginRowDrag(e: ReactDragEvent<HTMLElement>, idx: number) {
  const row = e.currentTarget;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(idx));
  const rect = row.getBoundingClientRect();
  e.dataTransfer.setDragImage(
    row,
    Math.max(0, e.clientX - rect.left),
    Math.max(0, e.clientY - rect.top)
  );
}

// ── Asset URL 工具 ──────────────────────────────────────────

/** 將 R2 key 轉為完整的 asset URL */
export function buildAssetUrl(key: string): string {
  if (key.startsWith('/api/assets/')) {
    const path = key.slice('/api/assets/'.length);
    return `${assetOrigin()}/api/assets/${path.split('/').map(encodeURIComponent).join('/')}`;
  }
  return `${assetOrigin()}/api/assets/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/** 將裸 R2 key 轉為統一的 /api/assets/ 路徑 */
export function toAssetPath(key: string): string {
  return key.startsWith('/api/assets/') ? key : `/api/assets/${key}`;
}

/** 從 src URL 提取 R2 key */
export function extractAssetKey(src: string): string | null {
  const marker = '/api/assets/';
  const idx = src.indexOf(marker);
  if (idx === -1) return null;
  return decodeURIComponent(src.slice(idx + marker.length));
}

// ── 存檔時的 metadata 合流 ──────────────────────────────────

/**
 * 決定 `progressPage`／`gateExempt` 存檔時要用誰的值。
 *
 * 這兩個欄位有兩個入口：編輯器 Inspector，以及 `/admin/settings` 進度總覽的
 * 就地切換（metadata-only PATCH）。編輯器的 PUT 送整份 metadata，開頁當下的
 * 快照直接送出去就會把總覽剛改的值靜默還原——使用者甚至不知道自己覆蓋了什麼。
 *
 * 規則：使用者在這個編輯器動過的欄位以編輯器為準（那是明確的意圖），沒動過
 * 的一律讓伺服器贏。讀不到伺服器狀態（`latest` 為 null）時退回本地值，保持
 * 舊行為——存檔不該因為多出來的那次查詢失敗而中斷。
 */
export function resolveProgressToggles(
  latest: Record<string, unknown> | null,
  local: { progressPage: boolean; gateExempt: boolean },
  touched: { progressPage: boolean; gateExempt: boolean }
): { progressPage: boolean; gateExempt: boolean } {
  if (!latest) return { ...local };
  return {
    progressPage: touched.progressPage
      ? local.progressPage
      : latest.progressPage === true,
    gateExempt: touched.gateExempt
      ? local.gateExempt
      : latest.gateExempt === true,
  };
}

// ── 互聯 key 顯示 ──────────────────────────────────────────

/**
 * 互聯 key 的統一顯示文字：命名空間中文名 + key。
 *
 * Echo Spot 與 Visual Clue 引用的是同一套命名空間（entityKey／storyKey），
 * bubble 上的字樣就該一致——各自寫死過「無 entityKey」和「插圖 xxx」，
 * 讀者無從得知兩者其實在講同一件事。
 */
export function formatInterlinkKey(
  keyType: 'entity' | 'story',
  key?: string
): string {
  const trimmed = key?.trim();
  if (!trimmed) return keyType === 'story' ? '無 storyKey' : '無 entityKey';
  return `${keyType === 'story' ? '劇情點' : '實體'} ${trimmed}`;
}

// ── Asset CRUD ──────────────────────────────────────────────

export interface UploadResult {
  key: string;
  url: string;
  size: number;
}

/** 上傳檔案到 R2（走 Astro SSR proxy，自動帶 JWT） */
export async function uploadAsset(file: File): Promise<UploadResult | null> {
  const formData = new FormData();
  formData.append('file', file);
  try {
    const res = await fetch(`/api/assets`, {
      method: 'POST',
      body: formData,
    });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    const json = (await res.json()) as {
      ok: boolean;
      data: UploadResult;
    };
    if (!json.ok) throw new Error('Upload returned ok=false');
    return json.data;
  } catch (err) {
    console.error('Upload error:', err);
    return null;
  }
}

/** 刪除 R2 asset（走 Astro SSR proxy，自動帶 JWT） */
export async function deleteAsset(key: string): Promise<void> {
  const encoded = key.split('/').map(encodeURIComponent).join('/');
  await fetch(`/api/assets/${encoded}`, { method: 'DELETE' });
}

// ── Asset 列表查詢 ──────────────────────────────────────────

export interface AssetItem {
  key: string;
  size: number;
  contentType: string;
  originalName: string;
  referenced: boolean;
  referencedBy?: string[];
}

/** 取得圖片列表（孤兒排前面）*/
export async function fetchImageAssets(): Promise<AssetItem[]> {
  try {
    const res = await fetch(`/api/assets?prefix=images/&limit=500`);
    if (!res.ok) return [];
    const json = (await res.json()) as {
      ok: boolean;
      data: { items: AssetItem[] };
    };
    if (!json.ok) return [];
    const items = json.data.items.filter(
      (i) => i.contentType?.startsWith('image/') || i.key.startsWith('images/')
    );
    items.sort((a, b) => {
      if (a.referenced === b.referenced) return 0;
      return a.referenced ? 1 : -1;
    });
    return items;
  } catch {
    return [];
  }
}

/** 取得音檔列表（孤兒排前面）*/
export async function fetchAudioAssets(): Promise<AssetItem[]> {
  try {
    const res = await fetch(`/api/assets?prefix=audio/&limit=500`);
    if (!res.ok) return [];
    const json = (await res.json()) as {
      ok: boolean;
      data: { items: AssetItem[] };
    };
    if (!json.ok) return [];
    const items = json.data.items.filter(
      (i) => i.contentType?.startsWith('audio/') || i.key.startsWith('audio/')
    );
    items.sort((a, b) => {
      if (a.referenced === b.referenced) return 0;
      return a.referenced ? 1 : -1;
    });
    return items;
  } catch {
    return [];
  }
}

// ── HTML → Markdown 轉換（編輯器匯出用）─────────────────────

/**
 * 將 TipTap 產生的 HTML 轉為可讀的 Markdown。
 * 著重文字可讀性，複雜格式（顏色、字型大小、highlight）會被忽略。
 */
export function htmlToMarkdown(html: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  function walk(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const inner = Array.from(el.childNodes).map(walk).join('');

    switch (tag) {
      // 區塊元素
      case 'p':
        return inner.trim() ? inner + '\n\n' : '\n';
      case 'h1':
        return `# ${inner.trim()}\n\n`;
      case 'h2':
        return `## ${inner.trim()}\n\n`;
      case 'h3':
        return `### ${inner.trim()}\n\n`;
      case 'blockquote':
        return (
          inner
            .split('\n')
            .filter((l) => l.trim())
            .map((l) => `> ${l.trim()}`)
            .join('\n') + '\n\n'
        );
      case 'ul':
      case 'ol':
        return inner + '\n';
      case 'li': {
        const parent = el.parentElement?.tagName.toLowerCase();
        const prefix =
          parent === 'ol'
            ? `${Array.from(el.parentElement!.children).indexOf(el) + 1}. `
            : '- ';
        return prefix + inner.trim() + '\n';
      }
      case 'pre':
        return `\`\`\`\n${inner.trim()}\n\`\`\`\n\n`;
      case 'hr':
        return '---\n\n';
      case 'br':
        return '\n';

      // 行內格式
      case 'strong':
      case 'b':
        return `**${inner}**`;
      case 'em':
      case 'i':
        return `*${inner}*`;
      case 's':
      case 'del':
        return `~~${inner}~~`;
      case 'code':
        return el.parentElement?.tagName.toLowerCase() === 'pre'
          ? inner
          : `\`${inner}\``;
      case 'a':
        return `[${inner}](${el.getAttribute('href') || ''})`;
      case 'img':
        // 圖片是區塊節點，自成一段
        return `![${el.getAttribute('alt') || ''}](${el.getAttribute('src') || ''})\n\n`;

      // 格式標籤：保留文字，忽略格式
      case 'u':
      case 'mark':
      case 'span':
        return inner;
      case 'div': {
        const role = el.getAttribute('data-role');
        // 音訊節點沒有文字內容，以標籤代表
        if (role === 'audio-player') {
          return `🎵 ${el.getAttribute('data-label') || '音訊'}\n\n`;
        }
        // 對話節點自成一段，其餘 div 只取內容
        return role === 'uep' && inner.trim() ? inner + '\n\n' : inner;
      }

      default:
        return inner;
    }
  }

  /** 沒有文字、除 <br> 外沒有任何元素的段落 */
  function isEmptyParagraph(node: Node): boolean {
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as Element;
    return (
      el.tagName === 'P' &&
      !el.textContent?.trim() &&
      !el.querySelector(':not(br)')
    );
  }

  // 頂層的空段落是作者留下的空白段，其餘內容照常轉換；
  // 相鄰區塊之間有 k 個空段落時輸出 2(k+1) 個換行。
  let output = '';
  let pending = '';
  let emptyCount = 0;
  let afterHeading = false;

  function flush() {
    const block = pending.replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
    pending = '';
    if (!block.trim()) return false;
    if (output) {
      // 匯入端的標題語法會吞掉後面的空行，改用不可見的不換行空格行佔位
      output += afterHeading
        ? `\n\n${'\u00a0\n\n'.repeat(emptyCount)}`
        : '\n'.repeat(2 * (emptyCount + 1));
    }
    output += block;
    emptyCount = 0;
    return true;
  }

  let lastTag = '';
  for (const node of Array.from(doc.body.childNodes)) {
    if (isEmptyParagraph(node)) {
      if (flush()) afterHeading = /^H[1-3]$/.test(lastTag);
      emptyCount += 1;
      continue;
    }
    const text = walk(node);
    if (text.trim()) lastTag = node.nodeName;
    pending += text;
  }
  flush();

  return output.trim() + '\n';
}
