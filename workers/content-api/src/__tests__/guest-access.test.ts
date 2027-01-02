// @ts-expect-error — cloudflare:test 的型別未納入 tsconfig
import { SELF } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import {
  afterAll,
  beforeAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import adminMailSource from '../admin-mail.ts?raw';
import adminVisibilitySource from '../admin-visibility.ts?raw';
import { signJwt } from '../auth';
import { flattenConcepts } from '../guest-concepts';
import {
  REVOCATION_TRIGGERS,
  assertRevocation,
  checkRevocation,
  isRevocationReady,
  refreshHomepageRefs,
  refreshPublicRefs,
  resetRevocationCache,
  trustResetStatements,
} from '../public-refs';
import { handleVisibilityRoutes } from '../admin-visibility';
import { computeGuestFlags } from '../guest-gate';
import guestViewSource from '../guest-view.ts?raw';
import guestContract from './fixtures/guest-contract.json';
import indexSource from '../index.ts?raw';
import narrationSource from '../narration.ts?raw';
import pageVersionsSource from '../page-versions.ts?raw';
import resendWebhookSource from '../resend-webhook.ts?raw';
import rootRoutesSource from '../root-routes.ts?raw';
import type { Env } from '../types';
import uepAuthSource from '../uep-auth.ts?raw';
import uepSubscriptionSource from '../uep-subscription.ts?raw';
import {
  expireGuestRestrictionCache,
  readGuestRestriction,
  isGuestRestrictionEnabled,
  parseGuestRestriction,
  resetGuestRestrictionCache,
} from '../viewer-access';

/**
 * 訪客存取限制：所有斷言都經由對 Worker 發 HTTP 請求取得。
 *
 * 非公開資料一律含 `cnry` 字樣，公開資料一律不含，因此「回應文字不含
 * cnry」即代表沒有洩漏。
 *
 * 路由對帳的已知限制（原始碼掃描看不到，新增這類路由時要手動列入清單）：
 * - 以 `new RegExp` 或字串拼接組出的路徑
 * - 不是以 `/api/` 開頭的字串比對（例如先切掉前綴再比對的子路由）
 * - 名稱不符 `handle*Routes` 的子路由模組
 * 不以 `$/` 結尾的正規式會讓對帳直接失敗。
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
  init: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers = new Headers({ Origin: 'http://localhost:4321' });
  if (init.token) headers.set('Authorization', `Bearer ${init.token}`);
  if (init.body !== undefined) headers.set('Content-Type', 'application/json');
  const res = await SELF.fetch(`http://localhost${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    // 轉址的端點看它自己的回應，不跟著走
    redirect: 'manual',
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

async function token(
  role: string,
  sub: string,
  expiresIn = 3600
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub,
      role: role as never,
      display_name: sub,
      iat: now - 10,
      exp: now + expiresIn,
      jti: `jti-${sub}`,
    },
    testEnv.JWT_SECRET!
  );
}

async function setRestriction(value: boolean | null) {
  resetGuestRestrictionCache();
  resetRevocationCache();
  await db()
    .prepare("DELETE FROM uep_settings WHERE key = 'guest_restriction'")
    .run();
  if (value === null) return;
  await db()
    .prepare(
      "INSERT INTO uep_settings (key, value, updated_at) VALUES ('guest_restriction', ?, datetime('now'))"
    )
    .bind(JSON.stringify(value))
    .run();
}

interface Seed {
  id: string;
  title?: string;
  parent?: string | null;
  type?: string;
  sort?: number;
  depth?: number;
  isPublic?: boolean;
  metadata?: Record<string, unknown>;
  content?: unknown;
  status?: string;
  deleted?: boolean;
}

async function seed(page: Seed) {
  const [area, ...rest] = page.id.split('/');
  await db()
    .prepare(
      `INSERT INTO pages (id, area, title, slug, sort_order, content, metadata, status, parent_id, depth, page_type, is_public, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      page.id,
      area,
      page.title ?? (page.isPublic ? `公開 ${page.id}` : 'cnry-title'),
      rest.join('/'),
      page.sort ?? 0,
      JSON.stringify(page.content ?? []),
      JSON.stringify(page.metadata ?? {}),
      page.status ?? 'synced',
      page.parent ?? null,
      page.depth ?? 0,
      page.type ?? 'section',
      page.isPublic ? 1 : 0,
      page.deleted ? '2026-01-01T00:00:00Z' : null
    )
    .run();
}

async function reset() {
  for (const table of [
    'history_interlink_index',
    'interlink_keys',
    'page_versions',
    'pages',
    'uep_users',
    'site_homepage',
  ]) {
    await db().prepare(`DELETE FROM ${table}`).run();
  }
  await setRestriction(null);
}

const rich = (html: string) => [{ id: 'b1', type: 'rich_text', content: html }];

/** 非公開頁上各種會帶內容的欄位 */
const secretMetadata = {
  description: 'cnry-description',
  icon: 'cnry-icon',
  audioFile: 'audio/cnry-audio.mp3',
  coverImage: 'images/cnry-cover.png',
  images: [{ id: 'i1', file: 'images/cnry-image.png', caption: 'cnry-cap' }],
  entityKey: 'cnry-entity',
  storyKey: 'cnry-story',
  gate: { requiresFlags: ['cnry-flag'] },
  spoilerRevisions: [{ id: 'r1', title: 'cnry-spoiler' }],
  appreciation: ['cnry-appreciation'],
  related: [{ ref: 'entity:cnry-rel', text: 'cnry-reltext' }],
};

const publicHtml = [
  '<p>公開段落 <span data-uep-entity="character" data-ref="entity:cnry-ref">角色名</span>',
  ' 與 <span data-uep-cue="song" data-ref="echoes/cnry-song">一首歌</span></p>',
  '<div data-role="echo-spot"><img alt="cnry-alt" src="/api/assets/a.png"></div>',
  '<div data-role="echo-spot" data-spot-id="s1" data-song-title="cnry-songtitle" data-song-id="echoes/cnry-song-id" data-entity-key="cnry-echokey" class="tiptap-echo-spot" aria-label="回聲點：cnry>songlabel"></div>',
  '<div data-role="visual-clue-start" data-gallery-title="cnry-gallerytitle" data-target-key="cnry-target" aria-label="視覺線索起點：cnry-clue"></div>',
  '<div data-role="progress-marker" data-grants-flags="cnry-grant"></div>',
  '<!-- cnry-comment -->',
  '<div class="content-card" data-nav-ref="cnry-nav"><strong>卡片</strong></div>',
  '<div data-role="uep" data-side="right">小U的話</div>',
  '<a href="@page:history/cnry-secret" title="cnry-linktitle">內部連結</a>',
  '<a href="/history/cnry-secret" aria-label="cnry-linklabel">路徑連結</a>',
  '<p>結尾段落</p>',
].join('');

/** 一套涵蓋各區、公開與非公開混合的內容 */
async function seedWorld() {
  // 公開但完全封存的歌曲，以及只以它為手動來源的條目
  await seed({
    id: 'echoes/cnry-sealed',
    type: 'song',
    isPublic: true,
    title: 'cnry-sealedtitle',
    metadata: {
      entityKey: 'cnry-sealedentity',
      storyKey: 'cnry-sealedstory',
      audioFile: 'audio/cnry-sealed.mp3',
      spoilerRevisions: [
        { id: 'x', sourceLevel: 3, gate: { requiresFlags: ['cnry-never'] } },
      ],
    },
  });
  await seed({
    id: 'concepts/cnry-viasealed',
    type: 'type',
    title: 'cnry-viasealedpage',
    metadata: { stack_style: 'dossier' },
    content: [
      {
        id: 's',
        type: 'dossier',
        content: JSON.stringify({
          variants: [
            {
              id: 'u',
              subcategories: [
                {
                  label: 'cnry-sub',
                  groups: [
                    {
                      label: 'cnry-group',
                      entries: [
                        {
                          name: 'cnry-viaentry',
                          entityKey: 'cnry-viakey',
                          sourcePageIds: ['echoes/cnry-sealed'],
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
  await seed({ id: 'history/homepage', type: 'homepage', isPublic: false });
  await db()
    .prepare('UPDATE pages SET title = ?, content = ? WHERE id = ?')
    .bind(
      '三向通道',
      JSON.stringify([
        {
          id: 'h1',
          type: 'rich-text',
          content: JSON.stringify({ html: publicHtml }),
          attrs: {},
        },
        {
          id: 'h2',
          type: 'rich-text',
          content: JSON.stringify({ html: '<p>cnry-hiddenblock</p>' }),
          attrs: { hidden: true },
        },
      ]),
      'history/homepage'
    )
    .run();
  await seed({
    id: 'history/vol',
    type: 'zone',
    isPublic: true,
    metadata: {
      zoneTabs: [
        { label: '公開分頁', items: ['history/open', 'history/cnry-secret'] },
        { label: 'cnry-tablabel', items: ['history/cnry-secret'] },
      ],
    },
  });
  await seed({
    id: 'history/open',
    parent: 'history/vol',
    isPublic: true,
    content: rich(publicHtml),
    metadata: {
      gate: { requiresFlags: ['completed:history/cnry-secret'] },
      related: [{ ref: 'entity:cnry-rel', text: 'cnry-reltext' }],
    },
  });
  await seed({
    id: 'history/cnry-secret',
    parent: 'history/vol',
    sort: 1,
    content: rich('<p>cnry-body</p>'),
    metadata: {
      ...secretMetadata,
      // 指標落在本頁目錄下，擋住它的只剩可讀性判定
      narration: {
        audioKey: 'narration/de324bd0cee340414853cc2cfa0bd750/cnryaudio.mp3',
        manifestKey: 'narration/de324bd0cee340414853cc2cfa0bd750/cnrytext.json',
        durationMs: 1000,
      },
    },
  });
  await seed({
    id: 'echoes/cnry-song',
    type: 'song',
    content: rich('<p>cnry-lyrics</p>'),
    metadata: secretMetadata,
  });
  await seed({
    id: 'visuals/cnry-gallery',
    type: 'gallery',
    metadata: secretMetadata,
  });
  await seed({
    id: 'concepts/cnry-people',
    type: 'type',
    isPublic: true,
    title: 'cnry-people-title',
    metadata: { stack_style: 'dossier' },
    content: [
      {
        type: 'dossier',
        content: JSON.stringify({
          variants: [
            {
              id: 'u',
              subcategories: [
                {
                  label: 'cnry-sub',
                  groups: [
                    {
                      label: '',
                      entries: [
                        { name: 'cnry-person', entityKey: 'cnry-entity' },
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
  await seed({
    id: 'storage/homepage',
    type: 'homepage',
    title: '置物空間',
    isPublic: false,
  });
  await seed({
    id: 'storage/changelog',
    type: 'clearing',
    parent: 'storage/homepage',
    title: '更新公告',
  });
  await seed({
    id: 'storage/changelog/log-1',
    type: 'stuff',
    parent: 'storage/changelog',
    title: '公告一',
    content: rich('<p>公告內文</p>'),
  });
  await seed({
    id: 'storage/cnry-box',
    type: 'stuff',
    parent: 'storage/homepage',
    content: rich('<p>cnry-box</p>'),
  });
  await seed({ id: 'portal/cnry-portal', content: rich('<p>cnry-p</p>') });

  const anchor = db().prepare(
    'INSERT INTO history_interlink_index (page_id, anchor_kind, anchor_id, key_type, key_value, label) VALUES (?, ?, ?, ?, ?, ?)'
  );
  await db().batch([
    anchor.bind(
      'history/open',
      'entity-mark',
      null,
      'entity',
      'hero',
      '角色名'
    ),
    anchor.bind(
      'history/open',
      'echo-spot',
      's1',
      'entity',
      'hero',
      'cnry-songtitle'
    ),
    anchor.bind(
      'history/cnry-secret',
      'entity-mark',
      null,
      'entity',
      'hero',
      'cnry-label'
    ),
    db().prepare(
      "INSERT INTO interlink_keys (key_type, key_value, title, description) VALUES ('entity', 'hero', 'cnry-keytitle', 'cnry-keydesc')"
    ),
  ]);
  await seed({
    id: 'concepts/open-entry',
    type: 'section',
    isPublic: true,
    content: [
      { type: 'dossier', content: JSON.stringify({ name: 'cnry-dossier' }) },
      ...rich('<p>公開條目</p>'),
    ],
  });
  await seed({
    id: 'visuals/open-gallery',
    type: 'gallery',
    isPublic: true,
    metadata: {
      images: [
        { id: 'i1', file: 'images/open.png', sortOrder: 0 },
        {
          id: 'i2',
          file: 'images/cnry-locked.png',
          caption: 'cnry-lockedcap',
          sortOrder: 1,
          lockGate: { requiresFlags: ['cnry-imgflag'] },
        },
        {
          id: 'i3',
          file: 'images/cnry-veiled.png',
          sortOrder: 2,
          initialState: 'locked',
        },
      ],
    },
  });
  for (const name of ['cnryaudio.mp3', 'cnrytext.json']) {
    await testEnv.ASSETS_BUCKET.put(
      `narration/de324bd0cee340414853cc2cfa0bd750/${name}`,
      'cnry-narration'
    );
  }
  await testEnv.ASSETS_BUCKET.put('images/probe.txt', 'cnry-asset', {
    httpMetadata: { contentType: 'text/plain' },
  });
}

// ===== 路由清單 =====

type RouteClass =
  /** 本身有訪客視圖：匿名 GET 不得含非公開資料 */
  | 'guest'
  /** 匿名一律被拒 */
  | 'auth'
  /** 與頁面內容無關的公開端點 */
  | 'public'
  /** 沒有 GET 行為 */
  | 'no-get'
  /** 路由分派用的前綴字串或組網址用的常數，不是端點 */
  | 'not-a-route';

interface Route {
  kind: RouteClass;
  /** 實際發送的路徑 */
  get?: string[];
  /** `auth` 路由匿名請求的預期狀態碼（預設 401／403） */
  denied?: number[];
}

const anchorsQuery = '?keyType=entity&key=hero';

/** key 是原始碼裡的路徑字串或正規式 */
const ROUTES: Record<string, Route> = {
  '/api/auth/login': { kind: 'no-get', get: ['/api/auth/login'] },
  '/api/viewer/restriction': {
    kind: 'public',
    get: ['/api/viewer/restriction'],
  },
  '/api/auth/me': { kind: 'auth', get: ['/api/auth/me'] },
  '/api/auth/bootstrap': { kind: 'no-get', get: ['/api/auth/bootstrap'] },
  '/api/assets': { kind: 'auth', get: ['/api/assets'] },
  '/api/assets/batch': { kind: 'no-get' },
  '/api/assets/deleted': { kind: 'auth', get: ['/api/assets/deleted'] },
  '/api/assets/deleted/purge': { kind: 'no-get' },
  '/api/assets/deleted/record': { kind: 'no-get' },
  '/api/assets/rename': { kind: 'no-get' },
  '/^\\/api\\/assets\\/(.+)$/': {
    kind: 'guest',
    get: [
      '/api/assets/images/probe.txt',
      '/api/assets/images/cnry-image.png',
      '/api/assets/narration/de324bd0cee340414853cc2cfa0bd750/cnryaudio.mp3',
      '/api/assets/narration/de324bd0cee340414853cc2cfa0bd750/cnrytext.json',
      '/api/assets/images/missing.png',
    ],
  },
  '/api/media-token': { kind: 'auth', get: ['/api/media-token'] },
  '/^\\/api\\/narration\\/link\\/([a-z]+)\\/(.+)$/': {
    kind: 'guest',
    get: ['/api/narration/link/history/cnry-secret'],
  },
  '/^\\/api\\/narration\\/manifest\\/([a-z]+)\\/(.+)$/': {
    kind: 'guest',
    get: ['/api/narration/manifest/history/cnry-secret'],
  },
  '/^\\/api\\/narration\\/audio\\/([a-z]+)\\/(.+)$/': {
    kind: 'guest',
    get: ['/api/narration/audio/history/cnry-secret'],
  },
  '/^\\/api\\/narration\\/status\\/([a-z]+)\\/(.+)$/': {
    kind: 'auth',
    get: ['/api/narration/status/history/cnry-secret'],
  },
  '/^\\/api\\/narration\\/object\\/(.+)$/': {
    kind: 'auth',
    get: [
      '/api/narration/object/narration%2Fde324bd0cee340414853cc2cfa0bd750%2Fcnryaudio.mp3',
    ],
  },
  '/api/admin/public-refs/backfill': { kind: 'no-get' },
  '/api/content/purge': { kind: 'no-get' },
  '/api/content/sync/import': { kind: 'no-get' },
  '/api/content/sync/status': {
    kind: 'auth',
    get: ['/api/content/sync/status'],
  },
  '/api/interlink/reindex': { kind: 'no-get' },
  '/api/content/recent': {
    kind: 'guest',
    get: ['/api/content/recent?limit=20'],
  },
  '/^\\/api\\/content\\/([a-z]+)\\/tree$/': {
    kind: 'guest',
    get: ['history', 'echoes', 'visuals', 'concepts', 'storage', 'portal'].map(
      (area) => `/api/content/${area}/tree`
    ),
  },
  '/api/concepts/entity-index': {
    kind: 'guest',
    get: ['/api/concepts/entity-index'],
  },
  '/api/interlink/anchors': {
    kind: 'guest',
    get: [`/api/interlink/anchors${anchorsQuery}`],
  },
  '/api/interlink/usage': {
    kind: 'auth',
    get: [`/api/interlink/usage${anchorsQuery}`],
  },
  '/api/interlink/keys/public': {
    kind: 'guest',
    get: [
      `/api/interlink/keys/public${anchorsQuery}`,
      '/api/interlink/keys/public?keyType=entity&keys=hero',
    ],
  },
  '/api/interlink/anchors-summary': {
    kind: 'auth',
    get: ['/api/interlink/anchors-summary'],
  },
  '/api/interlink/keys': { kind: 'auth', get: ['/api/interlink/keys'] },
  '/^\\/api\\/interlink\\/keys\\/(entity|story)\\/(.+)$/': { kind: 'no-get' },
  '/api/settings/public': { kind: 'public', get: ['/api/settings/public'] },
  '/api/settings': { kind: 'auth', get: ['/api/settings'] },
  '/api/flags': { kind: 'auth', get: ['/api/flags'] },
  '/api/flags/audit': { kind: 'auth', get: ['/api/flags/audit'] },
  '/^\\/api\\/flags\\/(.+)\\/rename$/': { kind: 'no-get' },
  '/^\\/api\\/flags\\/(.+)$/': { kind: 'auth', get: ['/api/flags/x'] },
  '/api/echoes/entity-index': {
    kind: 'guest',
    get: ['/api/echoes/entity-index'],
  },
  '/api/echoes/entity-song': {
    kind: 'guest',
    get: [
      '/api/echoes/entity-song?key=cnry-entity',
      '/api/echoes/entity-song?key=cnry-sealedentity',
    ],
  },
  '/api/echoes/song': {
    kind: 'guest',
    get: ['/api/echoes/song?id=echoes/cnry-song'],
  },
  '/api/visuals/entity-index': {
    kind: 'guest',
    get: ['/api/visuals/entity-index'],
  },
  '/api/visuals/entity-gallery': {
    kind: 'guest',
    get: ['/api/visuals/entity-gallery?key=cnry-entity'],
  },
  '/api/visuals/gallery': {
    kind: 'guest',
    get: ['/api/visuals/gallery?id=visuals/cnry-gallery'],
  },
  '/^\\/api\\/content\\/([a-z]+)\\/(.+)\\/metadata$/': { kind: 'no-get' },
  '/^\\/api\\/content\\/([a-z]+)\\/reorder$/': { kind: 'no-get' },
  '/^\\/api\\/content\\/([a-z]+)(?:\\/(.+))?$/': {
    kind: 'guest',
    get: [
      '/api/content/history',
      '/api/content/echoes',
      '/api/content/visuals',
      '/api/content/concepts',
      '/api/content/storage',
      '/api/content/portal',
      '/api/content/history/homepage',
      '/api/content/history/vol',
      '/api/content/history/open',
      '/api/content/history/cnry-secret',
      '/api/content/echoes/cnry-song',
      '/api/content/visuals/cnry-gallery',
      '/api/content/concepts/cnry-people',
      '/api/content/storage/changelog',
      '/api/content/storage/changelog/log-1',
      '/api/content/storage/cnry-box',
      '/api/content/concepts/open-entry',
      '/api/content/visuals/open-gallery',
    ],
  },
  '/api/homepage': { kind: 'public', get: ['/api/homepage'] },
  '/^\\/api\\/homepage\\/([a-z][a-z0-9-]*)$/': { kind: 'no-get' },
  '/api/root/': { kind: 'not-a-route' },
  '/api/widget/discord-stats': {
    kind: 'public',
    get: ['/api/widget/discord-stats'],
  },
  '/api/health': { kind: 'public', get: ['/api/health'] },
  // 需要 admin JWT；本測試固定 ETERNITY_TEST_ENV 為 'true'，該環境在認證之前
  // 就回 404（避免測試環境反向匯出）
  '/api/test/seed-snapshot': {
    kind: 'auth',
    get: ['/api/test/seed-snapshot'],
    denied: [404],
  },
  '/api/test/reset': { kind: 'no-get' },
  '/api/admin/visibility': {
    kind: 'auth',
    get: ['/api/admin/visibility?area=history'],
  },
  '/api/admin/guest-restriction': {
    kind: 'auth',
    get: ['/api/admin/guest-restriction'],
  },
  '/api/admin/concepts-visibility': {
    kind: 'auth',
    get: ['/api/admin/concepts-visibility'],
  },
  '/api/admin/mail/': { kind: 'not-a-route' },
  '/api/admin/mail/candidates': {
    kind: 'auth',
    get: ['/api/admin/mail/candidates'],
  },
  '/api/admin/mail/overview': {
    kind: 'auth',
    get: ['/api/admin/mail/overview'],
  },
  '/api/admin/mail/subscribers': {
    kind: 'auth',
    get: ['/api/admin/mail/subscribers'],
  },
  '/api/admin/mail/suppressions': {
    kind: 'auth',
    get: ['/api/admin/mail/suppressions'],
  },
  '/api/admin/mail/suppressions/remove': { kind: 'no-get' },
  '/api/admin/mail/campaigns': {
    kind: 'auth',
    get: ['/api/admin/mail/campaigns'],
  },
  '/^\\/api\\/admin\\/mail\\/campaigns\\/([0-9a-f-]{36})(?:\\/(preview|test|confirm|send-next|pause|resume|cancel|retry|delete))?$/':
    {
      kind: 'auth',
      get: [
        '/api/admin/mail/campaigns/00000000-0000-0000-0000-000000000000',
        '/api/admin/mail/campaigns/00000000-0000-0000-0000-000000000000/preview',
      ],
    },
  // 主站資料與文件站頁面分表
  '/api/root/projects': { kind: 'public', get: ['/api/root/projects'] },
  '/^\\/api\\/root\\/projects\\/([a-z0-9][a-z0-9_-]*)$/': {
    kind: 'public',
    get: ['/api/root/projects/x'],
  },
  '/api/root/links': { kind: 'public', get: ['/api/root/links'] },
  '/^\\/api\\/root\\/links\\/([a-z0-9][a-z0-9_-]*)$/': {
    kind: 'public',
    get: ['/api/root/links/x'],
  },
  '/api/root/updates': { kind: 'public', get: ['/api/root/updates'] },
  '/^\\/api\\/root\\/updates\\/([a-z0-9][a-z0-9_-]*)$/': {
    kind: 'public',
    get: ['/api/root/updates/x'],
  },
  '/^\\/api\\/root\\/singletons\\/([a-z][a-z0-9-]*)$/': {
    kind: 'public',
    get: ['/api/root/singletons/about-zh'],
  },
  '/api/root/cards': { kind: 'public', get: ['/api/root/cards'] },
  '/^\\/api\\/root\\/cards\\/([a-z][a-z0-9-]*)$/': {
    kind: 'public',
    get: ['/api/root/cards/x'],
  },
  '/api/root/assets': { kind: 'auth', get: ['/api/root/assets'] },
  '/api/root/assets/batch': { kind: 'no-get' },
  '/api/root/assets/deleted': {
    kind: 'auth',
    get: ['/api/root/assets/deleted'],
  },
  '/api/root/assets/deleted/purge': { kind: 'no-get' },
  '/api/root/assets/deleted/record': { kind: 'no-get' },
  '/^\\/api\\/root\\/assets\\/(.+)$/': {
    kind: 'public',
    get: ['/api/root/assets/x.png'],
  },
  // 只收 POST，以簽章驗證；匿名 GET 走 404
  '/api/webhooks/resend': { kind: 'no-get', get: ['/api/webhooks/resend'] },
  '/api/uep/': { kind: 'not-a-route' },
  '/api/uep/alias/roll': { kind: 'public', get: ['/api/uep/alias/roll'] },
  '/api/uep/auth/register': { kind: 'no-get' },
  '/api/uep/auth/login': { kind: 'no-get' },
  '/api/uep/auth/me': { kind: 'auth', get: ['/api/uep/auth/me'] },
  '/api/uep/progress': { kind: 'auth', get: ['/api/uep/progress'] },
  '/api/uep/subscription': { kind: 'auth', get: ['/api/uep/subscription'] },
  // 只收 POST；匿名 GET 走 404
  '/api/uep/subscription/verify': {
    kind: 'no-get',
    get: ['/api/uep/subscription/verify'],
  },
  // GET 只轉址到前台頁面
  '/api/uep/subscription/unsubscribe': {
    kind: 'public',
    get: ['/api/uep/subscription/unsubscribe'],
  },
  '/api/uep/admin/users': { kind: 'auth', get: ['/api/uep/admin/users'] },
  '/^\\/api\\/uep\\/admin\\/users\\/(\\d+)(\\/restore|\\/progress)?$/': {
    kind: 'auth',
    get: ['/api/uep/admin/users/1'],
  },
  '/api/page-versions': { kind: 'auth', get: ['/api/page-versions'] },
  '/^\\/api\\/page-versions\\/(\\d+)$/': {
    kind: 'auth',
    get: ['/api/page-versions/1'],
  },
  '/^\\/api\\/page-versions\\/(\\d+)\\/restore$/': { kind: 'no-get' },
};

const ROUTER_SOURCES = [
  indexSource,
  rootRoutesSource,
  uepAuthSource,
  uepSubscriptionSource,
  pageVersionsSource,
  adminVisibilitySource,
  adminMailSource,
  resendWebhookSource,
  narrationSource,
];

function routesInSource(): Set<string> {
  const found = new Set<string>();
  for (const raw of ROUTER_SOURCES) {
    const source = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const m of source.matchAll(/['"`](\/api\/[^'"`$\s?]*)['"`]/g)) {
      found.add(m[1]);
    }
    for (const m of source.matchAll(/\/\^\\\/api\\\/[^\n]*?\$\//g)) {
      found.add(m[0]);
    }
  }
  return found;
}

const getUrls = (kind: RouteClass) =>
  Object.values(ROUTES)
    .filter((route) => route.kind === kind)
    .flatMap((route) => route.get ?? []);

describe('匿名可達 GET 的清單', () => {
  it('router 的每一條路由都已分類，清單沒有過期項目', () => {
    const found = routesInSource();
    expect([...found].filter((key) => !(key in ROUTES))).toEqual([]);
    expect(Object.keys(ROUTES).filter((key) => !found.has(key))).toEqual([]);
  });

  it('可發 GET 的分類都有實際請求，且路徑對得上自己的規則', () => {
    for (const [key, route] of Object.entries(ROUTES)) {
      if (route.kind === 'no-get' || route.kind === 'not-a-route') continue;
      expect(route.get?.length, key).toBeGreaterThan(0);
      for (const url of route.get!) {
        const path = url.split('?')[0];
        if (key.startsWith('/^')) {
          expect(path, key).toMatch(new RegExp(key.slice(1, -1)));
        } else {
          expect(path, key).toBe(key);
        }
      }
    }
  });

  it('路由正規式都在掃描範圍內', () => {
    for (const source of ROUTER_SOURCES) {
      const opened = source.match(/\/\^\\\/api/g)?.length ?? 0;
      const scanned = source.match(/\/\^\\\/api\\\/[^\n]*?\$\//g)?.length ?? 0;
      expect(scanned).toBe(opened);
    }
  });

  it('子路由模組沒有新增（新增時須納入掃描來源）', () => {
    const handlers = [
      ...new Set(
        [...indexSource.matchAll(/\b(handle\w+Routes)\b/g)].map((m) => m[1])
      ),
    ].sort();
    expect(handlers).toEqual([
      'handleAdminMailRoutes',
      'handleNarrationRoutes',
      'handlePageVersionRoutes',
      'handleResendWebhookRoutes',
      'handleRootRoutes',
      'handleSubscriptionRoutes',
      'handleUepRoutes',
      'handleVisibilityRoutes',
    ]);
  });
});

describe('金絲雀掃描（限制開啟）', () => {
  beforeAll(async () => {
    await reset();
    await seedWorld();
    await setRestriction(true);
  });

  it.each([...getUrls('guest'), ...getUrls('public'), ...getUrls('no-get')])(
    '匿名 GET %s 不含非公開資料',
    async (url) => {
      const res = await call(url);
      expect(res.text).not.toMatch(/cnry/i);
      expect(res.status).toBeLessThan(500);
    }
  );

  it.each(
    Object.values(ROUTES)
      .filter((route) => route.kind === 'auth')
      .flatMap((route) =>
        route.get!.map((url) => [url, route.denied ?? [401, 403]] as const)
      )
  )('匿名 GET %s 被拒', async (url, denied) => {
    const res = await call(url);
    expect(denied).toContain(res.status);
    expect(res.text).not.toMatch(/cnry/i);
  });

  it('公開頁清洗後保留正文與呈現節點', async () => {
    const res = await call('/api/content/history/open');
    expect(res.status).toBe(200);
    const html = res.json.data.content[0].content as string;
    expect(html).toContain('公開段落 角色名');
    expect(html).toContain('一首歌');
    expect(html).toContain('<div data-role="uep" data-side="right">');
    expect(html).toContain('<strong>卡片</strong>');
    expect(html).toContain('結尾段落');
    expect(html).not.toContain('echo-spot');
    expect(html).not.toContain('data-nav-ref');
    expect(res.json.data.metadata).toEqual({});
    expect(res.json.viewer).toBe('guest');
  });

  it('首頁區塊 JSON 內的 HTML 同樣清洗，隱藏區塊不送', async () => {
    const res = await call('/api/content/history/homepage');
    expect(res.json.data.content).toHaveLength(1);
    const { html } = JSON.parse(res.json.data.content[0].content);
    expect(html).toContain('公開段落 角色名');
    expect(html).not.toContain('echo-spot');
  });

  it('導覽卡指向公開頁時保留 data-nav-ref', async () => {
    await seed({ id: 'history/cnry-nav', isPublic: true, title: '導覽目標' });
    const res = await call('/api/content/history/open');
    expect(res.json.data.content[0].content).toContain(
      'data-nav-ref="cnry-nav"'
    );
    await db().prepare("DELETE FROM pages WHERE id = 'history/cnry-nav'").run();
  });

  it('zoneTabs 只留公開頁，空分頁移除', async () => {
    const res = await call('/api/content/history/vol');
    expect(res.json.data.metadata.zoneTabs).toEqual([
      { label: '公開分頁', items: ['history/open'] },
    ]);
  });

  it('錨點只含公開頁，且不帶別頁的歌名快照', async () => {
    const res = await call(`/api/interlink/anchors${anchorsQuery}`);
    expect(
      res.json.data.anchors.map((a: any) => [a.pageId, a.anchorKind, a.label])
    ).toEqual([
      ['history/open', 'entity-mark', '角色名'],
      ['history/open', 'echo-spot', null],
    ]);
  });

  it('更新公告的容器與內容走得到', async () => {
    const tree = await call('/api/content/storage/tree');
    const [home] = tree.json.data;
    expect(home.title).toBe('置物空間');
    const changelog = home.children.find((n: any) => n.slug === 'changelog');
    expect(changelog.title).toBe('更新公告');
    expect(changelog.children.map((n: any) => n.title)).toEqual(['公告一']);
    const page = await call('/api/content/storage/changelog/log-1');
    expect(page.status).toBe(200);
    expect(page.json.data.parentId).toBe('storage/changelog');
    const recent = await call('/api/content/recent?limit=20');
    expect(recent.json.data.map((p: any) => p.id).sort()).toEqual([
      'storage/changelog/log-1',
      'visuals/open-gallery',
    ]);
  });

  it('遮罩存根只帶呈現欄位，代號穩定且父子一致', async () => {
    const list = await call('/api/content/storage');
    const again = await call('/api/content/storage');
    expect(again.text).toBe(list.text);
    const stub = list.json.data.find((n: any) => n.title === '');
    expect(Object.keys(stub).sort()).toEqual([
      'area',
      'depth',
      'id',
      'metadata',
      'pageType',
      'parentId',
      'slug',
      'sortOrder',
      'title',
    ]);
    expect(stub.id).toMatch(/^masked-[A-Za-z0-9_-]{22}$/);
    expect(stub.parentId).toBe('storage/homepage');
    expect(stub.metadata).toEqual({ loginRequired: true });
  });

  it('訪客回應走短快取且依 Authorization 區分', async () => {
    for (const url of [
      '/api/content/history/tree',
      '/api/content/history/open',
      '/api/content/recent',
    ]) {
      const res = await call(url);
      expect(res.headers.get('Cache-Control')).toBe(
        'public, s-maxage=60, max-age=10'
      );
      expect(res.headers.get('Vary')).toBe('Authorization');
    }
  });

  it('非公開頁的父節點在單頁回應中以代號表示', async () => {
    await seed({ id: 'history/shut', title: 'cnry-shut', type: 'chapter' });
    await seed({
      id: 'history/inside',
      parent: 'history/shut',
      isPublic: true,
    });
    const page = await call('/api/content/history/inside');
    const list = await call('/api/content/history');
    const item = list.json.data.find((n: any) => n.id === 'history/inside');
    expect(page.json.data.parentId).toMatch(/^masked-/);
    expect(item.parentId).toBe(page.json.data.parentId);
    expect(list.json.data.some((n: any) => n.id === item.parentId)).toBe(true);
    await db().prepare("DELETE FROM pages WHERE id = 'history/inside'").run();
    await db().prepare("DELETE FROM pages WHERE id = 'history/shut'").run();
  });
});

describe('傳輸矩陣', () => {
  type View = 'full' | 'current' | 'guest';
  const cases: Array<{
    name: string;
    bearer: () => Promise<string | undefined>;
    view: View;
    viewer: string;
    query?: string;
  }> = [
    {
      name: '匿名',
      bearer: async () => undefined,
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '無效 token',
      bearer: async () => 'nonsense',
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '過期的讀者 token',
      bearer: () => token('reader', 'active', -5),
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '過期的 admin token',
      bearer: () => token('super_admin', 'boss', -5),
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '讀者（啟用）',
      bearer: () => token('reader', 'active'),
      view: 'current',
      viewer: 'reader',
    },
    {
      name: '讀者（停用）',
      bearer: () => token('reader', 'disabled'),
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '讀者（已刪除）',
      bearer: () => token('reader', 'removed'),
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '讀者（帳號不存在）',
      bearer: () => token('reader', 'ghost'),
      view: 'guest',
      viewer: 'guest',
    },
    {
      name: '讀者帶 ?as=guest（無效）',
      bearer: () => token('reader', 'active'),
      view: 'current',
      viewer: 'reader',
      query: '?as=guest',
    },
    {
      name: 'admin',
      bearer: () => token('super_admin', 'boss'),
      view: 'full',
      viewer: 'admin',
    },
    {
      name: 'admin ?as=guest',
      bearer: () => token('super_admin', 'boss'),
      view: 'guest',
      viewer: 'guest',
      query: '?as=guest',
    },
    {
      name: 'API_TOKEN',
      bearer: async () => API,
      view: 'full',
      viewer: 'service',
    },
    {
      name: 'API_TOKEN 帶 ?as=guest（無效）',
      bearer: async () => API,
      view: 'full',
      viewer: 'service',
      query: '?as=guest',
    },
    {
      name: 'LOBBY_TOKEN',
      bearer: async () => LOBBY,
      view: 'full',
      viewer: 'service',
    },
  ];

  beforeAll(async () => {
    await reset();
    await seed({
      id: 'storage/private',
      title: '私人',
      type: 'stuff',
      content: rich('<p>私人內文</p>'),
    });
    await seed({
      id: 'storage/sealed',
      title: '封存',
      type: 'stuff',
      sort: 1,
      metadata: { locked: true },
    });
    const user = db().prepare(
      'INSERT INTO uep_users (username, password_hash, alias, is_active, deleted_at) VALUES (?, ?, ?, ?, ?)'
    );
    await db().batch([
      user.bind('active', 'x', 'a', 1, null),
      user.bind('disabled', 'x', 'b', 0, null),
      user.bind('removed', 'x', 'c', 1, '2026-01-01'),
    ]);
    await setRestriction(true);
  });

  it.each(cases)('$name', async ({ bearer, view, viewer, query = '' }) => {
    const auth = await bearer();
    const page = await call(`/api/content/storage/private${query}`, {
      token: auth,
    });
    const sealed = await call(`/api/content/storage/sealed${query}`, {
      token: auth,
    });
    const tree = await call(`/api/content/storage/tree${query}`, {
      token: auth,
    });
    const list = await call(`/api/content/storage${query}`, { token: auth });

    expect(tree.json.viewer).toBe(viewer);
    expect(list.json.viewer).toBe(viewer);

    if (view === 'guest') {
      expect(page.status).toBe(403);
      expect(page.json.error).toBe('login_required');
      expect(sealed.status).toBe(403);
      // 兩個非公開條目同層同類型，訪客只拿到一個遮罩
      expect(tree.json.data.map((n: any) => n.title)).toEqual(['']);
      expect(list.json.data.map((n: any) => n.title)).toEqual(['']);
      return;
    }
    expect(page.status).toBe(200);
    expect(page.json.data.title).toBe('私人');
    expect(page.headers.get('Cache-Control')).toBe('private, no-store');
    expect(page.headers.get('Vary')).toBe('Authorization');
    expect(sealed.json.data.title).toBe(view === 'full' ? '封存' : '');
    expect(tree.json.data.map((n: any) => n.title)).toEqual([
      '私人',
      view === 'full' ? '封存' : '',
    ]);
  });

  it('訪客帶 include_deleted 仍是 401', async () => {
    const res = await call('/api/content/storage/tree?include_deleted=true');
    expect(res.status).toBe(401);
  });

  it('?as=guest 在限制關閉時同樣可預覽，且不進共用快取', async () => {
    await setRestriction(null);
    const res = await call('/api/content/storage/private?as=guest', {
      token: await token('super_admin', 'boss'),
    });
    expect(res.status).toBe(403);
    const tree = await call('/api/content/storage/tree?as=guest', {
      token: await token('super_admin', 'boss'),
    });
    expect(tree.json.preview).toBe(true);
    expect(tree.headers.get('Cache-Control')).toBe('private, no-store');
    await setRestriction(true);
  });
});

describe('限制關閉', () => {
  const urls = [
    '/api/content/history',
    '/api/content/history/tree',
    '/api/content/history/open',
    '/api/content/history/cnry-secret',
    '/api/content/history/nope',
    '/api/content/concepts/cnry-people',
    '/api/content/recent?limit=20',
    `/api/interlink/anchors${anchorsQuery}`,
    `/api/interlink/keys/public${anchorsQuery}`,
  ];

  beforeAll(async () => {
    await reset();
    await seedWorld();
  });

  it.each(urls)('%s 的回應形狀與快取不變', async (url) => {
    const absent = await call(url);
    expect(absent.status).toBe(url.endsWith('/nope') ? 404 : 200);
    expect(Object.keys(absent.json).sort()).toEqual(
      url.endsWith('/nope') ? ['error', 'ok'] : ['data', 'ok']
    );
    if (!url.endsWith('/nope')) {
      expect(absent.headers.get('Cache-Control')).toBe(
        'public, s-maxage=60, max-age=10, stale-while-revalidate=300'
      );
    }

    await setRestriction(false);
    const disabled = await call(url);
    const reader = await call(url, { token: await token('reader', 'ghost') });
    await setRestriction(null);
    expect(disabled.text).toBe(absent.text);
    expect(reader.text).toBe(absent.text);
  });

  const listKeys = [
    'area',
    'deletedAt',
    'depth',
    'id',
    'pageType',
    'parentId',
    'slug',
    'sortOrder',
    'sourceFile',
    'status',
    'title',
    'updatedAt',
  ];
  const keys = (value: object) => Object.keys(value).sort();

  it('各端點的欄位集合與寫死的預期一致', async () => {
    const get = async (url: string) => (await call(url)).json.data;

    const list = await get('/api/content/history');
    expect(keys(list[0])).toEqual(listKeys);
    const [root] = await get('/api/content/history/tree');
    expect(keys(root)).toEqual([
      'children',
      'depth',
      'id',
      'metadata',
      'pageType',
      'slug',
      'sortOrder',
      'status',
      'title',
      'updatedAt',
    ]);
    const page = await get('/api/content/history/cnry-secret');
    expect(keys(page)).toEqual(
      [
        ...listKeys,
        'baseContentHash',
        'content',
        'createdAt',
        'metadata',
      ].sort()
    );
    expect(page.sortOrder).toBe(1);
    expect(page.parentId).toBe('history/vol');
    const [recent] = await get('/api/content/recent?limit=20');
    expect(keys(recent)).toEqual([
      'area',
      'id',
      'metadata',
      'pageType',
      'slug',
      'title',
      'updatedAt',
    ]);
    const anchors = await get(`/api/interlink/anchors${anchorsQuery}`);
    expect(keys(anchors)).toEqual(['anchors']);
    expect(anchors.anchors).toHaveLength(3);
    const { keyMeta } = await get(`/api/interlink/keys/public${anchorsQuery}`);
    expect(keyMeta.title).toBe('cnry-keytitle');
  });

  it('匿名走一般資產路徑拿不到有聲書物件', async () => {
    await setRestriction(false);
    for (const name of ['cnryaudio.mp3', 'cnrytext.json']) {
      const res = await call(
        `/api/assets/narration/de324bd0cee340414853cc2cfa0bd750/${name}`
      );
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('cnry');
    }
    await setRestriction(null);
  });

  it('匿名拿到的是原始內容與完整 metadata', async () => {
    const res = await call('/api/content/history/open');
    expect(res.json.data.content[0].content).toBe(publicHtml);
    expect(res.json.data.metadata.related).toHaveLength(1);
  });
});

/** 樹攤成字串：公開節點用 slug，遮罩用 `?` */
const shape = (nodes: any[]): string =>
  nodes
    .map((n) => {
      const name = n.title === '' ? '?' : n.slug;
      return n.children.length ? `${name}(${shape(n.children)})` : name;
    })
    .join(' ');

describe('History 裁剪', () => {
  beforeEach(async () => {
    await reset();
    await setRestriction(true);
  });

  const tree = async () =>
    shape((await call('/api/content/history/tree')).json.data);

  async function chapters(pattern: string) {
    for (const [index, flag] of [...pattern].entries()) {
      await seed({
        id: `history/c${index + 1}`,
        sort: index,
        type: 'chapter',
        isPublic: flag === 'o',
      });
    }
  }

  it.each([
    ['oxxxoxx', 'c1 ? c5 ?'],
    ['ooxxx', 'c1 c2 ?'],
    ['xxoxx', 'c3 ?'],
    ['oxo', 'c1 ? c3'],
    ['ooo', 'c1 c2 c3'],
    ['xxx', '?'],
  ])('%s', async (pattern, expected) => {
    await chapters(pattern);
    expect(await tree()).toBe(expected);
    const list = await call('/api/content/history');
    expect(list.json.data).toHaveLength(expected.split(' ').length);
  });

  it('容器只有後代公開時保留為遮罩並帶子節點', async () => {
    await seed({ id: 'history/a', type: 'chapter' });
    await seed({ id: 'history/a1', parent: 'history/a', sort: 0 });
    await seed({
      id: 'history/a2',
      parent: 'history/a',
      sort: 1,
      isPublic: true,
    });
    await seed({ id: 'history/a3', parent: 'history/a', sort: 2 });
    await seed({ id: 'history/b', type: 'chapter', sort: 1 });
    await seed({ id: 'history/b1', parent: 'history/b', isPublic: false });
    await seed({ id: 'history/c', type: 'chapter', sort: 2 });
    expect(await tree()).toBe('?(a2 ?) ?');
  });

  it('page 容器不佔裁剪名額', async () => {
    await seed({ id: 'history/wrap', type: 'page', sort: 0 });
    await seed({ id: 'history/note', type: 'page', sort: 2 });
    await seed({
      id: 'history/z1',
      type: 'zone',
      parent: 'history/wrap',
    });
    expect(await tree()).toBe('?(?)');
  });

  it('非公開的隱藏頁連同子樹省略', async () => {
    await seed({
      id: 'history/h',
      type: 'chapter',
      metadata: { hidden: true },
    });
    await seed({ id: 'history/h1', parent: 'history/h', isPublic: true });
    await seed({ id: 'history/i', type: 'chapter', sort: 1, isPublic: true });
    await seed({
      id: 'history/j',
      type: 'chapter',
      sort: 2,
      metadata: { hidden: true },
    });
    await seed({ id: 'history/k', type: 'chapter', sort: 3 });
    expect(await tree()).toBe('i ?');
  });

  it('兩個全非公開的 page 容器合起來只有一個遮罩', async () => {
    for (const [index, name] of ['a', 'b'].entries()) {
      await seed({ id: `history/${name}`, type: 'page', sort: index });
      await seed({ id: `history/${name}1`, parent: `history/${name}` });
      await seed({
        id: `history/${name}2`,
        parent: `history/${name}`,
        sort: 1,
      });
    }
    expect(await tree()).toBe('?(?)');
    const list = await call('/api/content/history');
    expect(
      list.json.data.filter((n: any) => n.pageType === 'section')
    ).toHaveLength(1);
  });

  it('連續的非公開區間跨 page 容器仍只算一段', async () => {
    await seed({ id: 'history/a', type: 'page' });
    await seed({ id: 'history/a1', parent: 'history/a', isPublic: true });
    await seed({ id: 'history/a2', parent: 'history/a', sort: 1 });
    await seed({ id: 'history/b', type: 'page', sort: 1 });
    await seed({ id: 'history/b1', parent: 'history/b' });
    await seed({
      id: 'history/b2',
      parent: 'history/b',
      sort: 1,
      isPublic: true,
    });
    expect(await tree()).toBe('?(a1 ?) ?(b2)');
  });

  it('sortOrder 為投影後的同層序號', async () => {
    await seed({ id: 'history/a', sort: 0, isPublic: true });
    await seed({ id: 'history/b', sort: 4 });
    await seed({ id: 'history/c', sort: 5 });
    await seed({ id: 'history/d', sort: 9, isPublic: true });
    const orders = (nodes: any[]) => nodes.map((n) => n.sortOrder);
    const nodes = (await call('/api/content/history/tree')).json.data;
    const list = (await call('/api/content/history')).json.data;
    const page = (await call('/api/content/history/d')).json.data;
    expect(orders(nodes)).toEqual([0, 1, 2]);
    expect(orders(list)).toEqual([0, 1, 2]);
    expect(page.sortOrder).toBe(2);
  });

  it('父節點已刪除的子頁不列出，單頁讀取同不存在', async () => {
    await seed({ id: 'history/gone', deleted: true });
    await seed({ id: 'history/o1', parent: 'history/gone', isPublic: true });
    await seed({ id: 'history/z', sort: 1 });
    expect(await tree()).toBe('?');
    const list = await call('/api/content/history');
    expect(list.json.data).toHaveLength(1);
    const page = await call('/api/content/history/o1');
    const missing = await call('/api/content/history/nothing');
    expect(page.status).toBe(403);
    expect(page.text).toBe(missing.text);
  });
});

describe('其他區域的遮罩合併', () => {
  beforeEach(async () => {
    await reset();
    await setRestriction(true);
  });

  const tree = async () =>
    (await call('/api/content/echoes/tree')).json.data as any[];
  const list = async () =>
    (await call('/api/content/echoes')).json.data as any[];

  async function clusters(pattern: string) {
    for (const [index, flag] of [...pattern].entries()) {
      await seed({
        id: `echoes/e${index}`,
        sort: index,
        type: 'cluster',
        isPublic: flag === 'o',
      });
    }
  }

  it.each([
    ['oxxxo', 'e0 ? e4'],
    ['xxo', '? e2'],
    ['oxoxx', 'e0 ? e2'],
    ['xxx', '?'],
  ])('同類型的不可達節點同層只留第一個：%s', async (pattern, expected) => {
    await clusters(pattern);
    expect(shape(await tree())).toBe(expected);
    expect(await list()).toHaveLength(expected.split(' ').length);
  });

  it('不同類型的不可達節點各留一個，位置不變', async () => {
    await seed({ id: 'echoes/c', type: 'cluster', isPublic: true });
    const children = [
      ['subcategory', false],
      ['song', false],
      ['subcategory', false],
      ['song', true],
      ['song', false],
    ] as const;
    for (const [index, [type, isPublic]] of children.entries()) {
      await seed({
        id: `echoes/c/n${index}`,
        parent: 'echoes/c',
        type,
        sort: index,
        isPublic,
      });
    }
    const [root] = await tree();
    expect(shape(root.children)).toBe('? ? c/n3');
    expect(root.children.map((n: any) => n.pageType)).toEqual([
      'subcategory',
      'song',
      'song',
    ]);
  });

  it('有公開後代的非公開容器照常保留，且不佔遮罩名額', async () => {
    const containers = [
      ['b', true],
      ['a', false],
      ['c', false],
      ['d', true],
    ] as const;
    for (const [index, [name, hasPublic]] of containers.entries()) {
      await seed({ id: `echoes/${name}`, type: 'cluster', sort: index });
      if (!hasPublic) continue;
      await seed({
        id: `echoes/${name}/pub`,
        parent: `echoes/${name}`,
        type: 'subcategory',
        isPublic: true,
      });
      for (const sort of [1, 2]) {
        await seed({
          id: `echoes/${name}/x${sort}`,
          parent: `echoes/${name}`,
          type: 'subcategory',
          sort,
        });
      }
    }
    expect(shape(await tree())).toBe('?(b/pub ?) ? ?(d/pub ?)');
    expect(await list()).toHaveLength(7);
  });

  it('不可達節點不帶子節點', async () => {
    await seed({ id: 'echoes/a', type: 'cluster' });
    await seed({
      id: 'echoes/a/sub',
      parent: 'echoes/a',
      type: 'subcategory',
    });
    await seed({
      id: 'echoes/a/sub/song',
      parent: 'echoes/a/sub',
      type: 'song',
    });
    const nodes = await tree();
    expect(nodes).toHaveLength(1);
    expect(nodes[0].children).toEqual([]);
    expect(await list()).toHaveLength(1);
  });

  it('樹、清單與單頁的節點和序號一致', async () => {
    await seed({ id: 'echoes/a', type: 'cluster', sort: 0, isPublic: true });
    await seed({ id: 'echoes/b', type: 'cluster', sort: 4 });
    await seed({ id: 'echoes/c', type: 'cluster', sort: 5 });
    await seed({ id: 'echoes/d', type: 'cluster', sort: 9, isPublic: true });
    const brief = (nodes: any[]) => nodes.map((n) => [n.id, n.sortOrder]);
    const nodes = await tree();
    expect(nodes.map((n) => n.sortOrder)).toEqual([0, 1, 2]);
    expect(brief(await list())).toEqual(brief(nodes));
    const page = (await call('/api/content/echoes/d')).json.data;
    expect(page.sortOrder).toBe(2);
  });
});

describe('403 不可分辨', () => {
  beforeAll(async () => {
    await reset();
    await seed({ id: 'history/private' });
    await seed({ id: 'history/removed', isPublic: true, deleted: true });
    await seed({
      id: 'history/locked',
      isPublic: true,
      metadata: { locked: true },
    });
    await seed({
      id: 'history/always',
      isPublic: true,
      metadata: { gate: { alwaysLocked: true } },
    });
    await seed({
      id: 'concepts/people',
      type: 'type',
      isPublic: true,
    });
    await setRestriction(true);
  });

  it('非公開、不存在、軟刪除等回應逐位元相同', async () => {
    const dump = async (url: string) => {
      const res = await call(url);
      return JSON.stringify([res.status, [...res.headers].sort(), res.text]);
    };
    const expected = await dump('/api/content/history/never-existed');
    expect(expected).toContain('login_required');
    for (const url of [
      '/api/content/history/private',
      '/api/content/history/removed',
      '/api/content/history/locked',
      '/api/content/history/always',
      '/api/content/concepts/people',
    ]) {
      expect(await dump(url), url).toBe(expected);
    }
  });
});

describe('/api/admin/visibility', () => {
  const PATH = '/api/admin/visibility';
  const admin = () => token('super_admin', 'boss');
  const flags = async () =>
    Object.fromEntries(
      (
        await db()
          .prepare('SELECT id, is_public, updated_at FROM pages ORDER BY id')
          .all<{ id: string; is_public: number }>()
      ).results.map((r) => [r.id, r.is_public])
    );
  const put = async (body: unknown, auth?: string) =>
    call(PATH, { method: 'PUT', token: auth ?? (await admin()), body });

  beforeEach(async () => {
    await reset();
    await seed({ id: 'history/a' });
    await seed({ id: 'history/a/b', parent: 'history/a' });
    await seed({ id: 'history/a/b/c', parent: 'history/a/b' });
    await seed({ id: 'history/a/b/d', parent: 'history/a/b', deleted: true });
  });

  it('只收 admin JWT', async () => {
    const body = { ids: ['history/a'], isPublic: true };
    const anonymous = await call(PATH, { method: 'PUT', body });
    expect(anonymous.status).toBe(401);
    expect((await put(body, API)).status).toBe(401);
    expect((await put(body, LOBBY)).status).toBe(403);
    expect((await put(body, await token('reader', 'x'))).status).toBe(401);
    for (const auth of [API, await token('reader', 'x')]) {
      expect((await call(`${PATH}?area=history`, { token: auth })).status).toBe(
        401
      );
    }
    expect((await flags())['history/a']).toBe(0);
  });

  it('批次設定並回傳實際變更的 id，不動 updated_at', async () => {
    const before = await db()
      .prepare("SELECT updated_at, status FROM pages WHERE id = 'history/a'")
      .first();
    const first = await put({ ids: ['history/a'], isPublic: true });
    expect(first.json.data.changed).toEqual(['history/a']);
    const second = await put({
      ids: ['history/a', 'history/a/b'],
      isPublic: true,
    });
    expect(second.json.data.changed).toEqual(['history/a/b']);
    expect(
      await db()
        .prepare("SELECT updated_at, status FROM pages WHERE id = 'history/a'")
        .first()
    ).toEqual(before);
  });

  it('套用到子孫跳過已刪除的頁面', async () => {
    const res = await put({
      ids: ['history/a'],
      isPublic: true,
      includeDescendants: true,
    });
    expect(res.json.data.changed.sort()).toEqual([
      'history/a',
      'history/a/b',
      'history/a/b/c',
    ]);
    expect((await flags())['history/a/b/d']).toBe(0);
  });

  it('同時公開祖先', async () => {
    const res = await put({
      ids: ['history/a/b/c'],
      isPublic: true,
      includeAncestors: true,
    });
    expect(res.json.data.changed.sort()).toEqual([
      'history/a',
      'history/a/b',
      'history/a/b/c',
    ]);
  });

  it('超過單一陳述式參數上限的批次', async () => {
    const ids = Array.from({ length: 230 }, (_, i) => `history/n${i}`);
    for (const id of ids) await seed({ id });
    const res = await put({ ids, isPublic: true });
    expect(res.json.data.changed).toHaveLength(230);
  });

  it('含軟刪除或不存在的 id 時整批拒絕', async () => {
    const res = await put({
      ids: ['history/a', 'history/a/b/d', 'history/none'],
      isPublic: true,
    });
    expect(res.status).toBe(400);
    expect(res.json.data.missing).toEqual(['history/a/b/d', 'history/none']);
    expect((await flags())['history/a']).toBe(0);
  });

  it.each([
    [{ ids: [], isPublic: true }],
    [{ ids: ['history/a'] }],
    [{ ids: ['history/a'], isPublic: false, includeAncestors: true }],
  ])('拒絕不合法的請求 %j', async (body) => {
    expect((await put(body)).status).toBe(400);
  });

  it('讀取回報公開狀態與掛在非公開容器下的公開頁', async () => {
    await put({ ids: ['history/a/b/c'], isPublic: true });
    const res = await call(`${PATH}?area=history`, { token: await admin() });
    expect(res.status).toBe(200);
    expect(res.json.data.publicUnderPrivate).toEqual(['history/a/b/c']);
    expect(
      res.json.data.pages.map((p: any) => [p.id, p.isPublic])
    ).toContainEqual(['history/a/b/c', true]);
    expect(res.json.data.pages).toHaveLength(3);
  });
});

describe('CORS 預檢', () => {
  it('帶快取秒數', async () => {
    const res = await call('/api/content/history/tree', { method: 'OPTIONS' });
    expect(res.headers.get('Access-Control-Max-Age')).toBe('86400');
  });
});

describe('內文清洗', () => {
  const origins = testEnv.ALLOWED_ORIGINS;
  beforeAll(() => {
    testEnv.ALLOWED_ORIGINS = [
      'http://localhost:4321',
      'https://unforgettableeternalproject.com',
      'https://uep.unforgettableeternalproject.com',
      'https://*.eternity-uep.pages.dev',
    ].join(',');
  });
  afterAll(() => {
    testEnv.ALLOWED_ORIGINS = origins;
  });

  beforeEach(async () => {
    await reset();
    await setRestriction(true);
    await seed({ id: 'storage/open', type: 'stuff', isPublic: true });
    await seed({ id: 'storage/room', type: 'clearing', isPublic: true });
    await seed({ id: 'storage/cnry-room', type: 'clearing' });
  });

  async function clean(html: string): Promise<string> {
    await db()
      .prepare("UPDATE pages SET content = ? WHERE id = 'storage/open'")
      .bind(JSON.stringify(rich(html)))
      .run();
    const res = await call('/api/content/storage/open');
    expect(res.status).toBe(200);
    return res.json.data.content[0].content;
  }

  it.each([
    'https://example.com/a',
    'mailto:someone@example.com',
    '#section',
    '@page:storage/room',
    'https://unforgettableeternalproject.com/projects/x',
    'https://uep.unforgettableeternalproject.com/history/',
  ])('保留連結 %s', async (href) => {
    const html = `<a href="${href}">文字</a>`;
    expect(await clean(html)).toBe(html);
  });

  it.each([
    '@page:storage/cnry-room',
    '/storage/cnry-room',
    'storage/cnry-room',
    '../cnry-room',
    '//uep.unforgettableeternalproject.com/storage/cnry-room',
    'https://uep.unforgettableeternalproject.com/storage/cnry-room',
    'https://x.eternity-uep.pages.dev/history?page=cnry',
    'https://uep.unforgettableeternalproject.com/admin/edit/storage/cnry-room',
    'javascript:void(0)',
  ])('移除連結 %s 並保留文字', async (href) => {
    const out = await clean(`<a href="${href}" title="cnry-t">文字</a>`);
    expect(out).toBe('<a>文字</a>');
  });

  it('媒體網址只留外部網址與資產路徑', async () => {
    const out = await clean(
      '<img src="/api/assets/images/a.png" alt="圖"><img src="/history/cnry-a" srcset="/history/cnry-b 1x"><video poster="cnry-c"></video><svg><a xlink:href="/history/cnry-d">x</a></svg>'
    );
    expect(out).toContain('src="/api/assets/images/a.png"');
    expect(out).toContain('alt="圖"');
    expect(out).not.toMatch(/cnry/);
  });

  const keptRoles = ['narrator', 'you', 'uep', 'sfx', 'break', 'audio-player'];

  it('保留清單與清洗模組一致（新增 role 時同步分類表與測試）', () => {
    const literal = /PRESENTATION_ROLES = new Set\(\[([^\]]*)\]\)/.exec(
      guestViewSource
    )![1];
    expect([...literal.matchAll(/'([^']+)'/g)].map((m) => m[1])).toEqual(
      keptRoles
    );
  });

  it.each(keptRoles)('呈現用 data-role=%s 保留', async (role) => {
    const html =
      role === 'break'
        ? '<hr data-role="break" data-label="轉場" />'
        : `<div data-role="${role}">內容</div>`;
    expect(await clean(html)).toBe(html);
  });

  it.each([
    'echo-spot',
    'progress-marker',
    'visual-clue-start',
    'visual-clue-gate',
    'visual-clue-end',
    'unknown-role',
  ])('互動用 data-role=%s 移除', async (role) => {
    expect(await clean(`<p>前</p><div data-role="${role}">cnry</div>`)).toBe(
      '<p>前</p>'
    );
  });

  it.each([
    '<p>a</p data-song-title="cnry">',
    '<p>a</p href="/history/cnry">',
    '<p>a</p><div data-song-title="cnry"',
    '<p>a</p><a href="/history/cnry',
    '<p>a</p><!-- cnry',
  ])('清不掉的殘留讓整段不回：%s', async (html) => {
    expect(await clean(html)).not.toMatch(/cnry/);
  });

  it('首頁結構化區塊的連結與房間代號', async () => {
    const data = {
      roads: [
        { href: '/history/' },
        { href: '/history/cnry-road' },
        { href: '/storage/room' },
      ],
      links: [{ href: '@page:storage/room' }, { href: '@page:storage/cnry' }],
      areas: [{ slug: 'room' }, { slug: 'cnry-room' }],
    };
    await seed({
      id: 'storage/homepage',
      type: 'homepage',
      content: [{ type: 'cross-road-grid', content: JSON.stringify(data) }],
    });
    const res = await call('/api/content/storage/homepage');
    expect(JSON.parse(res.json.data.content[0].content)).toEqual({
      roads: [{ href: '/history/' }, { href: '' }, { href: '/storage/room' }],
      links: [{ href: '@page:storage/room' }, { href: '' }],
      areas: [{ slug: 'room' }, { slug: '' }],
    });
  });
});

describe('開關讀取', () => {
  const url = '/api/content/storage/private';

  beforeAll(async () => {
    await reset();
    await seed({ id: 'storage/private', type: 'stuff' });
  });

  async function expectOpen(logs: boolean) {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call(url);
    expect(res.status).toBe(200);
    expect(spy.mock.calls.length > 0).toBe(logs);
    spy.mockRestore();
  }

  it.each([
    ['true', true],
    ['false', false],
    [null, false],
  ])('值 %s', async (value, restricted) => {
    await setRaw(value);
    if (!restricted) return expectOpen(false);
    expect((await call(url)).status).toBe(403);
  });

  it.each(['"true"', '1', 'oops'])('非布林值 %s 視為關閉並記錄', async (v) => {
    await setRaw(v);
    await expectOpen(true);
  });

  it('尚未建表時視為關閉並記錄', async () => {
    await db()
      .prepare('ALTER TABLE uep_settings RENAME TO uep_settings_x')
      .run();
    resetGuestRestrictionCache();
    try {
      await expectOpen(true);
    } finally {
      await db()
        .prepare('ALTER TABLE uep_settings_x RENAME TO uep_settings')
        .run();
    }
  });

  it('缺表以外的讀取錯誤視為開啟', async () => {
    const failing = {
      prepare: () => ({
        first: () => Promise.reject(new Error('D1_ERROR: network')),
      }),
    } as unknown as D1Database;
    resetGuestRestrictionCache();
    expect(await isGuestRestrictionEnabled(failing)).toBe(true);
  });

  const failingDb = () =>
    ({
      prepare: () => ({
        first: () => Promise.reject(new Error('D1_ERROR: network')),
      }),
    }) as unknown as D1Database;

  it('讀不到且沒有上一次的值：內容視為開啟、資產端點得知為未知', async () => {
    resetGuestRestrictionCache();
    expect(await isGuestRestrictionEnabled(failingDb())).toBe(true);
    expect(await readGuestRestriction(failingDb())).toBeNull();
  });

  it('讀取失敗時沿用上一次讀到的值', async () => {
    for (const value of [true, false]) {
      await setRestriction(value);
      expect(await isGuestRestrictionEnabled(db())).toBe(value);
      expireGuestRestrictionCache();
      expect(await isGuestRestrictionEnabled(failingDb())).toBe(value);
      expect(await readGuestRestriction(failingDb())).toBe(value);
    }
  });

  it('60 秒內不重讀，過期後才看到新值', async () => {
    await setRestriction(false);
    expect(await isGuestRestrictionEnabled(db())).toBe(false);
    await db()
      .prepare(
        "UPDATE uep_settings SET value = 'true' WHERE key = 'guest_restriction'"
      )
      .run();
    expect(await isGuestRestrictionEnabled(db())).toBe(false);
    expect(await readGuestRestriction(db())).toBe(false);
    expireGuestRestrictionCache();
    expect(await readGuestRestriction(db())).toBe(true);
  });

  it('確認端點分得出開啟、關閉與讀不到，且不可快取', async () => {
    const ask = async () => {
      const res = await call('/api/viewer/restriction');
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      return res.json.data;
    };
    await setRestriction(true);
    expect(await ask()).toEqual({ restriction: 'on' });
    await setRestriction(false);
    expect(await ask()).toEqual({ restriction: 'off' });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await db()
      .prepare('ALTER TABLE uep_settings RENAME COLUMN value TO value_x')
      .run();
    resetGuestRestrictionCache();
    try {
      expect(await ask()).toEqual({ restriction: 'unknown' });
      // 放行邏輯不變：內容仍照訪客視圖回應，只是不進共用快取
      const content = await call(url);
      expect(content.status).toBe(403);
      const tree = await call('/api/content/storage/tree');
      expect(tree.json.viewer).toBe('guest');
      expect(tree.headers.get('Cache-Control')).toBe('private, no-store');
    } finally {
      await db()
        .prepare('ALTER TABLE uep_settings RENAME COLUMN value_x TO value')
        .run();
      resetGuestRestrictionCache();
      spy.mockRestore();
    }
    await setRestriction(true);
    const tree = await call('/api/content/storage/tree');
    expect(tree.headers.get('Cache-Control')).toContain('s-maxage=60');
  });

  async function setRaw(value: string | null) {
    await setRestriction(null);
    if (value === null) return;
    await db()
      .prepare(
        "INSERT INTO uep_settings (key, value, updated_at) VALUES ('guest_restriction', ?, datetime('now'))"
      )
      .bind(value)
      .run();
  }
});

describe('/api/admin/guest-restriction', () => {
  const PATH = '/api/admin/guest-restriction';
  const admin = () => token('super_admin', 'boss');
  const put = async (body: unknown, auth?: string) =>
    call(PATH, { method: 'PUT', token: auth ?? (await admin()), body });
  const stored = async () =>
    (
      await db()
        .prepare(
          "SELECT value FROM uep_settings WHERE key = 'guest_restriction'"
        )
        .first<{ value: string }>()
    )?.value;

  beforeEach(reset);

  it('只收 admin JWT', async () => {
    const body = { enabled: true };
    expect((await call(PATH, { method: 'PUT', body })).status).toBe(401);
    expect((await put(body, API)).status).toBe(401);
    expect((await put(body, LOBBY)).status).toBe(403);
    const reader = await token('reader', 'x');
    expect((await put(body, reader)).status).toBe(401);
    for (const auth of [API, reader, undefined]) {
      expect((await call(PATH, { token: auth })).status).toBe(401);
    }
    expect(await stored()).toBeUndefined();
  });

  it('只接受布林值', async () => {
    for (const body of [{}, { enabled: 'true' }, { enabled: 1 }, null]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await stored()).toBeUndefined();
  });

  it('寫入後回傳目前值並立即在本 isolate 生效', async () => {
    const auth = await admin();
    const revocation = { ready: true, missing: [] };
    const needsRebuild = expect.any(Boolean);
    expect((await call(PATH, { token: auth })).json.data).toEqual({
      enabled: false,
      revocation,
      needsRebuild,
    });
    expect(await isGuestRestrictionEnabled(db())).toBe(false);
    const on = await put({ enabled: true });
    expect(on.json.data).toEqual({
      enabled: true,
      revocation,
      needsRebuild,
    });
    expect(await stored()).toBe('true');
    expect(await isGuestRestrictionEnabled(db())).toBe(true);
    expect((await put({ enabled: false })).json.data).toEqual({
      enabled: false,
      revocation,
      needsRebuild,
    });
    expect(await isGuestRestrictionEnabled(db())).toBe(false);
  });

  it('後台顯示與實際判定對同一個值解讀一致', async () => {
    const auth = await admin();
    for (const [raw, expected] of [
      ['true\n', true],
      [' true ', true],
      ['"true"', false],
      ['TRUE', false],
    ] as const) {
      await db()
        .prepare(
          `INSERT OR REPLACE INTO uep_settings (key, value, updated_at)
           VALUES ('guest_restriction', ?, datetime('now'))`
        )
        .bind(raw)
        .run();
      resetGuestRestrictionCache();
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const shown = (await call(PATH, { token: auth })).json.data.enabled;
      expect(shown, JSON.stringify(raw)).toBe(expected);
      expect(await isGuestRestrictionEnabled(db())).toBe(expected);
      expect(parseGuestRestriction(raw) === true).toBe(expected);
      spy.mockRestore();
    }
  });
});

/** 修復腳本對起算表做的事：移除後依 0036 的定義重新建立 */
async function rebuildEpochTable() {
  const row = await db()
    .prepare("SELECT sql FROM sqlite_master WHERE name='public_refs_epoch'")
    .first<{ sql: string }>();
  await db().prepare('DROP TABLE public_refs_epoch').run();
  await db().prepare(row!.sql).run();
}

describe('收回機制不完整', () => {
  const RESTRICTION = '/api/admin/guest-restriction';
  const BACKFILL = '/api/admin/public-refs/backfill';
  const KEY = 'images/open.png';
  const admin = () => token('super_admin', 'boss');
  const refCount = async () =>
    (await db()
      .prepare('SELECT COUNT(*) AS cnt FROM public_asset_refs')
      .first<{ cnt: number }>())!.cnt;

  beforeEach(async () => {
    await reset();
    await db().prepare('DELETE FROM public_asset_refs').run();
    await testEnv.ASSETS_BUCKET.put(KEY, 'x');
    await seed({
      id: 'history/open',
      isPublic: true,
      content: rich(`<img src="/api/assets/${KEY}">`),
    });
  });

  /** 暫時移除指定 trigger，結束後照原定義建回 */
  async function without(name: string, run: () => Promise<void>) {
    const row = await db()
      .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
      .bind(name)
      .first<{ sql: string }>();
    await db().prepare(`DROP TRIGGER ${name}`).run();
    resetRevocationCache();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await run();
    } finally {
      spy.mockRestore();
      await db().prepare(row!.sql).run();
      await rebuildEpochTable();
      resetRevocationCache();
    }
  }

  const backfill = async () =>
    call(BACKFILL, { method: 'POST', token: await admin(), body: {} });
  const enable = async (enabled: boolean) =>
    call(RESTRICTION, {
      method: 'PUT',
      token: await admin(),
      body: { enabled },
    });

  it('六個 trigger 都在時可啟用、重建與放行', async () => {
    expect((await enable(true)).status).toBe(200);
    expect((await backfill()).status).toBe(200);
    expect(await refCount()).toBe(1);
    expect((await call(`/api/assets/${KEY}`)).status).toBe(200);
  });

  it.each([...REVOCATION_TRIGGERS])('缺少 %s 時不得啟用', async (name) => {
    await without(name, async () => {
      const res = await enable(true);
      expect(res.status).toBe(409);
      expect(res.json.error).toContain(name);
      const state = await call(RESTRICTION, { token: await admin() });
      expect(state.json.data).toEqual({
        enabled: false,
        revocation: { ready: false, missing: [name] },
        needsRebuild: false,
      });
      expect((await enable(false)).status).toBe(200);
    });
  });

  it('開關已開啟時：不寫入放行，既有放行不算數', async () => {
    await setRestriction(true);
    expect((await backfill()).status).toBe(200);
    expect((await call(`/api/assets/${KEY}`)).status).toBe(200);

    await without('pages_public_refs_update', async () => {
      // 既有紀錄還在；匿名請求遇到缺口時不放行，並順手清掉
      expect(await refCount()).toBe(1);
      expect((await call(`/api/assets/${KEY}`)).status).toBe(403);
      expect(await refCount()).toBe(0);

      const res = await backfill();
      expect(res.status).toBe(409);
      expect(res.json.error).toContain('pages_public_refs_update');
      expect(await refCount()).toBe(0);

      const write = await call('/api/admin/visibility', {
        method: 'PUT',
        token: await admin(),
        body: { ids: ['history/open'], isPublic: true },
      });
      expect(write.status).toBe(200);
      expect(await refCount()).toBe(0);
    });
  });

  it('檢查本身失敗時不清空放行紀錄', async () => {
    expect((await backfill()).status).toBe(200);
    const statements: string[] = [];
    const flaky = {
      prepare(sql: string) {
        statements.push(sql);
        const fail = async () => {
          throw new Error('D1_ERROR: network');
        };
        return { bind: () => ({ all: fail }), all: fail };
      },
    } as unknown as D1Database;
    await expect(assertRevocation(flaky)).rejects.toThrow('network');
    expect(statements.join()).not.toContain('DELETE');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await isRevocationReady(flaky)).toBe(false);
    spy.mockRestore();
  });

  it('狀態列缺少也視為不完整', async () => {
    await db().prepare('DELETE FROM public_refs_state').run();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await enable(true);
      expect(res.status).toBe(409);
      expect(res.json.error).toContain('public_refs_state');
    } finally {
      spy.mockRestore();
      await db()
        .prepare(
          'INSERT INTO public_refs_state (id, generation, dependents) VALUES (1, 0, 0)'
        )
        .run();
    }
  });
});

describe('/api/admin/concepts-visibility', () => {
  const PATH = '/api/admin/concepts-visibility';
  const flagGate = (flag: string) => ({ requiresFlags: [flag] });

  beforeEach(reset);

  it('只收 admin JWT', async () => {
    for (const auth of [undefined, API, await token('reader', 'x')]) {
      expect((await call(PATH, { token: auth })).status).toBe(401);
    }
    expect((await call(PATH, { token: LOBBY })).status).toBe(403);
  });

  it('列出看不到的條目與原因，和訪客視圖一致', async () => {
    await seed({ id: 'history/open', isPublic: true });
    await seed({ id: 'history/closed' });
    await seed({
      id: 'concepts/people',
      type: 'type',
      title: '人物',
      metadata: { stack_style: 'dossier' },
      content: [
        {
          id: 'c',
          type: 'dossier',
          content: JSON.stringify({
            variants: [
              {
                id: 'default',
                label: 'DEFAULT',
                subcategories: [
                  {
                    label: '分類',
                    groups: [
                      {
                        label: '',
                        entries: [
                          {
                            name: '甲條',
                            gate: flagGate('completed:history/open'),
                          },
                          { name: '乙條', sourcePageIds: ['history/open'] },
                          { name: '丙條', sourcePageIds: ['history/closed'] },
                          { name: '丁條' },
                          {
                            name: '戊條',
                            gate: flagGate('completed:history/closed'),
                          },
                          { name: '己條', gate: { alwaysLocked: true } },
                        ],
                      },
                      {
                        label: '群組',
                        gate: flagGate('completed:history/open'),
                        entries: [{ name: '庚條' }],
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

    const res = await call(PATH, { token: await token('super_admin', 'boss') });
    const [page] = res.json.data.pages;
    expect(page.total).toBe(7);
    expect(page.hidden.map((e: any) => [e.label, e.reason, e.focus])).toEqual([
      ['丙條', 'source_private', [0, 0, 0, 2]],
      ['丁條', 'no_gate_no_source', [0, 0, 0, 3]],
      ['戊條', 'gate_unmet', [0, 0, 0, 4]],
      ['己條', 'restricted', [0, 0, 0, 5]],
      ['庚條', 'group_gate_only', [0, 0, 1, 0]],
    ]);

    await setRestriction(true);
    const guest = await call('/api/content/concepts/people');
    expect(guest.text).toContain('甲條');
    expect(guest.text).toContain('乙條');
    for (const entry of page.hidden) {
      expect(guest.text).not.toContain(entry.label);
    }
  });

  it.each([
    [
      'dossier',
      'dossier',
      {
        variants: [
          {
            id: 'default',
            label: 'D',
            subcategories: [
              {
                label: '',
                groups: [
                  {
                    label: '',
                    entries: [
                      { name: '甲', sourcePageIds: ['history/open'] },
                      { name: '', sourcePageIds: ['history/open'] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    [
      'browser',
      'browser_profile',
      {
        profiles: [
          { name: '甲', sourcePageIds: ['history/open'] },
          { sourcePageIds: ['history/open'] },
        ],
      },
    ],
    [
      'chrono',
      'chronograph',
      {
        fieldDefs: [],
        periods: [{ year: '', sourcePageIds: ['history/open'] }],
      },
    ],
    [
      'diff',
      'diff_table',
      {
        subcategories: [
          {
            label: '',
            sections: [
              {
                label: '',
                entries: [
                  { term: '甲', sourcePageIds: ['history/open'] },
                  { term: '', sourcePageIds: ['history/open'] },
                ],
              },
            ],
          },
        ],
      },
    ],
  ] as const)(
    '%s：報表算可見的條目數與訪客視圖相同',
    async (stack, type, data) => {
      await seed({ id: 'history/open', isPublic: true });
      await seed({
        id: 'concepts/p',
        type: 'type',
        metadata: { stack_style: stack },
        content: [{ id: 'c', type, content: JSON.stringify(data) }],
      });
      const res = await call(PATH, {
        token: await token('super_admin', 'boss'),
      });
      const [page] = res.json.data.pages;
      const view = flattenConcepts(data as never, stack, {
        flags: { has: () => false } as never,
        isReadableSource: (id) => id === 'history/open',
      });
      expect(page.total - page.hidden.length).toBe(view.entryCount);
      for (const entry of page.hidden) expect(entry.reason).toBe('unnamed');
    }
  );

  it('整頁對訪客關閉時全部條目標示該原因', async () => {
    await seed({
      id: 'concepts/locked',
      type: 'type',
      metadata: { stack_style: 'chrono', locked: true },
      content: [
        {
          id: 'c',
          type: 'chronograph',
          content: JSON.stringify({ periods: [{ year: 'AD 1 年' }] }),
        },
      ],
    });
    const res = await call(PATH, { token: await token('super_admin', 'boss') });
    expect(res.json.data.pages[0].hidden).toEqual([
      { label: 'AD 1 年', path: [], reason: 'page_closed', focus: [0] },
    ]);
  });
});

/**
 * 前台測試吃同一份樣本（`fixtures/guest-contract.json`）。訪客回應的形狀改了
 * 這裡會紅：更新樣本後，前台測試跟著用新形狀驗一次。
 */
describe('訪客回應的契約樣本', () => {
  beforeAll(async () => {
    await reset();
    await seed({
      id: 'storage/boxes',
      type: 'clearing',
      title: '箱子',
      isPublic: true,
    });
    await seed({
      id: 'storage/boxes/open',
      type: 'stuff',
      title: '公開的紙箱',
      parent: 'storage/boxes',
      depth: 1,
      isPublic: true,
    });
    await seed({
      id: 'storage/boxes/sealed',
      type: 'stuff',
      parent: 'storage/boxes',
      depth: 1,
      sort: 1,
    });
    await seed({
      id: 'echoes/areas',
      type: 'cluster',
      title: '區域',
      isPublic: true,
    });
    await seed({
      id: 'echoes/areas/cat',
      type: 'subcategory',
      title: '分類',
      parent: 'echoes/areas',
      depth: 1,
      isPublic: true,
      content: rich('<p>分類引言</p>'),
    });
    await seed({
      id: 'echoes/areas/cat/a',
      type: 'song',
      title: '可以看的歌',
      parent: 'echoes/areas/cat',
      depth: 2,
      isPublic: true,
      metadata: { audioFile: 'audio/a.mp3', spoilerLevel: 0 },
    });
    await seed({
      id: 'echoes/areas/cat/b',
      type: 'song',
      title: '劇透的歌名',
      parent: 'echoes/areas/cat',
      depth: 2,
      sort: 1,
      isPublic: true,
      metadata: { spoilerLevel: 3, audioFile: 'audio/b.mp3' },
    });
    await seed({
      id: 'echoes/areas/cat/c',
      type: 'song',
      parent: 'echoes/areas/cat',
      depth: 2,
      sort: 2,
      metadata: secretMetadata,
    });
    await seed({
      id: 'visuals/profiles',
      type: 'division',
      title: '檔案',
      isPublic: true,
    });
    await seed({
      id: 'visuals/profiles/people',
      type: 'subcategory',
      title: '人物',
      parent: 'visuals/profiles',
      depth: 1,
      isPublic: true,
    });
    await seed({
      id: 'visuals/profiles/people/a',
      type: 'gallery',
      title: '公開畫廊',
      parent: 'visuals/profiles/people',
      depth: 2,
      isPublic: true,
      metadata: {
        images: [{ id: 'i1', file: 'images/a.png', caption: '圖說' }],
      },
    });
    await seed({
      id: 'visuals/profiles/people/b',
      type: 'gallery',
      parent: 'visuals/profiles/people',
      depth: 2,
      sort: 1,
      metadata: secretMetadata,
    });
    await seed({
      id: 'concepts/server/records',
      type: 'stack',
      title: '紀錄',
      isPublic: true,
      metadata: { stack_style: 'dossier' },
    });
    await seed({
      id: 'concepts/server/records/open',
      type: 'type',
      title: '公開條目頁',
      parent: 'concepts/server/records',
      depth: 1,
      isPublic: true,
      metadata: { stack_style: 'dossier' },
      content: [
        {
          id: 'b1',
          type: 'dossier',
          content: JSON.stringify({
            variants: [
              {
                id: 'v',
                label: '',
                subcategories: [
                  {
                    label: '分類',
                    groups: [
                      {
                        label: '',
                        entries: [
                          {
                            name: '可見條目',
                            sourcePageIds: ['history/c1/a1/open'],
                          },
                        ],
                      },
                      {
                        label: '未開放',
                        gate: { requiresFlags: ['never'] },
                        entries: [{ name: '藏住的條目' }],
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
    await seed({
      id: 'concepts/server/records/sealed',
      type: 'type',
      parent: 'concepts/server/records',
      depth: 1,
      sort: 1,
    });
    await seed({
      id: 'history/c1',
      type: 'chapter',
      title: '第一章',
      isPublic: true,
    });
    await seed({
      id: 'history/c1/a1',
      type: 'arc',
      title: '第一卷',
      parent: 'history/c1',
      depth: 1,
      isPublic: true,
    });
    await seed({
      id: 'history/c1/a1/open',
      type: 'section',
      title: '公開段落',
      parent: 'history/c1/a1',
      depth: 2,
      isPublic: true,
      content: rich('<p>可讀的內文</p>'),
    });
    await seed({
      id: 'history/c1/a1/sealed',
      type: 'section',
      parent: 'history/c1/a1',
      depth: 2,
      sort: 1,
    });
    await setRestriction(true);
  });

  /** 時間戳與建立時間每次不同，不在契約內 */
  const stable = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (key, v) =>
        key === 'updatedAt' || key === 'createdAt' ? undefined : v
      )
    );
  const body = async (url: string) => stable((await call(url)).json);

  it('遮罩存根、公開頁、歌曲 spoilerLevel 與畫廊的形狀不變', async () => {
    const actual = {
      storageTree: await body('/api/content/storage/tree'),
      echoesTree: await body('/api/content/echoes/tree'),
      echoesCategory: await body('/api/content/echoes/areas/cat'),
      visualsTree: await body('/api/content/visuals/tree'),
      loginRequired: await body('/api/content/storage/boxes/sealed'),
      conceptsTree: await body('/api/content/concepts/tree'),
      conceptsPage: await body('/api/content/concepts/server/records/open'),
      historyTree: await body('/api/content/history/tree'),
      historyPage: await body('/api/content/history/c1/a1/open'),
    };
    expect(actual).toEqual(guestContract);
  });
});

describe('放行紀錄的可信範圍', () => {
  const RESTRICTION = '/api/admin/guest-restriction';
  const BACKFILL = '/api/admin/public-refs/backfill';
  const KEY = 'images/open.png';
  const OTHER = 'images/other.png';
  const admin = () => token('super_admin', 'boss');
  const asset = async (key = KEY) => (await call(`/api/assets/${key}`)).status;
  const refCount = async () =>
    (await db()
      .prepare('SELECT COUNT(*) AS cnt FROM public_asset_refs')
      .first<{ cnt: number }>())!.cnt;
  const enable = async (enabled: boolean) =>
    call(RESTRICTION, {
      method: 'PUT',
      token: await admin(),
      body: { enabled },
    });
  const backfill = async (onlyMissing = false) =>
    call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { onlyMissing, limit: 25 },
    });
  const status = async () =>
    (await call(RESTRICTION, { token: await admin() })).json.data;

  let now = 0;
  /** 讓 isolate 內的快取過期，但不直接清掉它 */
  const pass = (ms: number) => {
    now += ms;
  };

  async function dropTrigger(name: string): Promise<() => Promise<void>> {
    const row = await db()
      .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
      .bind(name)
      .first<{ sql: string }>();
    await db().prepare(`DROP TRIGGER ${name}`).run();
    return async () => {
      await db().prepare(row!.sql).run();
    };
  }

  const exec = (sql: string) => db().prepare(sql).run();
  /** 手動建回的 trigger 排在起算表之後，跑過修復才算完整 */
  const repair = rebuildEpochTable;

  beforeEach(async () => {
    await reset();
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await exec('DELETE FROM public_asset_refs');
    for (const [id, key] of [
      ['history/open', KEY],
      ['history/other', OTHER],
    ]) {
      await testEnv.ASSETS_BUCKET.put(key, 'x');
      await seed({
        id,
        isPublic: true,
        content: rich(`<img src="/api/assets/${key}">`),
      });
    }
    expect((await enable(true)).status).toBe(200);
    expect((await backfill()).status).toBe(200);
    expect(await asset()).toBe(200);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await repair();
    resetRevocationCache();
  });

  const CHANGES = [
    ['移除圖片', "UPDATE pages SET content='[]' WHERE id='history/open'"],
    [
      '鎖定',
      `UPDATE pages SET metadata='{"locked":true}' WHERE id='history/open'`,
    ],
    [
      '換圖',
      `UPDATE pages SET content=replace(content,'open.png','new.png') WHERE id='history/open'`,
    ],
  ];

  it.each(CHANGES)(
    '停用期間的缺口（%s）：重新啟用後舊放行不復活',
    async (_name, change) => {
      expect((await enable(false)).status).toBe(200);
      const restore = await dropTrigger('pages_public_refs_update');
      await exec(change);
      await restore();

      expect((await enable(true)).status).toBe(409);
      expect(await refCount()).toBe(0);
      await repair();
      expect((await enable(true)).status).toBe(200);
      expect((await backfill(true)).status).toBe(200);
      resetRevocationCache();
      expect(await asset()).toBe(403);
      expect(await asset(OTHER)).toBe(200);
    }
  );

  it.each(CHANGES)(
    '開關開著、缺口期間沒有任何請求（%s）：舊放行不算數',
    async (_name, change) => {
      const restore = await dropTrigger('pages_public_refs_update');
      await exec(change);
      await restore();
      expect(await refCount()).toBe(2);

      pass(61_000);
      expect(await asset()).toBe(403);
      expect((await status()).revocation.missing).toEqual([
        'public_refs_epoch 需重建',
      ]);
      expect((await backfill(true)).status).toBe(409);

      await repair();
      expect((await status()).needsRebuild).toBe(true);
      expect((await backfill(true)).status).toBe(200);
      pass(11_000);
      expect(await asset()).toBe(403);
      expect(await asset(OTHER)).toBe(200);
      expect((await status()).needsRebuild).toBe(false);
    }
  );

  it.each([...REVOCATION_TRIGGERS])(
    '%s 移除又建回，清單即不可信',
    async (name) => {
      await (
        await dropTrigger(name)
      )();
      pass(61_000);
      expect(await asset()).toBe(403);
    }
  );

  it('同一個 trigger 第二次移除又建回仍然看得出來', async () => {
    const recreate = async () => {
      const restore = await dropTrigger('homepage_public_refs_delete');
      await restore();
    };
    await recreate();
    await repair();
    expect((await backfill()).status).toBe(200);
    pass(61_000);
    expect(await asset()).toBe(200);

    await recreate();
    pass(61_000);
    expect(await asset()).toBe(403);
  });

  it('pages 改名保留、另建新表時判定為不完整', async () => {
    await exec('ALTER TABLE pages RENAME TO pages_old');
    try {
      await exec('CREATE TABLE pages AS SELECT * FROM pages_old WHERE 0');
      const current = await checkRevocation(db());
      expect(current.ready).toBe(false);
      expect(current.missing).toEqual(
        REVOCATION_TRIGGERS.filter((name) => name.startsWith('pages_'))
      );
    } finally {
      await exec('DROP TABLE IF EXISTS pages');
      await exec('ALTER TABLE pages_old RENAME TO pages');
    }
    const restored = await checkRevocation(db());
    expect(restored.ready).toBe(true);
    expect(restored.trusted).toBe(true);
  });

  it('完整重建跑到完成前持續回報需要重建', async () => {
    expect((await status()).needsRebuild).toBe(false);
    expect((await enable(false)).status).toBe(200);
    expect((await enable(true)).status).toBe(200);
    const first = await call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { limit: 1 },
    });
    expect(first.json.data.done).toBe(false);
    expect(await refCount()).toBeGreaterThan(0);
    expect((await status()).needsRebuild).toBe(true);

    // 中斷後由只補缺的一輪接手，跑完同樣算數
    expect((await backfill(true)).json.data.done).toBe(true);
    expect((await status()).needsRebuild).toBe(false);
  });

  it('只重建單一區不算完成', async () => {
    expect((await enable(false)).status).toBe(200);
    expect((await enable(true)).status).toBe(200);
    await call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { limit: 25, area: 'history' },
    });
    expect((await status()).needsRebuild).toBe(true);
  });

  it('重建途中清單被重新起算，舊的一輪不得宣告完成', async () => {
    const first = await call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { limit: 1 },
    });
    expect((await enable(false)).status).toBe(200);
    expect((await enable(true)).status).toBe(200);
    const second = await call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { limit: 25, cursor: first.json.data.cursor },
    });
    expect(second.json.data).toMatchObject({ done: false, restarted: true });
    expect((await status()).needsRebuild).toBe(true);
  });

  it('起算表不存在視為機制不完整', async () => {
    const row = await db()
      .prepare("SELECT sql FROM sqlite_master WHERE name='public_refs_epoch'")
      .first<{ sql: string }>();
    await exec('DROP TABLE public_refs_epoch');
    try {
      pass(61_000);
      expect(await asset()).toBe(403);
      expect((await status()).revocation).toEqual({
        ready: false,
        missing: ['public_refs_epoch'],
      });
      expect((await backfill()).status).toBe(409);
      expect((await enable(false)).status).toBe(200);
      const res = await enable(true);
      expect(res.status).toBe(409);
      expect(res.json.error).toContain('public_refs_epoch');
    } finally {
      await exec(row!.sql);
    }
  });

  it('重新起算在同一個 batch：任一步失敗就整批不生效', async () => {
    const current = await checkRevocation(db());
    await expect(
      db().batch([
        ...trustResetStatements(db(), current),
        db().prepare(
          "INSERT INTO public_refs_epoch (id, fingerprint) VALUES (2, 'x')"
        ),
      ])
    ).rejects.toThrow();
    expect(await refCount()).toBe(2);
    expect((await checkRevocation(db())).trusted).toBe(true);
  });

  it('清單不可信時帶著 cursor 的重建從頭開始', async () => {
    const first = await call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { limit: 1 },
    });
    await (
      await dropTrigger('homepage_public_refs_delete')
    )();
    await repair();
    const second = await call(BACKFILL, {
      method: 'POST',
      token: await admin(),
      body: { limit: 25, cursor: first.json.data.cursor },
    });
    expect(second.json.data.processed).toBe(2);
  });

  it('面板讀到不完整時清空紀錄', async () => {
    const restore = await dropTrigger('pages_public_refs_delete');
    expect((await status()).revocation.ready).toBe(false);
    expect(await refCount()).toBe(0);
    await restore();
  });

  it('已啟用時再次啟用不清紀錄', async () => {
    expect((await enable(true)).status).toBe(200);
    expect(await refCount()).toBe(2);
    pass(61_000);
    expect(await asset()).toBe(200);
  });

  it.each([
    [
      '頁面寫入',
      () => refreshPublicRefs(testEnv, ['history/open'], null),
    ] as const,
    ['首頁寫入', () => refreshHomepageRefs(testEnv)] as const,
  ])('%s路徑遇到缺口會清空並回報需要重建', async (_name, write) => {
    const restore = await dropTrigger('pages_public_refs_insert');
    expect(await refCount()).toBe(2);
    expect(await write()).toBe(true);
    expect(await refCount()).toBe(0);
    await restore();
  });

  it('放行的判定快取 60 秒，不放行的快取 10 秒', async () => {
    resetRevocationCache();
    expect(await isRevocationReady(db())).toBe(true);
    await exec('DELETE FROM public_refs_state');
    pass(59_000);
    expect(await isRevocationReady(db())).toBe(true);
    pass(2_000);
    expect(await isRevocationReady(db())).toBe(false);

    await exec(
      'INSERT INTO public_refs_state (id, generation, dependents) VALUES (1, 0, 0)'
    );
    pass(9_000);
    expect(await isRevocationReady(db())).toBe(false);
    pass(2_000);
    expect(await isRevocationReady(db())).toBe(true);
  });

  /** 查 sqlite_master 一律丟錯的資料庫 */
  async function brokenCheck(method: 'GET' | 'PUT', body?: unknown) {
    const real = db();
    const CONTENT_DB = {
      prepare(sql: string) {
        if (sql.includes('sqlite_master')) throw new Error('D1_ERROR: network');
        return real.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => real.batch(statements),
    } as unknown as D1Database;
    const url = new URL(`http://localhost${RESTRICTION}`);
    const response = await handleVisibilityRoutes(
      RESTRICTION,
      new Request(url, {
        method,
        headers: { Authorization: `Bearer ${await admin()}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      url,
      { ...testEnv, CONTENT_DB },
      {}
    );
    return {
      status: response!.status,
      json: (await response!.json()) as any,
    };
  }

  it('檢查丟錯時仍可讀取與停用，紀錄不清', async () => {
    const read = await brokenCheck('GET');
    expect(read.status).toBe(200);
    expect(read.json.data).toEqual({ enabled: true });

    const off = await brokenCheck('PUT', { enabled: false });
    expect(off.status).toBe(200);
    expect(off.json.data).toEqual({ enabled: false });
    expect(await refCount()).toBe(2);

    const on = await brokenCheck('PUT', { enabled: true });
    expect(on.status).toBe(503);
    resetGuestRestrictionCache();
    expect(await isGuestRestrictionEnabled(db())).toBe(false);
  });
});

describe('區域入口容器恆公開', () => {
  const ENTRANCES = ['history/passage', 'echoes/plaza'];
  const admin = () => token('super_admin', 'boss');

  beforeEach(async () => {
    await reset();
    await db().prepare('DELETE FROM public_asset_refs').run();
    await setRestriction(true);
  });

  it.each(ENTRANCES)('%s 未標公開仍可讀', async (id) => {
    const [area] = id.split('/');
    await seed({ id, type: 'page', title: '入口' });

    const page = await call(`/api/content/${id}`);
    expect(page.status).toBe(200);
    expect(page.json.data.title).toBe('入口');

    const [root] = (await call(`/api/content/${area}/tree`)).json.data;
    expect(root).toMatchObject({ title: '入口' });
    expect(root.metadata.loginRequired).toBeUndefined();

    const report = await call(`/api/admin/visibility?area=${area}`, {
      token: await admin(),
    });
    expect(report.json.data.pages[0]).toMatchObject({
      id,
      isPublic: false,
      alwaysPublic: true,
      guestReadable: true,
    });
  });

  it.each(ENTRANCES)('%s 底下的公開頁不列為位在非公開頁之下', async (id) => {
    const [area] = id.split('/');
    await seed({ id, type: 'page' });
    await seed({ id: `${area}/child`, parent: id, isPublic: true });
    const report = await call(`/api/admin/visibility?area=${area}`, {
      token: await admin(),
    });
    expect(report.json.data.publicUnderPrivate).toEqual([]);
  });

  it('空白廣場只改內文時收回自己與引用它的條目頁', async () => {
    await seed({ id: 'echoes/plaza', type: 'page' });
    await seed({
      id: 'concepts/entry',
      type: 'type',
      content: [{ sourcePageIds: ['echoes/plaza'] }],
    });
    await db()
      .prepare(
        `INSERT INTO public_asset_refs (owner_id, asset_key) VALUES
           ('echoes/plaza', 'images/a.png'), ('concepts/entry', 'images/b.png')`
      )
      .run();
    await db()
      .prepare("UPDATE pages SET content = '[{}]' WHERE id = 'echoes/plaza'")
      .run();
    const { results } = await db()
      .prepare('SELECT owner_id FROM public_asset_refs')
      .all();
    expect(results).toEqual([]);
  });

  it.each([
    'history/note',
    'echoes/photo',
    'storage/passage',
    'visuals/plaza',
    'history/plaza',
    'echoes/passage',
    'history/passage/x',
    'echoes/plaza/x',
  ])('%s 不受影響', async (id) => {
    await seed({ id, type: 'page' });
    expect((await call(`/api/content/${id}`)).status).toBe(403);
  });

  /** 三向通道與三個非公開 zone，各帶篇章與段落 */
  async function seedClosedZones() {
    await seed({
      id: 'history/passage',
      type: 'page',
      title: '三向通道',
      content: rich(
        [
          '<p>入口段落</p>',
          '<div class="content-card" data-nav-ref="cnry-z1"><strong>卡片</strong></div>',
          '<a href="@page:history/cnry-z1" title="cnry-linktitle">內部連結</a>',
          '<a href="/history/cnry-z2" aria-label="cnry-linklabel">路徑連結</a>',
        ].join('')
      ),
    });
    for (const n of [1, 2, 3]) {
      const zone = `history/cnry-z${n}`;
      await seed({
        id: zone,
        parent: 'history/passage',
        type: 'zone',
        sort: n,
        content: rich('<p>cnry-zonebody</p>'),
      });
      await seed({ id: `${zone}/cnry-ch`, parent: zone, type: 'chapter' });
      await seed({
        id: `${zone}/cnry-sec`,
        parent: `${zone}/cnry-ch`,
        content: rich('<p>cnry-sectionbody</p>'),
      });
    }
  }

  it('三向通道底下全非公開時：入口可讀，只留一個遮罩存根', async () => {
    await seedClosedZones();
    const res = await call('/api/content/history/tree');
    const tree = res.json.data;
    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({
      id: 'history/passage',
      slug: 'passage',
      title: '三向通道',
    });
    expect(shape(tree)).toBe('passage(?)');
    expect(tree[0].children[0].children).toEqual([]);
    expect(res.text).not.toContain('cnry');
  });

  it('三向通道單頁可讀，指向非公開子頁的參照已移除', async () => {
    await seedClosedZones();
    const res = await call('/api/content/history/passage');
    expect(res.status).toBe(200);
    const html = res.json.data.content[0].content as string;
    expect(html).toContain('入口段落');
    expect(html).toContain('<strong>卡片</strong>');
    expect(html).not.toContain('data-nav-ref');
    expect(res.text).not.toContain('cnry');
  });

  it('三向通道下有公開篇章時：篇章可達，其後一個遮罩', async () => {
    await seed({ id: 'history/passage', type: 'page', title: '三向通道' });
    for (const n of [1, 2, 3]) {
      await seed({
        id: `history/z${n}`,
        parent: 'history/passage',
        type: 'zone',
        sort: n,
      });
    }
    for (const [index, isPublic] of [true, false, false].entries()) {
      await seed({
        id: `history/z1/ch${index + 1}`,
        parent: 'history/z1',
        type: 'chapter',
        sort: index,
        isPublic,
      });
    }
    const res = await call('/api/content/history/tree');
    expect(shape(res.json.data)).toBe('passage(?(z1/ch1 ?) ?)');
    expect(res.text).not.toContain('cnry');
  });

  it('空白廣場底下全非公開時：入口可讀，分區合併成一個存根', async () => {
    await seed({ id: 'echoes/plaza', type: 'page', title: '空白廣場' });
    for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) {
      await seed({
        id: `echoes/${name}`,
        parent: 'echoes/plaza',
        type: 'cluster',
        sort: index,
      });
    }
    const tree = (await call('/api/content/echoes/tree')).json.data;
    expect(tree).toHaveLength(1);
    expect(tree[0].title).toBe('空白廣場');
    expect(tree[0].children).toHaveLength(1);
    expect(tree[0].children[0]).toMatchObject({
      title: '',
      metadata: { loginRequired: true },
    });
  });

  it('三向通道授予的旗標列入靜態旗標集', async () => {
    const marker = (flag: string) =>
      rich(
        `<div data-role="progress-marker" data-grants-flags="${flag}"></div>`
      );
    await seed({
      id: 'history/passage',
      type: 'page',
      content: marker('met:entrance'),
    });
    await seed({
      id: 'history/note',
      type: 'page',
      content: marker('met:note'),
    });
    const flags = await computeGuestFlags(db());
    expect(flags.has('met:entrance')).toBe(true);
    expect(flags.has('met:note')).toBe(false);
  });

  it.each(ENTRANCES)('%s 可作為條目的手動來源', async (id) => {
    await seed({ id, type: 'page' });
    await seed({
      id: 'concepts/dossier',
      type: 'type',
      metadata: { stack_style: 'dossier' },
      content: [
        {
          id: 'b1',
          type: 'dossier',
          content: JSON.stringify({
            variants: [
              {
                id: 'v',
                label: '',
                subcategories: [
                  {
                    label: '分類',
                    groups: [
                      {
                        label: '',
                        entries: [{ name: '入口條目', sourcePageIds: [id] }],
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
    const res = await call('/api/content/concepts/dossier');
    expect(res.status).toBe(200);
    expect(res.text).toContain('入口條目');
  });

  it.each([
    ['history/passage', true],
    ['history/homepage', true],
    ['history/note', false],
  ])('%s 只改內文時收回相依引用：%s', async (id, revokes) => {
    await seed({ id, type: 'page' });
    await seed({ id: 'concepts/entry', type: 'type' });
    await db()
      .prepare(
        "INSERT INTO public_asset_refs (owner_id, asset_key) VALUES ('concepts/entry', 'images/x.png')"
      )
      .run();
    const dependents = async () =>
      (await db()
        .prepare('SELECT dependents FROM public_refs_state WHERE id = 1')
        .first<{ dependents: number }>())!.dependents;
    const before = await dependents();

    await db()
      .prepare("UPDATE pages SET content = '[{}]' WHERE id = ?")
      .bind(id)
      .run();

    const { results } = await db()
      .prepare('SELECT owner_id FROM public_asset_refs')
      .all();
    expect(results).toHaveLength(revokes ? 0 : 1);
    expect((await dependents()) - before).toBe(revokes ? 1 : 0);
  });

  it('只套到 0036 的收回觸發器判定為機制不完整', async () => {
    const migrations = JSON.parse(
      (env as unknown as { TEST_MIGRATIONS: string }).TEST_MIGRATIONS
    ) as Array<{ name: string; queries: string[] }>;
    const definition = (prefix: string) =>
      migrations
        .find((m) => m.name.startsWith(prefix))!
        .queries.find((q) =>
          q.includes('CREATE TRIGGER IF NOT EXISTS pages_public_refs_update')
        )!;
    /** 建回指定版本，起算表照樣排在最後 */
    const install = async (sql: string) => {
      await db().prepare('DROP TRIGGER pages_public_refs_update').run();
      await db().prepare(sql).run();
      await rebuildEpochTable();
    };

    await install(definition('0036'));
    try {
      expect(await checkRevocation(db())).toMatchObject({
        ready: false,
        missing: ['pages_public_refs_update'],
      });
    } finally {
      await install(definition('0037'));
    }
    expect((await checkRevocation(db())).ready).toBe(true);
  });
});
