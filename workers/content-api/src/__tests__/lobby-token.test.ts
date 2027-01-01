import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

import { requireJwtOrApiToken } from '../auth';
import worker from '../index';
import { isLobbyRouteAllowed, isLobbyToken } from '../lobby-token';
import type { Env } from '../types';

/**
 * 個人大廳限定權杖（LOBBY_TOKEN）：白名單內可讀寫主站內容，白名單外一律 403。
 */

const LOBBY = 'lobby-test-token';
const API = 'api-test-token';

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as ExecutionContext;

function lobbyEnv(overrides: Partial<Env> = {}): Env {
  return { ...(env as Env), LOBBY_TOKEN: LOBBY, API_TOKEN: API, ...overrides };
}

function req(
  path: string,
  init: RequestInit & { token?: string } = {}
): Request {
  const { token, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('Origin', 'http://localhost:4321');
  return new Request(`http://localhost${path}`, { ...rest, headers });
}

function putJson(path: string, body: unknown, token?: string): Request {
  return req(path, {
    method: 'PUT',
    token,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const updateBody = {
  titleZh: '大廳測試',
  titleEn: 'Lobby test',
  date: '2026-12-09',
  category: 'other',
};

describe('isLobbyRouteAllowed', () => {
  it.each([
    ['GET', '/api/health'],
    ['GET', '/api/media-token'],
    ['GET', '/api/root/updates'],
    ['PUT', '/api/root/updates/lobby-1'],
    ['HEAD', '/api/root/projects'],
    ['PUT', '/api/root/projects/utopia'],
    ['PUT', '/api/root/links/github'],
    ['PUT', '/api/root/singletons/about'],
    ['GET', '/api/root/cards'],
    ['PUT', '/api/root/cards/now-playing'],
    ['GET', '/api/content/history'],
    ['GET', '/api/content/history/tree'],
    ['GET', '/api/content/echoes/album-1/song-2'],
    ['PUT', '/api/content/history/chapter-1'],
    ['PUT', '/api/content/visuals/gallery/item-3'],
    ['PUT', '/api/content/concepts/reorder'],
    ['PATCH', '/api/content/storage/box-1/metadata'],
    ['DELETE', '/api/root/updates/lobby-1'],
    ['DELETE', '/api/root/projects/utopia'],
    ['DELETE', '/api/content/history/chapter-1'],
    ['GET', '/api/assets'],
    ['POST', '/api/assets'],
    ['GET', '/api/assets/images/a.png'],
    ['POST', '/api/root/assets'],
    ['GET', '/api/root/assets'],
    ['HEAD', '/api/root/assets/images/projects/demo.png'],
    // 頁面版本紀錄
    ['GET', '/api/page-versions'],
    ['POST', '/api/page-versions'],
    ['GET', '/api/page-versions/12'],
    ['PATCH', '/api/page-versions/12'],
    ['POST', '/api/page-versions/12/restore'],
    // A 唯讀索引
    ['GET', '/api/concepts/entity-index'],
    ['GET', '/api/echoes/entity-index'],
    ['GET', '/api/visuals/entity-index'],
    ['GET', '/api/echoes/song'],
    ['GET', '/api/echoes/entity-song'],
    ['GET', '/api/visuals/gallery'],
    ['GET', '/api/visuals/entity-gallery'],
    ['GET', '/api/interlink/keys'],
    ['GET', '/api/interlink/usage'],
    ['GET', '/api/interlink/anchors'],
    ['GET', '/api/interlink/anchors-summary'],
    ['GET', '/api/flags'],
    ['GET', '/api/flags/audit'],
    ['GET', '/api/settings'],
    ['GET', '/api/homepage'],
    // B 結構設定寫入
    ['POST', '/api/flags'],
    ['PUT', '/api/flags/uep%3Aall-zone'],
    ['DELETE', '/api/flags/tea-party'],
    ['POST', '/api/flags/tea-party/rename'],
    ['PUT', '/api/interlink/keys/entity/ether'],
    ['PUT', '/api/interlink/keys/story/arc-1'],
    ['PUT', '/api/settings'],
    ['PUT', '/api/homepage/history'],
    // C 資產刪除與改名
    ['DELETE', '/api/assets/images/a.png'],
    ['DELETE', '/api/assets/batch'],
    ['POST', '/api/assets/rename'],
    ['DELETE', '/api/root/assets/batch'],
    ['DELETE', '/api/root/assets/images/a.png'],
  ])('允許 %s %s', (method, path) => {
    expect(isLobbyRouteAllowed(method, path)).toBe(true);
  });

  it.each([
    ['POST', '/api/root/updates'],
    ['DELETE', '/api/root/singletons/about'],
    ['DELETE', '/api/root/cards/now-playing'],
    ['PUT', '/api/root/updates/a/b'],
    ['PUT', '/api/root/updates/'],
    ['GET', '/api/root/assets/deleted'],
    ['POST', '/api/root/assets/deleted/purge'],
    ['GET', '/api/assets/deleted'],
    ['DELETE', '/api/assets/deleted'],
    ['POST', '/api/assets/deleted/purge'],
    ['DELETE', '/api/root/assets/deleted'],
    ['POST', '/api/content/history/chapter-1'],
    ['DELETE', '/api/content/history'],
    ['PUT', '/api/content/history'],
    ['PUT', '/api/content/portal/x'],
    ['GET', '/api/content/recent'],
    ['GET', '/api/content/sync/status'],
    ['PUT', '/api/homepage'],
    ['PUT', '/api/flags/audit'],
    ['DELETE', '/api/flags/audit'],
    ['PUT', '/api/flags/a/b'],
    ['POST', '/api/interlink/reindex'],
    ['PUT', '/api/interlink/keys/other/x'],
    ['GET', '/api/interlink/keys/public'],
    ['DELETE', '/api/settings'],
    ['POST', '/api/content/purge'],
    ['POST', '/api/content/sync/import'],
    ['POST', '/api/test/reset'],
    ['GET', '/api/uep/admin/users'],
    ['PUT', '/api/uep/admin/users/1'],
    ['POST', '/api/uep/admin/users/1/restore'],
    ['GET', '/api/auth/me'],
    // 頁面版本紀錄：沒有硬刪除單版、沒有整頁寫入式更新、id 必須是數字
    ['DELETE', '/api/page-versions/12'],
    ['PUT', '/api/page-versions/12'],
    ['PATCH', '/api/page-versions'],
    ['GET', '/api/page-versions/abc'],
    ['GET', '/api/page-versions/12/restore'],
    ['POST', '/api/page-versions/12'],
    ['POST', '/api/page-versions/12/restore/x'],
  ])('拒絕 %s %s', (method, path) => {
    expect(isLobbyRouteAllowed(method, path)).toBe(false);
  });
});

describe('isLobbyToken', () => {
  it('未設定 LOBBY_TOKEN 時不成立', () => {
    const e = lobbyEnv({ LOBBY_TOKEN: undefined });
    expect(isLobbyToken(req('/', { token: LOBBY }), e)).toBe(false);
  });

  it('LOBBY_TOKEN 與 API_TOKEN 相同時視為設定錯誤，不成立', () => {
    const e = lobbyEnv({ LOBBY_TOKEN: API });
    expect(isLobbyToken(req('/', { token: API }), e)).toBe(false);
  });

  it('權杖不符時不成立', () => {
    expect(isLobbyToken(req('/', { token: 'nope' }), lobbyEnv())).toBe(false);
    expect(isLobbyToken(req('/'), lobbyEnv())).toBe(false);
  });

  it('requireJwtOrApiToken 回傳大廳的合成身分', async () => {
    const payload = await requireJwtOrApiToken(
      req('/', { token: LOBBY }),
      lobbyEnv()
    );
    expect(payload?.sub).toBe('lobby');
  });
});

describe('LOBBY_TOKEN 端到端', () => {
  it('可新增並讀回主站更新', async () => {
    const e = lobbyEnv();
    const put = await worker.fetch(
      putJson('/api/root/updates/lobby-e2e', updateBody, LOBBY),
      e,
      ctx
    );
    expect(put.ok).toBe(true);

    const get = await worker.fetch(
      req('/api/root/updates/lobby-e2e', { token: LOBBY }),
      e,
      ctx
    );
    expect(get.status).toBe(200);
    const json = (await get.json()) as { data?: { titleZh?: string } };
    expect(json.data?.titleZh).toBe('大廳測試');
  });

  it('白名單外的寫入回 403', async () => {
    const e = lobbyEnv();
    const cases: Request[] = [
      req('/api/assets/deleted/purge', { method: 'POST', token: LOBBY }),
      req('/api/interlink/reindex', { method: 'POST', token: LOBBY }),
      req('/api/content/purge', { method: 'POST', token: LOBBY }),
      req('/api/test/reset', { method: 'POST', token: LOBBY }),
      req('/api/uep/admin/users', { token: LOBBY }),
    ];
    for (const r of cases) {
      const res = await worker.fetch(r, e, ctx);
      expect(res.status, `${r.method} ${new URL(r.url).pathname}`).toBe(403);
    }
  });

  it('可讀取旗標、設定與實體索引', async () => {
    const e = lobbyEnv();
    for (const path of [
      '/api/flags',
      '/api/flags/audit',
      '/api/settings',
      '/api/concepts/entity-index',
      '/api/interlink/keys',
    ]) {
      const res = await worker.fetch(req(path, { token: LOBBY }), e, ctx);
      expect(res.status, path).toBe(200);
    }
  });

  it('可新增並刪除旗標', async () => {
    const e = lobbyEnv();
    const created = await worker.fetch(
      req('/api/flags', {
        method: 'POST',
        token: LOBBY,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'lobby-e2e-flag', label: '大廳測試旗標' }),
      }),
      e,
      ctx
    );
    expect(created.ok).toBe(true);
    const deleted = await worker.fetch(
      req('/api/flags/lobby-e2e-flag', { method: 'DELETE', token: LOBBY }),
      e,
      ctx
    );
    expect(deleted.ok).toBe(true);
  });

  it('可刪除資產（不存在的 key 也回成功）', async () => {
    const res = await worker.fetch(
      req('/api/assets/images/lobby-e2e-missing.png', {
        method: 'DELETE',
        token: LOBBY,
      }),
      lobbyEnv(),
      ctx
    );
    expect(res.ok).toBe(true);
  });

  it('可新增並讀回世界觀站頁面', async () => {
    const e = lobbyEnv();
    const put = await worker.fetch(
      putJson(
        '/api/content/storage/lobby-e2e',
        { title: '大廳測試頁', content: [] },
        LOBBY
      ),
      e,
      ctx
    );
    expect(put.ok).toBe(true);

    const get = await worker.fetch(
      req('/api/content/storage/lobby-e2e', { token: LOBBY }),
      e,
      ctx
    );
    expect(get.status).toBe(200);
    const json = (await get.json()) as { data?: { title?: string } };
    expect(json.data?.title).toBe('大廳測試頁');
  });

  it('可軟刪除世界觀站頁面與主站更新', async () => {
    const e = lobbyEnv();
    await worker.fetch(
      putJson('/api/content/storage/lobby-del', { title: '待刪' }, LOBBY),
      e,
      ctx
    );
    const delPage = await worker.fetch(
      req('/api/content/storage/lobby-del', { method: 'DELETE', token: LOBBY }),
      e,
      ctx
    );
    expect(delPage.ok).toBe(true);

    await worker.fetch(
      putJson('/api/root/updates/lobby-del', updateBody, LOBBY),
      e,
      ctx
    );
    const delUpdate = await worker.fetch(
      req('/api/root/updates/lobby-del', { method: 'DELETE', token: LOBBY }),
      e,
      ctx
    );
    expect(delUpdate.ok).toBe(true);
  });

  it('白名單外的讀取也回 403，不會降級成訪客', async () => {
    const res = await worker.fetch(
      req('/api/content/recent', { token: LOBBY }),
      lobbyEnv(),
      ctx
    );
    expect(res.status).toBe(403);
  });

  it('未設定 LOBBY_TOKEN 時同一把權杖寫入回 401', async () => {
    const res = await worker.fetch(
      putJson('/api/root/updates/lobby-off', updateBody, LOBBY),
      lobbyEnv({ LOBBY_TOKEN: undefined }),
      ctx
    );
    expect(res.status).toBe(401);
  });

  it('API_TOKEN 不受大廳白名單限制', async () => {
    const res = await worker.fetch(
      req('/api/content/sync/status', { token: API }),
      lobbyEnv(),
      ctx
    );
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });
});
