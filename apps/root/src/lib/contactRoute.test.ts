/* global RequestInit */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '../pages/api/contact.json';

const VALID = {
  name: '訪客',
  email: 'visitor@example.test',
  subject: '主旨',
  message: '<p>內容</p>',
  turnstileToken: 'token',
};

type RouteContext = Parameters<typeof POST>[0];

const KEYS = { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret' };

function send(
  body: Record<string, unknown>,
  keys: Record<string, string> = KEYS
) {
  return POST({
    request: new Request('https://example.test/api/contact.json', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.5' },
      body: JSON.stringify(body),
    }),
    locals: {
      runtime: {
        env: { RESEND_API_KEY: 'resend-key', ...keys },
      },
    },
  } as unknown as RouteContext);
}

function stubFetch(success: boolean) {
  const fetchMock = vi.fn(
    async (input: string | URL | Request, _init?: RequestInit) =>
      String(input).includes('siteverify')
        ? new Response(
            JSON.stringify({
              success,
              action: 'contact',
              hostname: 'example.test',
            })
          )
        : new Response('{}')
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const urls = (fetchMock: ReturnType<typeof stubFetch>) =>
  fetchMock.mock.calls.map(([input]) => String(input));

describe('POST /api/contact.json 的人機驗證', () => {
  beforeEach(() => {
    // 開發模式會在寄信前就返回，需關閉才能觀察是否呼叫寄信服務
    vi.stubEnv('DEV', false);
    vi.stubEnv('TURNSTILE_SITE_KEY', '');
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('驗證通過後才寄信', async () => {
    const fetchMock = stubFetch(true);
    const response = await send(VALID);
    expect(response.status).toBe(200);
    expect(urls(fetchMock)).toEqual([
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      'https://api.resend.com/emails',
    ]);
    const verifyBody = fetchMock.mock.calls[0][1]?.body as string;
    expect(new URLSearchParams(verifyBody).get('remoteip')).toBe('203.0.113.5');
  });

  it('只設定 secret 時不要求 token，照常寄信', async () => {
    const fetchMock = stubFetch(true);
    const response = await send(
      { ...VALID, turnstileToken: undefined },
      { TURNSTILE_SECRET_KEY: 'secret' }
    );
    expect(response.status).toBe(200);
    expect(urls(fetchMock)).toEqual(['https://api.resend.com/emails']);
  });

  it('驗證失敗回 403 且不寄信', async () => {
    const fetchMock = stubFetch(false);
    const response = await send(VALID);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: 'VERIFICATION_FAILED',
    });
    expect(urls(fetchMock)).toHaveLength(1);
  });

  it('缺少 token 回 400 且不呼叫任何外部服務', async () => {
    const fetchMock = stubFetch(true);
    const response = await send({ ...VALID, turnstileToken: undefined });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: 'VERIFICATION_REQUIRED',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('欄位不合格時不消耗 token', async () => {
    const fetchMock = stubFetch(true);
    const response = await send({ ...VALID, email: 'not-an-email' });
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
