/* eslint-disable no-undef */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UPSTREAM_TIMEOUT_MS } from '../../lib/loreVault/server';
import * as logRoute from '../api/lore-vault/login-log';
import * as unlockRoute from '../api/lore-vault/unlock';

const SECRET = 'fake-jwt-secret';
const TOKEN = 'fake-eternity-token-0123456789';
const UPSTREAM = 'https://vault.example';
const ORIGIN = 'https://docs.example';
const TEST_WORKER = 'https://eternity-content-api-test.ptyc4076.workers.dev';
const ENV = {
  JWT_SECRET: SECRET,
  LORE_VAULT_ADMIN_URL: `${UPSTREAM}/`,
  LORE_VAULT_ETERNITY_TOKEN: TOKEN,
};
const LOCK = {
  locked: true,
  locked_at: '2027-01-01T04:00:00.000Z',
  failures: 3,
  failure_day: '2027-01-01',
  remaining: 0,
  max_failures: 3,
};
const ITEM = {
  seq: 7,
  at: '2027-01-01T04:00:00.000Z',
  ip: '192.0.2.10',
  username: 'intruder',
  result: 'bad_credentials',
};

const b64 = (data: string | ArrayBuffer) =>
  Buffer.from(data as ArrayBuffer).toString('base64url');

async function jwt(
  claims: Record<string, unknown> = {},
  secret = SECRET
): Promise<string> {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(
    JSON.stringify({
      sub: 'tester',
      role: 'super_admin',
      exp: Math.floor(Date.now() / 1000) + 600,
      ...claims,
    })
  );
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${head}.${body}`)
  );
  return `${head}.${body}.${b64(sig)}`;
}

interface Options {
  token?: string | null;
  cookies?: Record<string, string>;
  env?: Record<string, string | undefined>;
  headers?: Record<string, string>;
  method?: string;
  body?: string;
  /** 取代整個 locals；本機 dev server 沒有 runtime */
  locals?: Record<string, unknown>;
}

const routes = { 'login-log': logRoute, unlock: unlockRoute };

async function call(action: keyof typeof routes, options: Options = {}) {
  const token = options.token === undefined ? await jwt() : options.token;
  const cookies: Record<string, string> = {
    ...(token ? { 'uep-admin-jwt': token } : {}),
    ...options.cookies,
  };
  const url = new URL(`${ORIGIN}/api/lore-vault/${action}`);
  const method = options.method ?? 'POST';
  const context = {
    url,
    params: {},
    locals: options.locals ?? { runtime: { env: { ...ENV, ...options.env } } },
    request: new Request(url, {
      method,
      headers: options.headers ?? {
        Origin: ORIGIN,
        'Content-Type': 'application/json',
      },
      body: method === 'GET' ? undefined : (options.body ?? '{}'),
    }),
    cookies: {
      get: (name: string) =>
        cookies[name] ? { value: cookies[name] } : undefined,
    },
  } as unknown as Parameters<typeof logRoute.POST>[0];
  const handler = method === 'POST' ? routes[action].POST : routes[action].ALL;
  const res = await handler(context);
  const text = await res.text();
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(text).not.toContain(TOKEN);
  return { status: res.status, json: JSON.parse(text), text };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) =>
    url.endsWith('/v1/ui_unlock')
      ? json({ was_locked: true, before: LOCK, lock: LOCK, extra: 'x' })
      : json({ lock: LOCK, items: [{ ...ITEM, extra: 'x' }], has_more: false })
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const ACTIONS = ['login-log', 'unlock'] as const;

describe.each(ACTIONS)('/api/lore-vault/%s 的拒絕', (action) => {
  async function rejects(options: Options, status: number, code: string) {
    const res = await call(action, options);
    expect([res.status, res.json.error.code]).toEqual([status, code]);
    expect(fetchMock).not.toHaveBeenCalled();
  }

  it('匿名', async () => {
    await rejects({ token: null }, 401, 'unauthenticated');
  });

  it('只帶 Authorization 標頭不算登入', async () => {
    await rejects(
      {
        token: null,
        headers: {
          Origin: ORIGIN,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${await jwt()}`,
        },
      },
      401,
      'unauthenticated'
    );
  });

  it('簽章不符或過期的 JWT', async () => {
    await rejects(
      { token: await jwt({}, 'other-secret') },
      401,
      'unauthenticated'
    );
    await rejects({ token: await jwt({ exp: 1 }) }, 401, 'unauthenticated');
  });

  it.each(['reader', 'editor', 'admin', undefined])('角色 %s', async (role) => {
    await rejects({ token: await jwt({ role }) }, 403, 'forbidden');
  });

  it('缺 Origin 或跨站', async () => {
    await rejects(
      { headers: { 'Content-Type': 'application/json' } },
      403,
      'cross_origin'
    );
    await rejects(
      {
        headers: {
          Origin: 'https://evil.example',
          'Content-Type': 'application/json',
        },
      },
      403,
      'cross_origin'
    );
  });

  it('非 JSON', async () => {
    await rejects(
      { headers: { Origin: ORIGIN, 'Content-Type': 'text/plain' } },
      415,
      'unsupported_media_type'
    );
    await rejects({ body: 'not json' }, 400, 'invalid_request');
    await rejects({ body: '[]' }, 400, 'invalid_request');
  });

  it('GET 不受理', async () => {
    await rejects({ method: 'GET' }, 405, 'method_not_allowed');
  });

  it.each([
    { LORE_VAULT_ADMIN_URL: '' },
    { LORE_VAULT_ETERNITY_TOKEN: '' },
    { LORE_VAULT_ADMIN_URL: 'http://vault.example' },
    { LORE_VAULT_ADMIN_URL: 'not a url' },
    { LORE_VAULT_ADMIN_URL: 'https://user:pw@vault.example' },
    { LORE_VAULT_ADMIN_URL: 'https://user@vault.example' },
    { LORE_VAULT_ADMIN_URL: 'http://localhost.evil.example' },
    { LORE_VAULT_ADMIN_URL: 'http://127.0.0.1.evil.example' },
    { LORE_VAULT_ADMIN_URL: 'https://vault.example/?x=1' },
    { LORE_VAULT_ADMIN_URL: 'https://vault.example/#a' },
    { LORE_VAULT_ADMIN_URL: 'https://vault.example/?' },
    { LORE_VAULT_ADMIN_URL: 'https://vault.example#' },
    { LORE_VAULT_ADMIN_URL: 'https://vault.example/prefix' },
    { LORE_VAULT_ACCESS_CLIENT_ID: 'only-id' },
  ])('未設定或設定無效 %o', async (env) => {
    await rejects({ env }, 503, 'not_configured');
  });

  it.each([123, ['tester'], null, undefined])(
    'JWT 的 sub 不是字串 %j',
    async (sub) => {
      await rejects({ token: await jwt({ sub }) }, 403, 'forbidden');
    }
  );

  it('匿名者探不到設定狀態', async () => {
    await rejects(
      { token: null, env: { LORE_VAULT_ETERNITY_TOKEN: '' } },
      401,
      'unauthenticated'
    );
  });

  it('DEV 免登入（沒有 JWT）', async () => {
    vi.stubEnv('DEV', true);
    await rejects({ token: null }, 401, 'unauthenticated');
  });

  it('缺 JWT_SECRET', async () => {
    vi.stubEnv('JWT_SECRET', '');
    await rejects({ env: { JWT_SECRET: '' } }, 500, 'server_misconfigured');
  });
});

describe.each(ACTIONS)('本機 DEV（沒有 runtime） %s', (action) => {
  const locals = {
    user: { username: 'dev', role: 'super_admin', displayName: 'Developer' },
  };

  function stubDotEnv() {
    vi.stubEnv('DEV', true);
    vi.stubEnv('JWT_SECRET', SECRET);
    vi.stubEnv('LORE_VAULT_ADMIN_URL', UPSTREAM);
    vi.stubEnv('LORE_VAULT_ETERNITY_TOKEN', TOKEN);
  }

  it('什麼都沒設時拒絕', async () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('JWT_SECRET', '');
    const res = await call(action, { token: null, locals });
    expect(res.json.error.code).toBe('server_misconfigured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('設定齊全但只有免登入身分時拒絕', async () => {
    stubDotEnv();
    const res = await call(action, { token: null, locals });
    expect(res.json.error.code).toBe('unauthenticated');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('真的登入後讀得到 .env 的設定', async () => {
    stubDotEnv();
    const res = await call(action, { locals });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('解鎖', () => {
  const sent = () => {
    const [url, init] = fetchMock.mock.calls[0];
    return {
      url,
      init,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body),
    };
  };

  it('位址、Bearer 與 operator 由伺服器決定', async () => {
    const res = await call('unlock', { token: await jwt({ sub: '管理員甲' }) });
    expect(res.json).toEqual({
      ok: true,
      data: { was_locked: true, lock: LOCK },
    });
    const { url, init, headers, body } = sent();
    expect(url).toBe(`${UPSTREAM}/v1/ui_unlock`);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(Object.keys(headers).sort()).toEqual([
      'Accept',
      'Authorization',
      'Content-Type',
    ]);
    expect(body).toEqual({ operator: '管理員甲' });
  });

  it('設了 Access 憑證才帶 Access 標頭', async () => {
    await call('unlock', {
      env: {
        LORE_VAULT_ACCESS_CLIENT_ID: 'fake-id',
        LORE_VAULT_ACCESS_CLIENT_SECRET: 'fake-secret',
      },
    });
    expect(sent().headers['CF-Access-Client-Id']).toBe('fake-id');
    expect(sent().headers['CF-Access-Client-Secret']).toBe('fake-secret');
  });

  it.each(['{"operator":"someone-else"}', '{"extra":1}'])(
    '拒絕前端帶的欄位 %#',
    async (body) => {
      const res = await call('unlock', { body });
      expect(res.json.error.code).toBe('invalid_request');
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    '',
    'a b',
    'a\u3000b',
    'a\u200bb',
    'a\u202eb',
    'a\nb',
    'x'.repeat(56),
  ])('帳號不符操作者限制時拒絕 %j', async (sub) => {
    const res = await call('unlock', { token: await jwt({ sub }) });
    expect(res.json.error.code).toBe('invalid_operator');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('55 個字元（含補充平面）不截斷', async () => {
    const sub = '𠮷'.repeat(55);
    await call('unlock', { token: await jwt({ sub }) });
    expect(sent().body.operator).toBe(sub);
  });

  it('Test Mode cookie 下拒絕', async () => {
    const res = await call('unlock', {
      cookies: { 'uep-test-api-url': encodeURIComponent(TEST_WORKER) },
    });
    expect([res.status, res.json.error.code]).toEqual([403, 'test_mode']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('建置指向 test worker 時拒絕', async () => {
    vi.stubEnv('PUBLIC_CONTENT_API_URL', TEST_WORKER);
    const res = await call('unlock');
    expect(res.json.error.code).toBe('test_mode');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('查詢', () => {
  it('只送允許的欄位，回應只留需要的欄位', async () => {
    const res = await call('login-log', {
      body: '{"limit":20,"before_seq":9,"result":["unlock","locked"]}',
    });
    expect(res.json).toEqual({
      ok: true,
      data: { lock: LOCK, items: [ITEM], has_more: false, testMode: false },
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${UPSTREAM}/v1/ui_login_log`);
    expect(JSON.parse(init.body)).toEqual({
      limit: 20,
      before_seq: 9,
      result: ['unlock', 'locked'],
    });
  });

  it('body 超過上限時拒絕（欄位本身都合法）', async () => {
    const res = await call('login-log', {
      body: `{"limit":20,${' '.repeat(3000)}"result":["unlock"]}`,
    });
    expect(res.json.error.code).toBe('invalid_request');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['http://localhost:5056', 'http://127.0.0.1:5056/'])(
    '回送位址可用 http：%s',
    async (url) => {
      await call('login-log', { env: { LORE_VAULT_ADMIN_URL: url } });
      expect(fetchMock.mock.calls[0][0]).toBe(
        `${url.replace(/\/$/, '')}/v1/ui_login_log`
      );
    }
  );

  it('沒有篩選時不送 result 與 before_seq', async () => {
    await call('login-log');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ limit: 50 });
  });

  it('Test Mode 下可以查詢並標示', async () => {
    const res = await call('login-log', {
      cookies: { 'uep-test-api-url': TEST_WORKER },
    });
    expect(res.json.data.testMode).toBe(true);
  });

  it('主機指令解鎖的紀錄沒有帳號', async () => {
    const row = { ...ITEM, ip: 'cli', username: null, result: 'unlock' };
    fetchMock.mockResolvedValue(
      json({
        lock: { ...LOCK, locked_at: null, failure_day: null },
        items: [row],
        has_more: true,
      })
    );
    const res = await call('login-log');
    expect(res.json.data.items).toEqual([row]);
  });

  it.each([
    '{"limit":0}',
    '{"limit":101}',
    '{"limit":"50"}',
    '{"before_seq":0}',
    '{"before_seq":1.5}',
    '{"result":[]}',
    '{"result":"unlock"}',
    '{"result":["nope"]}',
    '{"since":"2027-01-01T00:00:00Z"}',
    '{"operator":"a"}',
  ])('拒絕 %s', async (body) => {
    const res = await call('login-log', { body });
    expect(res.json.error.code).toBe('invalid_request');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('上游回應的轉換', () => {
  const leak = { error: { code: 'x', message: `leak ${TOKEN}` } };

  it.each([
    ['401', () => json(leak, 401), 502, 'upstream_auth'],
    [
      '403 HTML',
      () => new Response('<html>', { status: 403 }),
      502,
      'upstream_auth',
    ],
    [
      'Access 轉址',
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://login.example' },
        }),
      502,
      'upstream_auth',
    ],
    ['422', () => json({ detail: [leak] }, 422), 502, 'upstream_error'],
    ['500', () => json(leak, 500), 502, 'upstream_error'],
    ['404', () => json(leak, 404), 502, 'upstream_not_found'],
    [
      '內文過大',
      () =>
        json({
          lock: LOCK,
          items: [],
          has_more: false,
          pad: 'x'.repeat(1024 * 1024),
        }),
      502,
      'upstream_invalid',
    ],
    [
      '530',
      () => new Response('x', { status: 530 }),
      502,
      'upstream_unreachable',
    ],
    ['非 JSON', () => new Response('<html>'), 502, 'upstream_invalid'],
    [
      '形狀不符',
      () => json({ lock: null, items: [] }),
      502,
      'upstream_invalid',
    ],
    [
      '紀錄缺欄位',
      () => json({ lock: LOCK, items: [{ seq: 1 }], has_more: false }),
      502,
      'upstream_invalid',
    ],
  ])('%s', async (_name, response, status, code) => {
    fetchMock.mockResolvedValue(response());
    const res = await call('login-log');
    expect([res.status, res.json]).toEqual([
      status,
      { ok: false, error: { code } },
    ]);
    expect(res.text).not.toContain('leak');
  });

  it.each(['unlock_rate_limited', 'unlock_daily_limit_reached'])(
    '429 %s 帶出等待秒數',
    async (code) => {
      fetchMock.mockResolvedValue(
        json({ error: { code, message: 'x', retry_after: 800 } }, 429)
      );
      const res = await call('unlock');
      expect([res.status, res.json.error]).toEqual([
        429,
        { code, retryAfter: 800 },
      ]);
    }
  );

  const forbidden = (code: string) =>
    json({ error: { code, message: `leak ${TOKEN}` } }, 403);

  it('停用遠端解鎖的 403 另外分類', async () => {
    fetchMock.mockResolvedValue(forbidden('unlock_remote_disabled'));
    const res = await call('unlock');
    expect([res.status, res.json]).toEqual([
      403,
      { ok: false, error: { code: 'unlock_remote_disabled' } },
    ]);
  });

  it.each([
    ['eternity_token_required', () => forbidden('eternity_token_required')],
    [
      'eternity_endpoint_forbidden',
      () => forbidden('eternity_endpoint_forbidden'),
    ],
    ['Access 的 HTML', () => new Response('<html>', { status: 403 })],
    ['空內文', () => new Response(null, { status: 403 })],
    ['JSON null', () => json(null, 403)],
  ])('解鎖的其他 403 仍是設定問題：%s', async (_name, response) => {
    fetchMock.mockResolvedValue(response());
    const res = await call('unlock');
    expect([res.status, res.json.error]).toEqual([
      502,
      { code: 'upstream_auth' },
    ]);
  });

  it('查詢端點的 403 不分流', async () => {
    fetchMock.mockResolvedValue(forbidden('unlock_remote_disabled'));
    const res = await call('login-log');
    expect(res.json.error).toEqual({ code: 'upstream_auth' });
  });

  it('不認得的 429 不透傳錯誤碼', async () => {
    fetchMock.mockResolvedValue(new Response('slow down', { status: 429 }));
    const res = await call('unlock');
    expect(res.json.error).toEqual({ code: 'upstream_rate_limited' });
  });

  it('連線失敗不回傳原始訊息', async () => {
    fetchMock.mockRejectedValue(new Error(`leak ${TOKEN}`));
    const res = await call('login-log');
    expect(res.json.error).toEqual({ code: 'upstream_unreachable' });
  });

  it('逾時', async () => {
    const token = await jwt();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let started: () => void;
    const reached = new Promise<void>((resolve) => (started = resolve));
    fetchMock.mockImplementation(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
          started();
        })
    );
    const pending = call('unlock', { token });
    await reached;
    await vi.advanceTimersByTimeAsync(UPSTREAM_TIMEOUT_MS);
    const res = await pending;
    expect([res.status, res.json.error.code]).toEqual([
      504,
      'upstream_timeout',
    ]);
  });
});
