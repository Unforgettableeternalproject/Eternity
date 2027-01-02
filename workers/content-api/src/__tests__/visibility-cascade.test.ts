// @ts-expect-error — cloudflare:test 的型別未納入 tsconfig
import { SELF } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signJwt } from '../auth';
import worker from '../index';
import { resetRevocationCache } from '../public-refs';
import type { Env } from '../types';
import { resetGuestRestrictionCache } from '../viewer-access';
import { applyCascade, cascadeRows, resolveAncestors } from '../visibility';
import { countVisiblePages } from '../widget-stats';
import vectors from './fixtures/cascade-vectors.json';

/**
 * 父頁鎖定、隱藏、草稿、刪除時，整支子頁在公開讀取端點的連帶結果
 */

const testEnv = env as unknown as Env;
const db = () => testEnv.CONTENT_DB;

let admin = '';
let reader = '';

async function call(
  path: string,
  init: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers = new Headers({ Origin: 'http://localhost:4321' });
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
  return { status: res.status, json, text };
}

const data = async (path: string, token?: string) =>
  (await call(path, { token })).json.data;

async function jwt(role: string, sub: string) {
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

interface Seed {
  id: string;
  type: string;
  parent?: string;
  metadata?: Record<string, unknown>;
  content?: unknown[];
  deleted?: boolean;
  isPublic?: boolean;
}

async function seed(page: Seed) {
  const [area, ...rest] = page.id.split('/');
  await db()
    .prepare(
      `INSERT INTO pages (id, area, title, slug, sort_order, content, metadata, status, parent_id, depth, page_type, is_public, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, 'synced', ?, ?, ?, ?, ?, '2099-01-01T00:00:00Z')`
    )
    .bind(
      page.id,
      area,
      `標題 ${page.id}`,
      rest.join('/'),
      JSON.stringify(page.content ?? []),
      JSON.stringify(page.metadata ?? {}),
      page.parent ?? null,
      rest.length,
      page.type,
      page.isPublic === false ? 0 : 1,
      page.deleted ? '2026-01-01T00:00:00Z' : null
    )
    .run();
}

const setMeta = (id: string, metadata: Record<string, unknown>) =>
  db()
    .prepare('UPDATE pages SET metadata = ? WHERE id = ?')
    .bind(JSON.stringify(metadata), id)
    .run();

async function setRestriction(value: boolean) {
  resetGuestRestrictionCache();
  resetRevocationCache();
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

interface Node {
  id: string;
  title: string;
  metadata: Record<string, unknown>;
  children: Node[];
}

function flat(nodes: Node[]): Map<string, Node> {
  const out = new Map<string, Node>();
  const walk = (level: Node[]) => {
    for (const node of level) {
      out.set(node.id, node);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

const tree = async (area: string, token?: string) =>
  flat(await data(`/api/content/${area}/tree`, token));

const rich = (html: string) => [{ id: 'b1', type: 'rich_text', content: html }];

const LOCKED = 'history/lk';
const LOCKED_CHILD = 'history/lk/c';
const LOCKED_GRAND = 'history/lk/c/g';
const HIDDEN = 'history/hd';
const HIDDEN_GRAND = 'history/hd/c/g';
const DELETED = 'history/dl';
const DELETED_CHILD = 'history/dl/c';
const DELETED_GRAND = 'history/dl/c/g';
const ASSET = 'images/cascade.png';

const song = (key: string) => ({
  entityKey: key,
  storyKey: `${key}-story`,
  audioFile: `audio/${key}.mp3`,
});

beforeAll(async () => {
  admin = await jwt('super_admin', 'cascade-admin');
  reader = await jwt('reader', 'cascade-reader');
  await db()
    .prepare(
      "INSERT INTO uep_users (username, password_hash, alias, is_active) VALUES ('cascade-reader', 'x', 'r', 1)"
    )
    .run();

  for (const [root, meta, deleted] of [
    [LOCKED, { locked: true }, false],
    [HIDDEN, { hidden: true }, false],
    [DELETED, {}, true],
  ] as const) {
    await seed({ id: root, type: 'arc', metadata: meta, deleted });
    await seed({ id: `${root}/c`, type: 'chapter', parent: root });
    await seed({
      id: `${root}/c/g`,
      type: 'section',
      parent: `${root}/c`,
      content: rich(`<p>內文 ${root}</p><img src="/api/assets/${ASSET}">`),
    });
  }

  for (const [tag, meta] of [
    ['lk', { locked: true }],
    ['hd', { hidden: true }],
  ] as const) {
    await seed({ id: `echoes/${tag}`, type: 'cluster', metadata: meta });
    await seed({
      id: `echoes/${tag}/song`,
      type: 'song',
      parent: `echoes/${tag}`,
      metadata: song(`echo-${tag}`),
    });
    await seed({ id: `visuals/${tag}`, type: 'subcategory', metadata: meta });
    await seed({
      id: `visuals/${tag}/gal`,
      type: 'gallery',
      parent: `visuals/${tag}`,
      metadata: {
        entityKey: `vis-${tag}`,
        storyKey: `vis-${tag}-story`,
        images: [{ id: 'i1', file: `images/${tag}.png`, caption: 'c' }],
      },
    });
    await seed({ id: `concepts/${tag}`, type: 'stack', metadata: meta });
    await seed({
      id: `concepts/${tag}/type`,
      type: 'type',
      parent: `concepts/${tag}`,
      metadata: { stack_style: 'browser' },
      content: [
        {
          type: 'structured',
          content: JSON.stringify({
            profiles: [{ name: `人物 ${tag}`, entityKey: `con-${tag}` }],
          }),
        },
      ],
    });
  }

  const anchor = db().prepare(
    `INSERT INTO history_interlink_index (page_id, anchor_kind, anchor_id, key_type, key_value, label)
     VALUES (?, 'entity-mark', NULL, 'entity', 'cascade-anchor', 'x')`
  );
  await db().batch([
    anchor.bind(LOCKED_GRAND),
    anchor.bind(HIDDEN_GRAND),
    anchor.bind(DELETED_GRAND),
  ]);
  await testEnv.ASSETS_BUCKET.put(ASSET, 'png');
});

afterAll(async () => {
  await setRestriction(false);
  resetGuestRestrictionCache();
});

// 與前台的 cascadeVisibilityFlags 讀同一份案例
describe('連帶規則的共用案例', () => {
  it.each(vectors)('$name', ({ nodes, expected }) => {
    const rows = cascadeRows(
      nodes.map((node) => ({
        id: node.id,
        parent_id: node.parent,
        metadata: JSON.stringify(node.metadata),
      }))
    );
    const got = rows.map((row) => {
      const meta = JSON.parse(row.metadata);
      const flags = [
        ...(meta.hidden === true || meta.hidden === 1 ? ['hidden'] : []),
        ...(meta.locked === true ? ['locked'] : []),
      ];
      return [row.id, flags];
    });
    expect(Object.fromEntries(got)).toEqual(expected);
  });
});

describe('resolveAncestors', () => {
  const row = (
    id: string,
    parent_id: string | null,
    extra: { status?: string; metadata?: string } = {}
  ) => ({ id, parent_id, status: 'synced', metadata: '{}', ...extra });

  it('祖先草稿整支排除（含祖父）', () => {
    const rows = [
      row('a', null, { status: 'draft' }),
      row('b', 'a'),
      row('c', 'b'),
    ];
    expect(cascadeRows(rows).map((r) => r.id)).toEqual(['a']);
  });

  it('metadata 解析失敗的頁：上層隱藏不改寫，上層鎖定仍套上', () => {
    const broken = (id: string, parent: string) =>
      row(id, parent, { metadata: '{bad' });
    const rows = [
      row('h', null, { metadata: '{"hidden":true}' }),
      broken('h1', 'h'),
      row('l', null, { metadata: '{"locked":true}' }),
      broken('l1', 'l'),
    ];
    const out = new Map(cascadeRows(rows).map((r) => [r.id, r.metadata]));
    expect(out.get('h1')).toBe('{bad');
    expect(JSON.parse(out.get('l1')!)).toEqual({ locked: true });
  });

  it('父頁不在集合或 parent_id 成環視為排除', () => {
    const states = resolveAncestors([
      row('orphan', 'gone'),
      row('x', 'y'),
      row('y', 'x'),
    ]);
    for (const id of ['orphan', 'x', 'y']) {
      expect(states.get(id)?.excluded).toBe(true);
    }
  });

  it('只帶祖先的條件，不改動輸入、壞 metadata 也補得上鎖', () => {
    const rows = [
      row('a', null, { metadata: '{"locked":true}' }),
      row('b', 'a', { metadata: '{bad' }),
    ];
    const [parent, child] = applyCascade(rows, resolveAncestors(rows));
    expect(parent).toBe(rows[0]);
    expect(JSON.parse(child.metadata)).toEqual({ locked: true });
    expect(rows[1].metadata).toBe('{bad');
  });
});

describe('樹與列表', () => {
  it('祖先鎖定：子孫存根；祖先隱藏：子孫帶 hidden；祖先刪除：整支不出現', async () => {
    const nodes = await tree('history');
    for (const id of [LOCKED_CHILD, LOCKED_GRAND]) {
      expect(nodes.get(id)?.title).toBe('');
      expect(nodes.get(id)?.metadata).toEqual({ locked: true, redacted: true });
    }
    expect(nodes.get(HIDDEN_GRAND)?.metadata.hidden).toBe(true);
    expect(nodes.get(HIDDEN_GRAND)?.title).toBe(`標題 ${HIDDEN_GRAND}`);
    // 不在任何一層（也不會被提到頂層）
    for (const id of [DELETED, DELETED_CHILD, DELETED_GRAND]) {
      expect(nodes.has(id)).toBe(false);
    }

    const list: { id: string; title: string }[] = await data(
      '/api/content/history'
    );
    const ids = list.map((item) => item.id);
    expect(list.find((item) => item.id === LOCKED_GRAND)?.title).toBe('');
    expect(ids).not.toContain(DELETED_CHILD);
    expect(ids).not.toContain(DELETED_GRAND);
  });

  it('管理員看到各頁真實的設定', async () => {
    const nodes = await tree('history', admin);
    expect(nodes.get(LOCKED_GRAND)?.title).toBe(`標題 ${LOCKED_GRAND}`);
    expect(nodes.get(LOCKED_GRAND)?.metadata).toEqual({});
    expect(nodes.get(HIDDEN_GRAND)?.metadata).toEqual({});
    expect(nodes.has(DELETED_CHILD)).toBe(true);
    const page = await data(`/api/content/${DELETED_GRAND}`, admin);
    expect(page.title).toBe(`標題 ${DELETED_GRAND}`);
  });

  it('取消父頁的旗標後子頁恢復', async () => {
    await setMeta(LOCKED, {});
    await setMeta(HIDDEN, {});
    const nodes = await tree('history');
    expect(nodes.get(LOCKED_GRAND)?.title).toBe(`標題 ${LOCKED_GRAND}`);
    expect(nodes.get(HIDDEN_GRAND)?.metadata).toEqual({});
    await setMeta(LOCKED, { locked: true });
    await setMeta(HIDDEN, { hidden: true });
  });
});

describe('單頁 by-id', () => {
  it('鎖定回存根、隱藏可讀、刪除 404', async () => {
    const locked = await data(`/api/content/${LOCKED_GRAND}`);
    expect(locked.title).toBe('');
    expect(locked.content).toEqual([]);
    expect(locked.metadata).toEqual({ locked: true, redacted: true });

    const hidden = await data(`/api/content/${HIDDEN_GRAND}`);
    expect(hidden.content).toHaveLength(1);
    expect(hidden.metadata).toEqual({ hidden: true });

    for (const id of [DELETED_CHILD, DELETED_GRAND]) {
      expect((await call(`/api/content/${id}`)).status).toBe(404);
    }
  });
});

describe('清單型端點', () => {
  it('最近更新與統計不含連帶鎖定、隱藏、刪除的葉子頁', async () => {
    const recent: { id: string }[] = await data('/api/content/recent?limit=20');
    const ids = recent.map((item) => item.id);
    for (const id of [
      'echoes/lk/song',
      'echoes/hd/song',
      'visuals/lk/gal',
      'visuals/hd/gal',
    ]) {
      expect(ids).not.toContain(id);
    }
    expect(await countVisiblePages(db(), 'echoes', 'song')).toBe(0);
    expect(await countVisiblePages(db(), 'visuals', 'gallery')).toBe(0);
  });

  it('各區索引：連帶鎖定的不收、連帶隱藏的照收並標記', async () => {
    for (const [area, prefix, leaf] of [
      ['echoes', 'echo', 'song'],
      ['visuals', 'vis', 'gal'],
    ]) {
      const { entries } = await data(`/api/${area}/entity-index`);
      expect(entries.map((e: { id: string }) => e.id)).toEqual([
        `${area}/hd/${leaf}`,
      ]);
      expect(entries[0].hidden).toBe(true);
      expect(JSON.stringify(entries)).not.toContain(`${prefix}-lk`);
    }
    const concepts = await call('/api/concepts/entity-index');
    expect(concepts.text).toContain('con-hd');
    expect(concepts.text).not.toContain('con-lk');
    const { anchors } = await data(
      '/api/interlink/anchors?keyType=entity&key=cascade-anchor'
    );
    expect(anchors.map((a: { pageId: string }) => a.pageId)).toEqual([
      HIDDEN_GRAND,
    ]);
  });

  it('依 key 反查不回連帶隱藏的頁；by-id 仍可讀', async () => {
    for (const path of [
      '/api/echoes/entity-song?key=echo-hd',
      '/api/visuals/entity-gallery?key=vis-hd',
    ]) {
      expect((await data(path)).found).toBe(false);
    }
    expect((await data('/api/echoes/song?id=echoes/hd/song')).found).toBe(true);
    expect((await data('/api/visuals/gallery?id=visuals/hd/gal')).found).toBe(
      true
    );
  });

  it('依 id／storyKey 反查連帶鎖定的頁只回鎖定結果', async () => {
    const byId = await data('/api/echoes/song?id=echoes/lk/song');
    expect(byId.song.locked).toBe(true);
    expect(JSON.stringify(byId)).not.toContain('audio/echo-lk.mp3');
    for (const path of [
      '/api/visuals/gallery?id=visuals/lk/gal',
      '/api/visuals/gallery?story=vis-lk-story',
    ]) {
      const found = await data(path);
      expect(found.gallery.locked).toBe(true);
      expect(JSON.stringify(found)).not.toContain('images/lk.png');
    }
  });
});

describe('訪客限制開啟', () => {
  it('訪客與登入讀者的連帶結果一致', async () => {
    await setRestriction(true);
    const guest = await tree('history');
    const member = await tree('history', reader);

    // 登入讀者：存根；訪客：遮罩（不送 id）
    expect(member.get(LOCKED_GRAND)?.metadata.locked).toBe(true);
    expect(guest.has(LOCKED_GRAND)).toBe(false);
    expect(guest.has(LOCKED_CHILD)).toBe(false);
    expect((await call(`/api/content/${LOCKED_GRAND}`)).status).toBe(403);

    for (const nodes of [guest, member]) {
      expect(nodes.get(HIDDEN_GRAND)?.metadata.hidden).toBe(true);
      expect(nodes.has(DELETED_CHILD)).toBe(false);
      expect(nodes.has(DELETED_GRAND)).toBe(false);
    }
    const hidden = await data(`/api/content/${HIDDEN_GRAND}`);
    expect(hidden.metadata.hidden).toBe(true);
    expect((await call(`/api/content/${DELETED_GRAND}`)).status).toBe(403);

    for (const path of [
      '/api/echoes/song?id=echoes/lk/song',
      '/api/visuals/gallery?id=visuals/lk/gal',
      '/api/echoes/entity-song?key=echo-hd',
    ]) {
      expect((await data(path)).found).toBe(false);
    }
  });

  it('公開檔案跟著祖先的鎖收回與恢復，不需重建清單', async () => {
    await setMeta(LOCKED, {});
    await setMeta(HIDDEN, { hidden: true, locked: true });
    await setRestriction(true);
    let cursor: string | null = null;
    for (let i = 0; i < 50; i += 1) {
      const res: any = await call('/api/admin/public-refs/backfill', {
        method: 'POST',
        token: admin,
        body: { cursor, limit: 25 },
      });
      cursor = res.json.data.cursor;
      if (res.json.data.done) break;
    }
    const asset = async () => (await call(`/api/assets/${ASSET}`)).status;
    expect(await asset()).toBe(200);

    // 直接改父頁：trigger 只收回父頁自己的列，子頁的放行紀錄仍在
    await db()
      .prepare('UPDATE pages SET metadata = ? WHERE id = ?')
      .bind('{"locked":true}', LOCKED)
      .run();
    const refs = await db()
      .prepare('SELECT owner_id FROM public_asset_refs WHERE asset_key = ?')
      .bind(ASSET)
      .all<{ owner_id: string }>();
    expect(refs.results.map((r) => r.owner_id)).toContain(LOCKED_GRAND);
    // History 變動會清掉相依頁面，子頁本身的列還在，靠讀取時判定擋下
    expect(await asset()).toBe(403);

    await setMeta(LOCKED, {});
    expect(await asset()).toBe(200);
    await setMeta(LOCKED, { locked: true });
    await setMeta(HIDDEN, { hidden: true });
    await setRestriction(false);
  });
});

describe('連帶狀態變動後重建子孫的公開引用', () => {
  const backfill = async () => {
    let cursor: string | null = null;
    for (let i = 0; i < 100; i += 1) {
      const res: any = await call('/api/admin/public-refs/backfill', {
        method: 'POST',
        token: admin,
        body: { cursor, limit: 25 },
      });
      cursor = res.json.data.cursor;
      if (res.json.data.done) return;
    }
    throw new Error('backfill 未完成');
  };

  const put = async (id: string, body: Record<string, unknown>) => {
    const res = await call(`/api/content/${id}`, {
      method: 'PUT',
      token: admin,
      body,
    });
    expect(res.status).toBe(200);
    return res.json;
  };

  const status = async (key: string) =>
    (await call(`/api/assets/${key}`)).status;

  /** 一個分類條目頁，條目以 `source` 為手動來源，圖片是 `key` */
  async function seedEntry(
    id: string,
    parent: string | undefined,
    source: string,
    key: string
  ) {
    await seed({
      id,
      type: 'type',
      parent,
      metadata: { stack_style: 'dossier' },
      content: [
        {
          id: 's1',
          type: 'dossier',
          content: JSON.stringify({
            variants: [
              {
                label: '版本',
                subcategories: [
                  {
                    label: '分類',
                    groups: [
                      {
                        label: '群',
                        entries: [
                          {
                            name: `條目 ${key}`,
                            content_html: `<img src="/api/assets/${key}">`,
                            sourcePageIds: [source],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        },
      ],
    });
    await testEnv.ASSETS_BUCKET.put(key, 'png');
  }

  const KEY = 'images/rebuild.png';

  beforeAll(async () => {
    await seed({ id: 'history/rbsrc', type: 'section' });
    await seed({ id: 'concepts/rb', type: 'stack' });
    await seed({ id: 'concepts/rb/mid', type: 'stack', parent: 'concepts/rb' });
    await seedEntry(
      'concepts/rb/mid/type',
      'concepts/rb/mid',
      'history/rbsrc',
      KEY
    );
    await seed({
      id: 'concepts/rbshut',
      type: 'stack',
      metadata: { locked: true },
    });
    await setRestriction(true);
    await backfill();
  });

  afterAll(async () => {
    await setRestriction(false);
  });

  it('鎖父頁期間重建過引用，解鎖後子孫的檔案恢復公開', async () => {
    expect(await status(KEY)).toBe(200);
    await put('concepts/rb', { metadata: { locked: true } });
    expect(await status(KEY)).toBe(403);
    await backfill();
    await put('concepts/rb', { metadata: {} });
    expect(await status(KEY)).toBe(200);
  });

  it('鎖定中存子頁，解鎖後恢復', async () => {
    await put('concepts/rb', { metadata: { locked: true } });
    await put('concepts/rb/mid/type', { title: '鎖定中改標題' });
    expect(await status(KEY)).toBe(403);
    await put('concepts/rb', { metadata: {} });
    expect(await status(KEY)).toBe(200);
  });

  it('父頁刪除後還原', async () => {
    const res = await call('/api/content/concepts/rb', {
      method: 'DELETE',
      token: admin,
    });
    expect(res.status).toBe(200);
    expect(await status(KEY)).toBe(403);
    await backfill();
    await put('concepts/rb', { title: '還原' });
    expect(await status(KEY)).toBe(200);
  });

  it('搬到鎖定的父頁底下再搬出', async () => {
    await put('concepts/rb/mid', { parentId: 'concepts/rbshut' });
    expect(await status(KEY)).toBe(403);
    await backfill();
    await put('concepts/rb/mid', { parentId: 'concepts/rb' });
    expect(await status(KEY)).toBe(200);
  });

  it('一般的內容存檔不因子孫多而要求重建', async () => {
    const res = await put('concepts/rb', { title: '只改標題' });
    expect(res.publicRefsStale).toBeUndefined();
  });

  it('子孫超過就地重建上限時標記需重建，重建後全部恢復', async () => {
    await seed({ id: 'history/widesrc', type: 'section' });
    await seed({ id: 'concepts/wide', type: 'stack' });
    const keys = Array.from({ length: 7 }, (_, i) => `images/wide-${i}.png`);
    for (const [i, key] of keys.entries()) {
      await seedEntry(
        `concepts/wide/t${i}`,
        'concepts/wide',
        'history/widesrc',
        key
      );
    }
    await backfill();
    await put('concepts/wide', { metadata: { locked: true } });
    await backfill();
    const res = await put('concepts/wide', { metadata: {} });
    expect(res.publicRefsStale).toBe(true);
    await backfill();
    for (const key of keys) expect(await status(key)).toBe(200);
  });

  // 來源的 id 不以父頁 id 開頭（搬移過的頁），trigger 的字串比對收不到
  it('手動來源的上層鎖定時收回引用它的條目頁，解鎖後恢復', async () => {
    await seed({ id: 'visuals/boxa', type: 'subcategory' });
    await seed({
      id: 'visuals/loose-a',
      type: 'gallery',
      parent: 'visuals/boxa',
    });
    const key = 'images/manual.png';
    await seedEntry('concepts/manual', undefined, 'visuals/loose-a', key);
    await backfill();
    expect(await status(key)).toBe(200);
    await put('visuals/boxa', { metadata: { locked: true } });
    expect(await status(key)).toBe(403);
    await backfill();
    await put('visuals/boxa', { metadata: {} });
    expect(await status(key)).toBe(200);
  });

  it('引用的條目頁超過就地重建上限時，全部先收回並標記需重建', async () => {
    await seed({ id: 'visuals/boxb', type: 'subcategory' });
    await seed({
      id: 'visuals/loose-b',
      type: 'gallery',
      parent: 'visuals/boxb',
    });
    const keys = Array.from({ length: 8 }, (_, i) => `images/many-${i}.png`);
    for (const [i, key] of keys.entries()) {
      await seedEntry(`concepts/many-${i}`, undefined, 'visuals/loose-b', key);
    }
    await backfill();
    for (const key of keys) expect(await status(key)).toBe(200);
    const res = await put('visuals/boxb', { metadata: { locked: true } });
    expect(res.publicRefsStale).toBe(true);
    for (const key of keys) expect(await status(key)).toBe(403);
  });
});

describe('永久清除跳過底下仍有子頁的節點', () => {
  const remaining = async () => {
    const { results } = await db()
      .prepare(
        "SELECT id, parent_id FROM pages WHERE id LIKE 'history/pg%' ORDER BY id"
      )
      .all<{ id: string; parent_id: string | null }>();
    return results.map((r) => [r.id, r.parent_id]);
  };

  const seedChain = async (aliveLeaf: boolean) => {
    await db().prepare("DELETE FROM pages WHERE id LIKE 'history/pg%'").run();
    await seed({ id: 'history/pg', type: 'arc', deleted: true });
    await seed({
      id: 'history/pg/c',
      type: 'chapter',
      parent: 'history/pg',
      deleted: true,
    });
    await seed({
      id: 'history/pg/c/s',
      type: 'section',
      parent: 'history/pg/c',
      deleted: !aliveLeaf,
    });
  };

  const purge = async () =>
    (
      await call('/api/content/purge?days=30', {
        method: 'POST',
        token: admin,
      })
    ).json.data;

  it('手動清除由葉往上，一次一層', async () => {
    await seedChain(false);
    // 其他測試留下的過期列不計入比對
    await purge();
    expect(await remaining()).toEqual([
      ['history/pg', null],
      ['history/pg/c', 'history/pg'],
    ]);
    const second = await purge();
    expect(second.ids).toContain('history/pg/c');
    expect(second.skipped).toBeGreaterThanOrEqual(1);
    expect(await remaining()).toEqual([['history/pg', null]]);
    await purge();
    expect(await remaining()).toEqual([]);
  });

  it('子頁未刪除時整條祖先鏈保留，子頁不回到最上層', async () => {
    await seedChain(true);
    const first = await purge();
    expect(first.skipped).toBeGreaterThanOrEqual(2);
    expect(await remaining()).toEqual([
      ['history/pg', null],
      ['history/pg/c', 'history/pg'],
      ['history/pg/c/s', 'history/pg/c'],
    ]);
  });

  it('每日維護套用同一條規則', async () => {
    await seedChain(false);
    const run = async () => {
      const waits: Promise<unknown>[] = [];
      await worker.scheduled({} as ScheduledEvent, testEnv, {
        waitUntil: (p: Promise<unknown>) => waits.push(p),
        passThroughOnException: () => {},
      } as unknown as ExecutionContext);
      await Promise.all(waits);
    };
    await run();
    expect(await remaining()).toEqual([
      ['history/pg', null],
      ['history/pg/c', 'history/pg'],
    ]);
    await run();
    await run();
    expect(await remaining()).toEqual([]);
  });
});
