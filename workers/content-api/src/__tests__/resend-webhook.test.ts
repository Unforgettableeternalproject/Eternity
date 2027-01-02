import { describe, expect, it, vi } from 'vitest';

import { handleAdminMailRoutes } from '../admin-mail';
import { createMailer, mailTags } from '../mailer';
import { verifyWebhookSignature } from '../resend-webhook';
import { suppressEmail } from '../uep-subscription';
import type { Env } from '../types';
import {
  adminToken,
  envFor,
  fetchWorker,
  makeEnv,
  readerSubscription,
  registerReader,
  signedHeaders,
} from './webhook-helpers';

const db = () => makeEnv().CONTENT_DB;
const PATH = '/api/webhooks/resend';

let sequence = 0;
const address = () => `hook${++sequence}@example.com`;

interface EventInit {
  type?: string;
  bounceType?: string;
  bounce?: unknown;
  to?: string[];
  tags?: unknown;
  emailId?: string;
}

const event = (email: string, init: EventInit = {}) =>
  JSON.stringify({
    type: init.type ?? 'email.bounced',
    created_at: '2026-02-22T23:41:12.126Z',
    data: {
      email_id: init.emailId ?? 'email-1',
      to: init.to ?? [email],
      bounce:
        'bounce' in init
          ? init.bounce
          : { type: init.bounceType ?? 'Permanent', subType: 'General' },
      tags: 'tags' in init ? init.tags : mailTags(makeEnv()),
    },
  });

async function post(
  body: string,
  headers?: Record<string, string>,
  env?: Env
): Promise<number> {
  const res = await fetchWorker(
    PATH,
    {
      method: 'POST',
      headers: headers ?? (await signedHeaders(body)),
      body,
    },
    env
  );
  return res.status;
}

const suppressions = async () =>
  (
    await db()
      .prepare('SELECT * FROM uep_mail_suppressions ORDER BY email_hash')
      .all<{ email_hash: string; reason: string; created_at: string }>()
  ).results;

const row = (userId: number) =>
  db()
    .prepare('SELECT * FROM uep_subscriptions WHERE user_id = ?')
    .bind(userId)
    .first<Record<string, string | null>>();

/** 建立一個指定狀態的訂閱 */
async function subscriber(status: 'pending' | 'active', email = address()) {
  const reader = await registerReader();
  expect((await readerSubscription(reader.token, 'POST', email)).status).toBe(
    200
  );
  if (status === 'active') {
    await db()
      .prepare(
        "UPDATE uep_subscriptions SET status = 'active', verified_at = updated_at WHERE user_id = ?"
      )
      .bind(reader.id)
      .run();
  }
  return { ...reader, email };
}

describe('簽章驗證', () => {
  // Svix 手動驗章文件的範例值
  const secret = 'whsec_plJ3nmyCDGBKInavdOK15jsl';
  const body = new TextEncoder().encode(
    '{"event_type":"ping","data":{"success":true}}'
  );
  const time = 1731705121;
  const headers = new Headers({
    'svix-id': 'msg_loFOjxBNrRLzqYUf',
    'svix-timestamp': String(time),
    'svix-signature': 'v1,rAvfW3dJ/X/qxhsaXPOyyCGmRKsaKWcsNccKXlIktD0=',
  });
  const check = (
    h = headers,
    nowSeconds = time,
    key = secret,
    payload: Uint8Array = body
  ) => verifyWebhookSignature(key, h, payload, nowSeconds * 1000);

  it('文件範例通過，時間容忍為前後五分鐘', async () => {
    expect(await check()).toBe(true);
    expect(await check(headers, time + 300)).toBe(true);
    expect(await check(headers, time - 300)).toBe(true);
    expect(await check(headers, time + 301)).toBe(false);
    expect(await check(headers, time - 301)).toBe(false);
  });

  it('多組簽章任一相符即可', async () => {
    const many = new Headers(headers);
    many.set(
      'svix-signature',
      `v2,abc v1,AAAA ${headers.get('svix-signature')}`
    );
    expect(await check(many)).toBe(true);
  });

  it('只比對前幾組簽章，標頭過長整個拒絕', async () => {
    const valid = headers.get('svix-signature')!;
    const withSignatures = (value: string) => {
      const h = new Headers(headers);
      h.set('svix-signature', value);
      return check(h);
    };
    const others = (n: number) => 'v1,AAAA '.repeat(n);
    expect(await withSignatures(`${others(9)}${valid}`)).toBe(true);
    expect(await withSignatures(`${others(10)}${valid}`)).toBe(false);
    expect(await withSignatures(`${valid} ${'x'.repeat(1100)}`)).toBe(false);
  });

  it('大量簽章只對 body 做一次 HMAC', async () => {
    const signSpy = vi.spyOn(crypto.subtle, 'sign');
    const verifySpy = vi.spyOn(crypto.subtle, 'verify');
    const many = new Headers(headers);
    many.set('svix-signature', 'v1,AAAA '.repeat(100).trim());
    expect(await check(many)).toBe(false);
    expect(signSpy.mock.calls.length + verifySpy.mock.calls.length).toBe(1);
    signSpy.mockRestore();
    verifySpy.mockRestore();
  });

  it('時間戳格式或簽章版本不對時拒絕', async () => {
    for (const value of ['', 'abc', `${time}.0`, ` ${time}x`, '-1']) {
      const h = new Headers(headers);
      h.set('svix-timestamp', value);
      expect(await check(h), value).toBe(false);
    }
    // 簽章內容正確，只有版本不同
    const versioned = new Headers(headers);
    versioned.set(
      'svix-signature',
      headers.get('svix-signature')!.replace('v1,', 'v2,')
    );
    expect(await check(versioned)).toBe(false);
  });

  it('空金鑰一律拒絕', async () => {
    const payload = '{}';
    // HMAC 會把金鑰補零到區塊長度：單一零位元組與空金鑰算出同一個簽章
    const signed = new Headers(
      await signedHeaders(payload, { secret: 'whsec_AA==', timestamp: time })
    );
    const verify = (key: string) =>
      check(signed, time, key, new TextEncoder().encode(payload));
    expect(await verify('whsec_AA==')).toBe(true);
    expect(await verify('')).toBe(false);
    expect(await verify('whsec_')).toBe(false);
  });

  it('secret、body 或標頭不符時拒絕', async () => {
    expect(await check(headers, time, 'whsec_b3RoZXI=')).toBe(false);
    expect(await check(headers, time, 'whsec_!!!')).toBe(false);
    const changed = new Uint8Array(body);
    changed[2] ^= 1;
    expect(await check(headers, time, secret, changed)).toBe(false);
    for (const name of ['svix-id', 'svix-timestamp', 'svix-signature']) {
      const missing = new Headers(headers);
      missing.delete(name);
      expect(await check(missing), name).toBe(false);
    }
    const other = new Headers(headers);
    other.set('svix-id', 'msg_other');
    expect(await check(other)).toBe(false);
    other.set('svix-id', headers.get('svix-id')!);
    other.set('svix-signature', 'v1,%%%');
    expect(await check(other)).toBe(false);
  });
});

describe('端點的拒絕', () => {
  it('簽章不符、過期、缺標頭、沒設 secret 都不動資料', async () => {
    const reader = await subscriber('active');
    const body = event(reader.email);
    const before = await row(reader.id);

    const signed = await signedHeaders(body);
    expect(
      await post(body, await signedHeaders(body, { secret: 'whsec_b3RoZXI=' }))
    ).toBe(401);
    expect(await post(`${body} `, signed)).toBe(401);
    expect(
      await post(
        body,
        await signedHeaders(body, {
          timestamp: Math.floor(Date.now() / 1000) - 600,
        })
      )
    ).toBe(401);
    expect(await post(body, {})).toBe(401);
    expect(
      await post(body, signed, makeEnv({ RESEND_WEBHOOK_SECRET: undefined }))
    ).toBe(401);
    expect(
      await post(body, signed, makeEnv({ RESEND_WEBHOOK_SECRET: '' }))
    ).toBe(401);

    expect(await row(reader.id)).toEqual(before);
    expect(await suppressions()).toEqual([]);
    // 同一組 body 與標頭在正常設定下會生效
    expect(await post(body, signed)).toBe(200);
    expect(await suppressions()).toHaveLength(1);
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
  });

  it('沒設 secret 時不讀 body 就拒絕', async () => {
    const huge = 'x'.repeat(70_000);
    for (const secret of [undefined, '']) {
      const env = makeEnv({ RESEND_WEBHOOK_SECRET: secret });
      expect(await post(huge, {}, env)).toBe(401);
    }
  });

  it('過大與不是 JSON 物件的 body 拒絕，回應不說明原因', async () => {
    const huge = JSON.stringify({ pad: 'x'.repeat(70_000) });
    expect(await post(huge)).toBe(413);
    expect(await post('not json')).toBe(400);
    expect(await post('null')).toBe(400);
    const res = await fetchWorker(PATH, { method: 'POST', body: '{}' });
    expect(await res.json()).toEqual({
      ok: false,
      error: 'webhook_rejected',
    });
  });

  it('資料表不存在時回 503 讓寄信服務重送', async () => {
    const body = event(address());
    const broken = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => {
        throw new Error('D1_ERROR: no such table: uep_mail_suppressions');
      },
    } as unknown as D1Database;
    expect(await post(body, undefined, makeEnv({ CONTENT_DB: broken }))).toBe(
      503
    );
  });
});

describe('事件歸屬', () => {
  const ours = () => mailTags(makeEnv());

  it.each([
    ['沒有標籤（聯絡表單等其他來源）', () => undefined],
    ['別的環境', () => mailTags(envFor('production'))],
    ['別的類別', () => ({ ...ours(), eternity_category: 'contact' })],
    ['只有環境', () => ({ eternity_env: ours().eternity_env })],
  ])('%s的事件回 200 但不動資料', async (_name, tags) => {
    const reader = await subscriber('active');
    const before = await row(reader.id);
    for (const type of ['email.bounced', 'email.complained']) {
      expect(await post(event(reader.email, { type, tags: tags() }))).toBe(200);
    }
    expect(await row(reader.id)).toEqual(before);
    expect(await suppressions()).toEqual([]);
  });

  it('寄信器帶出的標籤能被認出，各環境的值不同', async () => {
    const sent: any[] = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string));
      return new Response('{"data":[{"id":"1"}],"id":"1"}');
    }) as typeof fetch;
    const reader = await subscriber('active');
    const mailEnv = {
      ...envFor('test'),
      RESEND_API_KEY: 'test-key',
      MAIL_FROM: 'sender@example.com',
      MAIL_TEST_ALLOWLIST: reader.email,
    };
    const message = {
      to: reader.email,
      subject: 's',
      text: 't',
      html: 't',
      idempotencyKey: 'k',
    };
    const mailer = createMailer(mailEnv, fetchImpl);
    await mailer.send(message);
    await mailer.sendBatch([message], 'k2');
    expect(sent[1][0].tags).toEqual(sent[0].tags);
    expect(mailTags(envFor('test')).eternity_env).toBe('test');
    expect(mailTags(envFor('production')).eternity_env).toBe('production');
    expect(mailTags(envFor('dev')).eternity_env).toBe('dev');

    // 陣列形式的標籤同樣認得
    expect(await post(event(reader.email, { tags: sent[0].tags }))).toBe(200);
    expect((await row(reader.id))!.status).toBe('unsubscribed');
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
  });
});

describe('寫入抑制名單', () => {
  it.each([
    ['email.bounced', 'bounce'],
    ['email.complained', 'complaint'],
  ])('%s：同信箱的 active 與 pending 一併退訂', async (type, reason) => {
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
    const email = address();
    const pending = await subscriber('pending', email);
    const active = await subscriber('active', email);
    const other = await subscriber('active');

    const body = event(email, { type });
    expect(await post(body)).toBe(200);
    for (const reader of [pending, active]) {
      expect(await row(reader.id)).toMatchObject({
        status: 'unsubscribed',
        verify_token_hash: null,
        verify_expires_at: null,
      });
    }
    expect((await row(other.id))!.status).toBe('active');
    const first = await suppressions();
    expect(first).toMatchObject([{ reason }]);
    expect(JSON.stringify(first)).not.toContain(email);

    // 重送與同信箱的另一個事件不改變結果
    const snapshot = await row(active.id);
    expect(await post(body)).toBe(200);
    expect(await post(event(email, { type: 'email.complained' }))).toBe(200);
    expect(await suppressions()).toEqual(first);
    expect(await row(active.id)).toEqual(snapshot);
  });

  it.each([['Temporary'], ['Transient'], ['Undetermined'], ['']])(
    '退信類型 %s 不寫入',
    async (bounceType) => {
      await db().prepare('DELETE FROM uep_mail_suppressions').run();
      const reader = await subscriber('active');
      const before = await row(reader.id);
      expect(await post(event(reader.email, { bounceType }))).toBe(200);
      expect(await row(reader.id)).toEqual(before);
      expect(await suppressions()).toEqual([]);
    }
  );

  it('缺 bounce 欄位的退信不寫入', async () => {
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
    for (const bounce of [undefined, null, {}]) {
      expect(await post(event(address(), { bounce }))).toBe(200);
    }
    expect(await suppressions()).toEqual([]);
  });

  it('email.suppressed 比照永久退信', async () => {
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
    const reader = await subscriber('active');
    const init = { type: 'email.suppressed', bounce: undefined };
    const foreign = { ...mailTags(makeEnv()), eternity_env: 'elsewhere' };
    expect(await post(event(reader.email, { ...init, tags: foreign }))).toBe(
      200
    );
    expect(await suppressions()).toEqual([]);

    expect(await post(event(reader.email, init))).toBe(200);
    expect(await suppressions()).toMatchObject([{ reason: 'bounce' }]);
    expect((await row(reader.id))!.status).toBe('unsubscribed');
  });

  it('只有形狀認不得的事件記 warn，內容不含信箱', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const email = address();
    const ours = mailTags(makeEnv());
    const logged = async (init: EventInit) => {
      warn.mockClear();
      expect(await post(event(email, init))).toBe(200);
      const lines = warn.mock.calls.map((args) => args.join(' '));
      expect(lines.join()).not.toContain(email);
      return lines;
    };

    for (const type of [
      'email.bounced',
      'email.complained',
      'email.suppressed',
    ]) {
      for (const tags of [undefined, 'text', [], { eternity_env: 1 }]) {
        expect(await logged({ type, tags })).toEqual([
          `[webhook] 略過 ${type}：無法辨識的 tags`,
        ]);
      }
    }
    for (const to of [[], ['not-an-address']]) {
      expect(await logged({ to })).toEqual([
        '[webhook] 略過 email.bounced：無法辨識的 recipients',
      ]);
    }
    // 別的環境或類別是正常情況
    for (const tags of [
      { ...ours, eternity_env: 'elsewhere' },
      { ...ours, eternity_category: 'contact' },
      { eternity_category: 'contact' },
    ]) {
      expect(await logged({ tags })).toEqual([]);
    }
    expect(await logged({ type: 'email.delivered', tags: {} })).toEqual([]);
    warn.mockRestore();
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
  });

  it('不處理的事件類型與格式不合的收件人回 200 不寫入', async () => {
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
    const email = address();
    expect(await post(event(email, { type: 'email.delivered' }))).toBe(200);
    expect(await post(event(email, { to: ['not-an-address'] }))).toBe(200);
    expect(await suppressions()).toEqual([]);
  });

  it('原本 active 的讀者可改訂其他信箱；原信箱任何帳號都 409', async () => {
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
    const reader = await subscriber('active');
    const next = address();
    // 處理前：active 不接受改信箱
    expect(
      (await readerSubscription(reader.token, 'POST', next)).body.data!.status
    ).toBe('active');

    expect(await post(event(reader.email))).toBe(200);
    expect(
      (await readerSubscription(reader.token, 'GET')).body.data!.status
    ).toBe('suppressed');
    expect(
      (await readerSubscription(reader.token, 'POST', reader.email)).status
    ).toBe(409);
    const stranger = await registerReader();
    expect(
      (await readerSubscription(stranger.token, 'POST', reader.email)).status
    ).toBe(409);
    const changed = await readerSubscription(reader.token, 'POST', next);
    expect(changed.status).toBe(200);
    expect(changed.body.data!.status).toBe('pending');

    // 後台解除抑制後可再訂閱
    const env = makeEnv();
    const admin = await adminToken();
    const removed = await handleAdminMailRoutes(
      '/api/admin/mail/suppressions/remove',
      new Request('https://api.example.com/x', {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin}` },
        body: JSON.stringify({ email: reader.email }),
      }),
      env,
      {}
    );
    expect(removed!.status).toBe(200);
    expect(
      (await readerSubscription(stranger.token, 'POST', reader.email)).status
    ).toBe(200);
  });

  it('已拒收的信箱保留原本的原因，訂閱仍退訂', async () => {
    await db().prepare('DELETE FROM uep_mail_suppressions').run();
    const reader = await subscriber('active');
    await suppressEmail(db(), reader.email, 'rejected');
    expect(await post(event(reader.email))).toBe(200);
    expect(await suppressions()).toMatchObject([{ reason: 'rejected' }]);
    expect((await row(reader.id))!.status).toBe('unsubscribed');
  });

  it('對得回的寄送紀錄記下原因，狀態不變', async () => {
    const insert = (providerId: string, status: string) =>
      db()
        .prepare(
          `INSERT INTO mail_deliveries (campaign_id, user_id, email, email_hash, status, provider_id)
           VALUES ('hook-campaign', 1, 'x@example.com', ?1, ?2, ?3)`
        )
        .bind(`hash-${providerId}`, status, providerId)
        .run();
    await db()
      .prepare(
        `INSERT INTO mail_campaigns (id, subject, status, created_by, created_at, updated_at)
         VALUES ('hook-campaign', 's', 'done', 'admin', 'now', 'now')`
      )
      .run();
    await insert('p-bounced', 'sent');
    await insert('p-other', 'sent');
    const untouched = ['queued', 'sending', 'failed', 'skipped', 'unknown'];
    for (const status of untouched) await insert(`p-${status}`, status);

    const email = address();
    expect(await post(event(email, { emailId: 'p-bounced' }))).toBe(200);
    for (const status of untouched) {
      expect(await post(event(email, { emailId: `p-${status}` }))).toBe(200);
    }
    const { results } = await db()
      .prepare(
        "SELECT provider_id, status, error FROM mail_deliveries WHERE campaign_id = 'hook-campaign' ORDER BY id"
      )
      .all();
    expect(results).toEqual([
      { provider_id: 'p-bounced', status: 'sent', error: 'bounce' },
      { provider_id: 'p-other', status: 'sent', error: null },
      ...untouched.map((status) => ({
        provider_id: `p-${status}`,
        status,
        error: null,
      })),
    ]);
  });
});
