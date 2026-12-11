import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET, POST } from '../../pages/api/page-versions/[...path]';

/**
 * 版本紀錄 SSR proxy：`.`／`..` 段一律 400，不得讓請求跳出
 * `/api/page-versions` 前綴打到 content-api 的其他路由。
 */

function ctx(path: string | undefined, method = 'GET') {
  return {
    request: new Request('http://localhost/api/page-versions', { method }),
    cookies: { get: () => undefined },
    params: { path },
    url: new URL('http://localhost/api/page-versions'),
  } as unknown as Parameters<typeof GET>[0];
}

afterEach(() => vi.unstubAllGlobals());

describe('page-versions proxy 路徑檢查', () => {
  it.each(['..', '.', '../content/history', '12/../../flags', 'a/./b'])(
    '拒絕含點段的路徑 %s',
    async (path) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const res = await GET(ctx(path));
      expect(res.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('正常路徑逐段編碼後轉發到 /api/page-versions 前綴下', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);
    const res = await POST(ctx('12/restore', 'POST'));
    expect(res.status).toBe(200);
    const target = String((fetchMock.mock.calls[0] as unknown[])[0]);
    expect(target).toContain('/api/page-versions/12/restore');
  });

  it('無子路徑（列表）也能轉發', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);
    await GET(ctx(undefined));
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toMatch(
      /\/api\/page-versions$/
    );
  });
});
