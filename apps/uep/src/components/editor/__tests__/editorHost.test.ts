/**
 * editorHost 測試：文件站不設定時維持原行為；宿主設定後跳頁、後台連結與
 * 資產網址都改走宿主。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  adminHref,
  assetOrigin,
  configureEditorHost,
  navigateAdmin,
  resetEditorHost,
} from '../editorHost';
import { buildAssetUrl } from '../editorHelpers';

afterEach(() => {
  resetEditorHost();
});

describe('預設宿主（文件站）', () => {
  it('後台連結與資產網址不變', () => {
    expect(adminHref('/admin/edit/history/a')).toBe('/admin/edit/history/a');
    expect(assetOrigin()).toBe('');
    expect(buildAssetUrl('images/a b.png')).toBe(
      '/api/assets/images/a%20b.png'
    );
    expect(buildAssetUrl('/api/assets/images/a.png')).toBe(
      '/api/assets/images/a.png'
    );
  });
});

describe('自訂宿主', () => {
  it('跳頁與連結經宿主換算', () => {
    const navigate = vi.fn();
    configureEditorHost({
      navigate,
      adminHref: (path) => path.replace(/^\/admin/, '/eternity'),
    });
    expect(adminHref('/admin/edit/echoes/x')).toBe('/eternity/edit/echoes/x');
    navigateAdmin('/admin');
    expect(navigate).toHaveBeenCalledWith('/eternity');
  });

  it('資產網址加上宿主前綴', () => {
    configureEditorHost({ assetOrigin: 'https://content.example' });
    expect(buildAssetUrl('audio/a.mp3')).toBe(
      'https://content.example/api/assets/audio/a.mp3'
    );
  });

  it('未提供的欄位維持預設', () => {
    configureEditorHost({ assetOrigin: 'https://content.example' });
    expect(adminHref('/admin')).toBe('/admin');
  });
});
