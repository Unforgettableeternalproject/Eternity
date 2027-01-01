import { afterEach, describe, expect, it, vi } from 'vitest';

import { GET } from '../api/assets/[...path]';

function call(request: Request) {
  return GET({
    request,
    params: { path: 'a.mp3' },
    cookies: { get: () => undefined },
  } as never) as Promise<Response>;
}

afterEach(() => vi.unstubAllGlobals());

describe('資產 proxy', () => {
  it('轉送 query 與 Range，回傳 206 與對應標頭', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: { headers?: unknown }) =>
        new Response('ab', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-1/9', ETag: '"e"' },
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    const res = await call(
      new Request('http://site.test/api/assets/a.mp3?mt=1.s', {
        headers: { Range: 'bytes=0-1' },
      })
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/assets/a.mp3?mt=1.s');
    expect((init.headers as Headers).get('Range')).toBe('bytes=0-1');
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe('bytes 0-1/9');
    expect(res.headers.get('ETag')).toBe('"e"');
  });

  it('轉送 If-None-Match 並回傳不帶 body 的 304', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: { headers?: unknown }) =>
        new Response(null, { status: 304, headers: { ETag: '"e"' } })
    );
    vi.stubGlobal('fetch', fetchMock);
    const res = await call(
      new Request('http://site.test/api/assets/a.mp3', {
        headers: { 'If-None-Match': '"e"' },
      })
    );
    const headers = fetchMock.mock.calls[0][1].headers as Headers;
    expect(headers.get('If-None-Match')).toBe('"e"');
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
  });
});
