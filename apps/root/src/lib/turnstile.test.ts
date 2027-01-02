/* global AbortSignal */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getTurnstileConfig, verifyTurnstile } from './turnstile';

const config = { siteKey: 'site', secretKey: 'secret' };
const success = { success: true, action: 'contact', hostname: 'example.test' };

function fakeFetch(body: unknown, status = 200) {
  return vi.fn<typeof fetch>(
    async () =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
      })
  );
}

function verify(
  overrides: Partial<Parameters<typeof verifyTurnstile>[0]> = {}
): ReturnType<typeof verifyTurnstile> {
  return verifyTurnstile({
    config,
    token: 'token',
    remoteIp: '203.0.113.5',
    hostname: 'example.test',
    fetchFn: fakeFetch(success),
    ...overrides,
  });
}

beforeEach(() => {
  vi.stubEnv('TURNSTILE_SITE_KEY', '');
  vi.stubEnv('TURNSTILE_SECRET_KEY', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('getTurnstileConfig', () => {
  it('兩個 key 都有才啟用', () => {
    expect(
      getTurnstileConfig({
        TURNSTILE_SITE_KEY: 'site',
        TURNSTILE_SECRET_KEY: 'secret',
      })
    ).toEqual(config);
  });

  it.each([
    ['都沒有', undefined],
    ['只有 site key', { TURNSTILE_SITE_KEY: 'site' }],
    ['只有 secret', { TURNSTILE_SECRET_KEY: 'secret' }],
    [
      '其中一個是空白',
      { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: '  ' },
    ],
  ])('%s視為未啟用', (_label, env) => {
    expect(getTurnstileConfig(env)).toBeNull();
  });

  it('runtime env 沒有時讀 import.meta.env', () => {
    vi.stubEnv('TURNSTILE_SITE_KEY', 'site');
    vi.stubEnv('TURNSTILE_SECRET_KEY', 'secret');
    expect(getTurnstileConfig(undefined)).toEqual(config);
  });
});

describe('verifyTurnstile', () => {
  it('未啟用時放行且不呼叫 siteverify', async () => {
    const fetchFn = fakeFetch(success);
    await expect(
      verify({ config: null, token: undefined, fetchFn })
    ).resolves.toBe('passed');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ['缺少', undefined],
    ['空字串', ''],
    ['非字串', 123],
    ['超過 2048 字元', 'a'.repeat(2049)],
  ])('token %s時拒絕且不呼叫 siteverify', async (_label, token) => {
    const fetchFn = fakeFetch(success);
    await expect(verify({ token, fetchFn })).resolves.toBe(
      'VERIFICATION_REQUIRED'
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('2048 字元的 token 仍會送驗', async () => {
    await expect(verify({ token: 'a'.repeat(2048) })).resolves.toBe('passed');
  });

  it('送出正確的請求內容', async () => {
    const fetchFn = fakeFetch(success);
    await expect(verify({ fetchFn })).resolves.toBe('passed');
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify'
    );
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(
      Object.fromEntries(new URLSearchParams(init?.body as string))
    ).toEqual({
      secret: 'secret',
      response: 'token',
      remoteip: '203.0.113.5',
    });
  });

  it('沒有來源 IP 時不帶 remoteip', async () => {
    const fetchFn = fakeFetch(success);
    await verify({ remoteIp: null, fetchFn });
    const body = fetchFn.mock.calls[0][1]?.body as string;
    expect(new URLSearchParams(body).has('remoteip')).toBe(false);
  });

  it.each([
    ['success 為 false', { ...success, success: false }, 200],
    ['success 是字串 true', { ...success, success: 'true' }, 200],
    ['success 是數字 1', { ...success, success: 1 }, 200],
    ['action 不符', { ...success, action: 'login' }, 200],
    ['hostname 不符', { ...success, hostname: 'evil.test' }, 200],
    ['非 2xx', success, 500],
    ['JSON 壞掉', '{oops', 200],
    ['回應是 null', 'null', 200],
  ])('%s時拒絕', async (_label, body, status) => {
    await expect(verify({ fetchFn: fakeFetch(body, status) })).resolves.toBe(
      'VERIFICATION_FAILED'
    );
  });

  it('fetch 丟錯時拒絕', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new TypeError('network');
    });
    await expect(verify({ fetchFn })).resolves.toBe('VERIFICATION_FAILED');
  });

  it('逾時後中止請求並拒絕', async () => {
    const fetchFn = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(init.signal?.reason)
          );
        })
    );
    await expect(verify({ fetchFn, timeoutMs: 20 })).resolves.toBe(
      'VERIFICATION_FAILED'
    );
    expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
});
