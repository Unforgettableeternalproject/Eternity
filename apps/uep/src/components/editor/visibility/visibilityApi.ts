/** 訪客可見性後台的資料存取 */
import { apiFetch } from '../editorHelpers';
import { requestPublicRefsRebuild, trackPublicRefs } from '../publicRefs';

export const VISIBILITY_AREAS = [
  { id: 'history', label: '歷史典藏庫' },
  { id: 'echoes', label: '回音蒐藏間' },
  { id: 'visuals', label: '幻影重現室' },
  { id: 'concepts', label: '概念調整房' },
  { id: 'storage', label: '雜亂的書桌' },
] as const;

export interface VisibilityPage {
  id: string;
  parentId: string | null;
  title: string;
  slug: string;
  pageType: string;
  depth: number;
  sortOrder: number;
  isPublic: boolean;
  alwaysPublic: boolean;
  guestReadable: boolean;
}

export interface VisibilityList {
  pages: VisibilityPage[];
  publicUnderPrivate: string[];
}

export interface AreaTreeNode {
  id: string;
  title: string;
  pageType: string;
  status?: string;
  metadata?: Record<string, unknown> | null;
  children?: AreaTreeNode[];
}

export const fetchVisibility = (area: string) =>
  apiFetch<VisibilityList>(`/api/admin/visibility?area=${area}`);

export const fetchAreaTree = (area: string) =>
  apiFetch<AreaTreeNode[]>(`/api/content/${area}/tree`);

export type VisibilityWrite =
  | { status: 'ok'; changed: number }
  /** 伺服器明確拒絕，資料沒有變更 */
  | { status: 'rejected'; error: string }
  /** 拿不到可信的回覆：可能已寫入，也可能沒有 */
  | { status: 'unconfirmed' };

export async function putVisibility(
  ids: string[],
  isPublic: boolean
): Promise<VisibilityWrite> {
  try {
    const res = await trackPublicRefs(
      fetch('/api/admin/visibility', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids, isPublic }),
      })
    );
    const body = (await res.json()) as {
      ok?: boolean;
      data?: { changed?: string[] };
      error?: string;
    };
    if (res.ok && body.ok === true && body.data?.changed) {
      return { status: 'ok', changed: body.data.changed.length };
    }
    if (res.status >= 400 && res.status < 500 && body.ok === false) {
      return { status: 'rejected', error: body.error || `HTTP ${res.status}` };
    }
  } catch {
    // 連線中斷或回應不是 JSON
  }
  // 寫入可能已經生效並收回了公開檔案，補跑一次重建
  void requestPublicRefsRebuild();
  return { status: 'unconfirmed' };
}
