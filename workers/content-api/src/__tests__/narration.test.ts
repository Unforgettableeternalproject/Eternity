// @ts-expect-error — cloudflare:test 的型別未納入 tsconfig
import { SELF } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { rangeResponse } from '../asset-serving';
import { signJwt } from '../auth';
import worker from '../index';
import { issueMediaToken } from '../media-token';
import { MAX_MANIFEST_BYTES, readLimited } from '../narration';
import { narrationDir } from '../narration-keys';
import {
  issueNarrationToken,
  NARRATION_TOKEN_TTL_SECONDS,
} from '../narration-token';
import {
  checkRevocation,
  refreshPublicRefs,
  resetRevocationCache,
  trustResetStatements,
} from '../public-refs';
import type { Env } from '../types';
import { resetGuestRestrictionCache } from '../viewer-access';

const API = 'api-test-token';
const testEnv = env as unknown as Env;
const db = () => testEnv.CONTENT_DB;

beforeAll(() => {
  testEnv.API_TOKEN = API;
});
afterAll(() => {
  delete testEnv.API_TOKEN;
  resetGuestRestrictionCache();
});

const PAGE = 'history/vol/open';
const OTHER = 'history/vol/other';
const AUDIO = '0123456789';

interface CallInit {
  method?: string;
  token?: string | null;
  body?: BodyInit;
  json?: unknown;
  headers?: Record<string, string>;
}

async function call(path: string, init: CallInit = {}) {
  const headers = new Headers({
    Origin: 'http://localhost:4321',
    ...init.headers,
  });
  if (init.token) headers.set('Authorization', `Bearer ${init.token}`);
  if (init.json !== undefined) headers.set('Content-Type', 'application/json');
  const res = await SELF.fetch(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.json === undefined ? init.body : JSON.stringify(init.json),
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

function readerToken() {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: 'active',
      role: 'reader' as never,
      display_name: 'active',
      iat: now - 10,
      exp: now + 3600,
      jti: 'jti-active',
    },
    testEnv.JWT_SECRET!
  );
}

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

async function seed(
  id: string,
  options: {
    parent?: string;
    type?: string;
    isPublic?: boolean;
    metadata?: Record<string, unknown>;
  } = {}
) {
  const [area, ...rest] = id.split('/');
  await db()
    .prepare(
      `INSERT INTO pages (id, area, title, slug, content, metadata, status, parent_id, page_type, is_public)
       VALUES (?, ?, '假標題', ?, ?, ?, 'synced', ?, ?, ?)`
    )
    .bind(
      id,
      area,
      rest.join('/'),
      JSON.stringify([
        { id: 'content', type: 'rich_text', content: '<p>自編的假句子。</p>' },
      ]),
      JSON.stringify(options.metadata ?? {}),
      options.parent ?? null,
      options.type ?? 'section',
      options.isPublic === false ? 0 : 1
    )
    .run();
}

const manifest = (pageId: string) => ({
  schema: 1,
  pageId,
  durationMs: 1000,
  units: [{ text: '自編的假句子。', startMs: 0, endMs: 900, block: 0 }],
});

/** 直接放物件並寫入指標，回傳兩個 key */
async function attach(id: string) {
  const dir = await narrationDir(id);
  const audioKey = `${dir}a1.mp3`;
  const manifestKey = `${dir}m1.json`;
  await testEnv.ASSETS_BUCKET.put(audioKey, AUDIO);
  await testEnv.ASSETS_BUCKET.put(manifestKey, JSON.stringify(manifest(id)));
  const row = await db()
    .prepare('SELECT metadata FROM pages WHERE id = ?')
    .bind(id)
    .first<{ metadata: string }>();
  await db()
    .prepare('UPDATE pages SET metadata = ? WHERE id = ?')
    .bind(
      JSON.stringify({
        ...JSON.parse(row!.metadata),
        narration: { audioKey, manifestKey, durationMs: 1000 },
      }),
      id
    )
    .run();
  return { audioKey, manifestKey };
}

const savePage = (id: string, body: Record<string, unknown>) =>
  call(`/api/content/${id}`, { method: 'PUT', token: API, json: body });

const storedMetadata = async (id: string) => {
  const row = await db()
    .prepare('SELECT metadata FROM pages WHERE id = ?')
    .bind(id)
    .first<{ metadata: string }>();
  return JSON.parse(row!.metadata);
};

beforeEach(async () => {
  const listed = await testEnv.ASSETS_BUCKET.list();
  for (const { key } of listed.objects) await testEnv.ASSETS_BUCKET.delete(key);
  for (const table of ['page_versions', 'pages', 'uep_users']) {
    await db().prepare(`DELETE FROM ${table}`).run();
  }
  await db()
    .prepare(
      "INSERT INTO uep_users (username, password_hash, alias, is_active) VALUES ('active', 'x', 'a', 1)"
    )
    .run();
  await setRestriction(false);
  await seed('history/vol', { type: 'zone' });
  await seed(PAGE, { parent: 'history/vol' });
  await seed(OTHER, { parent: 'history/vol' });
});

describe('一般資產端點', () => {
  it('限制關閉、開啟、media token、管理員身分都拿不到', async () => {
    const { audioKey, manifestKey } = await attach(PAGE);
    const mt = await issueMediaToken(testEnv);
    for (const restricted of [false, true]) {
      await setRestriction(restricted);
      for (const key of [audioKey, manifestKey]) {
        for (const request of [
          call(`/api/assets/${key}`),
          call(`/api/assets/${encodeURIComponent(key)}`),
          call(`/api/assets/${key}?mt=${mt}`),
          call(`/api/assets/${key}`, { token: API }),
          call(`/api/assets/${key}`, { method: 'HEAD' }),
        ]) {
          const res = await request;
          expect(res.status).toBe(404);
          expect(res.headers.get('Cache-Control')).toBe('private, no-store');
        }
      }
    }
  });

  it('讀不到開關狀態時也拿不到', async () => {
    const { audioKey } = await attach(PAGE);
    resetGuestRestrictionCache();
    const broken = {
      ...testEnv,
      CONTENT_DB: {
        prepare: () => {
          throw new Error('D1 unavailable');
        },
      },
    } as unknown as Env;
    const res = await worker.fetch(
      new Request(`http://localhost/api/assets/${audioKey}`),
      broken,
      { waitUntil: () => {} } as unknown as ExecutionContext
    );
    expect(res.status).toBe(404);
  });

  it('顯式 key 上傳與改名不能碰這個前綴', async () => {
    const { audioKey } = await attach(PAGE);
    const form = new FormData();
    form.append('file', new File(['x'], 'x.mp3', { type: 'audio/mpeg' }));
    form.append('key', audioKey);
    const uploaded = await call('/api/assets', {
      method: 'POST',
      token: API,
      body: form,
    });
    expect(uploaded.status).toBe(400);
    const renamed = await call('/api/assets/rename', {
      method: 'POST',
      token: API,
      json: { oldKey: audioKey, newKey: 'audio/moved.mp3' },
    });
    expect(renamed.status).toBe(400);
    expect(await testEnv.ASSETS_BUCKET.head('audio/moved.mp3')).toBeNull();
  });
});

const KINDS = ['link', 'manifest', 'audio'] as const;
const route = (kind: string, id: string) => `/api/narration/${kind}/${id}`;

describe('讀者端點', () => {
  it('可讀的頁拿得到，回應不進快取', async () => {
    await attach(PAGE);
    const link = await call(route('link', PAGE));
    expect(link.json.data).toEqual({
      audioUrl: route('audio', PAGE),
      expiresAt: null,
      durationMs: 1000,
    });
    const text = await call(route('manifest', PAGE));
    expect(text.json).toEqual(manifest(PAGE));
    const audio = await call(route('audio', PAGE));
    expect(audio.text).toBe(AUDIO);
    expect(audio.headers.get('Content-Type')).toBe('audio/mpeg');
    for (const res of [link, text, audio]) {
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
  });

  const blocked: [string, string, string][] = [
    ['靜態鎖', PAGE, `metadata = json_set(metadata, '$.locked', json('true'))`],
    [
      '祖先鎖定',
      'history/vol',
      `metadata = json_set(metadata, '$.locked', json('true'))`,
    ],
    ['已刪除', PAGE, "deleted_at = '2026-01-01'"],
    ['祖先已刪除', 'history/vol', "deleted_at = '2026-01-01'"],
  ];

  it.each(blocked)('%s 的頁與不存在無法區分', async (_label, id, change) => {
    await attach(PAGE);
    await db()
      .prepare(`UPDATE pages SET ${change} WHERE id = ?`)
      .bind(id)
      .run();
    for (const restricted of [false, true]) {
      await setRestriction(restricted);
      for (const kind of KINDS) {
        const res = await call(route(kind, PAGE));
        const missing = await call(route(kind, 'history/vol/none'));
        expect(res.status).toBe(restricted ? 403 : 404);
        expect([res.status, res.text]).toEqual([missing.status, missing.text]);
      }
    }
  });

  it('沒掛音檔、物件不見都是同一個回應', async () => {
    const missing = await call(route('audio', 'history/vol/none'));
    expect((await call(route('audio', PAGE))).text).toBe(missing.text);
    const { audioKey } = await attach(PAGE);
    await testEnv.ASSETS_BUCKET.delete(audioKey);
    const res = await call(route('audio', PAGE));
    expect([res.status, res.text]).toEqual([404, missing.text]);
  });

  it('指向別頁目錄的指標不送', async () => {
    const other = await attach(OTHER);
    await db()
      .prepare('UPDATE pages SET metadata = ? WHERE id = ?')
      .bind(JSON.stringify({ narration: { ...other, durationMs: 1000 } }), PAGE)
      .run();
    expect((await call(route('manifest', PAGE))).status).toBe(404);
  });

  it('訪客讀不到非公開頁的任何一個檔', async () => {
    await attach(PAGE);
    await db()
      .prepare('UPDATE pages SET is_public = 0 WHERE id = ?')
      .bind(PAGE)
      .run();
    await setRestriction(true);
    for (const kind of KINDS) {
      const res = await call(route(kind, PAGE));
      expect(res.status).toBe(403);
      expect(res.json.error).toBe('login_required');
      expect(res.text).not.toContain('narration/');
    }
  });

  it('限制開啟時，訪客讀得到公開頁，登入讀者讀得到非公開頁的對照檔', async () => {
    await attach(PAGE);
    await setRestriction(true);
    for (const kind of KINDS) {
      expect((await call(route(kind, PAGE))).status).toBe(200);
    }
    await db()
      .prepare('UPDATE pages SET is_public = 0 WHERE id = ?')
      .bind(PAGE)
      .run();
    const res = await call(route('manifest', PAGE), {
      token: await readerToken(),
    });
    expect(res.json).toEqual(manifest(PAGE));
  });

  it('Range 回 206 與正確的 Content-Range', async () => {
    await attach(PAGE);
    const cases: [string, string, string][] = [
      ['bytes=2-5', 'bytes 2-5/10', '2345'],
      ['bytes=7-', 'bytes 7-9/10', '789'],
      ['bytes=-3', 'bytes 7-9/10', '789'],
    ];
    for (const [range, contentRange, body] of cases) {
      const res = await call(route('audio', PAGE), {
        headers: { Range: range },
      });
      expect(res.status).toBe(206);
      expect(res.headers.get('Content-Range')).toBe(contentRange);
      expect(res.headers.get('Content-Length')).toBe(String(body.length));
      expect(res.text).toBe(body);
    }
    const head = await call(route('audio', PAGE), { method: 'HEAD' });
    expect(head.headers.get('Content-Length')).toBe('10');
    expect(head.headers.get('Accept-Ranges')).toBe('bytes');
  });
});

// 本機模擬對超出檔案大小的範圍不丟例外，以假的 bucket 重現
it('R2 拒絕範圍時回 416', async () => {
  const bucket = {
    get: () => Promise.reject(new Error('range not satisfiable (10039)')),
    head: async () => ({ size: 10 }),
  } as unknown as Env['ASSETS_BUCKET'];
  const res = await rangeResponse(
    bucket,
    'narration/x.mp3',
    new Request('http://localhost/', { headers: { Range: 'bytes=50-60' } }),
    {}
  );
  expect(res!.status).toBe(416);
  expect(res!.headers.get('Content-Range')).toBe('bytes */10');
});

describe('短效網址', () => {
  beforeEach(async () => {
    await attach(PAGE);
    await attach(OTHER);
    await db().prepare('UPDATE pages SET is_public = 0').run();
    await setRestriction(true);
  });

  const signedUrl = async () => {
    const link = await call(route('link', PAGE), {
      token: await readerToken(),
    });
    expect(link.status).toBe(200);
    expect(link.json.data.expiresAt).toBeGreaterThan(Date.now());
    return link.json.data.audioUrl as string;
  };

  it('登入讀者拿到的網址不帶 header 也能播', async () => {
    const res = await call(await signedUrl());
    expect([res.status, res.text]).toEqual([200, AUDIO]);
  });

  it('過期、竄改、換頁使用都失敗', async () => {
    const url = await signedUrl();
    const nt = new URL(url, 'http://localhost').searchParams.get('nt')!;
    const old = await issueNarrationToken(
      testEnv,
      PAGE,
      Date.now() - (NARRATION_TOKEN_TTL_SECONDS + 60) * 1000
    );
    const [expires, signature] = nt.split('.');
    const flipped = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    for (const path of [
      `${route('audio', PAGE)}?nt=${old!.token}`,
      `${route('audio', PAGE)}?nt=${expires}.${flipped}`,
      `${route('audio', PAGE)}?nt=${Number(expires) - 1}.${signature}`,
      `${route('audio', OTHER)}?nt=${nt}`,
      route('audio', PAGE),
    ]) {
      expect((await call(path)).status).toBe(403);
    }
  });

  it('簽章不能拿來讀對照檔或網址端點', async () => {
    const nt = new URL(await signedUrl(), 'http://x').searchParams.get('nt');
    for (const kind of ['manifest', 'link']) {
      expect((await call(`${route(kind, PAGE)}?nt=${nt}`)).status).toBe(403);
    }
  });

  it('簽出後頁面被鎖就失效', async () => {
    const url = await signedUrl();
    await db()
      .prepare('UPDATE pages SET metadata = ? WHERE id = ?')
      .bind(JSON.stringify({ locked: true }), 'history/vol')
      .run();
    expect((await call(url)).status).toBe(404);
  });
});

describe('上傳', () => {
  const putManifest = (body: unknown, token: string | null = API, id = PAGE) =>
    call(route('manifest', id), {
      method: 'PUT',
      token,
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  const putAudio = (token: string | null = API, type = 'audio/mpeg') =>
    call(route('audio', PAGE), {
      method: 'PUT',
      token,
      body: AUDIO,
      headers: { 'Content-Type': type },
    });
  const stored = async () =>
    (await testEnv.ASSETS_BUCKET.list({ prefix: await narrationDir(PAGE) }))
      .objects.length;

  it('管理員上傳後回傳本頁目錄下的 key', async () => {
    const dir = await narrationDir(PAGE);
    const audio = await putAudio();
    expect(audio.status).toBe(201);
    expect(audio.json.data.audioKey.startsWith(dir)).toBe(true);
    const saved = await testEnv.ASSETS_BUCKET.get(audio.json.data.audioKey);
    expect(await saved!.text()).toBe(AUDIO);
    const text = await putManifest(manifest(PAGE));
    expect(text.status).toBe(201);
    expect(text.json.data.durationMs).toBe(1000);
    expect(text.json.data.manifestKey.startsWith(dir)).toBe(true);
  });

  it('非管理員被拒，什麼都沒存', async () => {
    for (const token of [null, await readerToken()]) {
      expect((await putAudio(token)).status).toBe(401);
      expect((await putManifest(manifest(PAGE), token)).status).toBe(401);
    }
    expect(await stored()).toBe(0);
  });

  it('pageId 不符、格式錯誤、類型錯誤都拒絕', async () => {
    const wrong = await putManifest(manifest(OTHER));
    expect(wrong.status).toBe(400);
    expect(wrong.json.error).toContain('pageId');
    for (const body of ['not json', { schema: 1, pageId: PAGE, units: [] }]) {
      expect((await putManifest(body)).status).toBe(400);
    }
    expect((await putAudio(API, 'audio/wav')).status).toBe(415);
    expect(
      (await putManifest(manifest('history/vol'), API, 'history/vol')).status
    ).toBe(400);
    expect(await stored()).toBe(0);
  });
});

describe('存檔掛載', () => {
  const pointer = async (id: string) => {
    const dir = await narrationDir(id);
    return {
      audioKey: `${dir}a1.mp3`,
      manifestKey: `${dir}m1.json`,
      durationMs: 1000,
    };
  };
  it('物件不在時回報 missing', async () => {
    const narration = await pointer(PAGE);
    expect((await savePage(PAGE, { metadata: { narration } })).status).toBe(
      200
    );
    const res = await call(route('status', PAGE), { token: API });
    expect(res.json.data).toMatchObject({ stale: false, missing: true });
  });

  it('別頁的 key 與不合法的形狀被拒', async () => {
    for (const narration of [
      await pointer(OTHER),
      { ...(await pointer(PAGE)), audioKey: 'audio/x.mp3' },
      { hasAudio: true, durationMs: 1000 },
    ]) {
      expect((await savePage(PAGE, { metadata: { narration } })).status).toBe(
        400
      );
    }
    expect(await storedMetadata(PAGE)).toEqual({});
  });

  it('不帶 narration 或帶 null 即移除', async () => {
    for (const metadata of [{}, { narration: null }]) {
      await attach(PAGE);
      await savePage(PAGE, { metadata });
      expect(await storedMetadata(PAGE)).toEqual({});
    }
  });
});

describe('key 不外流', () => {
  // 最近更新只列葉子頁型
  const LEAF = 'history/vol/leaf';
  const urls = [
    `/api/content/${LEAF}`,
    '/api/content/history/tree',
    '/api/content/recent?limit=20',
  ];

  it.each([false, true])(
    '公開與訪客回應只露有無與長度（限制 %s）',
    async (restricted) => {
      await seed(LEAF, { parent: 'history/vol', type: 'page' });
      await attach(LEAF);
      await setRestriction(restricted);
      const tokens = restricted ? [null, await readerToken()] : [null];
      for (const url of urls) {
        for (const token of tokens) {
          const res = await call(url, { token });
          expect(res.status).toBe(200);
          expect(res.text).not.toMatch(/narration\/|audioKey|manifestKey/);
          expect(res.text).toContain(
            '"narration":{"hasAudio":true,"durationMs":1000}'
          );
        }
      }
    }
  );

  it('管理端保留完整指標', async () => {
    const keys = await attach(PAGE);
    const res = await call(`/api/content/${PAGE}`, { token: API });
    expect(res.json.data.metadata.narration).toEqual({
      ...keys,
      durationMs: 1000,
    });
  });

  it('不進公開放行表', async () => {
    await attach(PAGE);
    await db()
      .prepare('UPDATE pages SET content = ? WHERE id = ?')
      .bind(
        JSON.stringify([
          {
            id: 'content',
            type: 'rich_text',
            content: `<img src="/api/assets/images/a.png"><img src="/api/assets/${await narrationDir(PAGE)}a1.mp3">`,
          },
        ]),
        PAGE
      )
      .run();
    await setRestriction(true);
    await db().batch(trustResetStatements(db(), await checkRevocation(db())));
    resetRevocationCache();
    await refreshPublicRefs(testEnv, [PAGE], null);
    const { results } = await db()
      .prepare('SELECT asset_key FROM public_asset_refs WHERE owner_id = ?')
      .bind(PAGE)
      .all<{ asset_key: string }>();
    expect(results.map((r) => r.asset_key)).toEqual(['images/a.png']);
  });
});

describe('媒體庫、版本與同步', () => {
  it('兩個檔算成被引用', async () => {
    const { audioKey, manifestKey } = await attach(PAGE);
    const res = await call('/api/assets?prefix=narration/&limit=500', {
      token: API,
    });
    for (const key of [audioKey, manifestKey]) {
      expect(
        res.json.data.items.find((item: any) => item.key === key)
      ).toMatchObject({ referenced: true, referencedBy: [PAGE] });
    }
  });

  it('版本記下兩個 key，還原沒有音檔的版本時保留現有音檔', async () => {
    const content = (text: string) => [
      { id: 'content', type: 'rich_text', content: `<p>${text}</p>` },
    ];
    await savePage(PAGE, { content: content('第一版'), metadata: {} });
    const versions = async () =>
      (
        await db()
          .prepare(
            'SELECT id, asset_keys FROM page_versions WHERE page_id = ? ORDER BY seq'
          )
          .bind(PAGE)
          .all<{ id: number; asset_keys: string }>()
      ).results;
    // 第一次存檔前的 baseline 排在前面
    const original = (await versions()).at(-1)!;
    // 讓下一次存檔不併入同一版
    await db()
      .prepare("UPDATE page_versions SET name = '保留' WHERE id = ?")
      .bind(original.id)
      .run();
    const dir = await narrationDir(PAGE);
    const narration = {
      audioKey: `${dir}a1.mp3`,
      manifestKey: `${dir}m1.json`,
      durationMs: 1000,
    };
    await savePage(PAGE, {
      content: content('第二版'),
      metadata: { narration },
    });
    const latest = (await versions()).at(-1)!;
    expect(JSON.parse(latest.asset_keys)).toEqual([
      narration.audioKey,
      narration.manifestKey,
    ]);

    const detail = await call(`/api/page-versions/${original.id}`, {
      token: API,
    });
    const restored = await call(`/api/page-versions/${original.id}/restore`, {
      method: 'POST',
      token: API,
      json: { expectedLiveHash: detail.json.data.liveHash },
    });
    expect(restored.status).toBe(200);
    expect((await storedMetadata(PAGE)).narration).toMatchObject(narration);
    const page = await call(`/api/content/${PAGE}`, { token: API });
    expect(page.text).toContain('第一版');
  });

  it('管理端可依 key 讀寫物件，匿名不行', async () => {
    const key = `${await narrationDir(PAGE)}sync1.mp3`;
    const path = `/api/narration/object/${encodeURIComponent(key)}`;
    const put = { method: 'PUT', body: AUDIO };
    expect((await call(path, put)).status).toBe(401);
    expect((await call(path, { ...put, token: API })).status).toBe(201);
    expect((await call(path)).status).toBe(401);
    expect((await call(path, { token: API })).text).toBe(AUDIO);
    const textKey = `${await narrationDir(PAGE)}sync1.json`;
    const textPath = `/api/narration/object/${encodeURIComponent(textKey)}`;
    const send = (body: unknown) =>
      call(textPath, { method: 'PUT', token: API, body: JSON.stringify(body) });
    expect((await send(manifest(OTHER))).status).toBe(400);
    expect((await send({ schema: 1 })).status).toBe(400);
    expect(await testEnv.ASSETS_BUCKET.head(textKey)).toBeNull();
    expect((await send(manifest(PAGE))).status).toBe(201);

    expect((await call(route('status', PAGE))).status).toBe(401);

    const outside = '/api/narration/object/images%2Fa.png';
    expect((await call(outside, { ...put, token: API })).status).toBe(404);
  });
});

const LOBBY = 'lobby-test-token';

const pointerFor = async (id: string, name = 'a1') => {
  const dir = await narrationDir(id);
  return {
    audioKey: `${dir}${name}.mp3`,
    manifestKey: `${dir}m1.json`,
    durationMs: 5,
  };
};
const storedNarration = async (id = PAGE) => {
  const row = await db()
    .prepare('SELECT metadata FROM pages WHERE id = ?')
    .bind(id)
    .first<{ metadata: string }>();
  return JSON.parse(row!.metadata).narration;
};
const putPage = (
  metadata: unknown,
  extra: { token?: string; id?: string; pageType?: string } = {}
) =>
  call(`/api/content/${extra.id ?? PAGE}`, {
    method: 'PUT',
    token: extra.token ?? API,
    json: { title: '假標題二', metadata, pageType: extra.pageType },
  });

describe('大廳權杖不能更動有聲書', () => {
  beforeAll(() => {
    testEnv.LOBBY_TOKEN = LOBBY;
  });
  afterAll(() => {
    delete testEnv.LOBBY_TOKEN;
  });

  it('刪除、批次刪除、改名都被拒，物件還在', async () => {
    const { audioKey, manifestKey } = await attach(PAGE);
    const remove = (path: string, json?: unknown) =>
      call(path, { method: 'DELETE', token: LOBBY, json });
    const single = await remove(`/api/assets/${audioKey}`);
    const encoded = await remove(
      `/api/assets/${encodeURIComponent(manifestKey)}`
    );
    const batch = await remove('/api/assets/batch', {
      keys: ['images/a.png', audioKey],
    });
    const nested = await remove('/api/assets/batch', { keys: [[audioKey]] });
    const rename = await call('/api/assets/rename', {
      method: 'POST',
      token: LOBBY,
      json: { oldKey: audioKey, newKey: 'audio/moved.mp3' },
    });
    expect([
      single.status,
      encoded.status,
      batch.status,
      nested.status,
      rename.status,
    ]).toEqual([403, 403, 403, 400, 400]);
    expect(await testEnv.ASSETS_BUCKET.head(audioKey)).not.toBeNull();
    expect(await testEnv.ASSETS_BUCKET.head(manifestKey)).not.toBeNull();
  });

  it('管理員仍可單筆與批次刪除', async () => {
    const { audioKey, manifestKey } = await attach(PAGE);
    const single = await call(`/api/assets/${audioKey}`, {
      method: 'DELETE',
      token: API,
    });
    const batch = await call('/api/assets/batch', {
      method: 'DELETE',
      token: API,
      json: { keys: [manifestKey] },
    });
    expect([single.status, batch.status]).toEqual([200, 200]);
    expect(await testEnv.ASSETS_BUCKET.head(audioKey)).toBeNull();
    expect(await testEnv.ASSETS_BUCKET.head(manifestKey)).toBeNull();
  });

  it('大廳寫頁面一律沿用現有指標', async () => {
    await attach(PAGE);
    const before = await storedNarration();
    for (const metadata of [
      {},
      { narration: null },
      { narration: await pointerFor(PAGE, 'z9') },
      { narration: 'x' },
      null,
    ]) {
      expect((await putPage(metadata, { token: LOBBY })).status).toBe(200);
      expect(await storedNarration()).toEqual(before);
    }
  });

  it('大廳不能替沒有音檔的頁掛上', async () => {
    const res = await putPage(
      { narration: await pointerFor(OTHER) },
      { token: LOBBY, id: OTHER }
    );
    expect(res.status).toBe(200);
    expect(await storedNarration(OTHER)).toBeUndefined();
  });

  it('大廳還原舊版本不會換回舊指標', async () => {
    await putPage({ narration: await pointerFor(PAGE, 'a1') });
    // 連續存檔會併進同一版，先用具名版本把舊指標留住
    const named = await call('/api/page-versions', {
      method: 'POST',
      token: API,
      json: { page: PAGE, name: '舊版' },
    });
    expect(named.status).toBeLessThan(300);
    const next = await pointerFor(PAGE, 'a2');
    await putPage({ narration: next });
    const listVersions = async () =>
      (
        await call(`/api/page-versions?page=${encodeURIComponent(PAGE)}`, {
          token: API,
        })
      ).json.data;
    const { versions, liveHash } = await listVersions();
    let target = 0;
    for (const version of versions) {
      const detail = await call(`/api/page-versions/${version.id}`, {
        token: API,
      });
      if (detail.text.includes('a1.mp3')) target = version.id;
    }
    expect(target).toBeGreaterThan(0);
    const res = await call(`/api/page-versions/${target}/restore`, {
      method: 'POST',
      token: LOBBY,
      json: { expectedLiveHash: liveHash },
    });
    expect(res.status).toBe(200);
    expect((await storedNarration()).audioKey).toBe(next.audioKey);
  });
});

describe('音檔綁定命名版本', () => {
  const admin = () => {
    const now = Math.floor(Date.now() / 1000);
    return signJwt(
      {
        sub: 'admin',
        role: 'super_admin',
        display_name: 'admin',
        iat: now - 10,
        exp: now + 3600,
        jti: 'jti-admin',
      },
      testEnv.JWT_SECRET!
    );
  };
  const edit = async (
    narration: unknown,
    extra: { pageType?: string; content?: string } = {}
  ) =>
    call(`/api/content/${PAGE}`, {
      method: 'PUT',
      token: await admin(),
      json: {
        metadata: { narration },
        pageType: extra.pageType,
        ...(extra.content
          ? {
              content: [
                { id: 'content', type: 'rich_text', content: extra.content },
              ],
            }
          : {}),
      },
    });
  const nameVersion = async (name: string, page = PAGE) => {
    const res = await call('/api/page-versions', {
      method: 'POST',
      token: API,
      json: { page, name },
    });
    expect(res.status).toBeLessThan(300);
    return { id: res.json.data.id as number, seq: res.json.data.seq as number };
  };
  const listed = async () =>
    (
      await call(
        `/api/page-versions?page=${encodeURIComponent(PAGE)}&bodyHash=1`,
        { token: API }
      )
    ).json.data;
  const patch = (id: number, body: unknown) =>
    call(`/api/page-versions/${id}`, {
      method: 'PATCH',
      token: API,
      json: body,
    });
  const status = async () =>
    (await call(route('status', PAGE), { token: API })).json.data;
  const mount = async (version?: { id: number; seq: number }, name = 'a1') =>
    edit({ ...(await pointerFor(PAGE, name)), version });

  it('未命名、不存在或別頁的版本不能掛', async () => {
    await listed();
    const unnamed = await call('/api/page-versions', {
      method: 'POST',
      token: API,
      json: { page: PAGE },
    });
    await edit(undefined, { content: '<p>自編的另一句。</p>' });
    const draft = (await listed()).versions.find(
      (v: { name: string | null }) => v.name === null
    );
    expect(unnamed.status).toBeLessThan(300);
    expect(draft).toBeDefined();
    const elsewhere = await nameVersion('別頁', OTHER);

    for (const version of [
      undefined,
      { id: draft.id, seq: draft.seq },
      { id: 999999, seq: 1 },
      elsewhere,
    ]) {
      const res = await mount(version);
      expect(res.status).toBe(400);
      expect(res.json.error).toContain('命名');
    }
    expect(await storedNarration()).toBeUndefined();
  });

  it('Base 可掛，雜湊取自版本內容而非客戶端', async () => {
    const base = (await listed()).versions[0];
    await edit(undefined, { content: '<p>命名後改過的假句子。</p>' });
    const res = await edit({
      ...(await pointerFor(PAGE)),
      version: { id: base.id, seq: 12345 },
      contentHash: 'f'.repeat(64),
    });
    expect(res.status).toBe(200);
    const stored = await storedNarration();
    const { versions, liveBodyHash } = await listed();
    const attached = versions.find((v: { id: number }) => v.id === base.id);
    expect(stored.version).toEqual({ id: base.id, seq: base.seq });
    expect(stored.contentHash).toBe(attached.bodyHash);
    expect(liveBodyHash).not.toBe(attached.bodyHash);
    expect((await status()).stale).toBe(true);
  });

  it('存檔與新命名版本沿用，替換才換版', async () => {
    const first = await nameVersion('初版');
    expect((await mount(first)).status).toBe(200);
    const original = await storedNarration();

    await edit(
      {
        ...original,
        durationMs: 99,
        version: { id: 1, seq: 1 },
        contentHash: 'f'.repeat(64),
      },
      { content: '<p>改過的假句子。</p>' }
    );
    expect(await storedNarration()).toEqual(original);
    const second = await nameVersion('二版');
    expect(await storedNarration()).toEqual(original);
    expect((await status()).stale).toBe(true);

    expect((await mount(second, 'a2')).status).toBe(200);
    expect((await storedNarration()).version).toEqual(second);
    expect((await status()).stale).toBe(false);
  });

  it('掛著音檔的版本不能取消命名，移除後可以', async () => {
    const version = await nameVersion('初版');
    const spare = await nameVersion('備用', OTHER);
    // 初版是 Base，另立一版當 Base 才輪得到音檔這道檢查
    await edit(undefined, { content: '<p>第二版假句子。</p>' });
    const next = await nameVersion('二版');
    await patch(next.id, { base: true });
    await mount(version);

    const refused = await patch(version.id, { name: null });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('narration_locked');
    expect((await patch(version.id, { name: '改名可以' })).status).toBe(200);
    expect((await patch(spare.id, { note: '備註' })).status).toBe(200);

    await edit(null);
    expect((await patch(version.id, { name: null })).status).toBe(200);
  });

  it('同步照原樣收，不驗版本；指向不存在的版本讀取不壞', async () => {
    const foreign = {
      ...(await pointerFor(PAGE)),
      version: { id: 999999, seq: 7 },
      contentHash: 'e'.repeat(64),
    };
    expect((await putPage({ narration: foreign })).status).toBe(200);
    expect(await storedNarration()).toEqual(foreign);
    await testEnv.ASSETS_BUCKET.put(foreign.audioKey, AUDIO);

    const state = await call(route('status', PAGE), { token: await admin() });
    expect(state.status).toBe(200);
    expect(state.json.data.stale).toBe(true);
    expect((await listed()).versions.length).toBeGreaterThan(0);
    expect((await call(route('audio', PAGE))).status).toBe(200);
    // 編輯器原樣存回去不會被版本檢查擋下
    expect((await edit(foreign)).status).toBe(200);
    expect(await storedNarration()).toEqual(foreign);

    const other = await pointerFor(OTHER);
    expect((await putPage({ narration: other })).status).toBe(400);
  });

  it('帶同步標記的寫入照收：管理員登入與本機無憑證都一樣', async () => {
    const foreign = {
      ...(await pointerFor(PAGE)),
      version: { id: 999999, seq: 7 },
      contentHash: 'e'.repeat(64),
    };
    const send = async (
      env: Env,
      headers: Record<string, string>,
      narration: unknown = foreign
    ) =>
      worker.fetch(
        new Request(`http://localhost/api/content/${PAGE}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ metadata: { narration } }),
        }),
        env,
        {
          waitUntil() {},
          passThroughOnException() {},
        } as unknown as ExecutionContext
      );
    const local = {
      ...testEnv,
      JWT_SECRET: undefined,
      API_TOKEN: undefined,
      ETERNITY_DEV: 'true',
    } as Env;
    const signedIn = { Authorization: `Bearer ${await admin()}` };
    const mark = { 'X-Content-Sync': '1' };

    for (const [env, auth] of [
      [local, {}],
      [testEnv, signedIn],
    ] as const) {
      await db()
        .prepare("UPDATE pages SET metadata = '{}' WHERE id = ?")
        .bind(PAGE)
        .run();
      expect((await send(env, auth)).status).toBe(400);
      expect((await send(env, { ...auth, ...mark })).status).toBe(200);
      expect(await storedNarration()).toEqual(foreign);
    }
  });

  it('編輯器掛別頁的檔案被拒，即使版本合法', async () => {
    const version = await nameVersion('初版');
    const res = await edit({ ...(await pointerFor(OTHER)), version });
    expect(res.status).toBe(400);
    expect(await storedNarration()).toBeUndefined();
  });

  it('移除後還原含音檔的舊版本，音檔不會回來', async () => {
    const version = await nameVersion('初版');
    await mount(version);
    const withAudio = await nameVersion('有音檔');
    await edit(null);
    const { liveHash } = await listed();
    const res = await call(`/api/page-versions/${withAudio.id}/restore`, {
      method: 'POST',
      token: await admin(),
      json: { expectedLiveHash: liveHash },
    });
    expect(res.status).toBe(200);
    expect(await storedNarration()).toBeUndefined();
  });

  it('還原舊版本不改變現行音檔', async () => {
    const first = await nameVersion('初版');
    await mount(first);
    const withAudio = await nameVersion('有音檔');
    await edit(undefined, { content: '<p>改過的假句子。</p>' });
    const second = await nameVersion('二版');
    await mount(second, 'a2');
    const current = await storedNarration();

    for (const target of [first, withAudio]) {
      const { liveHash } = await listed();
      const res = await call(`/api/page-versions/${target.id}/restore`, {
        method: 'POST',
        token: await admin(),
        json: { expectedLiveHash: liveHash },
      });
      expect(res.status).toBe(200);
      expect(await storedNarration()).toEqual(current);
    }
  });

  it('不可朗讀的頁型拒絕掛載，已掛的不擋存檔', async () => {
    const version = await nameVersion('初版');
    const pointer = { ...(await pointerFor(PAGE)), version };
    expect((await edit(pointer, { pageType: 'zone' })).status).toBe(400);
    expect((await edit(pointer)).status).toBe(200);
    expect((await edit(pointer, { pageType: 'zone' })).status).toBe(200);
  });
});

describe('指標不屬於本頁', () => {
  it('對外各處都當作沒有音檔，管理端照原樣', async () => {
    const foreign = await attach(OTHER);
    await db()
      .prepare('UPDATE pages SET metadata = ?, page_type = ? WHERE id = ?')
      .bind(
        JSON.stringify({ narration: { ...foreign, durationMs: 1000 } }),
        'page',
        PAGE
      )
      .run();
    await db()
      .prepare("UPDATE pages SET metadata = '{}' WHERE id = ?")
      .bind(OTHER)
      .run();

    for (const restricted of [false, true]) {
      await setRestriction(restricted);
      for (const path of [
        `/api/content/${PAGE}`,
        '/api/content/history/tree',
        '/api/content/recent?limit=20',
      ]) {
        const res = await call(path);
        expect(res.status).toBe(200);
        expect(res.text).not.toContain('hasAudio');
      }
    }
    await setRestriction(false);
    const admin = await call(`/api/content/${PAGE}`, { token: API });
    expect(admin.json.data.metadata.narration.audioKey).toBe(foreign.audioKey);
  });
});

describe('上傳大小', () => {
  const huge = String(100 * 1024 * 1024);
  const manifestPath = `/api/narration/manifest/${PAGE}`;
  const objectPath = async () =>
    `/api/narration/object/${encodeURIComponent(
      `${await narrationDir(PAGE)}big.json`
    )}`;
  const direct = (
    url: string,
    body: BodyInit,
    headers: Record<string, string> = {}
  ) =>
    worker.fetch(
      new Request(`http://localhost${url}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${API}`,
          'Content-Type': 'application/json',
          ...headers,
        },
        body,
        duplex: 'half',
      } as RequestInit),
      testEnv,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext
    );
  /** 沒有 Content-Length 的本體 */
  const stream = (bytes: number) => {
    let left = bytes;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left <= 0) return controller.close();
        const size = Math.min(left, 65536);
        left -= size;
        controller.enqueue(new Uint8Array(size).fill(32));
      },
    });
  };

  it('Content-Length 超過上限時讀取前就回 413', async () => {
    const small = JSON.stringify(manifest(PAGE));
    const header = { 'Content-Length': huge };
    expect((await direct(manifestPath, small, header)).status).toBe(413);
    expect((await direct(await objectPath(), small, header)).status).toBe(413);
    const audio = await direct(`/api/narration/audio/${PAGE}`, AUDIO, {
      ...header,
      'Content-Type': 'audio/mpeg',
    });
    expect(audio.status).toBe(413);
  });

  it('沒有 Content-Length 的對照檔超過上限回 413', async () => {
    const over = MAX_MANIFEST_BYTES + 1;
    expect((await direct(manifestPath, stream(over))).status).toBe(413);
    expect((await direct(await objectPath(), stream(over))).status).toBe(413);
  });

  it('readLimited 超限即中止，未超限回完整內容', async () => {
    let pulled = 0;
    const long = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) return controller.close();
        controller.enqueue(new Uint8Array(100));
      },
    });
    expect(await readLimited(long, 250)).toBeNull();
    expect(pulled).toBeLessThan(20);
    expect((await readLimited(stream(200), 250))!.byteLength).toBe(200);
  });
});

describe('匯入', () => {
  const importPage = (id: string, metadata: unknown) =>
    call('/api/content/sync/import', {
      method: 'POST',
      token: API,
      json: {
        pages: [
          {
            id,
            area: 'history',
            title: '假標題三',
            slug: id.slice('history/'.length),
            content: [],
            contentHash: `hash-${id}`,
            sourceFile: 'fake.md',
            pageType: 'section',
            metadata,
          },
        ],
      },
    });

  it('來源帶的指標不採用：既有的不變，新頁不會被塞進去', async () => {
    const own = await attach(PAGE);
    const foreign = await pointerFor(OTHER);

    const updated = await importPage(PAGE, { narration: foreign, note: 'x' });
    expect(updated.status).toBe(200);
    expect((await storedNarration(PAGE)).audioKey).toBe(own.audioKey);
    expect((await storedMetadata(PAGE)).note).toBe('x');

    const created = await importPage('history/vol/imported', {
      narration: foreign,
    });
    expect(created.status).toBe(200);
    expect(await storedNarration('history/vol/imported')).toBeUndefined();
  });
});
