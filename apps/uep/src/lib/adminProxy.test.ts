/* global RequestInit */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET, POST, PUT } from '../pages/api/admin/[...path]';

type RouteContext = Parameters<typeof GET>[0];

function context(
  path: string,
  init: { cookies?: Record<string, string>; request?: RequestInit } = {}
): RouteContext {
  const url = new URL(`http://docs.local/api/admin/${path}`);
  return {
    params: { path: url.pathname.replace('/api/admin/', '') },
    url,
    request: new Request(url, init.request),
    cookies: {
      get(name: string) {
        const value = init.cookies?.[name];
        return value ? { value } : undefined;
      },
    },
  } as unknown as RouteContext;
}

const upstream = (status = 200) =>
  vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ ok: status === 200 }), { status })
    );

const sentHeaders = (mock: ReturnType<typeof upstream>) =>
  mock.mock.calls[0][1].headers as Headers;

describe('/api/admin proxy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('把管理員 cookie 轉成 Bearer，並帶上查詢字串', async () => {
    const fetchMock = upstream();
    vi.stubGlobal('fetch', fetchMock);

    await GET(
      context('visibility?area=history', {
        cookies: { 'uep-admin-jwt': 'jwt' },
      })
    );

    expect(fetchMock.mock.calls[0][0]).toMatch(
      /\/api\/admin\/visibility\?area=history$/
    );
    expect(sentHeaders(fetchMock).get('Authorization')).toBe('Bearer jwt');
  });

  it('沒有 cookie 時不補任何權杖，原樣回傳 Worker 的拒絕', async () => {
    vi.stubEnv('CONTENT_API_TOKEN', 'server-token');
    const fetchMock = upstream(401);
    vi.stubGlobal('fetch', fetchMock);

    const res = await PUT(
      context('guest-restriction', {
        request: {
          method: 'PUT',
          headers: {
            Origin: 'http://docs.local',
            'Content-Type': 'application/json; charset=utf-8',
            Authorization: 'Bearer from-browser',
          },
          body: '{"enabled":true}',
        },
      })
    );

    expect(res.status).toBe(401);
    expect(sentHeaders(fetchMock).get('Authorization')).toBeNull();
  });

  it.each([
    ['跨來源的 text/plain', 'https://evil.example', 'text/plain', 403],
    ['沒有 Origin', null, 'application/json', 403],
    ['本站但不是 JSON', 'http://docs.local', 'text/plain', 415],
  ])('寫入請求被拒：%s', async (_name, origin, type, status) => {
    const fetchMock = upstream();
    vi.stubGlobal('fetch', fetchMock);

    const res = await POST(
      context('public-refs/backfill', {
        cookies: { 'uep-admin-jwt': 'jwt' },
        request: {
          method: 'POST',
          headers: {
            'Content-Type': type,
            ...(origin ? { Origin: origin } : {}),
          },
          body: '{}',
        },
      })
    );

    expect(res.status).toBe(status);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('清單以外的子路徑一律不轉送', async () => {
    const fetchMock = upstream();
    vi.stubGlobal('fetch', fetchMock);

    for (const path of ['users', 'visibility/extra', 'public-refs']) {
      expect((await GET(context(path))).status).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it.each([
    'mail/candidates',
    'mail/overview',
    'mail/subscribers',
    'mail/suppressions',
    'mail/suppressions/remove',
    'mail/campaigns',
    `mail/campaigns/${ID}`,
    ...[
      'preview',
      'test',
      'confirm',
      'send-next',
      'pause',
      'resume',
      'cancel',
      'retry',
      'delete',
    ].map((action) => `mail/campaigns/${ID}/${action}`),
  ])('轉送通知信端點：%s', async (path) => {
    const fetchMock = upstream();
    vi.stubGlobal('fetch', fetchMock);

    const res = await GET(
      context(path, { cookies: { 'uep-admin-jwt': 'jwt' } })
    );

    expect(res.status).toBe(200);
    expect(
      fetchMock.mock.calls[0][0].endsWith(`/api/admin/${path}`)
    ).toBeTruthy();
  });

  it.each([
    'mail',
    'mail/',
    'mail/unknown',
    'mail/overview/extra',
    'mail/suppressions/remove/extra',
    'mail/campaigns/',
    'mail/campaigns/123',
    `mail/campaigns/${ID.toUpperCase()}`,
    `mail/campaigns/${'-'.repeat(36)}`,
    `mail/campaigns/${ID}/unknown`,
    `mail/campaigns/${ID}/test/extra`,
    `mail/campaigns/${ID}/../../users`,
    'mail/../users',
    'xmail/overview',
  ])('不轉送：%s', async (path) => {
    const fetchMock = upstream();
    vi.stubGlobal('fetch', fetchMock);

    // 直接給 params.path：經 URL 解析會把 `..` 收掉
    const res = await GET({ ...context('visibility'), params: { path } });

    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('通知信的寫入請求同樣要求同源與 JSON', async () => {
    const fetchMock = upstream();
    vi.stubGlobal('fetch', fetchMock);

    const res = await POST(
      context(`mail/campaigns/${ID}/send-next`, {
        cookies: { 'uep-admin-jwt': 'jwt' },
        request: {
          method: 'POST',
          headers: {
            Origin: 'https://evil.example',
            'Content-Type': 'application/json',
          },
          body: '{}',
        },
      })
    );

    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
