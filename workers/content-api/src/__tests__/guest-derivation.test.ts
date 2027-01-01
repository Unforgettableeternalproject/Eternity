import {
  createExecutionContext,
  SELF,
  waitOnExecutionContext,
  // @ts-expect-error — cloudflare:test 的型別未納入 tsconfig
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { signJwt } from '../auth';
import worker from '../index';
import { issueMediaToken, verifyMediaToken } from '../media-token';
import { backfillPublicRefs } from '../public-refs';
import type { Env } from '../types';
import { createIdMasker, resetGuestRestrictionCache } from '../viewer-access';

/**
 * 訪客存取限制：Concepts／Echoes／Visuals 推導、資產管制與公開資產引用。
 * 非公開資料一律含 `cnry` 字樣。
 */

const API = 'api-test-token';
const LOBBY = 'lobby-test-token';
const testEnv = env as unknown as Env;
const db = () => testEnv.CONTENT_DB;

beforeAll(() => {
  testEnv.API_TOKEN = API;
  testEnv.LOBBY_TOKEN = LOBBY;
});
afterAll(() => {
  delete testEnv.API_TOKEN;
  delete testEnv.LOBBY_TOKEN;
});

async function call(
  path: string,
  init: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {}
) {
  const headers = new Headers({
    Origin: 'http://localhost:4321',
    ...init.headers,
  });
  if (init.token) headers.set('Authorization', `Bearer ${init.token}`);
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const res = await SELF.fetch(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

async function jwt(role: string, sub: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub,
      role: role as never,
      display_name: sub,
      iat: now - 10,
      exp: now + 3600,
      jti: `jti-${sub}`,
    },
    testEnv.JWT_SECRET!
  );
}
const admin = () => jwt('admin', 'boss');

async function reader(name = 'traveler'): Promise<string> {
  await db()
    .prepare(
      `INSERT OR REPLACE INTO uep_users (username, password_hash, alias, created_at, updated_at)
       VALUES (?, 'x', ?, datetime('now'), datetime('now'))`
    )
    .bind(name, name)
    .run();
  return jwt('reader', name);
}

async function setRestriction(value: boolean) {
  resetGuestRestrictionCache();
  await db()
    .prepare("DELETE FROM uep_settings WHERE key = 'guest_restriction'")
    .run();
  await db()
    .prepare(
      "INSERT INTO uep_settings (key, value, updated_at) VALUES ('guest_restriction', ?, datetime('now'))"
    )
    .bind(JSON.stringify(value))
    .run();
}

async function seed(page: {
  id: string;
  type?: string;
  parent?: string;
  isPublic?: boolean;
  title?: string;
  metadata?: Record<string, unknown>;
  content?: unknown;
}) {
  const [area, ...rest] = page.id.split('/');
  await db()
    .prepare(
      `INSERT INTO pages (id, area, title, slug, sort_order, content, metadata, status, parent_id, depth, page_type, is_public)
       VALUES (?, ?, ?, ?, 0, ?, ?, 'synced', ?, 0, ?, ?)`
    )
    .bind(
      page.id,
      area,
      page.title ?? `頁 ${rest.join('/')}`,
      rest.join('/'),
      JSON.stringify(page.content ?? []),
      JSON.stringify(page.metadata ?? {}),
      page.parent ?? null,
      page.type ?? 'section',
      page.isPublic ? 1 : 0
    )
    .run();
}

const needs = (...flags: string[]) => ({ requiresFlags: flags });
const OPEN = needs('completed:history/pub');
const SHUT = needs('completed:history/priv');

const block = (type: string, data: unknown) => [
  { id: 'intro', type: 'rich_text', content: '<p>cnry-intro</p>' },
  { id: 's1', type, content: JSON.stringify(data) },
];

const dossier = {
  variants: [
    {
      id: 'u',
      label: '甲',
      subcategories: [
        {
          label: '分類',
          groups: [
            {
              label: '開放群',
              gate: OPEN,
              entries: [
                {
                  name: '可見甲',
                  entityKey: 'hero',
                  gate: OPEN,
                  content_html:
                    '<p><span data-uep-entity="c" data-ref="entity:cnry-ref">本文</span><img src="/api/assets/images/concept-a.png"></p>',
                  bindings: { song: 'echoes/cnry-song' },
                },
                { name: 'cnry-nogate', entityKey: 'cnry-k1' },
              ],
            },
            {
              label: 'cnry-shutgroup',
              gate: SHUT,
              entries: [{ name: 'cnry-ingroup', gate: OPEN }],
            },
            {
              label: '散件',
              entries: [
                { name: 'cnry-unmet', aliases: ['cnry-alias'], gate: SHUT },
                { name: 'cnry-pristine', gate: { pristineOnly: true } },
                { name: 'cnry-locked', gate: { alwaysLocked: true } },
                { name: '手動公開', sourcePageIds: ['history/pub'] },
                {
                  name: 'cnry-manualpriv',
                  content_html:
                    '<img src="/api/assets/images/cnry-hidden.png">',
                  sourcePageIds: ['history/priv'],
                },
                {
                  name: 'cnry-hardmanual',
                  gate: { alwaysLocked: true },
                  sourcePageIds: ['history/pub'],
                },
                {
                  name: '修訂起點',
                  aliases: ['舊別名'],
                  gate: needs('met:hero'),
                  revisions: [
                    {
                      id: 'r1',
                      gate: OPEN,
                      patch: { set: { aliases: ['新別名'] } },
                    },
                    {
                      id: 'r2',
                      gate: SHUT,
                      patch: { set: { name: 'cnry-r2' } },
                    },
                    {
                      id: 'r3',
                      gate: OPEN,
                      patch: { set: { content_html: '<p>cnry-r3</p>' } },
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          label: 'cnry-emptysub',
          groups: [{ label: 'x', entries: [{ name: 'cnry-none' }] }],
        },
      ],
    },
  ],
};

const browser = {
  category_tree: [
    { label: '人', children: [{ label: 'cnry-child' }] },
    { label: 'cnry-cat' },
  ],
  profiles: [
    {
      name: '瀏覽可見',
      categories: ['人'],
      avatar: 'images/avatar.png',
      basic: { 種族: '人類' },
      sections: [{ label: '簡介', content_html: '<p>ok</p>' }],
      gate: OPEN,
    },
    { name: 'cnry-profile', categories: ['cnry-cat'], gate: SHUT },
  ],
};

const chrono = {
  fieldDefs: [
    { id: 'f1', icon: 'a', label: '事件', style: 'flat' },
    { id: 'f2', icon: 'b', label: 'cnry-fielddef', style: 'flat' },
  ],
  periods: [
    {
      era: 'u',
      yearNum: 1,
      year: '元年',
      fields: { f1: { items: ['開端'] } },
      gate: OPEN,
    },
    {
      era: 'u',
      yearNum: 2,
      year: 'cnry-year',
      fields: { f2: { items: ['cnry-event'] } },
      gate: SHUT,
    },
  ],
};

const diff = {
  subcategories: [
    {
      label: '對照',
      sections: [
        {
          label: '詞',
          valueLabels: ['A'],
          entries: [
            { term: '可見詞', values: ['a'], gate: OPEN },
            {
              term: '待解詞',
              values: ['cnry-value'],
              locked: true,
              gate: OPEN,
            },
            { term: 'cnry-hiddenterm', values: [], hidden: true, gate: OPEN },
            { term: 'cnry-term', values: ['cnry-v'], gate: SHUT },
          ],
        },
      ],
    },
  ],
};

const spoiler = (level: number) => [
  { id: 'x', sourceLevel: level, gate: SHUT },
];

async function seedWorld() {
  for (const table of [
    'page_versions',
    'pages',
    'uep_users',
    'site_homepage',
    'public_asset_refs',
  ]) {
    await db().prepare(`DELETE FROM ${table}`).run();
  }
  await setRestriction(true);
  await seed({
    id: 'history/pub',
    isPublic: true,
    content: [
      {
        id: 'b',
        type: 'rich_text',
        content:
          '<p>公開</p><div data-role="progress-marker" data-grants-flags="met:hero"></div>',
      },
    ],
  });
  await seed({ id: 'history/priv' });

  await seed({
    id: 'concepts/dossier',
    type: 'type',
    metadata: { stack_style: 'dossier', description: 'cnry-pagedesc' },
    content: block('dossier', dossier),
  });
  await seed({
    id: 'concepts/browser',
    type: 'type',
    metadata: { stack_style: 'browser' },
    content: block('browser_profile', browser),
  });
  await seed({
    id: 'concepts/chrono',
    type: 'type',
    metadata: { stack_style: 'chrono' },
    content: block('chronograph', chrono),
  });
  await seed({
    id: 'concepts/diff',
    type: 'type',
    metadata: { stack_style: 'diff' },
    content: block('diff_table', diff),
  });

  const song = (
    id: string,
    isPublic: boolean,
    extra: Record<string, unknown>
  ) =>
    seed({
      id: `echoes/${id}`,
      type: 'song',
      isPublic,
      title: isPublic ? `歌 ${id}` : 'cnry-songtitle',
      content: [{ id: 'l', type: 'rich_text', content: `<p>詞 ${id}</p>` }],
      metadata: {
        audioFile: `audio/${id}.mp3`,
        entityKey: id,
        subtitle: `副題 ${id}`,
        ...extra,
      },
    });
  await song('full', true, {
    appreciation: ['賞析'],
    spoilerRevisions: [{ id: 'x', sourceLevel: 1, gate: OPEN }],
  });
  await song('veiled', true, {
    subtitle: 'cnry-subtitle',
    appreciation: ['cnry-appreciation'],
    spoilerRevisions: spoiler(2),
  });
  await song('sealed', true, {
    audioFile: 'audio/cnry-sealed.mp3',
    entityKey: 'cnry-sealedkey',
    subtitle: 'cnry-sealedsub',
    spoilerRevisions: spoiler(3),
  });
  await db()
    .prepare("UPDATE pages SET title = 'cnry-sealedtitle' WHERE id = ?")
    .bind('echoes/sealed')
    .run();
  await song('private', false, {
    audioFile: 'audio/cnry-private.mp3',
    entityKey: 'cnry-privkey',
  });

  await seed({
    id: 'visuals/gal',
    type: 'gallery',
    isPublic: true,
    metadata: {
      entityKey: 'hero',
      storyKey: 'tale',
      images: [
        { id: 'i1', file: 'images/first.png', sortOrder: 0 },
        {
          id: 'i2',
          file: 'images/met.png',
          sortOrder: 1,
          initialState: 'locked',
          lockGate: OPEN,
        },
        {
          id: 'i3',
          file: 'images/cnry-shut.png',
          caption: 'cnry-cap',
          sortOrder: 2,
          initialState: 'locked',
          lockGate: SHUT,
        },
        {
          id: 'i4',
          file: 'images/cnry-partial.png',
          sortOrder: 3,
          initialState: 'partial',
          partialGate: SHUT,
        },
      ],
    },
  });
  await seed({
    id: 'visuals/private',
    type: 'gallery',
    title: 'cnry-gallery',
    metadata: {
      entityKey: 'cnry-gkey',
      images: [{ id: 'p', file: 'images/cnry-private.png' }],
    },
  });
  await db()
    .prepare(
      "INSERT INTO site_homepage (section_id, content, updated_at) VALUES ('hero', ?, datetime('now'))"
    )
    .bind(JSON.stringify({ image: '/api/assets/images/home.png' }))
    .run();

  for (const key of [
    'images/concept-a.png',
    'images/cnry-hidden.png',
    'images/avatar.png',
    'images/first.png',
    'images/met.png',
    'images/cnry-shut.png',
    'images/cnry-private.png',
    'images/home.png',
    'audio/full.mp3',
  ]) {
    await testEnv.ASSETS_BUCKET.put(key, `asset:${key}`, {
      httpMetadata: { contentType: 'application/octet-stream' },
    });
  }
}

interface BackfillData {
  processed: number;
  refs: number;
  cursor: string | null;
  done: boolean;
}

async function backfill(
  limit = 3,
  options: Record<string, unknown> = {}
): Promise<number> {
  const token = await admin();
  let cursor: string | null = null;
  let batches = 0;
  let done = false;
  while (!done) {
    const res: Awaited<ReturnType<typeof call>> = await call(
      '/api/admin/public-refs/backfill',
      { method: 'POST', token, body: { cursor, limit, ...options } }
    );
    expect(res.status).toBe(200);
    ({ cursor, done } = res.json.data as BackfillData);
    batches++;
  }
  return batches;
}

async function refRows(): Promise<string[]> {
  const { results } = await db()
    .prepare(
      'SELECT owner_id, asset_key FROM public_asset_refs ORDER BY owner_id, asset_key'
    )
    .all<{ owner_id: string; asset_key: string }>();
  return results.map((r) => `${r.owner_id} ${r.asset_key}`);
}

const assetStatus = async (key: string) =>
  (await call(`/api/assets/${key}`)).status;

async function structured(id: string, token?: string) {
  const res = await call(`/api/content/${id}`, { token });
  expect(res.status).toBe(200);
  const blocks = res.json.data.content as Array<{
    type: string;
    content: string;
  }>;
  const found = blocks.find((b) => b.type !== 'rich_text')!;
  return { res, blocks, data: JSON.parse(found.content) };
}

describe('Concepts 推導', () => {
  beforeAll(seedWorld);

  it('dossier：只留可見條目的攤平結果', async () => {
    const { res, blocks, data } = await structured('concepts/dossier');
    expect(res.text).not.toMatch(/cnry/i);
    expect(res.text).not.toMatch(
      /sourcePageIds|revisions|requiresFlags|bindings/
    );
    expect(blocks).toHaveLength(1);
    expect(data.variants).toHaveLength(1);
    const [sub] = data.variants[0].subcategories;
    expect(data.variants[0].subcategories).toHaveLength(1);
    expect(
      sub.groups.map((g: any) => [g.label, g.entries.map((e: any) => e.name)])
    ).toEqual([
      ['開放群', ['可見甲']],
      ['散件', ['手動公開', '修訂起點']],
    ]);
    // 陣列欄位整段替換；第一個不通過之後的 revision 不套用
    expect(sub.groups[1].entries[1].aliases).toEqual(['新別名']);
    expect(sub.groups[0].entries[0].content_html).toContain('本文');
    expect(res.json.data.metadata).toEqual({ stack_style: 'dossier' });
  });

  it('browser、chrono、diff', async () => {
    const b = await structured('concepts/browser');
    const c = await structured('concepts/chrono');
    const d = await structured('concepts/diff');
    for (const r of [b, c, d]) expect(r.res.text).not.toMatch(/cnry/i);
    expect(b.data.profiles.map((p: any) => p.name)).toEqual(['瀏覽可見']);
    expect(b.data.category_tree).toEqual([{ label: '人' }]);
    expect(c.data.periods.map((p: any) => p.year)).toEqual(['元年']);
    expect(c.data.fieldDefs.map((f: any) => f.id)).toEqual(['f1']);
    expect(d.data.subcategories[0].sections[0].entries).toEqual([
      { term: '可見詞', values: ['a'] },
      { term: '待解詞', values: [], locked: true },
    ]);
  });

  it('entity-index 只含可見條目且不帶條件', async () => {
    const res = await call('/api/concepts/entity-index');
    expect(res.text).not.toMatch(/cnry|gate/i);
    expect(res.json.data.entries.map((e: any) => e.name).sort()).toEqual(
      [
        '可見甲',
        '手動公開',
        '修訂起點',
        '瀏覽可見',
        '元年',
        '可見詞',
        '待解詞',
      ].sort()
    );
  });

  it('沒有任何可見條目的條目頁維持 403 與存根', async () => {
    await db()
      .prepare("UPDATE pages SET is_public = 0 WHERE id = 'history/pub'")
      .run();
    const denied = await call('/api/content/concepts/chrono');
    const missing = await call('/api/content/concepts/nothing');
    expect(denied.status).toBe(403);
    expect(denied.text).toBe(missing.text);
    const tree = await call('/api/content/concepts/tree');
    expect(tree.json.data.every((n: any) => n.title === '')).toBe(true);
    await db()
      .prepare("UPDATE pages SET is_public = 1 WHERE id = 'history/pub'")
      .run();
    const open = await call('/api/content/concepts/tree');
    expect(open.json.data.map((n: any) => n.id)).toContain('concepts/chrono');
  });

  it('容器底下還有非公開頁時，容器的完成旗標不成立', async () => {
    await seed({ id: 'history/box', isPublic: true });
    await seed({ id: 'history/box-child', parent: 'history/box' });
    await seed({
      id: 'concepts/boxed',
      type: 'type',
      metadata: { stack_style: 'diff' },
      content: block('diff_table', {
        subcategories: [
          {
            label: 's',
            sections: [
              {
                label: 't',
                entries: [
                  {
                    term: '容器詞',
                    values: [],
                    gate: needs('completed:history/box'),
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect((await call('/api/content/concepts/boxed')).status).toBe(403);
    await db()
      .prepare("UPDATE pages SET is_public = 1 WHERE id = 'history/box-child'")
      .run();
    expect((await call('/api/content/concepts/boxed')).status).toBe(200);
  });
});

describe('Echoes 與 Visuals', () => {
  beforeAll(seedWorld);

  it('依劇透等級送出歌曲欄位', async () => {
    const get = async (id: string) =>
      (await call(`/api/echoes/song?id=echoes/${id}`)).json.data;
    expect((await get('full')).song).toMatchObject({
      spoilerLevel: 0,
      audioFile: 'audio/full.mp3',
      subtitle: '副題 full',
    });
    const veiled = await get('veiled');
    expect(veiled.song).toMatchObject({ spoilerLevel: 2, subtitle: null });
    const page = await call('/api/content/echoes/veiled');
    expect(page.text).not.toMatch(/cnry|詞 /i);
    expect(page.json.data.metadata.spoilerLevel).toBe(2);
  });

  it('等級 2 的 audioMeta 只留前台會顯示的欄位', async () => {
    await db()
      .prepare(
        `UPDATE pages SET metadata = json_set(metadata, '$.audioMeta', json(?))
         WHERE id = 'echoes/veiled'`
      )
      .bind(
        JSON.stringify({
          title: 'English',
          format: 'cnry-format',
          bitrate: 320,
          duration: 90,
          artist: 'cnry-artist',
          year: 'cnry-year',
          genre: 'cnry-genre',
          album: 'cnry-album',
        })
      )
      .run();
    const page = await call('/api/content/echoes/veiled');
    expect(page.text).not.toMatch(/cnry/);
    expect(page.json.data.metadata.audioMeta).toEqual({
      title: 'English',
      format: '???',
      bitrate: 320,
      duration: 90,
    });
  });

  it('完全封存的歌曲比照非公開頁：遮罩存根與 403', async () => {
    await db()
      .prepare(
        `UPDATE pages SET metadata = json_set(metadata,
           '$.entityKey', 'cnry-sealedkey', '$.audioFile', 'audio/cnry-sealed.mp3')
         WHERE id = 'echoes/sealed'`
      )
      .run();
    await testEnv.ASSETS_BUCKET.put('audio/cnry-sealed.mp3', 'x');
    await backfill(200);
    expect((await call('/api/assets/audio/cnry-sealed.mp3')).status).toBe(403);
    for (const url of [
      '/api/echoes/entity-index',
      '/api/echoes/entity-song?key=cnry-sealedkey',
    ]) {
      const res = await call(url);
      expect(res.text).not.toContain('echoes/sealed');
      expect(res.text).not.toContain('cnry-sealed.mp3');
    }
    const song = await call('/api/echoes/song?id=echoes/sealed');
    const missing = await call('/api/echoes/song?id=echoes/none');
    expect(song.json).toEqual(missing.json);
    const page = await call('/api/content/echoes/sealed');
    const hidden = await call('/api/content/echoes/private');
    expect(page.status).toBe(403);
    expect(page.json).toEqual(hidden.json);
    for (const url of [
      '/api/content/echoes',
      '/api/tree/echoes',
      '/api/echoes/index',
    ]) {
      expect((await call(url)).text).not.toContain('echoes/sealed');
    }
  });

  it('非公開與不存在回同一種找不到', async () => {
    const pairs = [
      ['/api/echoes/song?id=echoes/private', '/api/echoes/song?id=echoes/none'],
      [
        '/api/echoes/entity-song?key=cnry-privkey',
        '/api/echoes/entity-song?key=none',
      ],
      [
        '/api/echoes/entity-song?key=cnry-sealedkey',
        '/api/echoes/entity-song?key=none',
      ],
      [
        '/api/visuals/gallery?id=visuals/private',
        '/api/visuals/gallery?id=visuals/none',
      ],
      [
        '/api/visuals/entity-gallery?key=cnry-gkey',
        '/api/visuals/entity-gallery?key=none',
      ],
    ];
    for (const [hidden, missing] of pairs) {
      const a = await call(hidden);
      expect(a.json.data).toEqual({ found: false });
      expect(a.text).toBe((await call(missing)).text);
    }
  });

  it('畫廊只送通過的圖片', async () => {
    for (const url of [
      '/api/visuals/gallery?id=visuals/gal',
      '/api/visuals/gallery?story=tale',
      '/api/visuals/entity-gallery?key=hero',
      '/api/content/visuals/gal',
    ]) {
      const res = await call(url);
      expect(res.text).not.toMatch(/cnry/i);
      expect(res.text).toContain('images/first.png');
      expect(res.text).toContain('images/met.png');
    }
  });

  it('索引、樹與最近更新不含非公開與封存內容', async () => {
    for (const url of [
      '/api/echoes/entity-index',
      '/api/visuals/entity-index',
      '/api/content/echoes/tree',
      '/api/content/echoes',
      '/api/content/recent?limit=20',
    ]) {
      expect((await call(url)).text).not.toMatch(/cnry/i);
    }
    const index = await call('/api/echoes/entity-index');
    expect(index.json.data.entries.map((e: any) => e.id).sort()).toEqual([
      'echoes/full',
      'echoes/veiled',
    ]);
  });
});

describe('已登入讀者與限制關閉一致', () => {
  beforeAll(seedWorld);

  it.each([
    '/api/content/concepts/dossier',
    '/api/content/concepts/tree',
    '/api/concepts/entity-index',
    '/api/echoes/entity-index',
    '/api/echoes/entity-song?key=sealed',
    '/api/echoes/song?id=echoes/private',
    '/api/content/echoes/veiled',
    '/api/visuals/entity-index',
    '/api/visuals/entity-gallery?key=hero',
    '/api/visuals/gallery?id=visuals/private',
  ])('%s', async (url) => {
    const token = await reader();
    await setRestriction(false);
    const off = await call(url);
    await setRestriction(true);
    const on = await call(url, { token });
    const strip = (data: any) => ({ ...data, generatedAt: undefined });
    expect(on.status).toBe(200);
    expect(on.json.viewer).toBe('reader');
    expect(
      Array.isArray(on.json.data) ? on.json.data : strip(on.json.data)
    ).toEqual(
      Array.isArray(off.json.data) ? off.json.data : strip(off.json.data)
    );
  });
});

describe('資產端點', () => {
  beforeAll(async () => {
    await seedWorld();
    await backfill();
  });

  const headersOf = (h: Headers) => [...h.entries()].sort();

  it('公開引用可匿名讀取，其餘不行', async () => {
    for (const key of [
      'images/concept-a.png',
      'images/avatar.png',
      'images/first.png',
      'images/met.png',
      'images/home.png',
      'audio/full.mp3',
    ]) {
      expect(await assetStatus(key)).toBe(200);
    }
    for (const key of [
      'images/cnry-hidden.png',
      'images/cnry-shut.png',
      'images/cnry-private.png',
    ]) {
      expect(await assetStatus(key)).toBe(403);
    }
  });

  it.each(['GET', 'HEAD'])(
    '%s：非公開與不存在的回應完全相同',
    async (method) => {
      for (const headers of [{}, { Range: 'bytes=0-1' }]) {
        const a = await call('/api/assets/images/cnry-private.png', {
          method,
          headers: headers as Record<string, string>,
        });
        const b = await call('/api/assets/images/nothing.png', {
          method,
          headers: headers as Record<string, string>,
        });
        expect(a.status).toBe(403);
        expect(a.status).toBe(b.status);
        expect(a.text).toBe(b.text);
        expect(headersOf(a.headers)).toEqual(headersOf(b.headers));
        expect(a.headers.get('Cache-Control')).toBe('private, no-store');
      }
    }
  );

  it('快取標頭、ETag、Range 與 HEAD', async () => {
    const url = '/api/assets/images/first.png';
    const full = await call(url);
    expect(full.headers.get('Cache-Control')).toBe('public, max-age=300');
    const etag = full.headers.get('ETag')!;
    expect(etag).toBeTruthy();
    for (const method of ['GET', 'HEAD']) {
      const cached = await call(url, {
        method,
        headers: { 'If-None-Match': etag },
      });
      expect(cached.status).toBe(304);
    }
    const stale = await call(url, { headers: { 'If-None-Match': '"other"' } });
    expect(stale.status).toBe(200);
    expect(stale.text).toBe('asset:images/first.png');

    const mt = await issueMediaToken(testEnv);
    for (const target of [
      url,
      `/api/assets/images/cnry-private.png?mt=${mt}`,
    ]) {
      const part = await call(target, { headers: { Range: 'bytes=0-4' } });
      expect(part.status).toBe(206);
      expect(part.text).toBe('asset');
      const head = await call(target, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(Number(head.headers.get('Content-Length'))).toBeGreaterThan(5);
    }
    const priv = await call(`/api/assets/images/cnry-private.png?mt=${mt}`);
    expect(priv.status).toBe(200);
    expect(priv.headers.get('Cache-Control')).toBe('private, max-age=3600');
    expect((await call(`/api/assets/images/nothing.png?mt=${mt}`)).status).toBe(
      404
    );
    const byAdmin = await call('/api/assets/images/cnry-private.png', {
      token: await admin(),
    });
    expect(byAdmin.status).toBe(200);
  });

  it('過期、竄改與冒用的 token 被拒', async () => {
    const good = (await issueMediaToken(testEnv))!;
    const [exp, sig] = good.split('.');
    const expired = await issueMediaToken(testEnv, Date.now() - 48 * 3600_000);
    const future = await issueMediaToken(testEnv, Date.now() + 48 * 3600_000);
    const masked = (await (await createIdMasker(testEnv))(exp)).slice(7);
    const session = await admin();
    for (const bad of [
      expired!,
      future!,
      `${Number(exp) + 43200}.${sig}`,
      `${exp}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`,
      `${exp}.${masked.padEnd(43, 'A').slice(0, 43)}`,
      `${exp}.${session.split('.')[2]}`,
      session,
    ]) {
      const res = await call(`/api/assets/images/cnry-private.png?mt=${bad}`);
      expect(res.status).toBe(403);
    }
    // media token 不能當 JWT 用
    expect((await call('/api/settings', { token: good })).status).toBe(401);
    expect(await verifyMediaToken(testEnv, good)).toBe(true);
  });

  it('限制關閉時維持原本的標頭', async () => {
    await setRestriction(false);
    const res = await call('/api/assets/images/cnry-private.png', {
      headers: { 'If-None-Match': '*' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe(
      'public, max-age=31536000, immutable'
    );
    expect(res.headers.get('ETag')).toBeNull();
    const missing = await call('/api/assets/images/nothing.png');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Cache-Control')).toBeNull();
    await setRestriction(true);
  });
});

describe('media token 簽發', () => {
  beforeAll(seedWorld);

  it('服務身分限定的簽發端點', async () => {
    for (const token of [API, LOBBY]) {
      const res = await call('/api/media-token', { token });
      expect(res.status).toBe(200);
      expect(await verifyMediaToken(testEnv, res.json.data.mediaToken)).toBe(
        true
      );
    }
    for (const token of [undefined, await admin(), await reader()]) {
      expect((await call('/api/media-token', { token })).status).toBe(401);
    }
  });

  it('me 端點：讀者與管理員帶 token，停用讀者拿不到', async () => {
    const token = await reader('walker');
    const me = await call('/api/uep/auth/me', { token });
    expect(me.json.data.mediaToken).toBeTruthy();
    const adminMe = await call('/api/auth/me', { token: await admin() });
    expect(adminMe.json.data.mediaToken).toBeTruthy();
    await db()
      .prepare("UPDATE uep_users SET is_active = 0 WHERE username = 'walker'")
      .run();
    expect((await call('/api/uep/auth/me', { token })).status).toBe(401);
    const viaAdminMe = await call('/api/auth/me', { token });
    expect(viaAdminMe.json.data?.mediaToken).toBeUndefined();
  });

  it('註冊與登入回應帶 token', async () => {
    const body = { username: 'newcomer', password: 'password-123' };
    const registered = await call('/api/uep/auth/register', {
      method: 'POST',
      body,
    });
    expect(registered.status).toBe(201);
    expect(registered.json.data.mediaToken).toBeTruthy();
    const login = await call('/api/uep/auth/login', { method: 'POST', body });
    expect(login.json.data.mediaToken).toBeTruthy();
  });
});

describe('公開資產引用', () => {
  beforeAll(seedWorld);

  it('backfill 分批、可重複，僅限管理員', async () => {
    for (const token of [undefined, API, LOBBY, await reader()]) {
      const res = await call('/api/admin/public-refs/backfill', {
        method: 'POST',
        token,
      });
      expect([401, 403]).toContain(res.status);
    }
    expect(await backfill(2)).toBeGreaterThan(3);
    const first = await refRows();
    await db()
      .prepare(
        "INSERT INTO public_asset_refs (owner_id, asset_key) VALUES ('history/gone', 'images/cnry-orphan.png')"
      )
      .run();
    expect(await backfill(200)).toBe(1);
    expect(await refRows()).toEqual(first);
    expect(first.join('\n')).not.toMatch(/cnry/);
  });

  it('公開狀態切換後引用跟著更新，含相依的 Concepts', async () => {
    await backfill(200);
    const set = async (ids: string[], isPublic: boolean) => {
      const res = await call('/api/admin/visibility', {
        method: 'PUT',
        token: await admin(),
        body: { ids, isPublic },
      });
      expect(res.status).toBe(200);
      return res.json;
    };
    expect(
      (await set(['visuals/private'], true)).publicRefsStale
    ).toBeUndefined();
    expect(await assetStatus('images/cnry-private.png')).toBe(200);
    await set(['visuals/private'], false);
    expect(await assetStatus('images/cnry-private.png')).toBe(403);

    expect(await assetStatus('images/concept-a.png')).toBe(200);
    expect((await set(['history/pub'], false)).publicRefsStale).toBe(true);
    expect((await call('/api/content/concepts/dossier')).status).toBe(403);
    expect(await assetStatus('images/concept-a.png')).toBe(403);
    expect(await assetStatus('images/met.png')).toBe(403);
    // 相依頁面不在同一請求內重建，跑 backfill 才恢復
    expect((await set(['history/pub'], true)).publicRefsStale).toBe(true);
    expect(await assetStatus('images/concept-a.png')).toBe(403);
    await backfill(3, { onlyMissing: true });
    expect(await assetStatus('images/concept-a.png')).toBe(200);
  });

  it('頁面寫入、刪除、改名與首頁寫入', async () => {
    const put = await call('/api/content/history/pub', {
      method: 'PUT',
      token: API,
      body: {
        title: '公開',
        content: [
          {
            id: 'b',
            type: 'rich_text',
            content: '<img src="/api/assets/images/cnry-hidden.png">',
          },
        ],
      },
    });
    expect(put.status).toBeLessThan(300);
    expect(await assetStatus('images/cnry-hidden.png')).toBe(200);
    // History 頁改寫收回相依引用，回應告知需要 backfill
    expect(put.json.publicRefsStale).toBe(true);
    expect((await refRows()).join('\n')).not.toMatch(/^concepts\//m);
    await backfill(3, { onlyMissing: true });
    expect(await refRows()).toContain('concepts/dossier images/concept-a.png');

    const renamed = await call('/api/assets/rename', {
      method: 'POST',
      token: API,
      body: {
        oldKey: 'images/cnry-hidden.png',
        newKey: 'images/renamed.png',
      },
    });
    expect(renamed.status).toBe(200);
    expect(await assetStatus('images/renamed.png')).toBe(200);

    const removed = await call('/api/content/history/pub', {
      method: 'DELETE',
      token: API,
    });
    expect(removed.status).toBe(200);
    expect(await assetStatus('images/renamed.png')).toBe(403);
    expect((await refRows()).join('\n')).not.toMatch(
      /^history\/pub |^concepts\//m
    );

    const home = await call('/api/homepage/hero', {
      method: 'PUT',
      token: API,
      body: { content: { image: 'images/avatar.png' } },
    });
    expect(home.status).toBe(200);
    expect(await refRows()).toContain('site:homepage images/avatar.png');
    expect(await assetStatus('images/home.png')).toBe(403);
  });
});

describe('手動來源有填即取代推導', () => {
  beforeAll(seedWorld);

  it('條件已滿足但來源非公開：條目層與 revision 層皆不送出', async () => {
    await seed({
      id: 'concepts/manual',
      type: 'type',
      metadata: { stack_style: 'dossier' },
      content: block('dossier', {
        variants: [
          {
            id: 'u',
            label: '甲',
            subcategories: [
              {
                label: '分類',
                groups: [
                  {
                    label: '群',
                    entries: [
                      {
                        name: 'cnry-entry',
                        gate: OPEN,
                        sourcePageIds: ['history/priv'],
                      },
                      {
                        name: '保留條目',
                        gate: OPEN,
                        sourcePageIds: [],
                        revisions: [
                          {
                            id: 'r',
                            gate: OPEN,
                            sourcePageIds: ['history/priv'],
                            patch: { set: { name: 'cnry-revision' } },
                          },
                        ],
                      },
                      {
                        name: 'cnry-badsource',
                        gate: OPEN,
                        sourcePageIds: 'history/pub',
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    const page = await call('/api/content/concepts/manual');
    expect(page.status).toBe(200);
    expect(page.text).toContain('保留條目');
    expect(page.text).not.toContain('cnry');
  });
});

describe('靜態旗標', () => {
  beforeAll(seedWorld);

  it('內容標記授予的 completed: 旗標不算數', async () => {
    await db()
      .prepare("UPDATE pages SET content = ? WHERE id = 'history/pub'")
      .bind(
        JSON.stringify([
          {
            id: 'b',
            type: 'rich_text',
            content:
              '<div data-role="progress-marker" data-grants-flags="completed:history/priv,met:hero"></div>',
          },
        ])
      )
      .run();
    await seed({
      id: 'concepts/forged',
      type: 'type',
      metadata: { stack_style: 'dossier' },
      content: block('dossier', {
        variants: [
          {
            id: 'u',
            label: '甲',
            subcategories: [
              {
                label: '分類',
                groups: [
                  {
                    label: '群',
                    entries: [{ name: 'cnry-forged', gate: SHUT }],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect((await call('/api/content/concepts/forged')).status).toBe(403);
  });
});

describe('含空白、括號、中文與百分號編碼的資產', () => {
  const KEYS = [
    'audio/my song-abc.mp3',
    'images/封面 圖-x.png',
    'images/a (1)-x.png',
    'images/b (2)-x.png',
    "images/it's-x.png",
  ];

  beforeAll(async () => {
    await seedWorld();
    for (const key of KEYS) await testEnv.ASSETS_BUCKET.put(key, 'x');
    await testEnv.ASSETS_BUCKET.put('images/a', 'cnry');
    await seed({
      id: 'visuals/names',
      type: 'gallery',
      isPublic: true,
      metadata: {
        images: [{ file: KEYS[1], sortOrder: 0 }],
      },
      content: [
        {
          id: 'b',
          type: 'rich_text',
          content: `<img src="/api/assets/images/a (1)-x.png"><img src="/api/assets/images/b%20(2)-x.png?w=1"><img src="/api/assets/images/it&#39;s-x.png">`,
        },
      ],
    });
    await seed({
      id: 'echoes/names',
      type: 'song',
      isPublic: true,
      metadata: { audioFile: KEYS[0] },
    });
    await backfill(200);
  });

  it.each(KEYS)('%s 匿名可讀', async (key) => {
    const path = key.split('/').map(encodeURIComponent).join('/');
    expect((await call(`/api/assets/${path}`)).status).toBe(200);
  });

  it('不留下被截斷的 key', async () => {
    expect((await call('/api/assets/images/a')).status).toBe(403);
    expect((await refRows()).join('\n')).not.toMatch(/images\/a$/m);
  });
});

/** 讓以 `prefix` 開頭的查詢失敗 */
async function faulty(prefix: string, request: Request): Promise<Response> {
  const real = db();
  const CONTENT_DB = {
    prepare: (sql: string) => {
      if (sql.startsWith(prefix)) throw new Error('D1_ERROR: fault');
      return real.prepare(sql);
    },
    batch: (statements: D1PreparedStatement[]) => real.batch(statements),
  } as unknown as D1Database;
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, { ...testEnv, CONTENT_DB }, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

describe('設定讀取失敗時的端點行為', () => {
  beforeAll(seedWorld);

  it('沒有上一次的值：資產放行但不進快取、內容擋下', async () => {
    await testEnv.ASSETS_BUCKET.put('images/cnry-private.png', 'x');
    const get = async (path: string) => {
      resetGuestRestrictionCache();
      return faulty(
        'SELECT value FROM uep_settings',
        new Request(`http://localhost${path}`)
      );
    };
    const asset = await get('/api/assets/images/cnry-private.png');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('Cache-Control')).toBe('no-store');
    expect(asset.headers.get('ETag')).toBeNull();
    const missing = await get('/api/assets/images/none.png');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Cache-Control')).toBe('no-store');
    expect((await get('/api/content/storage/none')).status).toBe(403);
  });
});

describe('恆公開與公開頁的引用都能由 backfill 建立', () => {
  beforeAll(async () => {
    await seedWorld();
    const image = (name: string) => [
      {
        id: 'b',
        type: 'rich_text',
        content: `<p><a data-uep-entity="x" href="/history/pub">連結<img src="/api/assets/images/${name}.png"></a></p>`,
      },
    ];
    const pages = [
      { id: 'history/homepage', name: 'p-home' },
      { id: 'history/passage', name: 'p-passage', type: 'page' },
      { id: 'echoes/plaza', name: 'p-plaza', type: 'page' },
      { id: 'storage/changelog', name: 'p-log', type: 'type' },
      { id: 'storage/changelog/v1', name: 'p-v1' },
      { id: 'storage/open', name: 'p-open', isPublic: true },
    ];
    for (const { name, ...page } of pages) {
      await seed({ ...page, content: image(name) });
      await testEnv.ASSETS_BUCKET.put(`images/${name}.png`, 'x');
    }
    await backfill(200);
  });

  it.each(['p-home', 'p-passage', 'p-plaza', 'p-log', 'p-v1', 'p-open'])(
    '%s',
    async (name) => {
      expect(await assetStatus(`images/${name}.png`)).toBe(200);
    }
  );
});

describe('寫入後的分級重算', () => {
  beforeEach(async () => {
    await seedWorld();
    await backfill(200);
  });

  const putVisual = () =>
    call('/api/content/visuals/gal', {
      method: 'PUT',
      token: API,
      body: {
        title: '公開畫廊',
        pageType: 'gallery',
        content: [],
        metadata: {
          images: [{ file: 'images/fresh.png', sortOrder: 0 }],
        },
      },
    });
  const owned = async (prefix: string) =>
    (await refRows()).filter((row) => row.startsWith(prefix));

  it('限制關閉：只收回，不清洗也不寫入', async () => {
    const concepts = await owned('concepts/');
    expect(concepts.length).toBeGreaterThan(0);
    await setRestriction(false);

    const res = await putVisual();
    expect(res.json.publicRefsStale).toBeUndefined();
    expect(await owned('visuals/gal ')).toEqual([]);
    // 非 History 頁不碰相依頁面
    expect(await owned('concepts/')).toEqual(concepts);

    await db()
      .prepare("UPDATE pages SET title = '改' WHERE id = 'history/pub'")
      .run();
    expect(await owned('concepts/')).toEqual(concepts);
    await db()
      .prepare("UPDATE pages SET is_public = 0 WHERE id = 'history/pub'")
      .run();
    expect(await owned('concepts/')).toEqual([]);
  });

  it('限制開啟：非 History 頁就地重建且不標記', async () => {
    const res = await putVisual();
    expect(res.json.publicRefsStale).toBeUndefined();
    expect(await owned('visuals/gal ')).toEqual([
      'visuals/gal images/fresh.png',
    ]);
  });

  it('改到被當作手動來源的頁：收回該條目頁並標記', async () => {
    await db()
      .prepare(
        "UPDATE pages SET metadata = json_set(metadata, '$.x', 1) WHERE id = 'history/priv'"
      )
      .run();
    expect(await owned('concepts/dossier ')).toEqual([]);
  });

  it('超過就地重建上限：標記 stale', async () => {
    for (let n = 1; n <= 6; n++) await seed({ id: `storage/n${n}` });
    const res = await call('/api/admin/visibility', {
      method: 'PUT',
      token: await admin(),
      body: {
        ids: [1, 2, 3, 4, 5, 6].map((n) => `storage/n${n}`),
        isPublic: true,
      },
    });
    expect(res.json.publicRefsStale).toBe(true);
  });

  it('取消公開時重建失敗：寫入成功、資產不再放行並標記', async () => {
    await testEnv.ASSETS_BUCKET.put('images/fresh.png', 'x');
    await putVisual();
    expect(await assetStatus('images/fresh.png')).toBe(200);

    const res = await faulty(
      'SELECT generation',
      new Request('http://localhost/api/admin/visibility', {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${await admin()}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ids: ['visuals/gal'], isPublic: false }),
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ publicRefsStale: true });
    expect(await assetStatus('images/fresh.png')).toBe(403);
  });

  it('改到非 History 的手動來源頁：經 API 寫入即標記', async () => {
    await db()
      .prepare(
        `UPDATE pages SET content = replace(content, 'history/priv', 'storage/source')
         WHERE id = 'concepts/dossier'`
      )
      .run();
    const res = await call('/api/content/storage/source', {
      method: 'PUT',
      token: API,
      body: { title: '來源', content: [] },
    });
    expect(res.json.publicRefsStale).toBe(true);
  });

  it('硬刪已軟刪的 History 頁不再收回相依引用', async () => {
    const before = await owned('concepts/');
    expect(before.length).toBeGreaterThan(0);
    await db()
      .prepare(
        "UPDATE pages SET deleted_at = datetime('now') WHERE id = 'history/priv'"
      )
      .run();
    await backfill(200);
    const rebuilt = await owned('concepts/');
    await db().prepare("DELETE FROM pages WHERE id = 'history/priv'").run();
    expect(await owned('concepts/')).toEqual(rebuilt);
  });

  it('讀取之後又有新的失效：不寫回舊資料', async () => {
    const real = db();
    const racing = {
      prepare: (sql: string) => real.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        await real
          .prepare('UPDATE public_refs_state SET generation = generation + 1')
          .run();
        return real.batch(statements);
      },
    } as unknown as D1Database;
    const result = await backfillPublicRefs(
      { ...testEnv, CONTENT_DB: racing },
      { cursor: null, limit: 200, area: null, onlyMissing: false }
    );
    expect(result).toMatchObject({ retry: true, done: false });
    expect(result.cursor).toMatch(/^\d+\|0\|$/);
    expect(await refRows()).toEqual([]);
  });
});

describe('公開端點的 admin 一致性與 ?as=guest', () => {
  beforeAll(seedWorld);

  const URLS = [
    '/api/echoes/index',
    '/api/echoes/song?id=echoes/veiled',
    '/api/visuals/index',
    '/api/concepts/index',
    '/api/concepts/entity-index',
    '/api/echoes/entity-index',
    '/api/echoes/entity-song?key=hero',
    '/api/visuals/gallery?id=visuals/gal',
    '/api/content/concepts/dossier',
  ];
  const strip = (json: any) =>
    JSON.parse(
      JSON.stringify(json, (key, value) =>
        ['generatedAt', 'mediaToken', 'preview'].includes(key)
          ? undefined
          : value
      )
    );

  it.each(URLS)('%s', async (url) => {
    const preview = `${url}${url.includes('?') ? '&' : '?'}as=guest`;
    const anon = strip((await call(url)).json);
    const asGuest = (await call(preview, { token: await admin() })).json;
    expect(strip(asGuest)).toEqual(anon);

    const full = strip((await call(url, { token: await admin() })).json);
    const ignored = strip(
      (await call(preview, { token: await reader() })).json
    );
    const plain = strip((await call(url, { token: await reader() })).json);
    expect(ignored).toEqual(plain);
    await setRestriction(false);
    // 限制關閉時回應少了 viewer 標記，資料本身一致
    const off = strip((await call(url, { token: await admin() })).json);
    expect({ ...off, viewer: full.viewer }).toEqual(full);
    await setRestriction(true);
  });
});

describe('等級 3 歌曲不能當手動來源', () => {
  beforeAll(seedWorld);

  it('條目頁、索引與資產引用都不送出', async () => {
    await seed({
      id: 'concepts/via-sealed',
      type: 'type',
      metadata: { stack_style: 'dossier' },
      content: block('dossier', {
        variants: [
          {
            id: 'u',
            label: '甲',
            subcategories: [
              {
                label: '分類',
                groups: [
                  {
                    label: '群',
                    entries: [
                      {
                        name: 'cnry-viasealed',
                        entityKey: 'cnry-viakey',
                        content_html:
                          '<img src="/api/assets/images/cnry-viasealed.png">',
                        sourcePageIds: ['echoes/sealed'],
                      },
                      { name: '旁邊可見', gate: OPEN },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    await testEnv.ASSETS_BUCKET.put('images/cnry-viasealed.png', 'x');
    await backfill(200);
    expect((await call('/api/content/echoes/sealed')).status).toBe(403);
    const page = await call('/api/content/concepts/via-sealed');
    expect(page.text).toContain('旁邊可見');
    const index = await call('/api/concepts/entity-index');
    expect(page.text + index.text).not.toContain('cnry');
    expect(await assetStatus('images/cnry-viasealed.png')).toBe(403);
  });
});

describe('backfill 跨批次期間有寫入', () => {
  beforeEach(seedWorld);

  it('最後一批改回傳補缺的新一輪，照回應打到 done 即完整', async () => {
    await backfill(200);
    const complete = await refRows();

    const token = await admin();
    const step = async (cursor: string | null) => {
      const res = await call('/api/admin/public-refs/backfill', {
        method: 'POST',
        token,
        body: { cursor, limit: 1 },
      });
      return res.json.data as BackfillData & { restarted?: true };
    };
    let data = await step(null);
    // 第一批（concepts 排最前面）做完後收回相依引用
    await db()
      .prepare(
        "UPDATE pages SET metadata = json_set(metadata, '$.x', 1) WHERE id = 'history/pub'"
      )
      .run();
    expect((await refRows()).join('\n')).not.toMatch(/^concepts\//m);

    let restarted = 0;
    while (!data.done) {
      data = await step(data.cursor);
      if (data.restarted) restarted++;
    }
    expect(restarted).toBe(1);
    expect(await refRows()).toEqual(complete);
  });
});

describe('非公開 History 頁只改內文', () => {
  beforeEach(async () => {
    await seedWorld();
    await backfill(200);
  });

  const edit = (body: Record<string, unknown>) =>
    call('/api/content/history/priv', {
      method: 'PUT',
      token: API,
      body: { title: '頁 priv', ...body },
    });

  it('不收回相依頁、不標記，其他區資產仍可匿名讀取', async () => {
    const before = await refRows();
    const res = await edit({
      content: [{ id: 'b', type: 'rich_text', content: '<p>草稿</p>' }],
    });
    expect(res.status).toBeLessThan(300);
    expect(res.json.publicRefsStale).toBeUndefined();
    expect(await refRows()).toEqual(before);
    expect(await assetStatus('images/concept-a.png')).toBe(200);
  });

  it.each([
    ['metadata', "metadata = json_set(metadata, '$.x', 1)"],
    ['is_public', 'is_public = 1'],
    ['parent_id', "parent_id = 'history/pub'"],
    ['deleted_at', "deleted_at = datetime('now')"],
  ])('改 %s 照舊收回', async (_name, set) => {
    await db()
      .prepare(`UPDATE pages SET ${set} WHERE id = 'history/priv'`)
      .run();
    expect(await assetStatus('images/concept-a.png')).toBe(403);
  });

  it('同步頁存檔轉為 modified、metadata 原樣帶回：仍不收回', async () => {
    await db()
      .prepare(
        `UPDATE pages SET source_file = 'a.md', status = 'synced', metadata = ?
         WHERE id = 'history/priv'`
      )
      .bind(JSON.stringify({ summary: '摘要', tags: ['a'] }))
      .run();
    await backfill(200);
    const before = await refRows();

    const res = await edit({
      content: [{ id: 'b', type: 'rich_text', content: '<p>改稿</p>' }],
      metadata: { summary: '摘要', tags: ['a'] },
    });
    expect(res.status).toBeLessThan(300);
    const row = await db()
      .prepare("SELECT status FROM pages WHERE id = 'history/priv'")
      .first<{ status: string }>();
    expect(row?.status).toBe('modified');
    expect(res.json.publicRefsStale).toBeUndefined();
    expect(await refRows()).toEqual(before);
  });

  it('區域首頁恆公開：只改內文也收回', async () => {
    await seed({ id: 'history/homepage' });
    await backfill(200);
    await db()
      .prepare(
        "UPDATE pages SET content = '[{}]' WHERE id = 'history/homepage'"
      )
      .run();
    expect(await assetStatus('images/concept-a.png')).toBe(403);
  });
});

describe('無法解碼的資產路徑', () => {
  beforeAll(seedWorld);

  it('限制開啟：匿名與未授權不可分辨，管理端得到找不到', async () => {
    const bad = await call('/api/assets/images/%');
    const denied = await call('/api/assets/images/cnry-private.png');
    expect(bad.status).toBe(403);
    expect(bad.json).toEqual(denied.json);
    const full = await call('/api/assets/images/%E0%A4%A', {
      token: await admin(),
    });
    expect(full.status).toBe(404);
  });

  it('限制關閉：維持 404 形狀', async () => {
    await setRestriction(false);
    const bad = await call('/api/assets/images/%');
    const missing = await call('/api/assets/images/none.png');
    expect(bad.status).toBe(404);
    expect(bad.json).toEqual(missing.json);
    await setRestriction(true);
  });
});
