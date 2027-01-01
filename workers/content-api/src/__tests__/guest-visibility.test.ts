// @ts-expect-error — cloudflare:test 的型別未納入 tsconfig
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

import worker from '../index';
import migrationSql from '../../migrations/0035_guest_visibility.sql?raw';
import type { Env } from '../types';

/**
 * pages.is_public：預設非公開、一般寫入路徑不改動、刪除時收回、不進對外回應。
 */

const API = 'api-test-token';
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as ExecutionContext;

const db = () => env.CONTENT_DB;

async function call(
  path: string,
  init: { method?: string; body?: unknown; anonymous?: boolean } = {}
) {
  const headers = new Headers({ Origin: 'http://localhost:4321' });
  if (!init.anonymous) headers.set('Authorization', `Bearer ${API}`);
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const res = await worker.fetch(
    new Request(`http://localhost${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    { ...(env as Env), API_TOKEN: API },
    ctx
  );
  const json = (await res.json()) as Record<string, any>;
  return { status: res.status, json };
}

const put = (slug: string, title: string) =>
  call(`/api/content/visuals/${slug}`, {
    method: 'PUT',
    body: { title, pageType: 'gallery', content: [], metadata: {} },
  });

async function isPublic(id: string): Promise<number | undefined> {
  const row = await db()
    .prepare('SELECT is_public FROM pages WHERE id = ?')
    .bind(id)
    .first<{ is_public: number }>();
  return row?.is_public;
}

const publish = (id: string) =>
  db().prepare('UPDATE pages SET is_public = 1 WHERE id = ?').bind(id).run();

beforeEach(async () => {
  await db().prepare('DELETE FROM page_versions').run();
  await db().prepare('DELETE FROM pages').run();
  await db().prepare('DELETE FROM public_asset_refs').run();
});

describe('migration 0035', () => {
  it('套用前就存在的頁面維持非公開，重複套用不出錯', async () => {
    // 0035 之前的狀態沒有引用失效的 trigger；測完照原樣建回
    const { results: triggers } = await db()
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")
      .all<{ name: string; sql: string }>();
    await db().batch([
      ...triggers.map((t) => db().prepare(`DROP TRIGGER ${t.name}`)),
      db().prepare('DROP TABLE public_asset_refs'),
      db().prepare('ALTER TABLE pages DROP COLUMN is_public'),
    ]);
    await db()
      .prepare(
        `INSERT INTO pages (id, area, title, slug) VALUES ('visuals/old', 'visuals', '舊頁', 'old')`
      )
      .run();

    const statements = migrationSql
      .replace(/^--.*$/gm, '')
      .split(';')
      .map((sql) => sql.trim())
      .filter(Boolean);
    await db().batch(statements.map((sql) => db().prepare(sql)));
    await db().batch(triggers.map((t) => db().prepare(t.sql)));
    expect(await isPublic('visuals/old')).toBe(0);

    // 已套用過的 migration 由紀錄表略過
    const all = JSON.parse(
      (env as unknown as { TEST_MIGRATIONS: string }).TEST_MIGRATIONS
    );
    await applyD1Migrations(env.CONTENT_DB, all);
    expect(await isPublic('visuals/old')).toBe(0);
  });
});

describe('寫入路徑保留 is_public', () => {
  it('新頁面預設非公開', async () => {
    await put('p1', 'v1');
    expect(await isPublic('visuals/p1')).toBe(0);
  });

  it('一般存檔、metadata 部分更新與重排不改動', async () => {
    await put('p1', 'v1');
    await publish('visuals/p1');

    expect((await put('p1', 'v2')).status).toBe(200);
    expect(await isPublic('visuals/p1')).toBe(1);

    const patch = await call('/api/content/visuals/p1/metadata', {
      method: 'PATCH',
      body: { progressPage: true },
    });
    expect(patch.status).toBe(200);
    expect(await isPublic('visuals/p1')).toBe(1);

    await put('p2', 'v1');
    const reorder = await call('/api/content/visuals/reorder', {
      method: 'PUT',
      body: { parentId: null, order: ['visuals/p2', 'visuals/p1'] },
    });
    expect(reorder.status).toBe(200);
    expect(await isPublic('visuals/p1')).toBe(1);
  });

  it('import 覆寫與僅更新來源雜湊都不改動', async () => {
    await db()
      .prepare(
        `INSERT INTO pages (id, area, title, slug, status, base_content_hash, page_type, is_public)
         VALUES ('history/synced', 'history', '舊', 'synced', 'synced', 'h1', 'section', 1),
                ('history/modified', 'history', '舊', 'modified', 'modified', 'h1', 'section', 1)`
      )
      .run();
    const page = (slug: string) => ({
      id: `history/${slug}`,
      area: 'history',
      title: '新',
      slug,
      content: [],
      contentHash: 'h2',
      sourceFile: `${slug}.md`,
      pageType: 'section',
    });
    const res = await call('/api/content/sync/import', {
      method: 'POST',
      body: { pages: [page('synced'), page('modified')] },
    });
    expect(res.status).toBe(200);
    expect(res.json.data).toMatchObject({ updated: 1 });
    expect(await isPublic('history/synced')).toBe(1);
    expect(await isPublic('history/modified')).toBe(1);
  });

  it('版本復原不改動', async () => {
    const first = await put('p1', 'v1');
    await db()
      .prepare(
        "UPDATE page_versions SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z'"
      )
      .run();
    await put('p1', 'v2');
    await publish('visuals/p1');

    const list = await call('/api/page-versions?page=visuals/p1');
    const detail = await call(`/api/page-versions/${first.json.version.id}`);
    expect(detail.json.data).not.toHaveProperty('is_public');
    const res = await call(
      `/api/page-versions/${first.json.version.id}/restore`,
      {
        method: 'POST',
        body: { expectedLiveHash: list.json.data.liveHash },
      }
    );
    expect(res.status).toBe(200);
    expect(res.json.data.title).toBe('v1');
    expect(await isPublic('visuals/p1')).toBe(1);
  });

  it('軟刪除收回公開，復原後不自動恢復', async () => {
    await put('p1', 'v1');
    await publish('visuals/p1');

    const del = await call('/api/content/visuals/p1', { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await isPublic('visuals/p1')).toBe(0);

    expect((await put('p1', 'v2')).status).toBe(200);
    expect(await isPublic('visuals/p1')).toBe(0);
  });
});

describe('對外回應', () => {
  it('單頁、列表與樹都不帶此欄', async () => {
    await put('p1', 'v1');
    await publish('visuals/p1');
    for (const path of [
      '/api/content/visuals/p1',
      '/api/content/visuals',
      '/api/content/visuals/tree',
      '/api/content/recent',
    ]) {
      for (const anonymous of [true, false]) {
        const res = await call(path, { anonymous });
        expect(res.status, path).toBe(200);
        expect(JSON.stringify(res.json), path).not.toMatch(/is_?public/i);
      }
    }
  });
});

describe('test reset', () => {
  const row = (slug: string, extra: Record<string, unknown>) => ({
    id: `visuals/${slug}`,
    area: 'visuals',
    title: slug,
    slug,
    sort_order: 0,
    content: '[]',
    source_file: null,
    base_content_hash: null,
    status: 'synced',
    metadata: '{}',
    parent_id: null,
    depth: 0,
    page_type: 'gallery',
    created_at: 'x',
    updated_at: 'x',
    deleted_at: null,
    ...extra,
  });

  it('沿用快照的公開旗標，缺欄視為非公開，並清掉資產引用', async () => {
    await db()
      .prepare(
        "INSERT INTO public_asset_refs (owner_id, asset_key) VALUES ('visuals/gone', 'images/a.png')"
      )
      .run();
    const res = await call('/api/test/reset', {
      method: 'POST',
      body: {
        snapshot: {
          version: 1,
          generatedAt: new Date().toISOString(),
          pages: [row('open', { is_public: 1 }), row('legacy', {})],
          rootProjects: [],
          rootLinks: [],
          rootUpdates: [],
          rootSingletons: [],
          rootCards: [],
        },
      },
    });
    expect(res.status).toBe(200);
    expect(await isPublic('visuals/open')).toBe(1);
    expect(await isPublic('visuals/legacy')).toBe(0);
    const refs = await db()
      .prepare('SELECT COUNT(*) AS cnt FROM public_asset_refs')
      .first<{ cnt: number }>();
    expect(refs?.cnt).toBe(0);
  });
});
