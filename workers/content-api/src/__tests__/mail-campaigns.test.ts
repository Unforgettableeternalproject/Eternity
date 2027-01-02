import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleAdminMailRoutes } from '../admin-mail';
import { signJwt } from '../auth';
import worker from '../index';
import {
  pauseCampaign,
  purgeDeliveryEmails,
  resumePendingCampaigns,
  runScheduledMail,
  sendNextBatch,
} from '../mail-delivery';
import { NOTIFICATION_DAILY_BUDGET, quotaStatus } from '../mail-quota';
import {
  createMailer,
  type BatchMailer,
  type BatchResult,
  type MailMessage,
} from '../mailer';
import { computePageContentHash } from '../page-versions';
import type { Env } from '../types';
import { emailHash, suppressEmail } from '../uep-subscription';

/**
 * 更新通知信：候選清單、草稿、確認寄出、分批寄送與後台端點。
 * 流程用假寄信器；服務端錯誤的判讀用真的寄信器加假的 fetch。
 */

const testEnv: Env = {
  ...(env as unknown as Env),
  // 假的寄信設定；寄出一律走注入的假寄信器或假 fetch
  RESEND_API_KEY: 'test-key',
  MAIL_FROM: 'U.E.P <noreply@example.com>',
};
const db = () => testEnv.CONTENT_DB;
const BASE = '/api/admin/mail';
const SITE = 'https://site.example.com';
const API = 'https://mail-api.example.com';

// ===== 假寄信器 =====

interface Sent {
  key: string;
  messages: MailMessage[];
}

let batches: Sent[] = [];
/** 依序取用；取完後一律接受 */
let scripted: BatchResult[] = [];

const accept = (messages: MailMessage[]): BatchResult => ({
  kind: 'accepted',
  results: messages.map((_, i) => ({
    allowed: true,
    id: `provider-${batches.length}-${i}`,
  })),
});

const mailer: BatchMailer = {
  async sendBatch(messages, key) {
    batches.push({ key, messages });
    return scripted.shift() ?? accept(messages);
  },
};

const apiError = (
  status: number | null,
  name: string | null = null
): BatchResult => ({ kind: 'error', status, name });

const allRecipients = () =>
  batches.flatMap((batch) => batch.messages.map((message) => message.to));

// ===== 請求 =====

const adminToken = () =>
  signJwt(
    {
      sub: 'boss',
      role: 'super_admin',
      display_name: 'Boss',
      iat: 0,
      exp: 9999999999,
      jti: 'a',
    },
    'test-jwt-secret'
  );

interface Reply {
  status: number;
  body: { ok: boolean; data?: any; error?: string; details?: any };
}

async function call(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    token?: string | null;
    env?: Env;
    mailer?: BatchMailer;
  } = {}
): Promise<Reply> {
  const headers = new Headers();
  const token = init.token === undefined ? await adminToken() : init.token;
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const request = new Request(`https://worker.example.com${BASE}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const res = await handleAdminMailRoutes(
    new URL(request.url).pathname,
    request,
    init.env ?? testEnv,
    {},
    init.mailer ?? mailer
  );
  return { status: res!.status, body: (await res!.json()) as Reply['body'] };
}

const post = (path: string, body: unknown = {}) =>
  call(path, { method: 'POST', body });

const updatedAtOf = async (id: string): Promise<string> =>
  (await call(`/campaigns/${id}`)).body.data?.updatedAt;

const confirm = async (id: string, init: { env?: Env } = {}) =>
  call(`/campaigns/${id}/confirm`, {
    method: 'POST',
    body: { expectedUpdatedAt: await updatedAtOf(id) },
    ...init,
  });

// ===== 資料 =====

let sequence = 0;

async function subscriber(
  email: string,
  {
    status = 'active',
    active = 1,
    deleted = false,
  }: { status?: string; active?: number; deleted?: boolean } = {}
): Promise<number> {
  const now = new Date().toISOString();
  const user = await db()
    .prepare(
      `INSERT INTO uep_users (username, password_hash, alias, is_active, deleted_at, created_at, updated_at)
       VALUES (?, 'x', '代稱', ?, ?, ?, ?) RETURNING id`
    )
    .bind(`member-${++sequence}`, active, deleted ? now : null, now, now)
    .first<{ id: number }>();
  await db()
    .prepare(
      `INSERT INTO uep_subscriptions (user_id, email, email_hash, status, updated_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .bind(user!.id, email, await emailHash(email), status, now)
    .run();
  return user!.id;
}

const address = (i: number) => `user${String(i).padStart(3, '0')}@example.com`;

async function subscribers(count: number) {
  for (let i = 0; i < count; i++) await subscriber(address(i));
}

async function page(
  id: string,
  fields: {
    area?: string;
    slug?: string;
    title?: string;
    pageType?: string;
    content?: string;
    metadata?: Record<string, unknown>;
    status?: string;
    deleted?: boolean;
    isPublic?: number;
    parent?: string;
  } = {}
) {
  const area = fields.area ?? id.split('/')[0];
  await db()
    .prepare(
      `INSERT INTO pages (id, area, title, slug, sort_order, content, status, metadata,
         depth, page_type, created_at, updated_at, deleted_at, is_public, parent_id)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, 1, ?, '2000-01-01', '2000-01-01', ?, ?, ?)`
    )
    .bind(
      id,
      area,
      fields.title ?? `標題 ${id}`,
      fields.slug ?? id.slice(area.length + 1),
      fields.content ?? '[{"id":"b","type":"paragraph","content":"內文秘密"}]',
      fields.status ?? 'synced',
      JSON.stringify(fields.metadata ?? {}),
      fields.pageType ?? 'section',
      fields.deleted ? '2000-01-01' : null,
      fields.isPublic ?? 1,
      fields.parent ?? null
    )
    .run();
}

const ANNOUNCEMENT = 'storage/changelog/first';

const DRAFT = {
  subject: '本週更新',
  intro: '作者的短引言',
  items: [{ pageId: ANNOUNCEMENT }],
};

async function draft(body: Record<string, unknown> = DRAFT): Promise<string> {
  const res = await post('/campaigns', body);
  expect(res.body).toMatchObject({ ok: true });
  return res.body.data.id;
}

async function confirmed(
  body: Record<string, unknown> = DRAFT
): Promise<string> {
  const id = await draft(body);
  const res = await confirm(id);
  expect(res.body).toMatchObject({ ok: true });
  return id;
}

const sendNext = (id: string, now?: Date) =>
  sendNextBatch(testEnv, id, mailer, now);

const campaign = (id: string) =>
  db()
    .prepare('SELECT * FROM mail_campaigns WHERE id = ?')
    .bind(id)
    .first<Record<string, any>>();

async function deliveries(id: string) {
  const { results } = await db()
    .prepare('SELECT * FROM mail_deliveries WHERE campaign_id = ? ORDER BY id')
    .bind(id)
    .all<Record<string, any>>();
  return results;
}

const statuses = async (id: string) =>
  (await deliveries(id)).map((row) => row.status);

const used = async () => (await quotaStatus(db())).used;

const setUsed = (sent: number) =>
  db()
    .prepare(
      'INSERT OR REPLACE INTO mail_daily_usage (day, sent) VALUES (?, ?)'
    )
    .bind(new Date().toISOString().slice(0, 10), sent)
    .run();

const notified = (pageId: string) =>
  db()
    .prepare('SELECT * FROM mail_notified WHERE page_id = ?')
    .bind(pageId)
    .first<{ content_hash: string; notified_at: string }>();

beforeEach(async () => {
  batches = [];
  scripted = [];
  await db().batch(
    [
      'mail_deliveries',
      'mail_campaigns',
      'mail_notified',
      'mail_daily_usage',
      'uep_subscriptions',
      'uep_mail_suppressions',
      'uep_users',
      'pages',
    ].map((table) => db().prepare(`DELETE FROM ${table}`))
  );
  await page(ANNOUNCEMENT, { pageType: 'stuff', title: '第一則公告' });
});

// ===== 候選清單 =====

describe('候選清單', () => {
  const candidates = async () => (await call('/candidates')).body.data;
  const ids = (list: Array<{ pageId: string }>) =>
    list.map((item) => item.pageId).sort();

  it('公告與內容分開；排除刪除、隱藏與容器頁', async () => {
    await page('history/open');
    await page('echoes/song-a', { pageType: 'song' });
    await page('history/gone', { deleted: true });
    await page('history/hidden', { metadata: { hidden: true } });
    await page('history/chapter', { pageType: 'chapter' });
    await page('storage/changelog', { pageType: 'clearing' });

    const data = await candidates();
    expect(ids(data.announcements)).toEqual([ANNOUNCEMENT]);
    expect(ids(data.content)).toEqual(['echoes/song-a', 'history/open']);
    expect(
      data.content.find((item: any) => item.pageId === 'echoes/song-a')
    ).toMatchObject({
      url: `${SITE}/echoes?song=song-a`,
      lastNotifiedAt: null,
      changed: true,
    });
  });

  it('只看內容雜湊，updated_at 改變不算變動', async () => {
    await page('history/open');
    const row = await db()
      .prepare(
        "SELECT title, content, metadata FROM pages WHERE id = 'history/open'"
      )
      .first<{ title: string; content: string; metadata: string }>();
    await db()
      .prepare('INSERT INTO mail_notified VALUES (?, ?, ?)')
      .bind(
        'history/open',
        await computePageContentHash(row!.title, row!.content, row!.metadata),
        '2001-01-01T00:00:00.000Z'
      )
      .run();
    await db().prepare("UPDATE pages SET updated_at = '2030-01-01'").run();
    expect((await candidates()).content).toEqual([]);

    await db()
      .prepare("UPDATE pages SET title = '改過' WHERE id = 'history/open'")
      .run();
    expect((await candidates()).content).toMatchObject([
      {
        pageId: 'history/open',
        changed: true,
        lastNotifiedAt: '2001-01-01T00:00:00.000Z',
      },
    ]);
  });

  it('鎖定、需旗標與訪客不公開的頁面帶標記但不排除', async () => {
    await page('history/open');
    await page('history/locked', { metadata: { locked: true } });
    await page('history/flagged', { metadata: { requiresFlags: ['a'] } });
    await page('history/private', { isPublic: 0 });

    const flags = Object.fromEntries(
      (await candidates()).content.map((item: any) => [item.pageId, item.flags])
    );
    expect(flags['history/open']).toEqual({
      locked: false,
      gated: false,
      notPublic: false,
    });
    expect(flags['history/locked']).toMatchObject({ locked: true });
    expect(flags['history/flagged']).toMatchObject({ gated: true });
    expect(flags['history/private']).toMatchObject({ notPublic: true });
  });

  it('上層隱藏或已刪除的頁面不列出，上層鎖定的帶鎖定標記', async () => {
    await page('history/hidden-arc', {
      pageType: 'arc',
      metadata: { hidden: true },
    });
    await page('history/gone-arc', { pageType: 'arc', deleted: true });
    await page('history/locked-arc', {
      pageType: 'arc',
      metadata: { locked: true },
    });
    await page('history/under-hidden', { parent: 'history/hidden-arc' });
    await page('history/under-gone', { parent: 'history/gone-arc' });
    await page('history/under-locked', { parent: 'history/locked-arc' });

    const { content } = await candidates();
    expect(ids(content)).toEqual(['history/under-locked']);
    expect(content[0].flags).toMatchObject({ locked: true });

    const res = await post('/campaigns', {
      subject: 'x',
      items: [
        { pageId: 'history/under-hidden' },
        { pageId: 'history/under-gone' },
      ],
    });
    expect(res.status).toBe(409);
    expect(res.body.details.pageIds).toEqual([
      'history/under-hidden',
      'history/under-gone',
    ]);
  });
});

// ===== 草稿、預覽與測試信 =====

describe('草稿與預覽', () => {
  it('建立、更新、列表、刪除；顯示文字預設為頁面標題', async () => {
    const id = await draft();
    let res = await call(`/campaigns/${id}`);
    expect(res.body.data).toMatchObject({
      status: 'draft',
      createdBy: 'boss',
      items: [
        {
          pageId: ANNOUNCEMENT,
          label: '第一則公告',
          available: true,
          url: `${SITE}/storage?page=changelog/first`,
        },
      ],
    });

    res = await call(`/campaigns/${id}`, {
      method: 'PUT',
      body: {
        ...DRAFT,
        subject: '改過的主旨',
        items: [{ pageId: ANNOUNCEMENT, label: '自訂文字' }],
      },
    });
    expect(res.body.data).toMatchObject({
      subject: '改過的主旨',
      items: [{ label: '自訂文字' }],
    });
    expect((await call('/campaigns')).body.data.campaigns).toHaveLength(1);

    expect((await post(`/campaigns/${id}/delete`)).status).toBe(200);
    expect((await call(`/campaigns/${id}`)).status).toBe(404);
  });

  it.each([
    [{ subject: '' }, 'subject'],
    [{ subject: '兩行\n主旨' }, 'subject'],
    [{ subject: 'ok', intro: 1 }, 'intro'],
    [{ subject: 'ok', items: [{}] }, 'items'],
    [
      {
        subject: 'ok',
        items: [{ pageId: ANNOUNCEMENT }, { pageId: ANNOUNCEMENT }],
      },
      'items',
    ],
  ])('拒絕不合法的草稿 %j', async (body, field) => {
    const res = await post('/campaigns', body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: 'invalid_input',
      details: { field },
    });
  });

  it('不存在或不可通知的頁面不能放進草稿', async () => {
    await page('history/hidden', { metadata: { hidden: true } });
    const res = await post('/campaigns', {
      subject: 'x',
      items: [{ pageId: 'history/hidden' }, { pageId: 'history/none' }],
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'item_unavailable',
      details: { pageIds: ['history/hidden', 'history/none'] },
    });
  });

  it('信件只有主旨、引言、顯示文字與連結，且跳脫使用者文字', async () => {
    await page('echoes/album/song-a', { pageType: 'song' });
    const id = await draft({
      subject: '更新 <b>',
      intro: '第一行\n<script>',
      items: [{ pageId: ANNOUNCEMENT }, { pageId: 'echoes/album/song-a' }],
    });
    const { html, text } = (await call(`/campaigns/${id}/preview`)).body.data;

    for (const body of [html, text]) {
      expect(body).not.toContain('內文秘密');
      expect(body).toContain(`${SITE}/storage?page=changelog/first`);
      expect(body).toContain(`${SITE}/echoes?song=album/song-a`);
      expect(body).toContain(`${SITE}/subscription/unsubscribe?token=preview`);
    }
    expect(html).toContain('更新 &lt;b&gt;');
    expect(html).toContain('第一行<br>&lt;script&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/<img|<link|src=/);
  });

  it('測試信加標記、走寄信器並計入額度；確定沒寄出才退額度', async () => {
    const id = await draft();
    const test = async () =>
      (await post(`/campaigns/${id}/test`, { email: 'Author@example.com' }))
        .body.data;
    expect(await test()).toEqual({ mailSent: true });
    expect(batches[0].messages[0]).toMatchObject({
      to: 'author@example.com',
      subject: '[測試] 本週更新',
    });
    await test();
    expect(batches[1].key).not.toBe(batches[0].key);
    expect(await used()).toBe(2);

    for (const result of [
      apiError(422, 'validation_error'),
      { kind: 'not_configured' } as const,
      { kind: 'accepted', results: [{ allowed: false, id: null }] } as const,
    ]) {
      scripted = [result as BatchResult];
      expect(await test()).toEqual({ mailSent: false });
      expect(await used()).toBe(2);
    }
    // 逾時與服務端錯誤可能已寄出
    scripted = [apiError(null), apiError(500)];
    await test();
    await test();
    expect(await used()).toBe(4);
  });

  it('額度用盡時不寄測試信；抑制名單內的地址不寄', async () => {
    const id = await draft();
    await suppressEmail(db(), 'blocked@example.com', 'rejected');
    const blocked = await post(`/campaigns/${id}/test`, {
      email: 'blocked@example.com',
    });
    expect(blocked.body.error).toBe('suppressed');

    await setUsed(NOTIFICATION_DAILY_BUDGET);
    const res = await post(`/campaigns/${id}/test`, {
      email: 'author@example.com',
    });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('budget_exhausted');
    expect(batches).toHaveLength(0);
  });
});

// ===== 名單與確認 =====

describe('確認寄出', () => {
  it('名單排除停用、刪除、未驗證與抑制，同一收件匣只算一次', async () => {
    await subscriber('a@example.com');
    await subscriber('a+tag@example.com');
    await subscriber('b@example.com');
    await subscriber('pending@example.com', { status: 'pending' });
    await subscriber('gone@example.com', { status: 'unsubscribed' });
    await subscriber('disabled@example.com', { active: 0 });
    await subscriber('deleted@example.com', { deleted: true });
    await subscriber('suppressed@example.com');
    await suppressEmail(db(), 'suppressed@example.com', 'bounce');

    expect((await call('/overview')).body.data).toMatchObject({
      recipients: 2,
      quota: { limit: 50, used: 0, remaining: 50 },
    });
    const id = await confirmed();
    expect((await deliveries(id)).map((row) => row.email)).toEqual([
      'a@example.com',
      'b@example.com',
    ]);
  });

  it('只有草稿能確認，名單與內容凍結', async () => {
    await subscriber('a@example.com');
    const id = await confirmed();
    const again = await confirm(id);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('not_draft');

    await subscriber('late@example.com');
    await db().prepare("UPDATE pages SET title = '改過', slug = 'x'").run();
    await sendNext(id);
    expect(allRecipients()).toEqual(['a@example.com']);
    expect(batches[0].messages[0].text).toContain('第一則公告');
    expect(batches[0].messages[0].text).toContain('page=changelog/first');

    const edit = await call(`/campaigns/${id}`, { method: 'PUT', body: DRAFT });
    expect(edit.body.error).toBe('not_draft');
    expect((await post(`/campaigns/${id}/delete`)).body.error).toBe(
      'not_draft'
    );
  });

  it('同時確認兩次只有一次成功，名單不重複', async () => {
    await subscribers(3);
    const id = await draft();
    const results = await Promise.all([confirm(id), confirm(id)]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await deliveries(id)).toHaveLength(3);
  });

  it('沒有項目、沒有收件人或缺設定時拒絕，維持草稿', async () => {
    const empty = await draft({ subject: 'x' });
    expect((await confirm(empty)).body.error).toBe('no_items');
    const id = await draft();
    expect((await confirm(id)).body.error).toBe('no_recipients');
    await subscriber('a@example.com');
    const res = await confirm(id, {
      env: { ...testEnv, API_PUBLIC_URL: undefined },
    });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('mail_not_configured');
    expect((await campaign(id))?.status).toBe('draft');
    expect(
      (await call(`/campaigns/${id}/send-next`, { method: 'POST' })).body.error
    ).toBe('not_confirmed');
  });
});

// ===== 分批寄送 =====

describe('分批寄送', () => {
  it('依批次切割，key 由 campaign 與批次號組成，完成後記錄通知', async () => {
    await subscribers(23);
    const id = await confirmed();
    const first = await post(`/campaigns/${id}/send-next`);
    expect(first.body.data).toMatchObject({
      outcome: 'sent',
      batch: { no: 1, sent: 10, skipped: 0, failed: 0 },
      campaign: { status: 'sending', counts: { sent: 10, queued: 13 } },
      quota: { used: 10 },
    });
    expect(await notified(ANNOUNCEMENT)).toBeNull();
    expect((await sendNext(id)).outcome).toBe('sent');
    expect((await sendNext(id)).outcome).toBe('done');
    expect((await sendNext(id)).outcome).toBe('done');

    expect(batches.map((batch) => batch.messages.length)).toEqual([10, 10, 3]);
    expect(batches.map((batch) => batch.key)).toEqual(
      [1, 2, 3].map((n) => `campaign/${id}/batch/${n}`)
    );
    expect(new Set(allRecipients()).size).toBe(23);
    expect(await used()).toBe(23);
    expect(await campaign(id)).toMatchObject({ status: 'done' });

    const page = await db()
      .prepare('SELECT title, content, metadata FROM pages')
      .first<{ title: string; content: string; metadata: string }>();
    expect(await notified(ANNOUNCEMENT)).toMatchObject({
      content_hash: await computePageContentHash(
        page!.title,
        page!.content,
        page!.metadata
      ),
    });
  });

  it('記錄的是凍結當下的雜湊', async () => {
    await subscriber('a@example.com');
    const id = await confirmed();
    await db().prepare("UPDATE pages SET title = '確認後改過'").run();
    await sendNext(id);
    const res = await call('/candidates');
    expect(res.body.data.announcements[0]).toMatchObject({ changed: true });
  });

  it('每封信的退訂 token 不同、有效，且在標頭與信尾', async () => {
    await subscribers(3);
    const id = await confirmed();
    await sendNext(id);

    const tokens = batches[0].messages.map((message) => {
      const url = new URL(message.headers!['List-Unsubscribe'].slice(1, -1));
      expect(url.origin).toBe(API);
      expect(message.headers!['List-Unsubscribe-Post']).toBe(
        'List-Unsubscribe=One-Click'
      );
      const token = url.searchParams.get('token')!;
      const landing = `${SITE}/subscription/unsubscribe?token=${token}`;
      expect(message.text).toContain(landing);
      expect(message.html).toContain(landing);
      expect(message.html).not.toContain('{{');
      return token;
    });
    expect(new Set(tokens).size).toBe(3);

    for (const token of tokens) {
      const res = await worker.fetch(
        new Request(`${API}/api/uep/subscription/unsubscribe?token=${token}`, {
          method: 'POST',
        }),
        testEnv,
        {} as ExecutionContext
      );
      expect(res.status).toBe(200);
    }
    expect((await call('/overview')).body.data.recipients).toBe(0);
  });

  it('同時呼叫兩次不會重寄', async () => {
    await subscribers(25);
    const id = await confirmed();
    const results = await Promise.all([sendNext(id), sendNext(id)]);
    expect(results.map((r) => r.outcome)).toContain('sent');
    expect(new Set(allRecipients()).size).toBe(allRecipients().length);
    expect(await used()).toBe(allRecipients().length);
  });

  it('已有送出中的批次時不認領下一批', async () => {
    await subscribers(25);
    const id = await confirmed();
    scripted = [apiError(null)];
    await sendNext(id);
    // 模擬兩個呼叫同時通過前置查詢：這一邊沒看到送出中的批次
    const blind = {
      ...testEnv,
      CONTENT_DB: {
        prepare(sql: string) {
          return db().prepare(
            sql.includes('ORDER BY id LIMIT 1')
              ? sql.replace("status = 'sending'", "status = 'none'")
              : sql
          );
        },
        batch: (statements: D1PreparedStatement[]) => db().batch(statements),
      } as unknown as D1Database,
    };
    expect((await sendNextBatch(blind, id, mailer)).outcome).toBe('busy');
    expect(batches).toHaveLength(1);
    expect(await used()).toBe(10);
  });

  it('送出中的批次在認領期限內不重送', async () => {
    await subscribers(15);
    const id = await confirmed();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: BatchMailer = {
      async sendBatch(messages, key) {
        await gate;
        return mailer.sendBatch(messages, key);
      },
    };
    const first = sendNextBatch(testEnv, id, slow);
    await vi.waitFor(async () =>
      expect(await statuses(id)).toContain('sending')
    );
    expect((await sendNext(id)).outcome).toBe('busy');
    expect(batches).toHaveLength(0);
    release();
    expect((await first).outcome).toBe('sent');
  });

  it('中斷後以同一個 key 與內容續寄', async () => {
    await subscribers(15);
    const id = await confirmed();
    const broken: BatchMailer = {
      async sendBatch(messages, key) {
        batches.push({ key, messages });
        throw new Error('中斷');
      },
    };
    await expect(sendNextBatch(testEnv, id, broken)).rejects.toThrow('中斷');
    expect(await statuses(id)).toContain('sending');

    const later = new Date(Date.now() + 5 * 60 * 1000);
    expect((await sendNext(id, later)).outcome).toBe('sent');
    expect(batches[1]).toEqual(batches[0]);
    expect(await used()).toBe(10);
  });

  it('超過重送期限仍不明的標為 unknown，不自動重寄', async () => {
    await subscribers(15);
    const id = await confirmed();
    scripted = [apiError(null)];
    expect((await sendNext(id)).outcome).toBe('uncertain');

    const later = new Date(Date.now() + 24 * 3600 * 1000);
    await sendNext(id, later);
    const result = await statuses(id);
    expect(result.filter((s) => s === 'unknown')).toHaveLength(10);
    expect(result.filter((s) => s === 'sent')).toHaveLength(5);
    expect(batches[1].messages.map((m) => m.to)).not.toContain(address(0));
    expect((await campaign(id))?.status).toBe('done');
  });

  it.each([
    ['queued', 'disabled'],
    ['queued', 'deleted'],
    ['queued', 'unsubscribed'],
    ['queued', 'suppressed'],
    ['queued', 'changed'],
  ])('每批送出前再過濾（%s／%s）', async (_, change) => {
    await subscriber('keep@example.com');
    const userId = await subscriber('leave@example.com');
    const id = await confirmed();
    const statements: Record<string, string> = {
      disabled: 'UPDATE uep_users SET is_active = 0 WHERE id = ?',
      deleted: "UPDATE uep_users SET deleted_at = '2000' WHERE id = ?",
      unsubscribed:
        "UPDATE uep_subscriptions SET status = 'unsubscribed' WHERE user_id = ?",
      changed:
        "UPDATE uep_subscriptions SET email = 'new@example.com' WHERE user_id = ?",
    };
    if (change === 'suppressed') {
      await suppressEmail(db(), 'leave@example.com', 'complaint');
    } else {
      await db().prepare(statements[change]).bind(userId).run();
    }
    await sendNext(id);
    expect(allRecipients()).toEqual(['keep@example.com']);
    expect(await statuses(id)).toEqual(['sent', 'skipped']);
    expect(await used()).toBe(1);
  });

  it('重送前也過濾；服務端回 key 衝突時標為 unknown', async () => {
    await subscribers(2);
    const id = await confirmed();
    scripted = [apiError(500)];
    await sendNext(id);
    await suppressEmail(db(), address(1), 'complaint');

    scripted = [apiError(409, 'invalid_idempotent_request')];
    await sendNext(id);
    expect(batches[1].key).toBe(batches[0].key);
    expect(batches[1].messages.map((m) => m.to)).toEqual([address(0)]);
    expect(await statuses(id)).toEqual(['unknown', 'skipped']);
  });

  it('全部被過濾掉時結束，不記錄通知', async () => {
    await subscriber('a@example.com');
    const id = await confirmed();
    await suppressEmail(db(), 'a@example.com', 'bounce');
    expect((await sendNext(id)).outcome).toBe('done');
    expect(batches).toHaveLength(0);
    expect(await notified(ANNOUNCEMENT)).toBeNull();
  });
});

// ===== 額度與錯誤 =====

describe('額度', () => {
  it('剩餘額度用得完，用盡後轉為 paused', async () => {
    await subscribers(12);
    const id = await confirmed();
    await setUsed(NOTIFICATION_DAILY_BUDGET - 7);

    expect((await sendNext(id)).batch).toMatchObject({ sent: 7 });
    expect((await sendNext(id)).outcome).toBe('budget');
    expect(await campaign(id)).toMatchObject({
      status: 'paused',
      pause_reason: 'budget',
    });
    expect(batches).toHaveLength(1);

    // 隔天可直接接著送
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
    expect((await sendNext(id, tomorrow)).outcome).toBe('done');
    expect(allRecipients()).toHaveLength(12);
  });
});

describe('寄信服務的回應', () => {
  it.each(['daily_quota_exceeded', 'monthly_quota_exceeded'])(
    '%s：暫停，信放回待送並還額度',
    async (name) => {
      await subscribers(3);
      const id = await confirmed();
      scripted = [apiError(429, name)];
      expect((await sendNext(id)).outcome).toBe('provider_quota');
      expect(await campaign(id)).toMatchObject({
        status: 'paused',
        pause_reason: 'provider_quota',
      });
      expect(await statuses(id)).toEqual(['queued', 'queued', 'queued']);
      expect(await used()).toBe(0);
    }
  );

  it('速率限制：不暫停，下次重送', async () => {
    await subscribers(3);
    const id = await confirmed();
    scripted = [apiError(429, 'rate_limit_exceeded')];
    expect((await sendNext(id)).outcome).toBe('rate_limited');
    expect((await campaign(id))?.status).toBe('sending');
    expect((await sendNext(id)).outcome).toBe('done');
  });

  it('422：整批標為 failed 並暫停；重試以新批次號重送', async () => {
    await subscribers(3);
    const id = await confirmed();
    scripted = [apiError(422, 'validation_error')];
    const res = await post(`/campaigns/${id}/send-next`);
    expect(res.body.data).toMatchObject({
      outcome: 'rejected',
      batch: { failed: 3 },
      campaign: { status: 'paused', pauseReason: 'provider_error' },
    });
    expect(await used()).toBe(0);
    const detail = (await call(`/campaigns/${id}`)).body.data;
    expect(detail.failures).toHaveLength(3);
    expect(detail.failures[0].error).toBe('validation_error (422)');
    expect((await post(`/campaigns/${id}/send-next`)).body.error).toBe(
      'campaign_paused'
    );

    const retried = await post(`/campaigns/${id}/retry`);
    expect(retried.body.data).toMatchObject({
      queued: 3,
      campaign: { status: 'paused', pauseReason: 'provider_error' },
    });
    await post(`/campaigns/${id}/resume`);
    expect((await sendNext(id)).outcome).toBe('done');
    expect(batches[1].key).toBe(`campaign/${id}/batch/2`);
    expect((await post(`/campaigns/${id}/retry`)).body.error).toBe(
      'nothing_to_retry'
    );
  });

  it.each([500, null])(
    '結果不明（%s）：維持 sending，同一個 key 重送',
    async (status) => {
      await subscribers(3);
      const id = await confirmed();
      scripted = [apiError(status)];
      expect((await sendNext(id)).outcome).toBe('uncertain');
      expect(await statuses(id)).toEqual(['sending', 'sending', 'sending']);
      expect(await used()).toBe(3);

      // 重送被限流時仍維持結果不明
      scripted = [apiError(429, 'rate_limit_exceeded')];
      await sendNext(id);
      expect(await statuses(id)).toEqual(['sending', 'sending', 'sending']);

      expect((await sendNext(id)).outcome).toBe('done');
      expect(new Set(batches.map((b) => b.key)).size).toBe(1);
      expect(await used()).toBe(3);
    }
  );

  it('同一個 key 仍在處理中：保留認領', async () => {
    await subscribers(2);
    const id = await confirmed();
    scripted = [apiError(409, 'concurrent_idempotent_requests')];
    expect((await sendNext(id)).outcome).toBe('busy');
    expect((await sendNext(id)).outcome).toBe('busy');
    expect(batches).toHaveLength(1);
  });
});

describe('寄信器的批次呼叫', () => {
  const mailEnv = (overrides: Partial<Env> = {}): Env => ({
    ...testEnv,
    RESEND_API_KEY: 'test-key',
    MAIL_FROM: 'U.E.P <noreply@example.com>',
    MAIL_TEST_ALLOWLIST: `${address(0)}, ${address(1)}`,
    ...overrides,
  });

  const fakeFetch = (status: number, body: unknown) =>
    vi.fn(async (_input: any, _init?: any) =>
      Response.json(body, { status })
    ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

  it('test 環境只送白名單內的地址，其餘標 skipped 不算寄出', async () => {
    await subscribers(3);
    const id = await confirmed();
    const fetcher = fakeFetch(200, { data: [{ id: 'r-1' }, { id: 'r-2' }] });
    const withAllowlist = mailEnv();
    await sendNextBatch(
      withAllowlist,
      id,
      createMailer(withAllowlist, fetcher)
    );

    const [url, init] = fetcher.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.resend.com/emails/batch');
    expect(new Headers(init.headers).get('Idempotency-Key')).toBe(
      `campaign/${id}/batch/1`
    );
    const payload = JSON.parse(init.body as string);
    expect(payload.map((m: any) => m.to)).toEqual([[address(0)], [address(1)]]);
    expect(payload[0].headers['List-Unsubscribe-Post']).toBe(
      'List-Unsubscribe=One-Click'
    );
    expect(
      (await deliveries(id)).map((row) => [row.status, row.provider_id])
    ).toEqual([
      ['sent', 'r-1'],
      ['sent', 'r-2'],
      ['skipped', null],
    ]);
    expect(await used()).toBe(2);
  });

  it.each([{ RESEND_API_KEY: undefined }, { MAIL_FROM: undefined }])(
    '未設定（%j）：不呼叫服務、不標 sent、暫停',
    async (missing) => {
      await subscribers(2);
      const id = await confirmed();
      const fetcher = fakeFetch(200, {});
      const broken = mailEnv(missing);
      const result = await sendNextBatch(
        broken,
        id,
        createMailer(broken, fetcher)
      );
      expect(result.outcome).toBe('mail_unavailable');
      expect(fetcher).not.toHaveBeenCalled();
      expect(await statuses(id)).toEqual(['queued', 'queued']);
      expect(await used()).toBe(0);
      expect((await campaign(id))?.pause_reason).toBe('mail_unavailable');
      expect((await post(`/campaigns/${id}/resume`)).status).toBe(200);
    }
  );

  it('解析錯誤代碼，不保存服務端訊息', async () => {
    await subscribers(1);
    const id = await confirmed();
    const withAllowlist = mailEnv();
    const fetcher = fakeFetch(422, {
      name: 'validation_error',
      message: `Invalid to: ${address(0)}`,
    });
    await sendNextBatch(
      withAllowlist,
      id,
      createMailer(withAllowlist, fetcher)
    );
    expect((await deliveries(id))[0].error).toBe('validation_error (422)');
  });

  it('連不到服務時結果不明', async () => {
    await subscribers(1);
    const id = await confirmed();
    const withAllowlist = mailEnv();
    const result = await sendNextBatch(
      withAllowlist,
      id,
      createMailer(withAllowlist, async () => {
        throw new Error('offline');
      })
    );
    expect(result.outcome).toBe('uncertain');
    expect(await statuses(id)).toEqual(['sending']);
  });
});

// ===== 暫停、取消、排程 =====

describe('暫停與取消', () => {
  it('手動暫停後不送，resume 才繼續', async () => {
    await subscribers(12);
    const id = await confirmed();
    await sendNext(id);
    expect(
      (await post(`/campaigns/${id}/pause`)).body.data.campaign
    ).toMatchObject({ status: 'paused', pauseReason: 'manual' });
    expect((await post(`/campaigns/${id}/send-next`)).body.error).toBe(
      'campaign_paused'
    );
    await post(`/campaigns/${id}/resume`);
    expect((await sendNext(id)).outcome).toBe('done');
  });

  it('送出途中暫停不會被寄送結果蓋掉', async () => {
    await subscribers(12);
    const id = await confirmed();
    await sendNextBatch(testEnv, id, {
      async sendBatch(messages, key) {
        await pauseCampaign(db(), id);
        return mailer.sendBatch(messages, key);
      },
    });
    expect((await campaign(id))?.status).toBe('paused');
  });

  it('取消後不再寄；不能重試或再取消', async () => {
    await subscribers(12);
    const id = await confirmed();
    await sendNext(id);
    await post(`/campaigns/${id}/cancel`);
    expect((await statuses(id)).filter((s) => s === 'skipped')).toHaveLength(2);
    expect((await post(`/campaigns/${id}/send-next`)).body.error).toBe(
      'campaign_cancelled'
    );
    expect((await post(`/campaigns/${id}/retry`)).body.error).toBe(
      'invalid_state'
    );
    expect((await post(`/campaigns/${id}/cancel`)).body.error).toBe(
      'invalid_state'
    );
    expect(await notified(ANNOUNCEMENT)).toBeNull();
  });
});

describe('排程', () => {
  const prod = () => ({ ...testEnv, ETERNITY_TEST_ENV: undefined });

  it('只續寄寄送中與因額度暫停的 campaign', async () => {
    await subscribers(12);
    const draftId = await draft();
    const manual = await confirmed();
    await post(`/campaigns/${manual}/pause`);
    const quota = await confirmed();
    await db()
      .prepare(
        "UPDATE mail_campaigns SET status = 'paused', pause_reason = 'budget' WHERE id = ?"
      )
      .bind(quota)
      .run();

    expect(await resumePendingCampaigns(prod(), mailer)).toBe(2);
    expect((await campaign(quota))?.status).toBe('done');
    expect((await campaign(manual))?.status).toBe('paused');
    expect((await campaign(draftId))?.status).toBe('draft');
    expect(
      batches.every((batch) => batch.key.startsWith(`campaign/${quota}/`))
    ).toBe(true);
  });

  it('結果不明的批次當輪以同一個 key 再送一次', async () => {
    await subscribers(3);
    const id = await confirmed();
    scripted = [apiError(500)];
    await resumePendingCampaigns(prod(), mailer);
    expect(batches.map((batch) => batch.key)).toEqual([
      `campaign/${id}/batch/1`,
      `campaign/${id}/batch/1`,
    ]);
    expect((await campaign(id))?.status).toBe('done');
  });

  it('超過每日預算時停下', async () => {
    await subscribers(NOTIFICATION_DAILY_BUDGET + 5);
    const id = await confirmed();
    await resumePendingCampaigns(prod(), mailer);
    expect(allRecipients()).toHaveLength(NOTIFICATION_DAILY_BUDGET);
    expect((await campaign(id))?.pause_reason).toBe('budget');
  });

  it('test 環境不自動寄', async () => {
    await subscribers(2);
    await confirmed();
    expect(await resumePendingCampaigns(testEnv, mailer)).toBe(0);
    expect(batches).toHaveLength(0);
  });

  it('清掉完成超過 30 天的收件信箱，保留狀態', async () => {
    await subscribers(2);
    const id = await confirmed();
    await sendNext(id);
    const day = 24 * 3600 * 1000;
    expect(
      await purgeDeliveryEmails(db(), new Date(Date.now() + 29 * day))
    ).toBe(0);
    expect(
      await purgeDeliveryEmails(db(), new Date(Date.now() + 31 * day))
    ).toBe(2);
    expect((await deliveries(id)).map((r) => [r.email, r.status])).toEqual([
      [null, 'sent'],
      [null, 'sent'],
    ]);
  });
});

// ===== 後台端點 =====

describe('抑制名單與訂閱者', () => {
  it('列表只有雜湊前綴；以信箱解除', async () => {
    await suppressEmail(db(), 'blocked@example.com', 'rejected');
    const list = (await call('/suppressions')).body.data.suppressions;
    expect(list).toEqual([
      {
        hashPrefix: (await emailHash('blocked@example.com')).slice(0, 12),
        reason: 'rejected',
        createdAt: expect.any(String),
      },
    ]);
    const remove = () =>
      post('/suppressions/remove', { email: 'Blocked+x@example.com' });
    expect((await remove()).body.data).toEqual({ removed: true });
    expect((await remove()).body.data).toEqual({ removed: false });
    expect((await post('/suppressions/remove', {})).body.error).toBe(
      'invalid_email'
    );
  });

  it('訂閱者清單與各狀態數量', async () => {
    await subscriber('a@example.com');
    await subscriber('b@example.com', { status: 'pending' });
    await subscriber('c@example.com');
    await subscriber('d@example.com', { deleted: true });
    await suppressEmail(db(), 'c@example.com', 'bounce');
    const data = (await call('/subscribers')).body.data;
    expect(data.counts).toEqual({
      pending: 1,
      active: 1,
      unsubscribed: 0,
      suppressed: 1,
    });
    expect(data.subscribers).toHaveLength(3);
    expect(data.subscribers[0]).toHaveProperty('username');
  });
});

describe('權限與缺表', () => {
  const paths = [
    '/candidates',
    '/overview',
    '/subscribers',
    '/suppressions',
    '/campaigns',
    '/campaigns/00000000-0000-0000-0000-000000000000',
    '/campaigns/00000000-0000-0000-0000-000000000000/send-next',
  ];

  it('匿名、讀者、API_TOKEN 與 LOBBY_TOKEN 都被拒', async () => {
    const secured = {
      ...testEnv,
      API_TOKEN: 'api-secret',
      LOBBY_TOKEN: 'lobby-secret',
    };
    const reader = await signJwt(
      {
        sub: 'someone',
        role: 'reader',
        display_name: 'R',
        iat: 0,
        exp: 9999999999,
        jti: 'r',
      },
      'test-jwt-secret'
    );
    for (const token of [null, reader, 'api-secret', 'lobby-secret']) {
      for (const path of paths) {
        for (const method of ['GET', 'POST']) {
          const res = await worker.fetch(
            new Request(`${API}${BASE}${path}`, {
              method,
              headers: token ? { Authorization: `Bearer ${token}` } : {},
            }),
            secured,
            {} as ExecutionContext
          );
          expect([401, 403], `${method} ${path}`).toContain(res.status);
        }
      }
    }
  });

  it('admin 經由 Worker 可用；錯誤方法回 405', async () => {
    const res = await worker.fetch(
      new Request(`${API}${BASE}/overview`, {
        headers: { Authorization: `Bearer ${await adminToken()}` },
      }),
      testEnv,
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect((await post('/overview')).status).toBe(405);
  });

  it('缺表時回 503，排程不拋錯', async () => {
    const missing = {
      ...testEnv,
      CONTENT_DB: {
        prepare(sql: string) {
          return db().prepare(sql.replace(/\bmail_(\w+)/g, 'mail_$1_missing'));
        },
        batch: (statements: D1PreparedStatement[]) => db().batch(statements),
      } as unknown as D1Database,
    };
    const res = await call('/campaigns', { env: missing });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('mail_schema_missing');

    const error = vi.spyOn(console, 'error');
    await runScheduledMail(missing);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

// ===== 退訂、版本與設定 =====

describe('同一收件匣的多個帳號', () => {
  it('一般退訂連結讓整個收件匣退出；面板取消只動自己', async () => {
    const first = await subscriber('same@example.com');
    const second = await subscriber('same+tag@example.com');
    await subscriber('other@example.com');
    const id = await confirmed();
    await sendNext(id);

    const url = batches[0].messages[0].headers!['List-Unsubscribe'].slice(
      1,
      -1
    );
    await worker.fetch(
      new Request(url, { method: 'POST' }),
      testEnv,
      {} as ExecutionContext
    );
    const statusOf = async (userId: number) =>
      (
        await db()
          .prepare('SELECT status FROM uep_subscriptions WHERE user_id = ?')
          .bind(userId)
          .first<{ status: string }>()
      )?.status;
    expect(await statusOf(first)).toBe('unsubscribed');
    expect(await statusOf(second)).toBe('unsubscribed');
    const next = await confirmed();
    expect((await deliveries(next)).map((row) => row.email)).toEqual([
      'other@example.com',
    ]);
  });

  it('面板取消只取消自己那列', async () => {
    await subscriber('same@example.com');
    const mine = await subscriber('same+tag@example.com');
    const username = await db()
      .prepare('SELECT username FROM uep_users WHERE id = ?')
      .bind(mine)
      .first<{ username: string }>();
    const token = await signJwt(
      {
        sub: username!.username,
        role: 'reader',
        display_name: 'R',
        iat: 0,
        exp: 9999999999,
        jti: 'r',
      },
      'test-jwt-secret'
    );
    await worker.fetch(
      new Request(`${API}/api/uep/subscription`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }),
      testEnv,
      {} as ExecutionContext
    );
    expect((await call('/overview')).body.data.recipients).toBe(1);
  });
});

describe('寄信設定', () => {
  it.each([{ RESEND_API_KEY: undefined }, { MAIL_FROM: undefined }])(
    '缺寄信設定（%j）：不能確認與寄測試信，仍可預覽',
    async (missing) => {
      await subscriber('a@example.com');
      const id = await draft();
      const broken = { ...testEnv, ...missing };
      expect((await confirm(id, { env: broken })).body.error).toBe(
        'mail_not_configured'
      );
      const test = await call(`/campaigns/${id}/test`, {
        method: 'POST',
        body: { email: 'a@example.com' },
        env: broken,
      });
      expect(test.status).toBe(503);
      expect(await used()).toBe(0);
      expect((await campaign(id))?.status).toBe('draft');
      expect(await deliveries(id)).toHaveLength(0);
      expect(
        (await call(`/campaigns/${id}/preview`, { env: broken })).status
      ).toBe(200);
    }
  );
});

describe('草稿版本', () => {
  const confirmWith = (id: string, body: unknown) =>
    post(`/campaigns/${id}/confirm`, body);

  it('版本不符或沒帶版本時不寄', async () => {
    await subscriber('a@example.com');
    const id = await draft();
    const before = await updatedAtOf(id);
    await call(`/campaigns/${id}`, {
      method: 'PUT',
      body: { ...DRAFT, subject: '別處改過' },
    });
    const stale = await confirmWith(id, { expectedUpdatedAt: before });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('stale_draft');
    expect((await confirmWith(id, {})).body).toMatchObject({
      error: 'invalid_input',
      details: { field: 'expectedUpdatedAt' },
    });
    expect((await campaign(id))?.status).toBe('draft');
  });

  it('讀取之後、寫入之前被改過也不寄', async () => {
    await subscriber('a@example.com');
    const id = await draft();
    const racing = {
      ...testEnv,
      CONTENT_DB: {
        prepare: (sql: string) => db().prepare(sql),
        async batch(statements: D1PreparedStatement[]) {
          await db()
            .prepare(
              "UPDATE mail_campaigns SET updated_at = '2040' WHERE id = ?"
            )
            .bind(id)
            .run();
          return db().batch(statements);
        },
      } as unknown as D1Database,
    };
    expect((await confirm(id, { env: racing })).body.error).toBe('stale_draft');
    expect((await campaign(id))?.status).toBe('draft');
    expect(await deliveries(id)).toHaveLength(0);
  });
});

describe('草稿的同時儲存', () => {
  it('讀取之後被別人存過就回 stale_draft，不覆蓋', async () => {
    const id = await draft();
    const racing = {
      ...testEnv,
      CONTENT_DB: {
        prepare(sql: string) {
          const statement = db().prepare(sql);
          if (!sql.includes('UPDATE mail_campaigns SET subject')) {
            return statement;
          }
          return {
            bind: (...values: unknown[]) => ({
              async run() {
                await db()
                  .prepare(
                    "UPDATE mail_campaigns SET subject = '別人的版本', updated_at = '2040' WHERE id = ?"
                  )
                  .bind(id)
                  .run();
                return statement.bind(...values).run();
              },
            }),
          };
        },
        batch: (statements: D1PreparedStatement[]) => db().batch(statements),
      } as unknown as D1Database,
    };
    const res = await call(`/campaigns/${id}`, {
      method: 'PUT',
      body: { ...DRAFT, subject: '我的版本' },
      env: racing,
    });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('stale_draft');
    expect((await campaign(id))?.subject).toBe('別人的版本');
  });
});

describe('信件內容的邊界', () => {
  it('顯示文字跳脫，作者文字裡的佔位字樣原樣保留', async () => {
    const tricky =
      '<img src=x> {{unsubscribe_url}} \uE000unsubscribe_url\uE000';
    const id = await draft({
      subject: tricky,
      intro: tricky,
      items: [{ pageId: ANNOUNCEMENT, label: tricky }],
    });
    const { html, text } = (await call(`/campaigns/${id}/preview`)).body.data;
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '>&lt;img src=x&gt; {{unsubscribe_url}} unsubscribe_url</a>'
    );
    expect(text).toContain(
      '・<img src=x> {{unsubscribe_url}} unsubscribe_url\n'
    );
    // 只有模板自己的兩處（HTML 一處、純文字一處）被換成網址
    expect(html.split('token=preview')).toHaveLength(2);
    expect(text.split('token=preview')).toHaveLength(2);
  });

  it('頁面標題當顯示文字時去掉換行並截到上限，可原樣存回', async () => {
    await page('history/long', {
      title: `第一行\n${'長'.repeat(195)}😀尾巴`,
    });
    const id = await draft({
      subject: 'x',
      items: [{ pageId: 'history/long' }],
    });
    const { items } = (await call(`/campaigns/${id}`)).body.data;
    expect(items[0].label).toBe(`第一行 ${'長'.repeat(195)}`);
    const saved = await call(`/campaigns/${id}`, {
      method: 'PUT',
      body: { subject: 'x', items },
    });
    expect(saved.status).toBe(200);
  });
});

// ===== 結果不明、重試與結束 =====

describe('結果不明當成可能已寄達', () => {
  it('整批 unknown 結束時仍記錄通知，且不能重試', async () => {
    await subscribers(2);
    const id = await confirmed();
    scripted = [apiError(500), apiError(409, 'invalid_idempotent_request')];
    await sendNext(id);
    await sendNext(id);
    expect((await sendNext(id)).outcome).toBe('done');
    expect(await notified(ANNOUNCEMENT)).not.toBeNull();

    const res = await post(`/campaigns/${id}/retry`);
    expect(res.body.error).toBe('nothing_to_retry');
    expect(await statuses(id)).toEqual(['unknown', 'unknown']);
  });

  it('重試只放回 failed', async () => {
    await subscribers(2);
    const id = await confirmed();
    await db()
      .prepare(
        "UPDATE mail_deliveries SET status = CASE WHEN email = ?1 THEN 'failed' ELSE 'unknown' END"
      )
      .bind(address(0))
      .run();
    expect((await post(`/campaigns/${id}/retry`)).body.data.queued).toBe(1);
    expect(await statuses(id)).toEqual(['queued', 'unknown']);
  });

  it('重送的批次被拒：標 unknown、暫停，重試不會再寄', async () => {
    await subscribers(12);
    const id = await confirmed();
    scripted = [apiError(500), apiError(403, 'invalid_api_key')];
    await sendNext(id);
    const res = await post(`/campaigns/${id}/send-next`);
    expect(res.body.data).toMatchObject({
      outcome: 'rejected',
      batch: { failed: 0 },
      campaign: {
        status: 'paused',
        pauseReason: 'provider_error',
        counts: { unknown: 10, failed: 0, queued: 2 },
      },
    });
    // 第一次送出是否被收下不確定，額度不退
    expect(await used()).toBe(10);

    expect((await post(`/campaigns/${id}/retry`)).body.error).toBe(
      'nothing_to_retry'
    );
    await post(`/campaigns/${id}/resume`);
    expect((await sendNext(id)).outcome).toBe('done');
    expect(batches[2].messages.map((m) => m.to)).toEqual([
      address(10),
      address(11),
    ]);
  });

  it('讀不出代碼的 409 不當成沒寄出', async () => {
    await subscribers(1);
    const id = await confirmed();
    scripted = [apiError(409)];
    expect((await sendNext(id)).outcome).toBe('busy');
    expect(await statuses(id)).toEqual(['sending']);
  });

  it('重新認領前被別人認走時不重送', async () => {
    await subscribers(3);
    const id = await confirmed();
    scripted = [apiError(500)];
    await sendNext(id);
    const raced = {
      ...testEnv,
      CONTENT_DB: {
        prepare(sql: string) {
          const statement = db().prepare(sql);
          if (!sql.includes('sending_at IS ?4')) return statement;
          return {
            bind: (...values: unknown[]) => ({
              async all() {
                await db()
                  .prepare('UPDATE mail_deliveries SET sending_at = ?')
                  .bind(new Date().toISOString())
                  .run();
                return statement.bind(...values).all();
              },
            }),
          };
        },
        batch: (statements: D1PreparedStatement[]) => db().batch(statements),
      } as unknown as D1Database,
    };
    expect((await sendNextBatch(raced, id, mailer)).outcome).toBe('busy');
    expect(batches).toHaveLength(1);
  });

  it('跨日重送佔當天的額度', async () => {
    await subscribers(3);
    const id = await confirmed();
    scripted = [apiError(500)];
    await sendNext(id, new Date('2030-01-01T23:00:00.000Z'));
    await sendNext(id, new Date('2030-01-02T01:00:00.000Z'));
    const { results } = await db()
      .prepare('SELECT day, sent FROM mail_daily_usage ORDER BY day')
      .all();
    expect(results).toEqual([
      { day: '2030-01-01', sent: 3 },
      { day: '2030-01-02', sent: 3 },
    ]);
  });
});

describe('暫停、取消與送出中的批次', () => {
  const during = (action: () => Promise<unknown>): BatchMailer => ({
    async sendBatch(messages, key) {
      await action();
      return mailer.sendBatch(messages, key);
    },
  });

  it('暫停時最後一批送完即結束', async () => {
    await subscribers(3);
    const id = await confirmed();
    const result = await sendNextBatch(
      testEnv,
      id,
      during(() => pauseCampaign(db(), id))
    );
    expect(result.outcome).toBe('done');
    expect(await campaign(id)).toMatchObject({
      status: 'done',
      pause_reason: null,
    });
    expect(await notified(ANNOUNCEMENT)).not.toBeNull();
  });

  it('暫停中已沒有信要送：send-next 與排程都能結束它', async () => {
    await subscribers(2);
    const viaSend = await confirmed();
    const viaCron = await confirmed();
    await db().prepare("UPDATE mail_deliveries SET status = 'unknown'").run();
    await post(`/campaigns/${viaSend}/pause`);
    await post(`/campaigns/${viaCron}/pause`);
    expect((await sendNext(viaSend)).outcome).toBe('done');
    await runScheduledMail(testEnv);
    expect((await campaign(viaCron))?.status).toBe('done');
    expect(batches).toHaveLength(0);
  });

  it('送出中取消，服務端收下時記為 sent', async () => {
    await subscribers(12);
    const id = await confirmed();
    await sendNextBatch(
      testEnv,
      id,
      during(() => post(`/campaigns/${id}/cancel`))
    );
    const result = await statuses(id);
    expect(result.filter((s) => s === 'sent')).toHaveLength(10);
    expect(result.filter((s) => s === 'skipped')).toHaveLength(2);
    expect((await campaign(id))?.status).toBe('cancelled');
    expect(await notified(ANNOUNCEMENT)).toBeNull();
  });

  it('送出中取消，結果不明時維持 unknown', async () => {
    await subscribers(3);
    const id = await confirmed();
    await sendNextBatch(testEnv, id, {
      async sendBatch() {
        await post(`/campaigns/${id}/cancel`);
        return apiError(null);
      },
    });
    expect(await statuses(id)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('草稿不能 resume', async () => {
    const id = await draft();
    expect((await post(`/campaigns/${id}/resume`)).body.error).toBe(
      'invalid_state'
    );
    expect((await campaign(id))?.status).toBe('draft');
  });

  it('較舊的 campaign 不覆蓋較新的通知紀錄', async () => {
    await subscriber('a@example.com');
    const id = await confirmed();
    await db()
      .prepare("INSERT INTO mail_notified VALUES (?, 'newer', '2099')")
      .bind(ANNOUNCEMENT)
      .run();
    await sendNext(id);
    expect(await notified(ANNOUNCEMENT)).toMatchObject({
      content_hash: 'newer',
    });
  });

  it('排程的每一批各自取當下時間', async () => {
    await subscribers(25);
    const id = await confirmed();
    let minutes = 0;
    const clock = () => new Date(Date.UTC(2030, 0, 1, 0, (minutes += 10)));
    await resumePendingCampaigns(
      { ...testEnv, ETERNITY_TEST_ENV: undefined },
      mailer,
      clock
    );
    const { results } = await db()
      .prepare(
        'SELECT DISTINCT first_sending_at AS at FROM mail_deliveries WHERE campaign_id = ? ORDER BY at'
      )
      .bind(id)
      .all<{ at: string }>();
    expect(results.map((row) => row.at)).toEqual(
      [10, 20, 30].map((m) => `2030-01-01T00:${m}:00.000Z`)
    );
  });
});

describe('信箱清理', () => {
  const later = (days: number) => new Date(Date.now() + days * 86_400_000);
  const emails = async (id: string) =>
    (await deliveries(id)).map((row) => row.email);

  it('只清結束或暫停超過 30 天的名單，暫停的一併取消', async () => {
    await subscriber('a@example.com');
    const sending = await confirmed();
    const paused = await confirmed();
    await post(`/campaigns/${paused}/pause`);

    await purgeDeliveryEmails(db(), later(29));
    expect(await emails(paused)).toEqual(['a@example.com']);
    await purgeDeliveryEmails(db(), later(31));
    expect(await emails(paused)).toEqual([null]);
    expect(await emails(sending)).toEqual(['a@example.com']);

    expect(await campaign(paused)).toMatchObject({
      status: 'cancelled',
      pause_reason: null,
    });
    expect(await statuses(paused)).toEqual(['skipped']);
    expect((await campaign(sending))?.status).toBe('sending');
    for (const action of ['resume', 'retry']) {
      const res = await post(`/campaigns/${paused}/${action}`);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('invalid_state');
    }
  });

  it('取消過期的暫停名單時，送出中的信記為 unknown', async () => {
    await subscribers(12);
    const id = await confirmed();
    scripted = [apiError(500)];
    await sendNext(id);
    await post(`/campaigns/${id}/pause`);
    await purgeDeliveryEmails(db(), later(31));
    const result = await statuses(id);
    expect(result.filter((s) => s === 'unknown')).toHaveLength(10);
    expect(result.filter((s) => s === 'skipped')).toHaveLength(2);
  });

  it('刪除帳號時清掉寄送紀錄裡的信箱', async () => {
    const userId = await subscriber('gone@example.com');
    await subscriber('stay@example.com');
    const id = await confirmed();
    scripted = [apiError(422, 'validation_error')];
    await sendNext(id);
    await db()
      .prepare('UPDATE uep_users SET is_active = 0 WHERE id = ?')
      .bind(userId)
      .run();

    const remove = async (environment: Env) =>
      worker.fetch(
        new Request(`${API}/api/uep/admin/users/${userId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${await adminToken()}` },
        }),
        environment,
        {} as ExecutionContext
      );
    expect((await remove(testEnv)).status).toBe(200);
    expect(await emails(id)).toEqual([null, 'stay@example.com']);
    const { failures } = (await call(`/campaigns/${id}`)).body.data;
    expect(failures.map((f: any) => f.email)).toEqual([
      null,
      'stay@example.com',
    ]);
  });

  it('寄送紀錄表尚未建立時仍可刪除帳號', async () => {
    const userId = await subscriber('gone@example.com', { active: 0 });
    const missing = {
      ...testEnv,
      CONTENT_DB: {
        prepare: (sql: string) =>
          db().prepare(
            sql.replace('mail_deliveries', 'mail_deliveries_missing')
          ),
        batch: (statements: D1PreparedStatement[]) => db().batch(statements),
      } as unknown as D1Database,
    };
    const res = await worker.fetch(
      new Request(`${API}/api/uep/admin/users/${userId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${await adminToken()}` },
      }),
      missing,
      {} as ExecutionContext
    );
    expect(res.status).toBe(200);
  });
});
