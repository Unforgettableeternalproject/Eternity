import { describe, expect, it } from 'vitest';

import { safeReturnPath } from '../safeReturnPath';

describe('safeReturnPath', () => {
  it.each([
    '/\\evil.example',
    '//evil.example',
    '\\\\evil.example',
    '\\/evil.example',
    '/\\/evil.example',
    'https://evil.example',
    'javascript:alert(1)',
    'evil.example',
    ' /history',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r\\evil.example',
    '\t//evil.example',
    '/history\u0000',
    '/.//evil.example',
    '/..//evil.example',
    '/a/..//evil.example',
    '/%2e//evil.example',
    '/.\\/evil.example',
    '/login',
    '/login?return=%2F',
    '/./login',
    '',
  ])('退回預設路徑：%j', (raw) => {
    expect(safeReturnPath(raw)).toBe('/');
  });

  it('沒有值時退回預設路徑', () => {
    expect(safeReturnPath(undefined)).toBe('/');
    expect(safeReturnPath(null, '/history')).toBe('/history');
  });

  it('網址參數解碼後的反斜線寫法一樣擋下', () => {
    const params = new URLSearchParams('return=/%5Cevil.example');
    expect(safeReturnPath(params.get('return'))).toBe('/');
  });

  it.each([
    '/',
    '/history',
    '/history?page=c1%2Fa1#part-2',
    '/#journey',
    // 仍是百分比編碼時只是路徑字元，不會離站
    '/%5Cevil.example',
    '/@evil.example',
  ])('站內路徑原樣保留：%s', (raw) => {
    expect(safeReturnPath(raw)).toBe(raw);
    expect(new URL(raw, window.location.origin).origin).toBe(
      window.location.origin
    );
  });

  it('回傳正規化後的路徑', () => {
    expect(safeReturnPath('/a/../storage?x=1')).toBe('/storage?x=1');
    expect(safeReturnPath('/a\\b')).toBe('/a/b');
  });
});
