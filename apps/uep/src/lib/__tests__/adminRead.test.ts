import { describe, expect, it, vi } from 'vitest';

import {
  adminRead,
  isRejectedView,
  loadAdminEditPage,
  NON_ADMIN_VIEW_ERROR,
  readLatestMetadata,
  REDACTED_STUB_ERROR,
  redactedSaveBlock,
} from '../adminPageRead';

const respond = (body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body)));

describe('adminRead', () => {
  it.each([
    ['限制關閉', { ok: true, data: 1 }],
    ['admin', { ok: true, viewer: 'admin', data: 1 }],
    ['service', { ok: true, viewer: 'service', data: 1 }],
  ])('%s：原樣交回', async (_name, body) => {
    const res = await adminRead('/x', undefined, respond(body));
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(body);
  });

  it.each([
    ['訪客', { ok: true, viewer: 'guest', data: {} }],
    ['讀者', { ok: true, viewer: 'reader', data: {} }],
    ['預覽', { ok: true, viewer: 'guest', preview: true, data: {} }],
  ])('%s視圖：換成 401，不交出資料', async (_name, body) => {
    const res = await adminRead('/x', undefined, respond(body));
    expect(res.status).toBe(401);
    expect(isRejectedView(res)).toBe(true);
    await expect(res.json()).resolves.toEqual({
      ok: false,
      error: NON_ADMIN_VIEW_ERROR,
    });
  });

  it('SSR 開頁讀到訪客視圖時不掛載編輯器', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: true, viewer: 'guest', data: { content: [] } }),
          { headers: { 'Content-Type': 'application/json' } }
        )
    );
    await expect(
      loadAdminEditPage('http://api', 'history', 'a', undefined, fetchImpl)
    ).resolves.toEqual({ page: null, error: NON_ADMIN_VIEW_ERROR });
  });
});

describe('存檔前重讀 metadata', () => {
  it('讀到訪客視圖就擋下存檔', async () => {
    const latest = await readLatestMetadata(
      '/x',
      respond({ ok: true, viewer: 'guest', data: { metadata: {} } })
    );
    expect(redactedSaveBlock({}, latest)).toBe(REDACTED_STUB_ERROR);
  });

  it('管理員視圖照常交出 metadata', async () => {
    const latest = await readLatestMetadata(
      '/x',
      respond({ ok: true, viewer: 'admin', data: { metadata: { a: 1 } } })
    );
    expect(latest).toEqual({ a: 1 });
    expect(redactedSaveBlock({}, latest)).toBeNull();
  });
});
