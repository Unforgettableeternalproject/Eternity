import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import worker from '../index';
import { signJwt } from '../auth';

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
  props: {},
} as ExecutionContext;

const ID = 'history/create-only/sect.01';

async function adminToken() {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      sub: 'co-admin',
      role: 'super_admin',
      display_name: 'admin',
      iat: now,
      exp: now + 3600,
      jti: 'co-admin',
    },
    'test-jwt-secret'
  );
}

async function put(body: Record<string, unknown>) {
  const res = await worker.fetch(
    new Request(`http://localhost/api/content/${ID}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://localhost:4321',
        Authorization: `Bearer ${await adminToken()}`,
      },
      body: JSON.stringify(body),
    }),
    env,
    ctx
  );
  return {
    status: res.status,
    json: (await res.json()) as { ok: boolean; error?: string },
  };
}

const row = () =>
  env.CONTENT_DB.prepare(
    'SELECT title, content, deleted_at FROM pages WHERE id = ?'
  )
    .bind(ID)
    .first<{ title: string; content: string; deleted_at: string | null }>();

const block = (text: string) => [
  { id: 'content', type: 'rich_text', content: `<p>${text}</p>` },
];

describe('PUT createOnly', () => {
  it('撞名回 409 且不覆蓋；不帶旗標時照舊更新與復原', async () => {
    const created = await put({
      title: '原頁',
      content: block('原文'),
      createOnly: true,
    });
    expect(created.status).toBe(201);

    const clash = await put({
      title: '新頁',
      content: block(''),
      createOnly: true,
    });
    expect(clash.status).toBe(409);
    expect(clash.json.ok).toBe(false);
    expect(await row()).toMatchObject({ title: '原頁' });
    expect((await row())?.content).toContain('原文');

    await env.CONTENT_DB.prepare(
      "UPDATE pages SET deleted_at = datetime('now') WHERE id = ?"
    )
      .bind(ID)
      .run();
    const clashDeleted = await put({ title: '新頁', createOnly: true });
    expect(clashDeleted.status).toBe(409);
    expect(clashDeleted.json.error).toContain('已刪除');
    expect((await row())?.deleted_at).not.toBeNull();

    const upsert = await put({ title: '更新' });
    expect(upsert.status).toBe(200);
    expect(await row()).toMatchObject({ title: '更新', deleted_at: null });
  });
});
