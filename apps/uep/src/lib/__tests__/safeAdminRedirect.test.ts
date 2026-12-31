import { describe, expect, it } from 'vitest';

import { safeAdminRedirect } from '../safeAdminRedirect';

describe('safeAdminRedirect', () => {
  it.each(['/admin', '/admin/', '/admin?tab=a', '/admin/edit/history/x?y=1#z'])(
    '後台路徑原樣保留：%s',
    (raw) => {
      expect(safeAdminRedirect(raw)).toBe(raw);
    }
  );

  it.each([
    '/admin/..//evil.example',
    '/admin/%2e%2e//evil.example',
    '/admin/../login',
    '/admin/..',
    '/administrator',
    '/admin\\evil',
    '/admin\\..\\\\evil.example',
    '//evil.example',
    '/\\evil.example',
    'https://evil.example/admin',
    'javascript:alert(1)',
    'admin',
    '/admin/\tx',
    '/admin/\n//evil.example',
    '/history',
    '',
    null,
    undefined,
  ])('其餘退回 /admin：%j', (raw) => {
    expect(safeAdminRedirect(raw)).toBe('/admin');
  });

  it('回傳正規化後的路徑', () => {
    expect(safeAdminRedirect('/admin/a/../settings?x=1')).toBe(
      '/admin/settings?x=1'
    );
  });
});
