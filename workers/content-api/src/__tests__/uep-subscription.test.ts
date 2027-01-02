import { env } from 'cloudflare:workers';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { signJwt } from '../auth';
import worker from '../index';
import { createMailer, type MailMessage } from '../mailer';
import type { Env } from '../types';
import {
  emailHash,
  handleSubscriptionRoutes,
  issueRejectToken,
  issueUnsubscribeToken,
  suppressEmail,
} from '../uep-subscription';
import {
  VERIFICATION_SITE_DAILY_LIMIT,
  VERIFICATION_SITE_KEY,
  SUBSCRIPTION_MAIL_ACCOUNT_DAILY_LIMIT,
  verificationRecipientKey,
} from '../uep-throttle';

/**
 * 更新通知訂閱：訂閱、驗證、取消、退訂、節流與寄信器。
 * 需要觀察寄出內容的測試直接呼叫路由函式並注入假寄信器。
 */

const testEnv = env as unknown as Env;
const db = () => testEnv.CONTENT_DB;
const ORIGIN = 'https://api.example.com';
const BASE = '/api/uep/subscription';

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as unknown as ExecutionContext;

interface Reply {
  status: number;
  headers: Headers;
  body: { ok: boolean; data?: any; error?: string };
}

interface CallInit {
  method?: string;
  token?: string;
  body?: unknown;
  raw?: string;
  contentType?: string;
  ip?: string;
  env?: Env;
}

let outbox: MailMessage[] = [];
let mailResult = true;
const fakeMailer = {
  async send(message: MailMessage) {
    outbox.push(message);
    return mailResult;
  },
};

function buildRequest(path: string, init: CallInit = {}) {
  const headers = new Headers({ Origin: 'http://localhost:4321' });
  if (init.token) headers.set('Authorization', `Bearer ${init.token}`);
  if (init.ip) headers.set('CF-Connecting-IP', init.ip);
  let body: string | undefined = init.raw;
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(init.body);
  }
  if (init.contentType) headers.set('Content-Type', init.contentType);
  return new Request(`${ORIGIN}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body,
  });
}

async function toReply(res: Response): Promise<Reply> {
  return {
    status: res.status,
    headers: res.headers,
    body: (await res.json()) as Reply['body'],
  };
}

/** 直接呼叫路由函式，寄出的信進 outbox */
async function call(path: string, init: CallInit = {}): Promise<Reply> {
  const request = buildRequest(path, init);
  const res = await handleSubscriptionRoutes(
    new URL(request.url).pathname,
    request.method,
    request,
    init.env ?? testEnv,
    {},
    fakeMailer
  );
  expect(res).not.toBeNull();
  return toReply(res!);
}

/** 經由整個 Worker */
async function callWorker(path: string, init: CallInit = {}) {
  return toReply(await worker.fetch(buildRequest(path, init), testEnv, ctx));
}

let sequence = 0;

async function register(email?: string) {
  const username = `reader-${++sequence}`;
  const res = await callWorker('/api/uep/auth/register', {
    method: 'POST',
    body: { username, password: 'test-password-123', email },
  });
  expect(res.status).toBe(201);
  const row = await db()
    .prepare('SELECT id FROM uep_users WHERE username = ?')
    .bind(username)
    .first<{ id: number }>();
  return { id: row!.id, token: res.body.data.token as string };
}

const subscribe = (token: string, email: string, init: CallInit = {}) =>
  call(BASE, { method: 'POST', token, body: { email }, ...init });

const verify = (token: string) =>
  call(`${BASE}/verify`, { method: 'POST', body: { token } });

const row = (userId: number) =>
  db()
    .prepare('SELECT * FROM uep_subscriptions WHERE user_id = ?')
    .bind(userId)
    .first<Record<string, string | null>>();

const lastMail = () => outbox[outbox.length - 1];

const verifyTokenOf = (message: MailMessage) =>
  /\/subscription\/verify\?token=([A-Za-z0-9_-]+)/.exec(message.text)![1];

const unsubscribeUrlOf = (message: MailMessage) =>
  new URL(message.headers!['List-Unsubscribe'].slice(1, -1));

async function subscribedReader(email = 'reader@example.com') {
  const reader = await register();
  await subscribe(reader.token, email);
  const mail = lastMail();
  await verify(verifyTokenOf(mail));
  const unsubscribeToken = (await issueUnsubscribeToken(
    testEnv,
    reader.id,
    email
  ))!;
  return { ...reader, unsubscribeToken };
}

beforeEach(async () => {
  outbox = [];
  mailResult = true;
  // 訂閱、節流桶與抑制名單都以信箱互相影響，跨測試沿用同一地址時須清空
  await db().prepare('DELETE FROM uep_subscriptions').run();
  await db().prepare('DELETE FROM uep_auth_throttle').run();
  await db().prepare('DELETE FROM uep_mail_suppressions').run();
});

const suppression = async (email: string) =>
  db()
    .prepare('SELECT * FROM uep_mail_suppressions WHERE email_hash = ?')
    .bind(await emailHash(email))
    .first<{ email_hash: string; reason: string }>();

const unsubscribeByToken = (token: string) =>
  call(`${BASE}/unsubscribe`, { method: 'POST', body: { token } });

const rejectTokenOf = (message: MailMessage) =>
  unsubscribeUrlOf(message).searchParams.get('token')!;

const clearThrottle = () => db().prepare('DELETE FROM uep_auth_throttle').run();

const fillSiteQuota = (count = VERIFICATION_SITE_DAILY_LIMIT) =>
  db()
    .prepare(
      'INSERT OR REPLACE INTO uep_auth_throttle (bucket_key, count, window_start) VALUES (?, ?, ?)'
    )
    .bind(VERIFICATION_SITE_KEY, count, Math.floor(Date.now() / 1000))
    .run();

/** 在訂閱寫入（upsert）執行前插入另一個寫入，模擬檢查與寫入之間的併發 */
function envWithWriteRace(interfere: () => Promise<unknown>): Env {
  const real = db();
  const proxy = {
    prepare(sql: string) {
      const statement = real.prepare(sql);
      if (!sql.includes('INSERT INTO uep_subscriptions')) return statement;
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          return {
            run: async () => {
              await interfere();
              return bound.run();
            },
          };
        },
      };
    },
    batch: real.batch.bind(real),
  };
  return { ...testEnv, CONTENT_DB: proxy as unknown as D1Database };
}

const adminToken = () => {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: 'admin',
      role: 'super_admin',
      display_name: 'admin',
      iat: now,
      exp: now + 3600,
      jti: 'jti-admin',
    },
    testEnv.JWT_SECRET!
  );
};

const statusOf = async (token: string) =>
  (await call(BASE, { token })).body.data.status as string;

describe('訂閱與驗證', () => {
  it('訂閱→驗證→狀態為 active', async () => {
    const reader = await register('account@example.com');

    const before = await call(BASE, { token: reader.token });
    expect(before.body).toEqual({
      ok: true,
      data: {
        status: 'none',
        email: null,
        suggestedEmail: 'account@example.com',
      },
    });

    const created = await subscribe(reader.token, '  Reader@Example.COM ');
    expect(created.status).toBe(200);
    expect(created.body.data).toEqual({
      status: 'pending',
      email: 'reader@example.com',
      mailSent: true,
    });
    const stored = await row(reader.id);
    expect(stored?.verify_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.verify_token_hash).not.toBe(verifyTokenOf(lastMail()));
    expect(stored?.consented_at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    const ttl = Date.parse(stored!.verify_expires_at!) - Date.now();
    expect(ttl).toBeGreaterThan(47 * 3600 * 1000);
    expect(ttl).toBeLessThanOrEqual(48 * 3600 * 1000);

    const verified = await verify(verifyTokenOf(lastMail()));
    expect(verified.body).toEqual({ ok: true, data: { status: 'active' } });
    const after = await call(BASE, { token: reader.token });
    expect(after.body.data).toEqual({
      status: 'active',
      email: 'reader@example.com',
      suggestedEmail: 'account@example.com',
    });

    // 訂閱信箱不寫回帳號
    const account = await db()
      .prepare('SELECT email FROM uep_users WHERE id = ?')
      .bind(reader.id)
      .first<{ email: string }>();
    expect(account?.email).toBe('account@example.com');
  });

  it('驗證 token 用過即失效', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const token = verifyTokenOf(lastMail());
    expect((await verify(token)).status).toBe(200);
    const again = await verify(token);
    expect(again.status).toBe(400);
    expect(again.body).toEqual({ ok: false, error: 'invalid_token' });
  });

  it('過期與不存在的 token', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    await db()
      .prepare(
        'UPDATE uep_subscriptions SET verify_expires_at = ? WHERE user_id = ?'
      )
      .bind(new Date(Date.now() - 1000).toISOString(), reader.id)
      .run();
    const expired = await verify(verifyTokenOf(lastMail()));
    expect(expired.status).toBe(400);
    expect(expired.body.error).toBe('expired_token');
    expect((await row(reader.id))?.status).toBe('pending');
    expect((await verify('nope')).body.error).toBe('invalid_token');
    const empty = await call(`${BASE}/verify`, { method: 'POST', raw: '{' });
    expect(empty.body.error).toBe('invalid_token');
  });

  it('已 active 且信箱相同時不寄信', async () => {
    const reader = await subscribedReader();
    outbox = [];
    const same = await subscribe(reader.token, 'READER@example.com');
    expect(same.body.data).toEqual({
      status: 'active',
      email: 'reader@example.com',
      mailSent: false,
    });
    expect(outbox).toHaveLength(0);
  });

  it('active 不接受改信箱：不寫入、不寄信、不扣額度', async () => {
    const reader = await subscribedReader();
    const snapshot = async () => ({
      row: await row(reader.id),
      buckets: (
        await db()
          .prepare('SELECT * FROM uep_auth_throttle ORDER BY bucket_key')
          .all()
      ).results,
    });
    const before = await snapshot();
    outbox = [];
    await suppressEmail(db(), 'blocked@example.com', 'bounce');
    for (const email of ['other@example.com', 'blocked@example.com']) {
      const res = await subscribe(reader.token, email, { ip: '203.0.113.9' });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        status: 'active',
        email: 'reader@example.com',
        mailSent: false,
      });
    }
    expect(await snapshot()).toEqual(before);
    expect(outbox).toHaveLength(0);
  });

  it('其他帳號已啟用的信箱不寄驗證信、不扣收件與全站額度', async () => {
    await subscribedReader('victim@example.com');
    const quota = async () =>
      (
        await db()
          .prepare(
            'SELECT bucket_key, count FROM uep_auth_throttle WHERE bucket_key IN (?, ?) ORDER BY bucket_key'
          )
          .bind(
            verificationRecipientKey(await emailHash('victim@example.com')),
            VERIFICATION_SITE_KEY
          )
          .all()
      ).results;
    const before = await quota();
    expect(before).toHaveLength(2);
    outbox = [];

    const other = await register();
    for (const email of ['victim@example.com', 'victim+b@example.com']) {
      const res = await subscribe(other.token, email);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        status: 'pending',
        email,
        mailSent: false,
      });
    }
    expect((await row(other.id))?.status).toBe('pending');
    expect(outbox).toHaveLength(0);
    expect(await quota()).toEqual(before);
  });

  it('重寄後舊的驗證 token 失效', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const first = verifyTokenOf(lastMail());
    await subscribe(reader.token, 'reader@example.com');
    expect(outbox[1].idempotencyKey).not.toBe(outbox[0].idempotencyKey);
    expect((await verify(first)).body.error).toBe('invalid_token');
    expect((await verify(verifyTokenOf(lastMail()))).status).toBe(200);
  });

  it.each([
    '',
    'not-an-email',
    'a b@example.com',
    '<a@example.com>',
    'a@example.com,b@example.com',
    'a@example.com.',
    'a@.example.com',
    'a@example..com',
    'a..b@example.com',
    '+tag@example.com',
    'vic\u200btim@example.com',
    '\ufeffa@example.com',
    'a@example\uff0ecom',
    '\uff41@example.com',
    '\u212a@example.com',
    `${'a'.repeat(250)}@example.com`,
  ])('信箱格式不合法：%s', async (email) => {
    const reader = await register();
    const res = await subscribe(reader.token, email);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_email');
    expect(outbox).toHaveLength(0);
  });

  it('寄信器回報未寄出時仍建立 pending', async () => {
    mailResult = false;
    const reader = await register();
    const res = await subscribe(reader.token, 'reader@example.com');
    expect(res.body.data).toMatchObject({
      status: 'pending',
      mailSent: false,
    });
    expect((await row(reader.id))?.status).toBe('pending');
  });

  it('寄信未設定時經 Worker 回 mailSent:false', async () => {
    const reader = await register();
    const res = await callWorker(BASE, {
      method: 'POST',
      token: reader.token,
      body: { email: 'reader@example.com' },
    });
    expect(res.body.data).toMatchObject({
      status: 'pending',
      mailSent: false,
    });
  });

  it('缺站台網址時不寄信', async () => {
    const reader = await register();
    const res = await subscribe(reader.token, 'reader@example.com', {
      env: { ...testEnv, UEP_SITE_URL: undefined },
    });
    expect(res.body.data.mailSent).toBe(false);
    expect(outbox).toHaveLength(0);
  });

  it('驗證信只有驗證連結與說明，退訂標頭指向 Worker', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const mail = lastMail();
    const link = `https://site.example.com/subscription/verify?token=${verifyTokenOf(mail)}`;

    const url = unsubscribeUrlOf(mail);
    const rejectLink = `https://site.example.com/subscription/unsubscribe?token=${url.searchParams.get('token')}`;
    const account = await db()
      .prepare('SELECT alias FROM uep_users WHERE id = ?')
      .bind(reader.id)
      .first<{ alias: string }>();
    const who = `帳號「${account!.alias}」申請以這個信箱訂閱 U.E.P 更新通知。`;

    expect(mail.subject).toBe('確認訂閱 U.E.P 更新通知');
    expect(mail.text).toBe(
      `${who}\n請開啟下面的連結完成訂閱，連結 48 小時內有效。\n\n${link}\n\n這不是我：${rejectLink}\n`
    );
    expect(mail.html).toBe(
      `<p>${who}</p>\n<p>請開啟下面的連結完成訂閱，連結 48 小時內有效。</p>\n<p><a href="${link}">確認訂閱</a></p>\n<p><a href="${rejectLink}">這不是我</a></p>`
    );
    expect(url.origin).toBe('https://mail-api.example.com');
    expect(url.pathname).toBe(`${BASE}/unsubscribe`);
    expect(mail.headers!['List-Unsubscribe-Post']).toBe(
      'List-Unsubscribe=One-Click'
    );
  });
});

describe('驗證信的帳號與對外網址', () => {
  it('沒有代稱時用帳號名', async () => {
    const reader = await register();
    const account = await db()
      .prepare(
        "UPDATE uep_users SET alias = '' WHERE id = ? RETURNING username"
      )
      .bind(reader.id)
      .first<{ username: string }>();
    await subscribe(reader.token, 'reader@example.com');
    expect(lastMail().text).toContain(`帳號「${account!.username}」`);
  });

  it('沒有設定對外網址時用請求的 origin', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com', {
      env: { ...testEnv, API_PUBLIC_URL: undefined },
    });
    expect(unsubscribeUrlOf(lastMail()).origin).toBe(ORIGIN);
  });
});

describe('取消與退訂', () => {
  it('DELETE 取消訂閱；沒有訂閱也回 200', async () => {
    const reader = await subscribedReader();
    for (let i = 0; i < 2; i++) {
      const res = await call(BASE, { method: 'DELETE', token: reader.token });
      expect(res.body).toEqual({ ok: true, data: { status: 'unsubscribed' } });
    }
    expect((await row(reader.id))?.status).toBe('unsubscribed');

    const empty = await register();
    const res = await call(BASE, { method: 'DELETE', token: empty.token });
    expect(res.status).toBe(200);
    expect(await row(empty.id)).toBeNull();
  });

  it('取消後舊的驗證連結不能重新啟用', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    await call(BASE, { method: 'DELETE', token: reader.token });
    const res = await verify(verifyTokenOf(lastMail()));
    expect(res.body.error).toBe('invalid_token');
    expect((await row(reader.id))?.status).toBe('unsubscribed');
  });

  const sources: [string, (token: string) => [string, CallInit]][] = [
    ['JSON body', (token) => [`${BASE}/unsubscribe`, { body: { token } }]],
    [
      '表單 body',
      (token) => [
        `${BASE}/unsubscribe`,
        {
          raw: new URLSearchParams({ token }).toString(),
          contentType: 'application/x-www-form-urlencoded',
        },
      ],
    ],
    [
      '一鍵退訂（網址 token）',
      (token) => [
        `${BASE}/unsubscribe?token=${token}`,
        {
          raw: 'List-Unsubscribe=One-Click',
          contentType: 'application/x-www-form-urlencoded',
        },
      ],
    ],
  ];

  it.each(sources)('匿名退訂：%s，且冪等', async (_name, build) => {
    const reader = await subscribedReader();
    const [path, init] = build(reader.unsubscribeToken);
    for (let i = 0; i < 2; i++) {
      const res = await callWorker(path, { method: 'POST', ...init });
      expect(res.body).toEqual({ ok: true, data: { status: 'unsubscribed' } });
    }
    expect((await row(reader.id))?.status).toBe('unsubscribed');
  });

  it('信箱改了之後舊的退訂 token 失效', async () => {
    const reader = await subscribedReader();
    await call(BASE, { method: 'DELETE', token: reader.token });
    await subscribe(reader.token, 'other@example.com');
    const res = await call(`${BASE}/unsubscribe`, {
      method: 'POST',
      body: { token: reader.unsubscribeToken },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_token');
    expect((await row(reader.id))?.status).toBe('pending');
  });

  it('偽造或缺漏的 token 被拒', async () => {
    const reader = await subscribedReader();
    const other = await subscribedReader('second@example.com');
    const signature = other.unsubscribeToken.split('.')[1];
    const forged = await issueUnsubscribeToken(
      { JWT_SECRET: 'another-secret' },
      reader.id,
      'reader@example.com'
    );
    for (const token of [
      '',
      'x',
      `${reader.id}.${signature}`,
      `999999.${signature}`,
      forged!,
    ]) {
      const res = await call(`${BASE}/unsubscribe`, {
        method: 'POST',
        body: { token },
      });
      expect(res.body.error, token).toBe('invalid_token');
    }
    const empty = await call(`${BASE}/unsubscribe`, { method: 'POST' });
    expect(empty.body.error).toBe('invalid_token');
    expect((await row(reader.id))?.status).toBe('active');
  });

  it('拒收連結會把信箱列入抑制名單', async () => {
    const reader = await register();
    await subscribe(reader.token, 'victim@example.com');
    const mail = lastMail();
    const token = rejectTokenOf(mail);
    expect(token).toMatch(/^r\./);
    expect(token).not.toContain('victim');
    for (let i = 0; i < 2; i++) {
      expect((await unsubscribeByToken(token)).status).toBe(200);
    }
    const stored = await suppression('victim@example.com');
    expect(stored?.reason).toBe('rejected');
    expect(JSON.stringify(stored)).not.toContain('victim');
    expect((await row(reader.id))?.status).toBe('unsubscribed');
    expect(await statusOf(reader.token)).toBe('suppressed');

    outbox = [];
    const other = await register();
    for (const who of [reader, other]) {
      const res = await subscribe(who.token, 'Victim@example.com');
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ ok: false, error: 'suppressed' });
    }
    expect(outbox).toHaveLength(0);
    expect((await row(reader.id))?.status).toBe('unsubscribed');
    expect(await row(other.id)).toBeNull();
  });

  it('取消訂閱後拒收連結仍有效', async () => {
    const reader = await register();
    await subscribe(reader.token, 'victim@example.com');
    const token = rejectTokenOf(lastMail());
    await call(BASE, { method: 'DELETE', token: reader.token });
    await unsubscribeByToken(token);
    expect((await suppression('victim@example.com'))?.reason).toBe('rejected');
  });

  it('退訂 token 與讀者自行取消都不進抑制名單', async () => {
    const reader = await subscribedReader();
    await unsubscribeByToken(reader.unsubscribeToken);
    expect(await suppression('reader@example.com')).toBeNull();
    const again = await subscribe(reader.token, 'reader@example.com');
    expect(again.body.data.status).toBe('pending');
    expect((await verify(verifyTokenOf(lastMail()))).status).toBe(200);

    await call(BASE, { method: 'DELETE', token: reader.token });
    const pending = await register();
    await subscribe(pending.token, 'second@example.com');
    await call(BASE, { method: 'DELETE', token: pending.token });
    expect(await suppression('reader@example.com')).toBeNull();
    expect(await suppression('second@example.com')).toBeNull();
  });

  it('退訂 token 對未驗證的信箱也只改該列', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const token = await issueUnsubscribeToken(
      testEnv,
      reader.id,
      'reader@example.com'
    );
    await unsubscribeByToken(token!);
    expect((await row(reader.id))?.status).toBe('unsubscribed');
    expect(await suppression('reader@example.com')).toBeNull();
  });

  it.each([
    ['改訂成功', false],
    ['改訂時全站額度用完', true],
  ])('同帳號改訂他址後拒收連結仍有效：%s', async (_name, capped) => {
    const reader = await register();
    await subscribe(reader.token, 'victim@example.com');
    const token = rejectTokenOf(lastMail());
    if (capped) await fillSiteQuota();
    await subscribe(reader.token, 'other@example.com');
    expect((await row(reader.id))?.email).toBe('other@example.com');

    expect((await unsubscribeByToken(token)).status).toBe(200);
    expect((await suppression('victim@example.com'))?.reason).toBe('rejected');
    // 另一個信箱的訂閱不受影響
    expect((await row(reader.id))?.status).toBe('pending');
    for (const who of [reader, await register()]) {
      expect((await subscribe(who.token, 'victim@example.com')).status).toBe(
        409
      );
    }
  });

  it('拒收會退訂所有帳號上同一信箱的訂閱', async () => {
    const first = await subscribedReader('victim@example.com');
    const second = await register();
    await subscribe(second.token, 'victim+x@example.com');
    const token = await issueRejectToken(testEnv, 'victim@example.com');
    await unsubscribeByToken(token!);
    expect((await row(first.id))?.status).toBe('unsubscribed');
    expect((await row(second.id))?.status).toBe('unsubscribed');
    expect(await suppression('victim@example.com')).toBeNull();
  });

  it('已驗證的信箱收到拒收只退訂，重複送出也不抑制', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const token = rejectTokenOf(lastMail());
    await verify(verifyTokenOf(lastMail()));

    for (let i = 0; i < 2; i++) {
      const res = await unsubscribeByToken(token);
      expect(res.body.data).toEqual({ status: 'unsubscribed' });
      expect((await row(reader.id))?.status).toBe('unsubscribed');
      expect(await suppression('reader@example.com')).toBeNull();
    }

    const again = await subscribe(reader.token, 'reader@example.com');
    expect(again.body.data).toMatchObject({
      status: 'pending',
      mailSent: true,
    });
    expect((await verify(verifyTokenOf(lastMail()))).status).toBe(200);
  });

  it('兩種 token 的簽章不能互換', async () => {
    const reader = await subscribedReader();
    const reject = (await issueRejectToken(testEnv, 'reader@example.com'))!;
    const [, hash, signature] = reject.split('.');
    const plain = reader.unsubscribeToken.split('.')[1];
    const otherHash = await emailHash('other@example.com');
    const forged = await issueRejectToken(
      { JWT_SECRET: 'another-secret' },
      'reader@example.com'
    );
    for (const token of [
      `r.${hash}.${plain}`,
      `${reader.id}.${signature}`,
      `r.${otherHash}.${signature}`,
      forged!,
    ]) {
      const res = await unsubscribeByToken(token);
      expect(res.body.error, token).toBe('invalid_token');
    }
    expect((await row(reader.id))?.status).toBe('active');
    expect(await suppression('reader@example.com')).toBeNull();
  });

  it('加號別名共用抑制', async () => {
    const reader = await register();
    await subscribe(reader.token, 'victim+1@example.com');
    expect(lastMail().to).toBe('victim+1@example.com');
    expect((await row(reader.id))?.email).toBe('victim+1@example.com');
    await unsubscribeByToken(rejectTokenOf(lastMail()));
    for (const email of ['victim@example.com', 'victim+2@example.com']) {
      expect((await subscribe(reader.token, email)).status, email).toBe(409);
    }
  });

  it('寫入前才被抑制的信箱不寫入', async () => {
    const reader = await register();
    const res = await subscribe(reader.token, 'reader@example.com', {
      env: envWithWriteRace(() =>
        suppressEmail(db(), 'reader@example.com', 'bounce')
      ),
    });
    expect(res.status).toBe(409);
    expect(await row(reader.id)).toBeNull();
    expect(outbox).toHaveLength(0);
  });

  it('寫入前才完成驗證時，改信箱不蓋掉啟用中的訂閱', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const link = verifyTokenOf(lastMail());
    outbox = [];
    const res = await subscribe(reader.token, 'other@example.com', {
      env: envWithWriteRace(() => verify(link)),
    });
    expect(res.body.data).toEqual({
      status: 'active',
      email: 'reader@example.com',
      mailSent: false,
    });
    expect((await row(reader.id))?.email).toBe('reader@example.com');
    expect(outbox).toHaveLength(0);
  });

  it('寫入前才完成驗證的訂閱不被蓋回 pending', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const link = verifyTokenOf(lastMail());
    outbox = [];
    const res = await subscribe(reader.token, 'reader@example.com', {
      env: envWithWriteRace(() => verify(link)),
    });
    expect(res.body.data).toEqual({
      status: 'active',
      email: 'reader@example.com',
      mailSent: false,
    });
    expect((await row(reader.id))?.status).toBe('active');
    expect(outbox).toHaveLength(0);
  });

  it('被抑制的信箱改訂他址後仍不能改回', async () => {
    const reader = await subscribedReader('a@example.com');
    await suppressEmail(db(), 'A@example.com', 'bounce');
    expect(await statusOf(reader.token)).toBe('suppressed');
    // 已啟用且同信箱也回 409
    expect((await subscribe(reader.token, 'a@example.com')).status).toBe(409);

    // 帳號節流不是本測試的對象
    await clearThrottle();
    await call(BASE, { method: 'DELETE', token: reader.token });
    const moved = await subscribe(reader.token, 'b@example.com');
    expect(moved.body.data.status).toBe('pending');
    const back = await subscribe(reader.token, 'a@example.com');
    expect(back.status).toBe(409);
    expect((await row(reader.id))?.email).toBe('b@example.com');

    const other = await register();
    expect((await subscribe(other.token, 'a@example.com')).status).toBe(409);
  });

  it('被抑制的信箱不能完成驗證', async () => {
    const reader = await register();
    await subscribe(reader.token, 'a@example.com');
    await suppressEmail(db(), 'a@example.com', 'complaint');
    const res = await verify(verifyTokenOf(lastMail()));
    expect(res.body.error).toBe('invalid_token');
    expect((await row(reader.id))?.status).toBe('pending');
  });

  it('GET 退訂網址轉到前台頁面且不改狀態', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const token = unsubscribeUrlOf(lastMail()).searchParams.get('token')!;
    const res = await worker.fetch(
      buildRequest(`${BASE}/unsubscribe?token=${token}`),
      testEnv,
      ctx
    );
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(
      `https://site.example.com/subscription/unsubscribe?token=${token}`
    );
    expect((await row(reader.id))?.status).toBe('pending');
    expect(await suppression('reader@example.com')).toBeNull();
  });

  it('不帶 Origin 的一鍵退訂表單 POST', async () => {
    const reader = await subscribedReader();
    const res = await worker.fetch(
      new Request(
        `${ORIGIN}${BASE}/unsubscribe?token=${reader.unsubscribeToken}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'List-Unsubscribe=One-Click',
        }
      ),
      testEnv,
      ctx
    );
    expect(res.status).toBe(200);
    expect((await row(reader.id))?.status).toBe('unsubscribed');
  });

  it('匿名 GET 驗證網址不改變狀態', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const path = `${BASE}/verify?token=${verifyTokenOf(lastMail())}`;
    expect((await callWorker(path)).status).toBe(404);
    expect((await row(reader.id))?.status).toBe('pending');
  });

  it('匿名 POST 驗證經 Worker 可用', async () => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const res = await callWorker(`${BASE}/verify`, {
      method: 'POST',
      body: { token: verifyTokenOf(lastMail()) },
    });
    expect(res.body).toEqual({ ok: true, data: { status: 'active' } });
  });
});

describe('帳號狀態', () => {
  it.each([
    ['停用', 'UPDATE uep_users SET is_active = 0 WHERE id = ?'],
    ['刪除', "UPDATE uep_users SET deleted_at = 'x' WHERE id = ?"],
  ])('%s的帳號被拒', async (_name, sql) => {
    const reader = await register();
    await subscribe(reader.token, 'reader@example.com');
    const pending = verifyTokenOf(lastMail());
    await db().prepare(sql).bind(reader.id).run();

    for (const init of [
      { method: 'GET' },
      { method: 'POST', body: { email: 'reader@example.com' } },
      { method: 'DELETE' },
    ]) {
      const res = await callWorker(BASE, { ...init, token: reader.token });
      expect(res.status, init.method).toBe(401);
    }
    expect((await verify(pending)).body.error).toBe('invalid_token');
    expect((await row(reader.id))?.status).toBe('pending');
  });

  it('軟刪除帳號連同訂閱刪除，停用不動', async () => {
    const reader = await subscribedReader();
    const admin = await adminToken();
    const users = `/api/uep/admin/users/${reader.id}`;
    await callWorker(users, {
      method: 'PUT',
      token: admin,
      body: { isActive: false },
    });
    expect((await row(reader.id))?.status).toBe('active');

    const deleted = await callWorker(users, {
      method: 'DELETE',
      token: admin,
    });
    expect(deleted.status).toBe(200);
    expect(await row(reader.id)).toBeNull();

    await callWorker(`${users}/restore`, { method: 'POST', token: admin });
    expect(await row(reader.id)).toBeNull();
  });

  it('不能刪除的帳號不丟訂閱；訂閱刪不掉時不刪帳號', async () => {
    const reader = await subscribedReader();
    const admin = await adminToken();
    const users = `/api/uep/admin/users/${reader.id}`;
    const remove = { method: 'DELETE', token: admin };
    expect((await callWorker(users, remove)).status).toBe(409);
    expect((await row(reader.id))?.status).toBe('active');

    await db()
      .prepare('UPDATE uep_users SET is_active = 0 WHERE id = ?')
      .bind(reader.id)
      .run();
    const real = db();
    const broken = {
      ...testEnv,
      CONTENT_DB: {
        prepare(sql: string) {
          if (sql.includes('DELETE FROM uep_subscriptions')) {
            // 非同步失敗，與 D1 執行陳述式時出錯的時序一致
            const run = async () => {
              await new Promise((resolve) => setTimeout(resolve, 0));
              throw new Error('D1_ERROR: network');
            };
            return { bind: () => ({ run }) };
          }
          return real.prepare(sql);
        },
      } as unknown as D1Database,
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await toReply(
      await worker.fetch(buildRequest(users, remove), broken, ctx)
    );
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ ok: false, error: '刪除失敗，請稍後再試' });
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    const account = await db()
      .prepare('SELECT deleted_at FROM uep_users WHERE id = ?')
      .bind(reader.id)
      .first<{ deleted_at: string | null }>();
    expect(account?.deleted_at).toBeNull();
  });

  it('未登入回 401', async () => {
    expect((await callWorker(BASE)).status).toBe(401);
  });
});

describe('節流', () => {
  it('同一帳號超過上限回 429（沒有來源 IP 也生效）', async () => {
    const reader = await register();
    for (let i = 0; i < 3; i++) {
      const res = await subscribe(reader.token, `r${i}@example.com`);
      expect(res.status).toBe(200);
    }
    const limited = await subscribe(reader.token, 'r9@example.com');
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ ok: false, error: 'rate_limited' });
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(limited.headers.get('Access-Control-Expose-Headers')).toBe(
      'Retry-After'
    );
    expect(outbox).toHaveLength(3);
    expect((await row(reader.id))?.email).toBe('r2@example.com');
  });

  it('429 不改動資料列', async () => {
    const reader = await register();
    for (let i = 0; i < 3; i++) {
      await subscribe(reader.token, 'reader@example.com');
    }
    const before = await row(reader.id);
    expect((await subscribe(reader.token, 'new@example.com')).status).toBe(429);
    expect(await row(reader.id)).toEqual(before);
  });

  it('同一信箱跨帳號每日 3 封，超過不回錯誤', async () => {
    const readers = [];
    for (let i = 0; i < 4; i++) readers.push(await register());
    const replies = [];
    for (const [i, reader] of readers.entries()) {
      replies.push(
        await subscribe(reader.token, 'target@example.com', {
          ip: `203.0.113.${i + 1}`,
        })
      );
    }
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(replies.map((r) => r.body.data.mailSent)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(replies[3].body.data.status).toBe('pending');
    expect((await row(readers[3].id))?.status).toBe('pending');
    expect(outbox).toHaveLength(3);

    const { results } = await db()
      .prepare('SELECT bucket_key FROM uep_auth_throttle')
      .all<{ bucket_key: string }>();
    expect(results.map((r) => r.bucket_key).join()).not.toContain('target');
  });

  it('被信箱上限擋下時，已寄出的驗證連結仍有效', async () => {
    const first = await register();
    await subscribe(first.token, 'target@example.com');
    const link = verifyTokenOf(lastMail());
    for (let i = 0; i < 2; i++) {
      await subscribe((await register()).token, 'target@example.com');
    }
    const blocked = await subscribe(first.token, 'target@example.com');
    expect(blocked.body.data.mailSent).toBe(false);
    expect((await verify(link)).status).toBe(200);
  });

  it('全站每日上限', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await fillSiteQuota(VERIFICATION_SITE_DAILY_LIMIT - 1);
    const last = await subscribe((await register()).token, 'x@example.com');
    expect(last.body.data.mailSent).toBe(true);
    const over = await subscribe((await register()).token, 'y@example.com');
    expect(over.status).toBe(200);
    expect(over.body.data).toMatchObject({
      status: 'pending',
      mailSent: false,
    });
    expect(outbox).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join()).not.toContain('@');
    warn.mockRestore();
  });

  it('帳號每日上限', async () => {
    const reader = await register();
    for (let i = 0; i < SUBSCRIPTION_MAIL_ACCOUNT_DAILY_LIMIT; i++) {
      // 只清每小時的桶，累計每日的量
      await db()
        .prepare('DELETE FROM uep_auth_throttle WHERE bucket_key = ?')
        .bind(`subscribe:uid:${reader.id}`)
        .run();
      const res = await subscribe(reader.token, `d${i}@example.com`);
      expect(res.status).toBe(200);
    }
    await db()
      .prepare('DELETE FROM uep_auth_throttle WHERE bucket_key = ?')
      .bind(`subscribe:uid:${reader.id}`)
      .run();
    const over = await subscribe(reader.token, 'late@example.com');
    expect(over.status).toBe(429);
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(3600);
  });

  it('加號別名共用每日上限', async () => {
    const sent = [];
    for (const tag of ['', '+1', '+2', '+3']) {
      const res = await subscribe(
        (await register()).token,
        `target${tag}@example.com`
      );
      sent.push(res.body.data.mailSent);
    }
    expect(sent).toEqual([true, true, true, false]);
  });

  it('同一 IP 跨帳號超過上限回 429', async () => {
    const ip = '203.0.113.7';
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      // 註冊有自己的 IP 節流，這裡不帶來源 IP
      const reader = await register();
      for (let j = 0; j < 3; j++) {
        const res = await subscribe(reader.token, `n${i}-${j}@example.com`, {
          ip,
        });
        statuses.push(res.status);
      }
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});

describe('寄信器', () => {
  const message: MailMessage = {
    to: 'Reader@example.com',
    subject: 's',
    text: 't',
    html: '<p>t</p>',
    headers: { 'List-Unsubscribe': '<https://api.example.com/u>' },
    idempotencyKey: 'verify/abc',
  };
  const configured = {
    RESEND_API_KEY: 'test-key',
    MAIL_FROM: 'Sender <sender@example.com>',
  };
  const okFetch = () =>
    vi.fn<typeof fetch>(async () => new Response('{"id":"1"}'));

  it('依寄信 API 的格式送出', async () => {
    const fetchImpl = okFetch();
    expect(await createMailer(configured, fetchImpl).send(message)).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe('Bearer test-key');
    expect(headers.get('Idempotency-Key')).toBe('verify/abc');
    expect(headers.get('User-Agent')).toBeTruthy();
    expect(JSON.parse(init?.body as string)).toEqual({
      from: configured.MAIL_FROM,
      to: ['Reader@example.com'],
      subject: 's',
      text: 't',
      html: '<p>t</p>',
      headers: message.headers,
      tags: [
        { name: 'eternity_env', value: 'production' },
        { name: 'eternity_category', value: 'subscription' },
      ],
    });
  });

  it.each([
    ['缺 API key', { MAIL_FROM: configured.MAIL_FROM }],
    ['缺寄件者', { RESEND_API_KEY: 'test-key' }],
    ['test 未列白名單', { ...configured, ETERNITY_TEST_ENV: 'true' }],
    [
      'test 白名單不含收件人',
      {
        ...configured,
        ETERNITY_TEST_ENV: 'true',
        MAIL_TEST_ALLOWLIST: 'other@example.com',
      },
    ],
  ])('%s時回報未寄出且不呼叫服務', async (_name, mailerEnv) => {
    const fetchImpl = okFetch();
    expect(await createMailer(mailerEnv, fetchImpl).send(message)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('test 白名單內的地址可寄', async () => {
    const fetchImpl = okFetch();
    const mailer = createMailer(
      {
        ...configured,
        ETERNITY_TEST_ENV: 'true',
        MAIL_TEST_ALLOWLIST: ' other@example.com, reader@example.com ',
      },
      fetchImpl
    );
    expect(await mailer.send(message)).toBe(true);
  });

  it('服務拒絕或連線失敗時回報未寄出', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejected = vi.fn<typeof fetch>(
      async () => new Response('{}', { status: 422 })
    );
    const broken = vi.fn<typeof fetch>(async () => {
      throw new Error('network');
    });
    expect(await createMailer(configured, rejected).send(message)).toBe(false);
    expect(await createMailer(configured, broken).send(message)).toBe(false);
    expect(warn.mock.calls.flat().join()).not.toContain('example.com');
    warn.mockRestore();
  });

  it('缺寄信設定時印不含信箱的警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await createMailer({}).send(message);
    await createMailer({ ETERNITY_TEST_ENV: 'true' }).send(message);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat().join()).not.toContain('@');
    warn.mockRestore();
  });

  it('只有本機開發會印出信件內文', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await createMailer({}).send(message);
    await createMailer({
      ETERNITY_DEV: 'true',
      ETERNITY_TEST_ENV: 'true',
    }).send(message);
    expect(log).not.toHaveBeenCalled();
    await createMailer({ ETERNITY_DEV: 'true' }).send(message);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0].join()).not.toContain(message.to);
    log.mockRestore();
    warn.mockRestore();
  });
});

describe('服務權杖', () => {
  beforeAll(() => {
    testEnv.API_TOKEN = 'api-test-token';
    testEnv.LOBBY_TOKEN = 'lobby-test-token';
  });
  afterAll(() => {
    delete testEnv.API_TOKEN;
    delete testEnv.LOBBY_TOKEN;
  });

  it.each([
    ['api-test-token', [401, 401, 401, 400, 400]],
    ['lobby-test-token', [403, 403, 403, 403, 403]],
  ])('%s 不能操作訂閱端點', async (token, expected) => {
    const reader = await subscribedReader();
    const before = await row(reader.id);
    const requests: [string, CallInit][] = [
      [BASE, {}],
      [BASE, { method: 'POST', body: { email: 'x@example.com' } }],
      [BASE, { method: 'DELETE' }],
      [`${BASE}/verify`, { method: 'POST', body: { token } }],
      [`${BASE}/unsubscribe`, { method: 'POST', body: { token } }],
    ];
    const statuses = [];
    for (const [path, init] of requests) {
      statuses.push((await callWorker(path, { ...init, token })).status);
    }
    expect(statuses).toEqual(expected);
    expect(await row(reader.id)).toEqual(before);
  });
});

// 這組會刪掉資料表，須排在檔案最後
describe('資料表尚未建立', () => {
  it('各端點回 503', async () => {
    const reader = await register();
    const token = await issueUnsubscribeToken(
      testEnv,
      reader.id,
      'reader@example.com'
    );
    // 只缺抑制名單時同樣視為尚未建立
    await db().prepare('DROP TABLE uep_mail_suppressions').run();
    const partial = await callWorker(BASE, {
      method: 'POST',
      token: reader.token,
      body: { email: 'reader@example.com' },
    });
    expect(partial.status).toBe(503);
    await db().prepare('DROP TABLE uep_subscriptions').run();
    const requests: [string, CallInit][] = [
      [BASE, { token: reader.token }],
      [
        BASE,
        {
          method: 'POST',
          token: reader.token,
          body: { email: 'reader@example.com' },
        },
      ],
      [BASE, { method: 'DELETE', token: reader.token }],
      [`${BASE}/verify`, { method: 'POST', body: { token: 'x' } }],
      [`${BASE}/unsubscribe`, { method: 'POST', body: { token } }],
    ];
    for (const [path, init] of requests) {
      const res = await callWorker(path, init);
      expect(res.status, `${init.method} ${path}`).toBe(503);
      expect(res.body).toEqual({
        ok: false,
        error: 'subscription_unavailable',
      });
    }

    // 缺表不能讓帳號軟刪除失敗
    await db()
      .prepare('UPDATE uep_users SET is_active = 0 WHERE id = ?')
      .bind(reader.id)
      .run();
    const admin = await adminToken();
    const deleted = await callWorker(`/api/uep/admin/users/${reader.id}`, {
      method: 'DELETE',
      token: admin,
    });
    expect(deleted.status).toBe(200);
  });
});
