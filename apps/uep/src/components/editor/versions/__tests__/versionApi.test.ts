/* global RequestInit */
import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  createVersion,
  getVersion,
  listVersions,
  renameVersion,
  restoreVersion,
  setBaseVersion,
  VersionApiError,
} from '../versionApi';

function mockFetch(status: number, body: unknown) {
  const fn = vi.fn(async (..._args: unknown[]) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}

beforeEach(() => vi.restoreAllMocks());

describe('listVersions／getVersion 解析', () => {
  it('解析列表、counts、drift 與 liveHash', async () => {
    const f = mockFetch(200, {
      ok: true,
      data: {
        versions: [
          {
            id: 2,
            seq: 2,
            name: '初稿',
            source: 'editor',
            actor: 'admin:a',
            createdAt: 'x',
            updatedAt: 'y',
            sizeBytes: 10,
            isCurrent: true,
            contentHash: 'h2',
          },
          {
            id: 1,
            seq: 1,
            name: null,
            source: 'baseline',
            actor: '',
            createdAt: 'x',
            updatedAt: 'y',
            sizeBytes: 5,
            isCurrent: false,
          },
        ],
        drift: true,
        counts: { unnamed: 1, named: 1 },
      },
    });
    const r = await listVersions('history/ch 1');
    expect(f.mock.calls[0][0]).toBe('/api/page-versions?page=history%2Fch%201');
    expect(r.drift).toBe(true);
    expect(r.counts).toEqual({ unnamed: 1, named: 1 });
    expect(r.liveHash).toBe('h2');
    expect(r.versions[0].name).toBe('初稿');
  });

  it('單版：content／metadata 可為 JSON 字串，assets 一併解析', async () => {
    mockFetch(200, {
      ok: true,
      data: {
        id: 7,
        seq: 7,
        snapshot: {
          title: 'T',
          content: [{ id: 'content', type: 'rich_text', content: '<p>x</p>' }],
          metadata: { a: 1 },
          pageType: 'section',
          parentId: null,
          depth: 2,
        },
        assets: [
          {
            key: 'images/a.png',
            path: 'content[0].content',
            exists: false,
            deletedAt: '2026-11-02',
          },
          { key: 'images/b.png', path: 'content[0].content', exists: null },
        ],
        assetsTruncated: true,
      },
    });
    const d = await getVersion(7);
    expect(d.snapshot.content[0].content).toBe('<p>x</p>');
    expect(d.snapshot.metadata).toEqual({ a: 1 });
    expect(d.assets[0]).toMatchObject({
      exists: false,
      deletedAt: '2026-11-02',
    });
    expect(d.assets[1].exists).toBeNull();
    expect(d.assetsTruncated).toBe(true);
  });
});

describe('restoreVersion', () => {
  it('送出 expectedLiveHash，帶 assetRemap；空 remap 不送', async () => {
    const f = mockFetch(200, {
      ok: true,
      data: {},
      version: { id: 9, seq: 9 },
    });
    const r = await restoreVersion(3, {
      expectedLiveHash: 'abc',
      assetRemap: { 'images/a.png': 'images/b.png' },
    });
    expect(f.mock.calls[0][0]).toBe('/api/page-versions/3/restore');
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      expectedLiveHash: 'abc',
      assetRemap: { 'images/a.png': 'images/b.png' },
    });
    expect(r.version).toEqual({ id: 9, seq: 9 });

    const f2 = mockFetch(200, { ok: true, data: {} });
    await restoreVersion(3, { expectedLiveHash: 'abc', assetRemap: {} });
    const body = JSON.parse(
      (f2.mock.calls[0] as unknown as [string, RequestInit])[1].body as string
    );
    expect(body).toEqual({ expectedLiveHash: 'abc' });
  });

  it('409 hash 不符：可讀訊息，要求重新整理', async () => {
    mockFetch(409, {
      ok: false,
      error: 'expectedLiveHash mismatch',
      code: 'live_changed',
    });
    const err = await restoreVersion(1, { expectedLiveHash: 'x' }).catch(
      (e) => e
    );
    expect(err).toBeInstanceOf(VersionApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe('live_changed');
    expect(err.message).toContain('重新整理');
  });

  it('409 key 衝突：點名衝突頁面', async () => {
    mockFetch(409, {
      ok: false,
      error: 'entityKey「x」已被「艾莉絲」使用',
      conflict: {
        field: 'entityKey',
        conflictingPageId: 'history/a',
        conflictingPageTitle: '艾莉絲',
      },
    });
    const err = await restoreVersion(1, { expectedLiveHash: 'x' }).catch(
      (e) => e
    );
    expect(err.code).toBe('key_conflict');
    expect(err.message).toContain('〈艾莉絲〉');
  });

  it('409 軟刪除頁面', async () => {
    mockFetch(409, {
      ok: false,
      error: 'Page is deleted',
      code: 'page_deleted',
    });
    const err = await restoreVersion(1, { expectedLiveHash: 'x' }).catch(
      (e) => e
    );
    expect(err.code).toBe('page_deleted');
    expect(err.message).toContain('刪除');
  });

  it('網路失敗與 403／404 也有繁中訊息', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('boom');
    }) as unknown as typeof fetch;
    expect((await getVersion(1).catch((e) => e)).message).toContain('網路');
    mockFetch(403, { ok: false, error: 'forbidden' });
    expect((await getVersion(1).catch((e) => e)).message).toContain('權限');
    mockFetch(404, { ok: false });
    expect((await getVersion(1).catch((e) => e)).message).toContain('找不到');
  });
});

describe('命名與建立', () => {
  it('PATCH 命名／取消命名、POST 建立', async () => {
    const f = mockFetch(200, {
      ok: true,
      data: { id: 4, seq: 4, name: null, evicted: true },
    });
    expect((await renameVersion(4, null)).evicted).toBe(true);
    const patch = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(patch[0]).toBe('/api/page-versions/4');
    expect(patch[1].method).toBe('PATCH');
    expect(JSON.parse(patch[1].body as string)).toEqual({ name: null });
    const created = await createVersion('history/x', '第一版');
    const post = f.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse(post[1].body as string)).toEqual({
      page: 'history/x',
      name: '第一版',
    });
    expect(created?.id).toBe(4);
  });
});

describe('Base 版本', () => {
  it('列表解析 isBase，缺省為 false', async () => {
    mockFetch(200, {
      ok: true,
      data: {
        versions: [
          { id: 1, seq: 1, name: 'Base', isBase: true },
          { id: 2, seq: 2, name: null },
        ],
        counts: { unnamed: 1, named: 1 },
      },
    });
    const list = await listVersions('history/x');
    expect(list.versions.map((v) => v.isBase)).toEqual([true, false]);
  });

  it('setBaseVersion 送出 base:true，未命名時帶 name', async () => {
    const f = mockFetch(200, { ok: true, data: { id: 3, isBase: true } });
    await setBaseVersion(3);
    await setBaseVersion(4, '新基準');
    const calls = f.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe('/api/page-versions/3');
    expect(calls[0][1].method).toBe('PATCH');
    expect(JSON.parse(calls[0][1].body as string)).toEqual({ base: true });
    expect(JSON.parse(calls[1][1].body as string)).toEqual({
      base: true,
      name: '新基準',
    });
  });

  it('409 base_locked 轉成可讀訊息與分類', async () => {
    mockFetch(409, { ok: false, code: 'base_locked', error: 'x' });
    const err = await renameVersion(1, null).catch((e) => e);
    expect(err).toBeInstanceOf(VersionApiError);
    expect(err.code).toBe('base_locked');
    expect(err.message).toContain('Base');
  });
});
