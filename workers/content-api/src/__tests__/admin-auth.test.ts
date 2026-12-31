import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { loginClientIpHeaders as rootHeaders } from '../../../../apps/root/src/lib/loginClientIp';
import { loginClientIpHeaders } from '../../../../apps/uep/src/lib/loginClientIp';
import { signJwt } from '../auth';
import worker from '../index';
import type { JwtPayload } from '../types';
import {
  adminClientIp,
  checkAdminLoginThrottle,
  normalizeIp,
} from '../uep-throttle';

/** 管理員登入節流與同步狀態端點的授權 */

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as ExecutionContext;

const PASSWORD = 'test-password';
const IP_A = '203.0.113.10';
const IP_B = '203.0.113.20';

function login(
  username: string,
  password: string,
  headers: Record<string, string> = {}
) {
  return worker.fetch(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4321',
        ...headers,
      },
      body: JSON.stringify({ username, password }),
    }),
    env,
    ctx
  );
}

const from = (ip: string) => ({ 'CF-Connecting-IP': ip });

async function fail(username: string, ip: string, times: number) {
  for (let i = 0; i < times; i++) {
    expect((await login(username, 'wrong', from(ip))).status).toBe(401);
  }
}

beforeAll(async () => {
  for (const username of ['boss', 'second']) {
    const res = await worker.fetch(
      new Request('http://localhost/api/auth/bootstrap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          password: PASSWORD,
          display_name: username,
        }),
      }),
      env,
      ctx
    );
    // bootstrap 只建第一個帳號，第二個直接複製雜湊
    if (!res.ok) {
      await env.CONTENT_DB.prepare(
        `INSERT INTO admin_users (username, password_hash, role, display_name, is_active, created_at, updated_at)
         SELECT ?, password_hash, role, ?, is_active, created_at, updated_at
         FROM admin_users WHERE username = 'boss'`
      )
        .bind(username, username)
        .run();
    }
  }
});

beforeEach(async () => {
  await env.CONTENT_DB.prepare('DELETE FROM uep_auth_throttle').run();
});

describe('管理員登入節流', () => {
  it('達上限回 429，帶 Retry-After 與訊息，正確密碼也不放行', async () => {
    await fail('boss', IP_A, 5);
    const res = await login('boss', PASSWORD, from(IP_A));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('嘗試次數過多');
  });

  it('不同 IP 與不同帳號互不影響', async () => {
    await fail('boss', IP_A, 5);
    expect((await login('boss', 'wrong', from(IP_A))).status).toBe(429);
    expect((await login('boss', PASSWORD, from(IP_B))).status).toBe(200);
    expect((await login('second', PASSWORD, from(IP_A))).status).toBe(200);
  });

  it('成功登入後清掉 IP＋帳號桶', async () => {
    await fail('boss', IP_A, 4);
    expect((await login('boss', PASSWORD, from(IP_A))).status).toBe(200);
    await fail('boss', IP_A, 5);
  });

  it('同一 IP 換帳號嘗試會撞到 IP 上限', async () => {
    const results = await Promise.all(
      Array.from({ length: 31 }, (_, i) =>
        login(`probe-${i}`, 'wrong', from(IP_A))
      )
    );
    expect(results.filter((r) => r.status === 429)).toHaveLength(1);
  });

  it('窗口過後自動解除，期間重試不會延長限制', async () => {
    const start = 1_000_000;
    const check = (now: number) =>
      checkAdminLoginThrottle(env.CONTENT_DB, IP_A, 'boss', now);
    for (let i = 0; i < 5; i++) {
      expect((await check(start)).limited).toBe(false);
    }
    expect((await check(start)).retryAfter).toBe(901);
    expect((await check(start + 899)).limited).toBe(true);
    expect((await check(start + 901)).limited).toBe(false);
  });

  it('登入頁簽章轉送的訪客 IP 各自計數', async () => {
    const forwarded = async (ip: string) => ({
      ...from('198.51.100.1'),
      ...(await loginClientIpHeaders(ip, env.JWT_SECRET)),
    });
    for (let i = 0; i < 5; i++) {
      await login('boss', 'wrong', await forwarded(IP_A));
    }
    expect((await login('boss', 'wrong', await forwarded(IP_A))).status).toBe(
      429
    );
    expect((await login('boss', PASSWORD, await forwarded(IP_B))).status).toBe(
      200
    );
  });

  it('簽章錯誤或過期的轉送 IP 不被採信', async () => {
    const stale = Math.floor(Date.now() / 1000) - 3600;
    const forged = [
      await loginClientIpHeaders('192.0.2.1', 'wrong-secret'),
      await loginClientIpHeaders('192.0.2.2', env.JWT_SECRET, stale),
    ];
    for (let i = 0; i < 5; i++) {
      await login('boss', 'wrong', { ...from(IP_A), ...forged[i % 2] });
    }
    const res = await login('boss', 'wrong', {
      ...from(IP_A),
      ...forged[0],
    });
    expect(res.status).toBe(429);
  });
});

describe('管理員登入節流：IP 總桶', () => {
  it('成功登入不會重置 IP 總上限', async () => {
    await fail('boss', IP_A, 4);
    for (let i = 0; i < 26; i++) {
      expect((await login('boss', PASSWORD, from(IP_A))).status).toBe(200);
    }
    expect((await login('boss', PASSWORD, from(IP_A))).status).toBe(429);
  });
});

describe('來源 IP 正規化', () => {
  it('IPv4 不變，IPv4-mapped 視同對應的 IPv4', () => {
    expect(normalizeIp(IP_A)).toBe(IP_A);
    expect(normalizeIp(`::ffff:${IP_A}`)).toBe(IP_A);
    expect(normalizeIp('::FFFF:CB00:710A')).toBe(IP_A);
  });

  it('IPv6 取 /64：展開 ::、忽略大小寫與 zone id', () => {
    const expected = '2001:db8:0:1::/64';
    for (const ip of [
      '2001:db8:0:1::1',
      '2001:0DB8:0000:0001:FFFF:ffff:ffff:ffff',
      '2001:db8:0:1:0:0:192.0.2.1',
      '2001:db8:0:1::1%eth0',
    ]) {
      expect(normalizeIp(ip)).toBe(expected);
    }
    expect(normalizeIp('2001:db8:0:2::1')).toBe('2001:db8:0:2::/64');
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(normalizeIp('::1')).toBe('0:0:0:0::/64');
  });

  it('不合法的字串回 null', () => {
    for (const ip of [
      '',
      'unknown',
      '256.0.0.1',
      '1.2.3',
      '1:2:3',
      '::1]/x',
      `${IP_A}, ${IP_B}`,
    ]) {
      expect(normalizeIp(ip)).toBeNull();
    }
  });

  it('同一 /64 換位址落在同一桶，不同 /64 分開', async () => {
    for (let i = 1; i <= 5; i++) await fail('boss', `2001:db8:0:1::${i}`, 1);
    const same = await login('boss', PASSWORD, from('2001:db8:0:1:ab::9'));
    expect(same.status).toBe(429);
    const other = await login('boss', PASSWORD, from('2001:db8:0:2::1'));
    expect(other.status).toBe(200);
  });
});

describe('轉送標頭的簽章', () => {
  const now = 1_700_000_000;
  const resolve = (headers: Record<string, string>) =>
    adminClientIp(
      new Request('http://localhost/', {
        headers: { ...from('198.51.100.1'), ...headers },
      }),
      env.JWT_SECRET!,
      now
    );

  it('兩站簽出的標頭相同，且 Worker 都採信（IPv6 同樣取 /64）', async () => {
    for (const ip of [IP_A, '2001:db8:0:1::1']) {
      const fromRoot = await rootHeaders(ip, env.JWT_SECRET, now);
      const fromUep = await loginClientIpHeaders(ip, env.JWT_SECRET, now);
      expect(fromRoot).toEqual(fromUep);
      expect(await resolve(fromRoot)).toBe(normalizeIp(ip));
    }
  });

  it('不合法的 IP 兩站都不簽', async () => {
    for (const sign of [rootHeaders, loginClientIpHeaders]) {
      expect(await sign('unknown', env.JWT_SECRET, now)).toEqual({});
      expect(await sign('::1]/x', env.JWT_SECRET, now)).toEqual({});
    }
  });

  it('驗不過時退回連線來源並警告，且不印出簽章與密鑰', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const headers = await rootHeaders(IP_A, 'wrong-secret', now);
    expect(await resolve(headers)).toBe('198.51.100.1');
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0].join(' ');
    expect(message).not.toContain(headers['X-Eternity-Client-IP-Signature']);
    expect(message).not.toContain(env.JWT_SECRET!);

    warn.mockClear();
    expect(await resolve({})).toBe('198.51.100.1');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('管理員登入請求驗證', () => {
  const post = (body: string) =>
    worker.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...from(IP_A) },
        body,
      }),
      env,
      ctx
    );

  it.each([
    ['body 為 null', 'null'],
    ['body 不是 JSON', '{'],
    ['body 不是物件', '"boss"'],
    ['username 是數字', JSON.stringify({ username: 1, password: 'x' })],
    ['username 是 null', JSON.stringify({ username: null, password: 'x' })],
    [
      'username 超長',
      JSON.stringify({ username: 'a'.repeat(129), password: 'x' }),
    ],
  ])('%s 回 400 且不寫節流桶', async (_label, body) => {
    expect((await post(body)).status).toBe(400);
    const row = await env.CONTENT_DB.prepare(
      'SELECT COUNT(*) AS n FROM uep_auth_throttle'
    ).first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

describe('GET /api/content/sync/status 授權', () => {
  async function status(token?: string) {
    return worker.fetch(
      new Request('http://localhost/api/content/sync/status', {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      { ...env, API_TOKEN: 'cli-token' },
      ctx
    );
  }

  const tokenFor = (role: JwtPayload['role']) =>
    signJwt(
      {
        sub: 'x',
        role,
        display_name: 'x',
        iat: 0,
        exp: Math.floor(Date.now() / 1000) + 600,
        jti: 'x',
      },
      env.JWT_SECRET!
    );

  it('匿名與讀者 token 回 401', async () => {
    expect((await status()).status).toBe(401);
    expect((await status(await tokenFor('reader'))).status).toBe(401);
  });

  it('admin JWT 與 API_TOKEN 回 200', async () => {
    expect((await status(await tokenFor('super_admin'))).status).toBe(200);
    expect((await status('cli-token')).status).toBe(200);
  });
});
