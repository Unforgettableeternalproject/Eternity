import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

import { collectAssetRefs } from '../assets';
import worker from '../index';
import baseMigrationSql from '../../migrations/0031_page_versions_base.sql?raw';
import {
  applyAssetRemap,
  computePageContentHash,
  VERSION_KEEP_UNNAMED,
  VERSION_MAX_NAMED,
} from '../page-versions';
import type { Env } from '../types';

/**
 * 頁面版本紀錄（P0 後端骨幹）：建版本／hash 略過／合併窗口／淘汰／命名／
 * 復原／授權與大廳區塊限制／renameAsset 改寫／各寫入點掛鉤。
 */

const API = 'api-test-token';
const LOBBY = 'lobby-test-token';
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as ExecutionContext;

function testEnv(): Env {
  return { ...(env as Env), API_TOKEN: API, LOBBY_TOKEN: LOBBY };
}

async function call(
  path: string,
  init: { method?: string; token?: string | null; body?: unknown } = {}
) {
  const headers = new Headers({ Origin: 'http://localhost:4321' });
  const token = init.token === undefined ? API : init.token;
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const res = await worker.fetch(
    new Request(`http://localhost${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    testEnv(),
    ctx
  );
  const json = (await res.json()) as Record<string, any>;
  return { status: res.status, json };
}

function put(
  area: string,
  slug: string,
  body: Record<string, unknown>,
  token?: string | null
) {
  return call(`/api/content/${area}/${slug}`, { method: 'PUT', body, token });
}

const db = () => env.CONTENT_DB;

async function versionRows(pageId: string) {
  const r = await db()
    .prepare(
      'SELECT id, seq, name, is_base, source, actor, content_hash, title, asset_keys, updated_at FROM page_versions WHERE page_id = ? ORDER BY seq'
    )
    .bind(pageId)
    .all<{
      id: number;
      seq: number;
      name: string | null;
      is_base: number;
      source: string;
      actor: string;
      content_hash: string;
      title: string;
      asset_keys: string;
      updated_at: string;
    }>();
  return r.results ?? [];
}

/** 把該頁所有版本的 updated_at 往前推，讓下一次存檔跳出合併窗口 */
async function ageVersions(pageId: string) {
  await db()
    .prepare(
      "UPDATE page_versions SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z' WHERE page_id = ?"
    )
    .bind(pageId)
    .run();
}

function visualsBody(title: string, extra: Record<string, unknown> = {}) {
  return {
    title,
    pageType: 'gallery',
    content: [],
    metadata: { images: [{ id: 'a', file: 'images/visuals/a.png' }], ...extra },
  };
}

beforeEach(async () => {
  await db().prepare('DELETE FROM page_versions').run();
  await db().prepare('DELETE FROM pages').run();
  await db().prepare('DELETE FROM deleted_assets').run();
});

describe('建立版本與 hash 去重', () => {
  it('新頁面第一次存檔建立 seq=1，內容相同的再次存檔不產生版本', async () => {
    const first = await put('visuals', 'v1', visualsBody('一'));
    expect(first.status).toBe(201);
    expect(first.json.version).toMatchObject({ seq: 1 });

    const again = await put('visuals', 'v1', visualsBody('一'));
    expect(again.status).toBe(200);
    expect(again.json.version).toMatchObject({ seq: 1 });
    expect(await versionRows('visuals/v1')).toHaveLength(1);
  });

  it('既有但尚無版本的頁面：第一次存檔先留 baseline 再留新版', async () => {
    await db()
      .prepare(
        `INSERT INTO pages (id, area, title, slug, content, metadata, status, page_type, created_at, updated_at)
         VALUES ('visuals/legacy', 'visuals', '舊標題', 'legacy', '[]', '{}', 'local_only', 'gallery', 'x', 'x')`
      )
      .run();
    const res = await put('visuals', 'legacy', { title: '新標題' });
    expect(res.status).toBe(200);
    const rows = await versionRows('visuals/legacy');
    expect(rows.map((r) => [r.seq, r.source, r.title])).toEqual([
      [1, 'baseline', '舊標題'],
      [2, 'sync', '新標題'],
    ]);
    // 存檔掛鉤補種的 baseline 同樣是 Base
    expect(rows[0]).toMatchObject({ name: 'Base', is_base: 1 });
    expect(rows[1]).toMatchObject({ name: null, is_base: 0 });
  });

  it('新頁第一次存檔的 seq 1 就是 Base；之後的版本不是', async () => {
    const first = await put('visuals', 'nb1', visualsBody('一'));
    expect(first.json.version).toMatchObject({ seq: 1 });
    await ageVersions('visuals/nb1');
    await put('visuals', 'nb1', visualsBody('二'));
    const rows = await versionRows('visuals/nb1');
    expect(rows.map((r) => [r.seq, r.is_base, r.name])).toEqual([
      [1, 1, 'Base'],
      [2, 0, null],
    ]);
  });

  it('尚無版本的頁面列表不標 drift', async () => {
    await db()
      .prepare(
        `INSERT INTO pages (id, area, title, slug, content, metadata, status, page_type, created_at, updated_at)
         VALUES ('visuals/untouched', 'visuals', '未動', 'untouched', '[]', '{}', 'local_only', 'gallery', 'x', 'x')`
      )
      .run();
    const list = await call('/api/page-versions?page=visuals/untouched');
    expect(list.json.data.drift).toBe(false);
    // 第一次列出時自動以現況建立 baseline，且它就是 Base
    expect(list.json.data.versions).toHaveLength(1);
    expect(list.json.data.versions[0]).toMatchObject({
      seq: 1,
      source: 'baseline',
      name: 'Base',
      isBase: true,
      isCurrent: true,
    });
    expect(list.json.data.counts).toEqual({ unnamed: 0, named: 1 });
  });

  it('hash 與 key 順序無關', async () => {
    const a = await computePageContentHash(
      't',
      '[{"a":1,"b":2}]',
      '{"x":1,"y":2}'
    );
    const b = await computePageContentHash(
      't',
      '[{"b":2,"a":1}]',
      '{"y":2,"x":1}'
    );
    expect(a).toBe(b);
    expect(a).not.toBe(
      await computePageContentHash('t2', '[{"a":1,"b":2}]', '{"x":1,"y":2}')
    );
  });

  it('版本寫入失敗不讓存檔失敗', async () => {
    await db()
      .prepare('ALTER TABLE page_versions RENAME TO page_versions_bak')
      .run();
    try {
      const res = await put('visuals', 'broken', visualsBody('壞了也要存'));
      expect(res.status).toBe(201);
      expect(res.json.ok).toBe(true);
      expect(res.json.version).toBeNull();
    } finally {
      await db()
        .prepare('ALTER TABLE page_versions_bak RENAME TO page_versions')
        .run();
    }
    const page = await db()
      .prepare("SELECT title FROM pages WHERE id = 'visuals/broken'")
      .first<{ title: string }>();
    expect(page?.title).toBe('壞了也要存');
  });
});

describe('合併窗口', () => {
  it('同人同來源 10 分鐘內就地覆寫，seq 不變', async () => {
    // seq 1 是 Base（已命名，不參與合併）；之後的未命名版本才會合併
    await put('visuals', 'm1', visualsBody('v1'));
    await ageVersions('visuals/m1');
    await put('visuals', 'm1', visualsBody('v2'));
    const third = await put('visuals', 'm1', visualsBody('v3'));
    expect(third.json.version).toMatchObject({ seq: 2 });
    const rows = await versionRows('visuals/m1');
    expect(rows).toHaveLength(2);
    expect(rows[0].title).toBe('v1');
    expect(rows[1].title).toBe('v3');
  });

  it('跳出窗口、換人或換來源都新增版本', async () => {
    await put('visuals', 'm2', visualsBody('v1'));
    await ageVersions('visuals/m2');
    const aged = await put('visuals', 'm2', visualsBody('v2'));
    expect(aged.json.version).toMatchObject({ seq: 2 });

    // 換人：大廳權杖（actor=lobby）
    const lobby = await put('visuals', 'm2', visualsBody('v3'), LOBBY);
    expect(lobby.json.version).toMatchObject({ seq: 3 });
    const rows = await versionRows('visuals/m2');
    expect(rows.map((r) => r.actor)).toEqual(['cli', 'cli', 'lobby']);
  });

  it('已命名版本不被合併', async () => {
    const first = await put('visuals', 'm3', visualsBody('v1'));
    await call(`/api/page-versions/${first.json.version.id}`, {
      method: 'PATCH',
      body: { name: '定稿' },
    });
    const next = await put('visuals', 'm3', visualsBody('v2'));
    expect(next.json.version).toMatchObject({ seq: 2 });
  });
});

describe('淘汰與命名', () => {
  async function saveMany(slug: string, n: number, from = 0) {
    for (let i = from; i < from + n; i++) {
      await put('visuals', slug, visualsBody(`t${i}`));
      await ageVersions(`visuals/${slug}`);
    }
  }

  it('第 31 筆未命名版本淘汰最舊的一筆', async () => {
    // seq 1 是 Base（不計入 30 筆）；seq 2..31 為 30 筆未命名
    await saveMany('e1', VERSION_KEEP_UNNAMED + 1);
    expect(await versionRows('visuals/e1')).toHaveLength(
      VERSION_KEEP_UNNAMED + 1
    );
    await saveMany('e1', 1, VERSION_KEEP_UNNAMED + 1);
    const rows = await versionRows('visuals/e1');
    expect(rows).toHaveLength(VERSION_KEEP_UNNAMED + 1);
    expect(rows[0]).toMatchObject({ seq: 1, is_base: 1 });
    expect(rows[1].seq).toBe(3);
    expect(rows[rows.length - 1].seq).toBe(VERSION_KEEP_UNNAMED + 2);
  });

  it('命名版本置頂、不被淘汰也不計入 30 筆', async () => {
    const first = await put('visuals', 'e2', visualsBody('t0'));
    await ageVersions('visuals/e2');
    await call(`/api/page-versions/${first.json.version.id}`, {
      method: 'PATCH',
      body: { name: '里程碑' },
    });
    await saveMany('e2', VERSION_KEEP_UNNAMED + 5, 1);

    const rows = await versionRows('visuals/e2');
    expect(rows.filter((r) => r.name === null)).toHaveLength(
      VERSION_KEEP_UNNAMED
    );
    expect(rows.find((r) => r.seq === 1)?.name).toBe('里程碑');

    const list = await call('/api/page-versions?page=visuals/e2');
    expect(list.json.data.counts).toEqual({
      unnamed: VERSION_KEEP_UNNAMED,
      named: 1,
    });
    // 已命名排最前，其後未命名依 seq 降冪
    expect(list.json.data.versions[0].name).toBe('里程碑');
    const unnamedSeqs = list.json.data.versions
      .slice(1)
      .map((v: { seq: number }) => v.seq);
    expect([...unnamedSeqs].sort((a, b) => b - a)).toEqual(unnamedSeqs);
  });

  it('取消命名後若比最近 30 筆都舊，立刻被淘汰', async () => {
    await put('visuals', 'e3', visualsBody('t0'));
    await ageVersions('visuals/e3');
    const first = await put('visuals', 'e3', visualsBody('t1'));
    await ageVersions('visuals/e3');
    await call(`/api/page-versions/${first.json.version.id}`, {
      method: 'PATCH',
      body: { name: '舊里程碑' },
    });
    await saveMany('e3', VERSION_KEEP_UNNAMED, 2);

    const res = await call(`/api/page-versions/${first.json.version.id}`, {
      method: 'PATCH',
      body: { name: null },
    });
    expect(res.status).toBe(200);
    expect(res.json.data.evicted).toBe(true);
    expect(
      (await versionRows('visuals/e3')).some(
        (r) => r.id === first.json.version.id
      )
    ).toBe(false);
  });

  it('命名上限 50：第 51 個命名回 409，PATCH 與 POST 皆然', async () => {
    await put('visuals', 'cap', visualsBody('now'));
    const stmts = [];
    for (let i = 0; i < VERSION_MAX_NAMED; i++) {
      stmts.push(
        db()
          .prepare(
            `INSERT INTO page_versions (page_id, seq, content_hash, source, name, created_at, updated_at)
             VALUES ('visuals/cap', ?, 'h', 'manual', ?, 'x', 'x')`
          )
          .bind(100 + i, `n${i}`)
      );
    }
    await db().batch(stmts);

    // seq 1 是 Base；再存一版得到未命名的 seq 2 當作命名對象
    await ageVersions('visuals/cap');
    await put('visuals', 'cap', visualsBody('next'));
    const current = (await versionRows('visuals/cap')).find(
      (r) => r.name === null
    )!;
    const patch = await call(`/api/page-versions/${current.id}`, {
      method: 'PATCH',
      body: { name: '第 51 個' },
    });
    expect(patch.status).toBe(409);

    const created = await call('/api/page-versions', {
      method: 'POST',
      body: { page: 'visuals/cap', name: '第 51 個' },
    });
    expect(created.status).toBe(409);

    // 取消命名不受上限影響
    const named = (await versionRows('visuals/cap')).find(
      (r) => r.name === 'n0'
    )!;
    const unname = await call(`/api/page-versions/${named.id}`, {
      method: 'PATCH',
      body: { name: null },
    });
    expect(unname.status).toBe(200);
  });

  it('名稱驗證：去頭尾空白、1–60 字', async () => {
    const first = await put('visuals', 'nm', visualsBody('x'));
    const id = first.json.version.id;
    const empty = await call(`/api/page-versions/${id}`, {
      method: 'PATCH',
      body: { name: '   ' },
    });
    expect(empty.status).toBe(400);
    const long = await call(`/api/page-versions/${id}`, {
      method: 'PATCH',
      body: { name: 'a'.repeat(61) },
    });
    expect(long.status).toBe(400);
    const ok = await call(`/api/page-versions/${id}`, {
      method: 'PATCH',
      body: { name: '  好名字  ' },
    });
    expect(ok.json.data.name).toBe('好名字');
  });
});

describe('POST /api/page-versions（為現況建立／命名）', () => {
  it('現況與最新版相同：不新增，直接替該版命名', async () => {
    const first = await put('visuals', 'p1', visualsBody('x'));
    const res = await call('/api/page-versions', {
      method: 'POST',
      body: { page: 'visuals/p1', name: '正式版' },
    });
    expect(res.status).toBe(200);
    expect(res.json.created).toBe(false);
    expect(res.json.data.id).toBe(first.json.version.id);
    expect(res.json.data.name).toBe('正式版');
    expect(await versionRows('visuals/p1')).toHaveLength(1);
  });

  it('有 drift（頁面被未掛鉤的路徑改過）時新增 manual 版本，並帶 drift 旗標', async () => {
    await put('visuals', 'p2', visualsBody('x'));
    await db()
      .prepare("UPDATE pages SET title = '偷改' WHERE id = 'visuals/p2'")
      .run();

    const before = await call('/api/page-versions?page=visuals/p2');
    expect(before.json.data.drift).toBe(true);

    const res = await call('/api/page-versions', {
      method: 'POST',
      body: { page: 'visuals/p2', name: '補版本' },
    });
    expect(res.status).toBe(201);
    expect(res.json.data.source).toBe('manual');
    expect(res.json.data.name).toBe('補版本');

    const after = await call('/api/page-versions?page=visuals/p2');
    expect(after.json.data.drift).toBe(false);
    expect(
      after.json.data.versions.find((v: any) => v.name === '補版本')
    ).toMatchObject({
      name: '補版本',
      isCurrent: true,
    });
  });

  it('頁面不存在 → 404', async () => {
    const res = await call('/api/page-versions', {
      method: 'POST',
      body: { page: 'visuals/none' },
    });
    expect(res.status).toBe(404);
  });
});

describe('復原', () => {
  async function setup(slug: string) {
    const v1 = await put('visuals', slug, visualsBody('舊版'));
    await ageVersions(`visuals/${slug}`);
    await put('visuals', slug, visualsBody('新版'));
    const list = await call(`/api/page-versions?page=visuals/${slug}`);
    return {
      v1: v1.json.version as { id: number; seq: number },
      liveHash: list.json.data.liveHash as string,
    };
  }

  it('復原產生 source=restore 的新版本，內容回到舊版且不改結構欄位', async () => {
    const { v1, liveHash } = await setup('r1');
    await db()
      .prepare(
        "UPDATE pages SET parent_id = NULL, depth = 3 WHERE id = 'visuals/r1'"
      )
      .run();
    const live = await call('/api/page-versions?page=visuals/r1');
    const res = await call(`/api/page-versions/${v1.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: live.json.data.liveHash },
    });
    expect(liveHash).toBeTruthy();
    expect(res.status).toBe(200);
    expect(res.json.data.title).toBe('舊版');
    expect(res.json.data.depth).toBe(3);
    expect(res.json.version).toMatchObject({ seq: 3 });

    const rows = await versionRows('visuals/r1');
    const last = rows[rows.length - 1];
    expect(last.source).toBe('restore');
    const note = await db()
      .prepare('SELECT note FROM page_versions WHERE id = ?')
      .bind(last.id)
      .first<{ note: string }>();
    expect(note?.note).toBe('復原自 #1');

    // 復原可被再復原：歷史沒有被改寫
    expect(rows.map((r) => r.seq)).toEqual([1, 2, 3]);
  });

  it('復原版本不被後續存檔合併', async () => {
    const { v1, liveHash } = await setup('r2');
    await call(`/api/page-versions/${v1.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: liveHash },
    });
    const next = await put('visuals', 'r2', visualsBody('再改'));
    expect(next.json.version).toMatchObject({ seq: 4 });
  });

  it('expectedLiveHash 不符 → 409 live_changed；缺少 → 400', async () => {
    const { v1 } = await setup('r3');
    const wrong = await call(`/api/page-versions/${v1.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: 'deadbeef' },
    });
    expect(wrong.status).toBe(409);
    expect(wrong.json.code).toBe('live_changed');
    const missing = await call(`/api/page-versions/${v1.id}/restore`, {
      method: 'POST',
      body: {},
    });
    expect(missing.status).toBe(400);
    const page = await db()
      .prepare("SELECT title FROM pages WHERE id = 'visuals/r3'")
      .first<{ title: string }>();
    expect(page?.title).toBe('新版');
  });

  it('頁面已軟刪除 → 409 page_deleted', async () => {
    const { v1, liveHash } = await setup('r4');
    await call('/api/content/visuals/r4', { method: 'DELETE' });
    const res = await call(`/api/page-versions/${v1.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: liveHash },
    });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('page_deleted');
  });

  it('舊版的 storyKey 已被別頁佔用 → 409 conflict，頁面不變', async () => {
    await put('visuals', 'r5', visualsBody('甲', { storyKey: 'old-key' }));
    await ageVersions('visuals/r5');
    await put('visuals', 'r5', visualsBody('甲', { storyKey: 'new-key' }));
    const taker = await put(
      'visuals',
      'r5-taker',
      visualsBody('乙', { storyKey: 'old-key' })
    );
    expect(taker.status).toBe(201);

    const list = await call('/api/page-versions?page=visuals/r5');
    const oldVersion = list.json.data.versions.find(
      (v: { seq: number }) => v.seq === 1
    );
    const res = await call(`/api/page-versions/${oldVersion.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: list.json.data.liveHash },
    });
    expect(res.status).toBe(409);
    expect(res.json.conflict).toMatchObject({
      field: 'storyKey',
      key: 'old-key',
    });
    const row = await db()
      .prepare("SELECT metadata FROM pages WHERE id = 'visuals/r5'")
      .first<{ metadata: string }>();
    expect(JSON.parse(row!.metadata).storyKey).toBe('new-key');
  });

  it('assetRemap 置換裸 key 與 /api/assets URL 兩種形狀', async () => {
    await put('visuals', 'r6', {
      title: 'x',
      pageType: 'gallery',
      content: [
        {
          type: 'rich_text',
          content: '<img src="/api/assets/images/visuals/a.png">',
        },
      ],
      metadata: { images: [{ id: 'a', file: 'images/visuals/a.png' }] },
    });
    await ageVersions('visuals/r6');
    const first = (await versionRows('visuals/r6'))[0];
    await put('visuals', 'r6', visualsBody('已改'));
    const list = await call('/api/page-versions?page=visuals/r6');
    const res = await call(`/api/page-versions/${first.id}/restore`, {
      method: 'POST',
      body: {
        expectedLiveHash: list.json.data.liveHash,
        assetRemap: { 'images/visuals/a.png': 'images/visuals/b.png' },
      },
    });
    expect(res.status).toBe(200);
    expect(res.json.data.metadata.images[0].file).toBe('images/visuals/b.png');
    expect(res.json.data.content[0].content).toContain(
      '/api/assets/images/visuals/b.png'
    );

    const bad = await call(`/api/page-versions/${first.id}/restore`, {
      method: 'POST',
      body: {
        expectedLiveHash: 'x',
        assetRemap: { 'bad-key': 'images/x.png' },
      },
    });
    expect(bad.status).toBe(400);
  });

  it('applyAssetRemap 處理 JSON 內嵌字串與編碼形狀', () => {
    const out = applyAssetRemap(
      {
        a: 'images/中文.png',
        b: '<img src="/api/assets/images/%E4%B8%AD%E6%96%87.png">',
        c: JSON.stringify({ file: 'images/中文.png' }),
        d: 'images/other.png',
      },
      { 'images/中文.png': 'images/new.png' }
    ) as Record<string, string>;
    expect(out.a).toBe('images/new.png');
    expect(out.b).toContain('/api/assets/images/new.png');
    expect(JSON.parse(out.c).file).toBe('images/new.png');
    expect(out.d).toBe('images/other.png');
  });
});

describe('單版詳情與素材狀態', () => {
  it('回傳快照與每個引用的存在狀態；已刪除的帶 deletedAt', async () => {
    await env.ASSETS_BUCKET.put('images/visuals/alive.png', 'x');
    const res = await put('visuals', 'd1', {
      title: 'x',
      pageType: 'gallery',
      content: [
        {
          type: 'rich_text',
          content: '<img src="/api/assets/images/visuals/alive.png">',
        },
      ],
      metadata: { images: [{ id: 'g', file: 'images/visuals/gone.png' }] },
    });
    await db()
      .prepare(
        "INSERT INTO deleted_assets (key, deleted_at) VALUES ('images/visuals/gone.png', '2026-11-02 10:00:00')"
      )
      .run();

    const detail = await call(`/api/page-versions/${res.json.version.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.data.snapshot.title).toBe('x');
    const assets = detail.json.data.assets as {
      key: string;
      path: string;
      exists: boolean;
      deletedAt?: string;
    }[];
    const alive = assets.find((a) => a.key === 'images/visuals/alive.png')!;
    const gone = assets.find((a) => a.key === 'images/visuals/gone.png')!;
    expect(alive).toMatchObject({ exists: true, path: 'content[0].content' });
    expect(gone).toMatchObject({
      exists: false,
      path: 'metadata.images[0].file',
      deletedAt: '2026-11-02 10:00:00',
    });
  });

  it('collectAssetRefs 解開序列化 JSON 區塊並記錄路徑', () => {
    const refs = collectAssetRefs({
      content: [
        {
          type: 'rich_text',
          content: JSON.stringify({ items: [{ file: 'audio/a.mp3' }] }),
        },
      ],
      metadata: { coverImage: 'images/c.png' },
    });
    expect(refs).toEqual([
      { key: 'audio/a.mp3', path: 'content[0].content.items[0].file' },
      { key: 'images/c.png', path: 'metadata.coverImage' },
    ]);
  });

  it('不存在的版本 → 404', async () => {
    expect((await call('/api/page-versions/99999')).status).toBe(404);
  });
});

describe('授權與大廳區塊限制', () => {
  it('無 token → 401（沒有公開讀取）', async () => {
    const first = await put('visuals', 'a1', visualsBody('x'));
    expect(
      (await call('/api/page-versions?page=visuals/a1', { token: null })).status
    ).toBe(401);
    expect(
      (
        await call(`/api/page-versions/${first.json.version.id}`, {
          token: null,
        })
      ).status
    ).toBe(401);
    expect(
      (
        await call('/api/page-versions', {
          method: 'POST',
          token: null,
          body: { page: 'visuals/a1' },
        })
      ).status
    ).toBe(401);
    expect(
      (await call('/api/page-versions?page=visuals/a1', { token: 'wrong' }))
        .status
    ).toBe(401);
  });

  it('缺 page 參數 → 400', async () => {
    expect((await call('/api/page-versions')).status).toBe(400);
  });

  it('大廳權杖可操作 UEP 區塊頁面的版本', async () => {
    const first = await put('history', 'lob', {
      title: 'x',
      pageType: 'section',
      content: [],
      metadata: {},
    });
    expect(
      (await call('/api/page-versions?page=history/lob', { token: LOBBY }))
        .status
    ).toBe(200);
    expect(
      (
        await call(`/api/page-versions/${first.json.version.id}`, {
          token: LOBBY,
        })
      ).status
    ).toBe(200);
    const patch = await call(`/api/page-versions/${first.json.version.id}`, {
      method: 'PATCH',
      token: LOBBY,
      body: { name: '大廳命名' },
    });
    expect(patch.status).toBe(200);
  });

  it('大廳權杖操作 portal 頁面的版本 → 403（列表、詳情、命名、建立、復原）', async () => {
    const first = await put('portal', 'p', {
      title: 'x',
      content: [],
      metadata: {},
    });
    expect(first.status).toBe(201);
    const id = first.json.version.id;

    expect(
      (await call('/api/page-versions?page=portal/p', { token: LOBBY })).status
    ).toBe(403);
    expect(
      (await call(`/api/page-versions/${id}`, { token: LOBBY })).status
    ).toBe(403);
    expect(
      (
        await call(`/api/page-versions/${id}`, {
          method: 'PATCH',
          token: LOBBY,
          body: { name: 'x' },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await call('/api/page-versions', {
          method: 'POST',
          token: LOBBY,
          body: { page: 'portal/p' },
        })
      ).status
    ).toBe(403);
    expect(
      (
        await call(`/api/page-versions/${id}/restore`, {
          method: 'POST',
          token: LOBBY,
          body: { expectedLiveHash: 'x' },
        })
      ).status
    ).toBe(403);

    // API_TOKEN 不受區塊限制
    expect((await call('/api/page-versions?page=portal/p')).status).toBe(200);
  });
});

describe('各寫入點掛鉤', () => {
  it('PATCH metadata 產生 source=patch 的版本', async () => {
    await put('history', 'pm', {
      title: 'x',
      pageType: 'section',
      content: [],
      metadata: {},
    });
    await ageVersions('history/pm');
    const res = await call('/api/content/history/pm/metadata', {
      method: 'PATCH',
      body: { progressPage: true },
    });
    expect(res.status).toBe(200);
    const rows = await versionRows('history/pm');
    expect(rows.map((r) => r.source)).toEqual(['sync', 'patch']);
  });

  it('sync/import 新增與更新都留版本；更新前補 baseline', async () => {
    await db()
      .prepare(
        `INSERT INTO pages (id, area, title, slug, content, metadata, status, base_content_hash, page_type, created_at, updated_at)
         VALUES ('history/imp-old', 'history', '舊', 'imp-old', '[]', '{}', 'synced', 'h1', 'section', 'x', 'x')`
      )
      .run();
    const res = await call('/api/content/sync/import', {
      method: 'POST',
      body: {
        pages: [
          {
            id: 'history/imp-old',
            area: 'history',
            title: '新',
            slug: 'imp-old',
            content: [],
            contentHash: 'h2',
            sourceFile: 'a.md',
            pageType: 'section',
          },
          {
            id: 'history/imp-new',
            area: 'history',
            title: '全新',
            slug: 'imp-new',
            content: [],
            contentHash: 'h3',
            sourceFile: 'b.md',
            pageType: 'section',
          },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ imported: 1, updated: 1 });
    expect(
      (await versionRows('history/imp-old')).map((r) => [r.source, r.title])
    ).toEqual([
      ['baseline', '舊'],
      ['sync', '新'],
    ]);
    expect((await versionRows('history/imp-new')).map((r) => r.source)).toEqual(
      ['sync']
    );
    // 既有頁的 baseline 與 sync 新增頁的第一版都是 Base
    expect(
      (await versionRows('history/imp-old')).map((r) => [r.is_base, r.name])
    ).toEqual([
      [1, 'Base'],
      [0, null],
    ]);
    expect(
      (await versionRows('history/imp-new')).map((r) => [r.is_base, r.name])
    ).toEqual([[1, 'Base']]);
  });

  it('旗標改名對受影響頁面留 flag-rename 版本', async () => {
    await call('/api/flags', { method: 'POST', body: { name: 'vh-old' } });
    await put('history', 'fl', {
      title: 'x',
      pageType: 'section',
      content: [
        {
          type: 'rich_text',
          content:
            '<div data-role="progress-marker" data-grants-flags="vh-old"></div>',
        },
      ],
      metadata: {},
    });
    await ageVersions('history/fl');
    const res = await call('/api/flags/vh-old/rename', {
      method: 'POST',
      body: { to: 'vh-new' },
    });
    expect(res.status).toBe(200);
    const rows = await versionRows('history/fl');
    expect(rows.map((r) => r.source)).toEqual(['sync', 'flag-rename']);
  });

  it('PUT 只改排序／父層不產生版本（不入快照）', async () => {
    await put('history', 'so', {
      title: 'x',
      pageType: 'section',
      content: [],
      metadata: {},
    });
    await put('history', 'so', { sortOrder: 5 });
    expect(await versionRows('history/so')).toHaveLength(1);
  });
});

describe('renameAsset 改寫版本快照', () => {
  it('舊版內的舊 key 改成新 key，asset_keys 同步，不新增版本', async () => {
    await env.ASSETS_BUCKET.put('images/visuals/old.png', 'x');
    await put('echoes', 'song-1', {
      title: '歌',
      pageType: 'song',
      content: [
        {
          type: 'rich_text',
          content: '<img src="/api/assets/images/visuals/old.png">',
        },
      ],
      metadata: { coverImage: 'images/visuals/old.png' },
    });
    await ageVersions('echoes/song-1');
    await put('echoes', 'song-1', {
      title: '歌二',
      pageType: 'song',
      content: [
        {
          type: 'rich_text',
          content: '<img src="/api/assets/images/visuals/old.png">',
        },
      ],
      metadata: { coverImage: 'images/visuals/old.png' },
    });
    expect(await versionRows('echoes/song-1')).toHaveLength(2);

    const res = await call('/api/assets/rename', {
      method: 'POST',
      body: {
        oldKey: 'images/visuals/old.png',
        newKey: 'images/visuals/new.png',
      },
    });
    expect(res.status).toBe(200);

    const rows = await versionRows('echoes/song-1');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(JSON.parse(row.asset_keys)).toEqual(['images/visuals/new.png']);
    }
    const snap = await db()
      .prepare(
        'SELECT content, metadata FROM page_versions WHERE page_id = ? ORDER BY seq LIMIT 1'
      )
      .bind('echoes/song-1')
      .first<{ content: string; metadata: string }>();
    expect(snap?.content).toContain('/api/assets/images/visuals/new.png');
    expect(snap?.content).not.toContain('old.png');
    expect(JSON.parse(snap!.metadata).coverImage).toBe(
      'images/visuals/new.png'
    );

    // 詳情的素材狀態也以新 key 判定
    const detail = await call(`/api/page-versions/${rows[0].id}`);
    const keys = (detail.json.data.assets as { key: string }[]).map(
      (a) => a.key
    );
    expect(new Set(keys)).toEqual(new Set(['images/visuals/new.png']));
  });
});

describe('硬刪除連動', () => {
  it('purge 清掉對應頁面的所有版本（含已命名），不影響其他頁', async () => {
    const gone = await put('visuals', 'purge-me', visualsBody('x'));
    await call(`/api/page-versions/${gone.json.version.id}`, {
      method: 'PATCH',
      body: { name: '命名也要清' },
    });
    await put('visuals', 'keep-me', visualsBody('y'));

    await call('/api/content/visuals/purge-me', { method: 'DELETE' });
    // 軟刪除保留版本
    expect(await versionRows('visuals/purge-me')).toHaveLength(1);

    const purge = await call('/api/content/purge?days=0', { method: 'POST' });
    expect(purge.status).toBe(200);
    expect(await versionRows('visuals/purge-me')).toHaveLength(0);
    expect(await versionRows('visuals/keep-me')).toHaveLength(1);
  });

  it('軟刪除頁被 PUT 復活後歷史仍在', async () => {
    await put('visuals', 'revive', visualsBody('x'));
    await call('/api/content/visuals/revive', { method: 'DELETE' });
    await ageVersions('visuals/revive');
    await put('visuals', 'revive', visualsBody('復活'));
    expect(await versionRows('visuals/revive')).toHaveLength(2);
  });

  it('cron 維護清掉孤兒版本', async () => {
    await db()
      .prepare(
        `INSERT INTO page_versions (page_id, seq, content_hash, source, name, created_at, updated_at)
         VALUES ('visuals/ghost', 1, 'h', 'editor', '孤兒', 'x', 'x')`
      )
      .run();
    await worker.scheduled({} as ScheduledEvent, testEnv(), ctx);
    // scheduled 以 ctx.waitUntil 排程，改直接驗證結果前先讓微任務跑完
    await new Promise((r) => setTimeout(r, 50));
    expect(await versionRows('visuals/ghost')).toHaveLength(0);
  });
});

describe('renameAsset 改寫現行頁面引用', () => {
  const OLD = 'images/visuals/ren-old.png';
  const NEW = 'images/visuals/ren-new.png';

  async function rename() {
    await env.ASSETS_BUCKET.put(OLD, 'x');
    return call('/api/assets/rename', {
      method: 'POST',
      body: { oldKey: OLD, newKey: NEW },
    });
  }

  async function livePage(id: string) {
    const row = await db()
      .prepare('SELECT content, metadata FROM pages WHERE id = ?')
      .bind(id)
      .first<{ content: string; metadata: string }>();
    return {
      content: row!.content,
      metadata: JSON.parse(row!.metadata) as Record<string, any>,
    };
  }

  it('visuals gallery 的 metadata.images[].file 一併改寫', async () => {
    await put('visuals', 'ren-g', {
      title: 'g',
      pageType: 'gallery',
      content: [],
      metadata: {
        images: [
          { id: 'a', file: OLD },
          { id: 'b', file: 'images/visuals/other.png' },
        ],
      },
    });
    expect((await rename()).status).toBe(200);
    const page = await livePage('visuals/ren-g');
    expect(page.metadata.images[0].file).toBe(NEW);
    expect(page.metadata.images[1].file).toBe('images/visuals/other.png');
  });

  it('echoes song 的 audioFile／coverImage 仍會改寫', async () => {
    await put('echoes', 'ren-s', {
      title: 's',
      pageType: 'song',
      content: [],
      metadata: { audioFile: OLD, coverImage: OLD },
    });
    await rename();
    const page = await livePage('echoes/ren-s');
    expect(page.metadata.audioFile).toBe(NEW);
    expect(page.metadata.coverImage).toBe(NEW);
  });

  it('富文本 content 內的 URL 改寫；現況與最新版本 hash 一致（無 drift）', async () => {
    await put('history', 'ren-h', {
      title: 'h',
      pageType: 'section',
      content: [
        { type: 'rich_text', content: `<img src="/api/assets/${OLD}">` },
      ],
      metadata: { cover: OLD },
    });
    await rename();
    const page = await livePage('history/ren-h');
    expect(page.content).toContain(`/api/assets/${NEW}`);
    expect(page.content).not.toContain('ren-old');
    expect(page.metadata.cover).toBe(NEW);

    const list = await call('/api/page-versions?page=history/ren-h');
    expect(list.json.data.drift).toBe(false);
  });
});

describe('素材置換的邊界（rename／remap 共用）', () => {
  const KEY = 'images/a.png';

  it('applyAssetRemap：.bak、子字串路徑、描述文字、URL 結尾邊界', () => {
    const out = applyAssetRemap(
      {
        exact: KEY,
        bak: 'images/a.png.bak',
        sub: 'audio/old-audio/a.mp3',
        note: '這張圖是 images/a.png 的備份說明',
        url: `<img src="/api/assets/${KEY}"><a href="/api/assets/${KEY}?v=1">x</a>`,
        urlBak: `<img src="/api/assets/${KEY}.bak">`,
        urlSub: `<img src="/api/assets/sub/${KEY}">`,
        encoded: '<img src="/api/assets/images%2Fa.png">',
      },
      { [KEY]: 'images/b.png' }
    ) as Record<string, string>;
    expect(out.exact).toBe('images/b.png');
    expect(out.bak).toBe('images/a.png.bak');
    expect(out.sub).toBe('audio/old-audio/a.mp3');
    expect(out.note).toBe('這張圖是 images/a.png 的備份說明');
    expect(out.url).toBe(
      '<img src="/api/assets/images/b.png"><a href="/api/assets/images/b.png?v=1">x</a>'
    );
    expect(out.urlBak).toBe(`<img src="/api/assets/${KEY}.bak">`);
    expect(out.urlSub).toBe(`<img src="/api/assets/sub/${KEY}">`);
    expect(out.encoded).toBe('<img src="/api/assets/images%2Fb.png">');
  });

  it('applyAssetRemap：{a→b, b→c} 單次同時置換，不連跳', () => {
    const out = applyAssetRemap(
      { x: 'images/a.png', y: 'images/b.png', u: '/api/assets/images/a.png' },
      { 'images/a.png': 'images/b.png', 'images/b.png': 'images/c.png' }
    ) as Record<string, string>;
    expect(out).toEqual({
      x: 'images/b.png',
      y: 'images/c.png',
      u: '/api/assets/images/b.png',
    });
  });

  it('renameAsset：只改精確引用，不誤改 .bak、子資料夾同名檔與 metadata 描述', async () => {
    await env.ASSETS_BUCKET.put(KEY, 'x');
    await put('visuals', 'edge', {
      title: 'edge',
      pageType: 'gallery',
      content: [
        {
          type: 'rich_text',
          content: `<img src="/api/assets/${KEY}"><img src="/api/assets/${KEY}.bak"><img src="/api/assets/audio/old-audio/a.mp3">`,
        },
      ],
      metadata: {
        description: '這張圖是 images/a.png 的說明',
        images: [
          { id: '1', file: KEY },
          { id: '2', file: 'images/a.png.bak' },
          { id: '3', file: 'images/sub/images/a.png' },
        ],
        encoded: '/api/assets/images%2Fa.png',
      },
    });
    const res = await call('/api/assets/rename', {
      method: 'POST',
      body: { oldKey: KEY, newKey: 'images/renamed.png' },
    });
    expect(res.status).toBe(200);

    const row = await db()
      .prepare("SELECT content, metadata FROM pages WHERE id = 'visuals/edge'")
      .first<{ content: string; metadata: string }>();
    const meta = JSON.parse(row!.metadata);
    expect(meta.images.map((i: { file: string }) => i.file)).toEqual([
      'images/renamed.png',
      'images/a.png.bak',
      'images/sub/images/a.png',
    ]);
    expect(meta.description).toBe('這張圖是 images/a.png 的說明');
    expect(meta.encoded).toBe('/api/assets/images%2Frenamed.png');
    const html = JSON.parse(row!.content)[0].content as string;
    expect(html).toContain('<img src="/api/assets/images/renamed.png">');
    expect(html).toContain(`/api/assets/${KEY}.bak"`);
    expect(html).toContain('/api/assets/audio/old-audio/a.mp3');

    // 版本快照走同一套規則，現況與版本沒有 drift
    const list = await call('/api/page-versions?page=visuals/edge');
    expect(list.json.data.drift).toBe(false);
  });

  it('restore 的 assetRemap 拒絕 .. 與空段的 newKey', async () => {
    const v = await put('visuals', 'badmap', visualsBody('x'));
    const list = await call('/api/page-versions?page=visuals/badmap');
    for (const bad of [
      'images/../secret.png',
      'images//a.png',
      'images/./a.png',
    ]) {
      const res = await call(
        `/api/page-versions/${v.json.version.id}/restore`,
        {
          method: 'POST',
          body: {
            expectedLiveHash: list.json.data.liveHash,
            assetRemap: { 'images/visuals/a.png': bad },
          },
        }
      );
      expect(res.status).toBe(400);
    }
  });
});

describe('復原前保存現況與合併絕對窗口', () => {
  it('有 drift 時復原前先存 pre-restore 版本，現況找得回來', async () => {
    const v1 = await put('visuals', 'pre', visualsBody('舊版'));
    await ageVersions('visuals/pre');
    await put('visuals', 'pre', visualsBody('新版'));
    // 繞過掛鉤的改動：最新版本不等於現況
    await db()
      .prepare(
        "UPDATE pages SET title = '未記錄的現況' WHERE id = 'visuals/pre'"
      )
      .run();
    const list = await call('/api/page-versions?page=visuals/pre');
    expect(list.json.data.drift).toBe(true);

    const res = await call(`/api/page-versions/${v1.json.version.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: list.json.data.liveHash },
    });
    expect(res.status).toBe(200);
    const rows = await db()
      .prepare(
        'SELECT seq, source, title FROM page_versions WHERE page_id = ? ORDER BY seq'
      )
      .bind('visuals/pre')
      .all<{ seq: number; source: string; title: string }>();
    expect(rows.results!.map((r) => [r.source, r.title])).toEqual([
      ['sync', '舊版'],
      ['sync', '新版'],
      ['pre-restore', '未記錄的現況'],
      ['restore', '舊版'],
    ]);
  });

  it('無 drift 時不額外存 pre-restore', async () => {
    const v1 = await put('visuals', 'nopre', visualsBody('舊版'));
    await ageVersions('visuals/nopre');
    await put('visuals', 'nopre', visualsBody('新版'));
    const list = await call('/api/page-versions?page=visuals/nopre');
    await call(`/api/page-versions/${v1.json.version.id}/restore`, {
      method: 'POST',
      body: { expectedLiveHash: list.json.data.liveHash },
    });
    const sources = (await versionRows('visuals/nopre')).map((r) => r.source);
    expect(sources).not.toContain('pre-restore');
  });

  it('合併窗口從 created_at 起算：持續存檔不會無限延長同一版本', async () => {
    await put('visuals', 'abs', visualsBody('v1'));
    // 版本建立於 11 分鐘前，但剛剛才被更新過
    const created = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    await db()
      .prepare(
        'UPDATE page_versions SET created_at = ?, updated_at = ? WHERE page_id = ?'
      )
      .bind(created, new Date().toISOString(), 'visuals/abs')
      .run();
    const next = await put('visuals', 'abs', visualsBody('v2'));
    expect(next.json.version).toMatchObject({ seq: 2 });

    // 窗口內仍合併
    const merged = await put('visuals', 'abs', visualsBody('v3'));
    expect(merged.json.version).toMatchObject({ seq: 2 });
  });
});

describe('sync/import 版本順序', () => {
  it('版本在 History 索引重建之後才寫入', async () => {
    const res = await call('/api/content/sync/import', {
      method: 'POST',
      body: {
        pages: [
          {
            id: 'history/ord',
            area: 'history',
            title: '順序',
            slug: 'ord',
            content: [{ type: 'rich_text', content: '<p>x</p>' }],
            contentHash: 'o1',
            sourceFile: 'o.md',
            pageType: 'section',
          },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(await versionRows('history/ord')).toHaveLength(1);
  });
});

describe('asset 擷取邊界與 rename 後無 drift', () => {
  it('collectAssetRefs 遇 `)`、`?v=1`、`#x` 即止，不把它們吃進 key', () => {
    const refs = collectAssetRefs({
      content: [
        {
          type: 'rich_text',
          content:
            '<p style="background:url(/api/assets/images/p.png)"></p><img src="/api/assets/images/q.png?v=1"><a href="/api/assets/images/r.png#x">r</a>',
        },
      ],
      metadata: {},
    });
    expect(refs.map((r) => r.key).sort()).toEqual([
      'images/p.png',
      'images/q.png',
      'images/r.png',
    ]);
  });

  it.each([
    ['右括號', 'images/e1.png', (k: string) => `url(/api/assets/${k})`],
    [
      '查詢字串',
      'images/e2.png',
      (k: string) => `<img src="/api/assets/${k}?v=1">`,
    ],
    [
      'fragment',
      'images/e3.png',
      (k: string) => `<img src="/api/assets/${k}#x">`,
    ],
  ])(
    '%s 形狀的引用 rename 後版本與現況皆改寫且無 drift',
    async (_label, key, wrap) => {
      await env.ASSETS_BUCKET.put(key, 'x');
      const slug = `shape-${key.slice(-6, -4)}`;
      await put('history', slug, {
        title: 's',
        pageType: 'section',
        content: [{ type: 'rich_text', content: wrap(key) }],
        metadata: {},
      });
      const res = await call('/api/assets/rename', {
        method: 'POST',
        body: { oldKey: key, newKey: 'images/shape-new.png' },
      });
      expect(res.status).toBe(200);

      const rows = await versionRows(`history/${slug}`);
      expect(JSON.parse(rows[0].asset_keys)).toEqual(['images/shape-new.png']);
      const live = await db()
        .prepare('SELECT content FROM pages WHERE id = ?')
        .bind(`history/${slug}`)
        .first<{ content: string }>();
      expect(live!.content).toContain('shape-new.png');
      expect(live!.content).not.toContain(key);
      const list = await call(`/api/page-versions?page=history/${slug}`);
      expect(list.json.data.drift).toBe(false);
    }
  );
});

describe('Base 版本', () => {
  async function seedLegacy(slug: string) {
    await db()
      .prepare(
        `INSERT INTO pages (id, area, title, slug, content, metadata, status, page_type, created_at, updated_at)
         VALUES (?, 'visuals', '舊標題', ?, '[]', '{}', 'local_only', 'gallery', 'x', 'x')`
      )
      .bind(`visuals/${slug}`, slug)
      .run();
  }
  const patch = (id: number, body: unknown) =>
    call(`/api/page-versions/${id}`, { method: 'PATCH', body });

  /** 建出 baseline(Base) + 兩個命名版本 + 一個未命名版本，回傳各版本 id */
  async function setup(slug: string) {
    await seedLegacy(slug);
    const pid = `visuals/${slug}`;
    await put('visuals', slug, { title: 'v2' });
    await ageVersions(pid);
    await put('visuals', slug, { title: 'v3' });
    await ageVersions(pid);
    await put('visuals', slug, { title: 'v4' });
    const rows = await versionRows(pid);
    const byTitle = (t: string) => rows.find((r) => r.title === t)!;
    await patch(byTitle('v2').id, { name: '二' });
    await patch(byTitle('v3').id, { name: '三' });
    return {
      pid,
      base: byTitle('舊標題'),
      two: byTitle('v2'),
      three: byTitle('v3'),
      plain: byTitle('v4'),
    };
  }

  it('Base 在列表置頂、帶 isBase、計入命名數', async () => {
    const t = await setup('b1');
    const list = await call(`/api/page-versions?page=${t.pid}`);
    const versions = list.json.data.versions;
    expect(versions[0]).toMatchObject({ id: t.base.id, isBase: true });
    expect(versions.filter((v: any) => v.isBase)).toHaveLength(1);
    expect(list.json.data.counts).toEqual({ unnamed: 1, named: 3 });
  });

  it('每頁恰好一個 Base：資料庫唯一索引擋下第二個', async () => {
    const t = await setup('b2');
    await expect(
      db()
        .prepare('UPDATE page_versions SET is_base = 1 WHERE id = ?')
        .bind(t.two.id)
        .run()
    ).rejects.toThrow();
  });

  it('把命名版本設為 Base：原 Base 卸除身分但保留命名', async () => {
    const t = await setup('b3');
    const res = await patch(t.two.id, { base: true });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ isBase: true, name: '二' });

    const rows = await versionRows(t.pid);
    expect(rows.filter((r) => r.is_base === 1).map((r) => r.id)).toEqual([
      t.two.id,
    ]);
    expect(rows.find((r) => r.id === t.base.id)).toMatchObject({
      is_base: 0,
      name: 'Base',
    });
    const list = await call(`/api/page-versions?page=${t.pid}`);
    expect(list.json.data.versions[0].id).toBe(t.two.id);
    expect(list.json.data.counts.named).toBe(3);
  });

  it('設為 Base 重複執行為冪等', async () => {
    const t = await setup('b4');
    expect((await patch(t.base.id, { base: true })).status).toBe(200);
    const rows = await versionRows(t.pid);
    expect(rows.filter((r) => r.is_base === 1)).toHaveLength(1);
  });

  it('未命名版本設為 Base 須帶名稱；帶名稱則一併命名', async () => {
    const t = await setup('b5');
    const noName = await patch(t.plain.id, { base: true });
    expect(noName.status).toBe(400);
    expect(noName.json.code).toBe('name_required');
    expect(
      (await versionRows(t.pid)).find((r) => r.id === t.plain.id)
    ).toMatchObject({ is_base: 0, name: null });

    const ok = await patch(t.plain.id, { base: true, name: '新基準' });
    expect(ok.status).toBe(200);
    expect(
      (await versionRows(t.pid)).find((r) => r.id === t.plain.id)
    ).toMatchObject({ is_base: 1, name: '新基準' });
  });

  it('未命名版本設為 Base 也受命名上限 50 限制', async () => {
    const t = await setup('b6');
    const stmts = [];
    for (let i = 0; i < VERSION_MAX_NAMED; i++) {
      stmts.push(
        db()
          .prepare(
            `INSERT INTO page_versions (page_id, seq, content_hash, source, name, created_at, updated_at)
             VALUES (?, ?, 'h', 'manual', ?, 'x', 'x')`
          )
          .bind(t.pid, 100 + i, `n${i}`)
      );
    }
    await db().batch(stmts);
    const res = await patch(t.plain.id, { base: true, name: '太多' });
    expect(res.status).toBe(409);
    // 失敗不改動既有 Base
    expect((await versionRows(t.pid)).find((r) => r.is_base === 1)?.id).toBe(
      t.base.id
    );
  });

  it('Base 不可取消命名（409 base_locked），但可改名；換 Base 後即可取消', async () => {
    const t = await setup('b7');
    const locked = await patch(t.base.id, { name: null });
    expect(locked.status).toBe(409);
    expect(locked.json.code).toBe('base_locked');

    const renamed = await patch(t.base.id, { name: '初始狀態' });
    expect(renamed.status).toBe(200);
    expect(renamed.json.data).toMatchObject({
      name: '初始狀態',
      isBase: true,
    });

    await patch(t.two.id, { base: true });
    const unname = await patch(t.base.id, { name: null });
    expect(unname.status).toBe(200);
  });

  it('base 只能設為 true，false 回 400', async () => {
    const t = await setup('b8');
    expect((await patch(t.base.id, { base: false })).status).toBe(400);
  });

  it('Base 不被淘汰：未命名版本超過 30 筆後 Base 仍在', async () => {
    await seedLegacy('b9');
    const pid = 'visuals/b9';
    for (let i = 0; i < VERSION_KEEP_UNNAMED + 5; i++) {
      await put('visuals', 'b9', visualsBody(`t${i}`));
      await ageVersions(pid);
    }
    const rows = await versionRows(pid);
    expect(rows.filter((r) => r.name === null)).toHaveLength(
      VERSION_KEEP_UNNAMED
    );
    expect(rows.find((r) => r.seq === 1)).toMatchObject({
      is_base: 1,
      name: 'Base',
    });
  });

  it('Base 不被合併窗口覆寫', async () => {
    await seedLegacy('b10');
    // 不 age：baseline 剛建立，仍在合併窗口內
    await put('visuals', 'b10', { title: '改過' });
    const rows = await versionRows('visuals/b10');
    expect(rows.map((r) => [r.seq, r.title])).toEqual([
      [1, '舊標題'],
      [2, '改過'],
    ]);
  });

  it('授權沿用：大廳權杖可設 UEP 區塊頁面的 Base，無 token 回 401', async () => {
    const t = await setup('b11');
    const allowed = await call(`/api/page-versions/${t.two.id}`, {
      method: 'PATCH',
      token: LOBBY,
      body: { base: true },
    });
    expect(allowed.status).toBe(200);
    const noAuth = await call(`/api/page-versions/${t.three.id}`, {
      method: 'PATCH',
      token: null,
      body: { base: true },
    });
    expect(noAuth.status).toBe(401);
  });

  it('migration 0031 回填：每頁 seq 最小的版本成為 Base，已有名稱者保留', async () => {
    const ins = (
      pid: string,
      seq: number,
      source: string,
      name: string | null
    ) =>
      db()
        .prepare(
          `INSERT INTO page_versions (page_id, seq, content_hash, source, name, created_at, updated_at)
           VALUES (?, ?, 'h', ?, ?, 'x', 'x')`
        )
        .bind(pid, seq, source, name);
    await db().batch([
      // A：最早的版本未命名 → 命名 Base
      ins('visuals/mA', 1, 'baseline', null),
      ins('visuals/mA', 2, 'editor', null),
      // B：最早的版本已有名稱 → 保留名稱
      ins('visuals/mB', 1, 'baseline', '舊名'),
      // C：最早的版本不是 baseline 來源 → 同樣成為 Base
      ins('visuals/mC', 1, 'editor', null),
      ins('visuals/mC', 2, 'sync', null),
      // D：兩個 baseline → 只有 seq 最小的
      ins('visuals/mD', 1, 'baseline', null),
      ins('visuals/mD', 2, 'baseline', null),
      // E：已有 Base 的頁面不被改動
      ins('visuals/mE', 1, 'editor', null),
      ins('visuals/mE', 2, 'editor', 'x'),
    ]);

    const update = baseMigrationSql
      .split(';')
      .map((x: string) => x.trim())
      .find((x) => /^UPDATE\b/im.test(x.replace(/^(--.*\n)+/gm, '').trim()))!;
    expect(update).toBeTruthy();
    await db().exec(update.replace(/\s*\n\s*/g, ' '));

    const flags = async (pid: string) =>
      (await versionRows(pid)).map((r) => [r.seq, r.is_base, r.name]);
    expect(await flags('visuals/mA')).toEqual([
      [1, 1, 'Base'],
      [2, 0, null],
    ]);
    expect(await flags('visuals/mB')).toEqual([[1, 1, '舊名']]);
    expect(await flags('visuals/mC')).toEqual([
      [1, 1, 'Base'],
      [2, 0, null],
    ]);
    expect(await flags('visuals/mD')).toEqual([
      [1, 1, 'Base'],
      [2, 0, null],
    ]);

    // 重跑不會產生第二個 Base（E 在第一次回填時也已有 Base）
    await db().exec(update.replace(/\s*\n\s*/g, ' '));
    expect(
      (await versionRows('visuals/mA')).filter((r) => r.is_base === 1)
    ).toHaveLength(1);
  });
});
