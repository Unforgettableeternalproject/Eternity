/** 訪客可見性後台的資料存取 */
import { apiFetch } from '../editorHelpers';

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

export const putVisibility = (ids: string[], isPublic: boolean) =>
  apiFetch<{ changed: string[] }>('/api/admin/visibility', {
    method: 'PUT',
    body: JSON.stringify({ ids, isPublic }),
  });
