/** 訪客預覽的讀取與整理 */

export interface GuestNode {
  id: string;
  title: string;
  pageType: string;
  metadata?: Record<string, unknown> | null;
  children?: GuestNode[];
}

export interface GuestPageData {
  title: string;
  content: Array<{ type?: string; content?: string }>;
  metadata: Record<string, unknown>;
}

export type GuestResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'login' }
  | { status: 'error'; error: string };

/**
 * 以訪客身分讀取。只有伺服器明確表示這是訪客視圖時才交出資料，避免把
 * 管理員看到的完整內容當成預覽。
 */
export async function fetchAsGuest<T>(path: string): Promise<GuestResult<T>> {
  try {
    const res = await fetch(`${path}?as=guest`);
    const body = (await res.json()) as {
      ok?: boolean;
      data?: T;
      viewer?: string;
      preview?: boolean;
      error?: string;
    };
    if (body.viewer === 'guest') {
      if (body.ok && body.preview === true) {
        return { status: 'ok', data: body.data as T };
      }
      if (body.error === 'login_required') return { status: 'login' };
    }
    return {
      status: 'error',
      error: body.error || '伺服器沒有回傳訪客視圖，請重新登入後再試',
    };
  } catch (error) {
    return { status: 'error', error: String(error) };
  }
}

export const isMasked = (node: GuestNode) =>
  node.metadata?.loginRequired === true;

export function countNodes(nodes: GuestNode[]): {
  real: number;
  masked: number;
} {
  let real = 0;
  let masked = 0;
  for (const node of nodes) {
    if (isMasked(node)) masked++;
    else real++;
    const nested = countNodes(node.children ?? []);
    real += nested.real;
    masked += nested.masked;
  }
  return { real, masked };
}

/** 回應裡提到的圖片、音檔與附件 */
export function collectAssetKeys(data: unknown): string[] {
  const text = JSON.stringify(data) ?? '';
  // 前面不能接字母或數字：頁面路徑裡的 `profiles/` 不是檔案
  const matches =
    text.match(/(?<![\w-])(?:images|audio|files)\/[^"'\\<>()?#]+/g) ?? [];
  return [...new Set(matches)].sort();
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const NAME_KEYS = ['name', 'term', 'year', 'label', 'title'];

/** 把條目結構攤成可讀的大綱 */
function outline(value: unknown): string {
  if (Array.isArray(value)) return value.map(outline).join('');
  if (typeof value === 'string') return `<li>${escapeHtml(value)}</li>`;
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  const heading = NAME_KEYS.map((key) => record[key]).find(
    (v): v is string => typeof v === 'string' && v !== ''
  );
  const body = Object.entries(record)
    .map(([key, item]) => {
      if (key === 'content_html') return typeof item === 'string' ? item : '';
      if (key === 'category_tree' || key === 'fieldDefs') return '';
      if (key === 'basic' && item && typeof item === 'object') {
        return Object.entries(item as Record<string, unknown>)
          .map(([k, v]) => `<li>${escapeHtml(`${k}：${String(v)}`)}</li>`)
          .join('');
      }
      return typeof item === 'object' ? outline(item) : '';
    })
    .join('');
  return heading
    ? `<section><h4>${escapeHtml(heading)}</h4>${body}</section>`
    : body;
}

const ENTRY_BLOCKS = [
  'dossier',
  'browser_profile',
  'chronograph',
  'diff_table',
];

/** 供沙箱 iframe 顯示的內文文件 */
export function previewDocument(content: GuestPageData['content']): string {
  const body = content
    .map((block) => {
      if (!block.content) return '';
      if (ENTRY_BLOCKS.includes(block.type ?? '')) {
        try {
          return outline(JSON.parse(block.content));
        } catch {
          return '';
        }
      }
      return block.content;
    })
    .join('');
  return `<!doctype html><meta charset="utf-8"><style>body{font:14px/1.7 system-ui,sans-serif;color:#222;background:#fff;margin:12px}img{max-width:100%}section{margin-left:10px;border-left:1px solid #ddd;padding-left:10px}h4{margin:10px 0 4px}</style>${body || '<p>（沒有可顯示的內文）</p>'}`;
}
