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
  ])('允許 %s %s', (method, path) => {
    expect(isLobbyRouteAllowed(method, path)).toBe(true);
  });

  it.each([
    ['DELETE', '/api/root/updates/lobby-1'],
    ['POST', '/api/root/updates'],
    ['PUT', '/api/root/updates/a/b'],
    ['PUT', '/api/root/updates/'],
    ['POST', '/api/root/assets'],
    ['DELETE', '/api/root/assets/batch'],
    ['GET', '/api/root/assets'],
    ['DELETE', '/api/content/history/chapter-1'],
    ['POST', '/api/content/history/chapter-1'],
    ['PUT', '/api/content/history'],
    ['PUT', '/api/content/portal/x'],
    ['GET', '/api/content/recent'],
    ['GET', '/api/content/sync/status'],
    ['PUT', '/api/homepage/history'],
    ['POST', '/api/flags'],
    ['POST', '/api/assets'],
    ['POST', '/api/content/purge'],
    ['POST', '/api/content/sync/import'],
    ['POST', '/api/test/reset'],
    ['GET', '/api/uep/admin/users'],
    ['PUT', '/api/settings'],
    ['GET', '/api/auth/me'],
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
      req('/api/root/updates/lobby-e2e', { method: 'DELETE', token: LOBBY }),
      req('/api/content/history/lobby-e2e', { method: 'DELETE', token: LOBBY }),
      req('/api/content/purge', { method: 'POST', token: LOBBY }),
      req('/api/test/reset', { method: 'POST', token: LOBBY }),
      req('/api/root/assets', { method: 'POST', token: LOBBY }),
    ];
    for (const r of cases) {
      const res = await worker.fetch(r, e, ctx);
      expect(res.status, `${r.method} ${new URL(r.url).pathname}`).toBe(403);
    }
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
      req('/api/root/updates/lobby-e2e', { method: 'DELETE', token: API }),
      lobbyEnv(),
      ctx
    );
    expect(res.status).not.toBe(403);
    expect(res.status).not.toBe(401);
  });
});
