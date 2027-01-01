/* global RequestInit */

import '@testing-library/jest-dom/vitest';
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PageVisibilityControl from '../visibility/PageVisibilityControl';
import PagesPanel from '../visibility/PagesPanel';
import { resetPublicRefs } from '../publicRefs';
import { collectAssetKeys, fetchAsGuest } from '../visibility/guestPreview';
import RestrictionPanel from '../visibility/RestrictionPanel';
import SourcePagesField from '../SourcePagesField';
import { putVisibility } from '../visibility/visibilityApi';
import {
  computeAffected,
  buildRows,
  pageFlags,
  visibilityHints,
  type HintInput,
} from '../visibility/visibilityLogic';
import type { VisibilityPage } from '../visibility/visibilityApi';

const page = (
  id: string,
  extra: Partial<VisibilityPage> = {}
): VisibilityPage => ({
  id,
  parentId: null,
  title: id,
  slug: id,
  pageType: 'story',
  depth: 0,
  sortOrder: 0,
  isPublic: false,
  alwaysPublic: false,
  guestReadable: false,
  ...extra,
});

const PAGES = [
  page('history/home', { alwaysPublic: true, guestReadable: true }),
  page('history/a', { sortOrder: 1 }),
  page('history/a/ok', { parentId: 'history/a' }),
  page('history/a/draft', { parentId: 'history/a', sortOrder: 1 }),
  page('history/a/hidden', { parentId: 'history/a', sortOrder: 2 }),
  page('history/a/locked', { parentId: 'history/a', sortOrder: 3 }),
];

const TREE = [
  { id: 'history/a/draft', title: '', pageType: 'story', status: 'draft' },
  {
    id: 'history/a/hidden',
    title: '',
    pageType: 'story',
    metadata: { hidden: true },
  },
  {
    id: 'history/a/locked',
    title: '',
    pageType: 'story',
    metadata: { locked: true },
  },
];

const rows = () => buildRows('history', PAGES, TREE);

describe('批次受影響清單', () => {
  it('套用到底下時列出子頁，草稿、隱藏與鎖定頁預設不勾選', () => {
    const items = computeAffected(rows(), new Set(['history/a']), {
      isPublic: true,
      descendants: true,
      ancestors: false,
    });
    expect(items.map((i) => [i.row.id, i.checked])).toEqual([
      ['history/a', true],
      ['history/a/ok', true],
      ['history/a/draft', false],
      ['history/a/hidden', false],
      ['history/a/locked', false],
    ]);
  });

  it('同時公開上層；恆公開與已是目標狀態的頁不列入', () => {
    const items = computeAffected(
      rows(),
      new Set(['history/a/ok', 'history/home']),
      { isPublic: true, descendants: false, ancestors: true }
    );
    expect(items.map((i) => [i.row.id, i.via])).toEqual([
      ['history/a', 'ancestor'],
      ['history/a/ok', 'selected'],
    ]);
  });

  it('Concepts 的條目頁不列入', () => {
    const concepts = buildRows(
      'concepts',
      [page('concepts/a', { pageType: 'type' })],
      []
    );
    expect(
      computeAffected(concepts, new Set(['concepts/a']), {
        isPublic: true,
        descendants: false,
        ancestors: false,
      })
    ).toEqual([]);
  });
});

describe('公開開關提示', () => {
  const base: HintInput = {
    isPublic: false,
    alwaysPublic: false,
    guestReadable: false,
    flags: pageFlags('synced', {}),
    ancestors: [],
  };
  const text = (input: Partial<HintInput>) =>
    visibilityHints({ ...base, ...input }).join('\n');

  it('沒有特殊狀態的頂層頁不顯示提示', () => {
    expect(visibilityHints(base)).toEqual([]);
  });

  it('依頁面狀態列出對應提示', () => {
    expect(
      text({ flags: pageFlags('synced', { gate: { requiresFlags: ['x'] } }) })
    ).toContain('公開後訪客不受這個條件限制');
    const blocked = text({
      flags: pageFlags('draft', {
        locked: true,
        gate: { pristineOnly: true, alwaysLocked: true, requiresFlags: ['x'] },
      }),
    });
    expect(blocked).toContain('純潔者限定');
    expect(blocked).toContain('恆鎖定');
    expect(blocked).toContain('手動鎖定');
    expect(blocked).toContain('草稿');
    expect(blocked).not.toContain('不受這個條件限制');
    expect(
      text({
        flags: pageFlags('synced', {
          spoilerRevisions: [{ gate: {}, sourceLevel: 3 }],
        }),
      })
    ).toContain('完全封存');
  });

  it('上層未公開時說明遮罩；上層隱藏時說明清單中不出現', () => {
    const parent = {
      guestReadable: false,
      alwaysPublic: false,
      hidden: false,
    };
    expect(text({ ancestors: [parent] })).toContain('以遮罩呈現');
    expect(text({ ancestors: [parent] })).toContain('路徑名稱');
    expect(text({ ancestors: [{ ...parent, hidden: true }] })).toContain(
      '清單中不會出現'
    );
  });
});

/** 模擬後台端點；寫入會更新清單 */
function stubApi() {
  const pages = PAGES.map((p) => ({ ...p }));
  const puts: Array<{ ids: string[]; isPublic: boolean }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (data: unknown) =>
        new Response(JSON.stringify({ ok: true, data }));
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        for (const p of pages) {
          if (body.ids.includes(p.id)) {
            p.isPublic = body.isPublic;
            p.guestReadable = body.isPublic;
          }
        }
        return json({ changed: body.ids });
      }
      if (url.includes('/tree')) return json(TREE);
      return json({ pages, publicUnderPrivate: [] });
    })
  );
  return puts;
}

beforeEach(() => {
  (window as any).__uepToastManager = { success: vi.fn(), error: vi.fn() };
  (window as any).__uepDialogManager = {
    confirm: vi.fn().mockResolvedValue(true),
  };
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PageVisibilityControl', () => {
  const show = (pageId: string, area = 'history', pageType = 'story') =>
    render(
      <PageVisibilityControl
        pageId={pageId}
        area={area}
        pageType={pageType}
        flags={pageFlags('synced', {})}
      />
    );

  it('切換後直接寫入並以伺服器狀態更新', async () => {
    const puts = stubApi();
    show('history/a');
    const box = await screen.findByRole('checkbox', { name: '對訪客公開' });
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    await screen.findByText(/目前訪客（未登入）看得到這一頁/);
    expect(puts).toEqual([{ ids: ['history/a'], isPublic: true }]);
  });

  it('恆公開頁固定勾選且不可切換', async () => {
    stubApi();
    show('history/home');
    const box = await screen.findByRole('checkbox', { name: '對訪客公開' });
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
  });

  it('Concepts 條目頁沒有開關，改顯示說明', () => {
    show('concepts/a', 'concepts', 'type');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText(/由條目的來源決定/)).toBeInTheDocument();
  });
});

describe('PagesPanel 批次確認', () => {
  it('送出前列出受影響頁面，只送出勾選的', async () => {
    const puts = stubApi();
    render(<PagesPanel />);
    fireEvent.click(
      await screen.findByRole('checkbox', { name: '勾選 history/a' })
    );
    fireEvent.click(screen.getByLabelText('套用到底下所有頁'));
    fireEvent.click(screen.getByRole('button', { name: '設為公開…' }));

    expect(screen.getByRole('dialog')).toHaveTextContent('2 / 5 頁');
    expect(puts).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '確認（2 頁）' }));
    await waitFor(() =>
      expect(puts).toEqual([
        { ids: ['history/a', 'history/a/ok'], isPublic: true },
      ])
    );
  });
});

/** 啟用分頁用的端點；`state` 是開關讀取端點回傳的內容 */
function stubSwitch(state: unknown) {
  const puts: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body)));
      return new Response(
        JSON.stringify({
          ok: true,
          data: url.includes('guest-restriction')
            ? state
            : { pages: [], publicUnderPrivate: [] },
        })
      );
    })
  );
  return puts;
}

const switchEnv = (value: string) => {
  document.cookie = `uep-test-api-url=${value}; Path=/`;
};

describe('啟用開關', () => {
  const READY = { ready: true, missing: [] };

  beforeEach(() => resetPublicRefs());
  afterEach(() => {
    document.cookie = 'uep-test-api-url=; Path=/; Max-Age=0';
  });

  const enableButton = () =>
    screen.getByRole('button', { name: '啟用訪客限制' });

  it('啟用後送出完整重建', async () => {
    const calls: [string, unknown][] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.body) calls.push([url, JSON.parse(String(init.body))]);
        return new Response(
          JSON.stringify({
            ok: true,
            data: url.includes('backfill')
              ? { processed: 0, done: true }
              : url.includes('guest-restriction')
                ? {
                    enabled: init?.method === 'PUT',
                    revocation: READY,
                    needsRebuild: false,
                  }
                : { pages: [], publicUnderPrivate: [] },
          })
        );
      })
    );
    render(<RestrictionPanel />);
    await screen.findByText('未啟用');
    fireEvent.click(enableButton());
    await waitFor(() =>
      expect(calls).toContainEqual([
        '/api/admin/public-refs/backfill',
        { onlyMissing: false },
      ])
    );
    resetPublicRefs();
  });

  it('重建進行中仍可停用，且停掉重建', async () => {
    let enabled = true;
    let batches = 0;
    let release: (value: Response) => void = () => {};
    const reply = (data: unknown) =>
      new Response(JSON.stringify({ ok: true, data }));
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.includes('backfill')) {
          batches += 1;
          return new Promise<Response>((resolve) => (release = resolve));
        }
        if (init?.method === 'PUT') enabled = false;
        return Promise.resolve(
          reply(
            url.includes('guest-restriction')
              ? { enabled, revocation: READY }
              : { pages: [], publicUnderPrivate: [] }
          )
        );
      })
    );
    render(<RestrictionPanel />);
    const disable = await screen.findByRole('button', {
      name: '停用訪客限制',
    });
    fireEvent.click(screen.getByRole('button', { name: '重建公開檔案清單' }));
    await screen.findByText(/重建中/);
    expect(disable).toBeEnabled();

    fireEvent.click(disable);
    await screen.findByText('未啟用');
    release(reply({ processed: 2, cursor: 'c1', done: false }));
    await waitFor(() => expect(screen.queryByText(/重建中/)).toBeNull());
    expect(batches).toBe(1);
    expect(localStorage.getItem('uep-public-refs-pending')).toBeNull();
    resetPublicRefs();
  });

  it('已啟用而清單需要重建時提示', async () => {
    stubSwitch({ enabled: true, revocation: READY, needsRebuild: true });
    render(<RestrictionPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '公開檔案清單尚未完整重建完成'
    );
  });

  it('停用的回覆失敗時改以伺服器現況為準', async () => {
    let off = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          off = true;
          return new Response('<html>', { status: 500 });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            data: url.includes('guest-restriction')
              ? { enabled: !off }
              : { pages: [], publicUnderPrivate: [] },
          })
        );
      })
    );
    render(<RestrictionPanel />);
    fireEvent.click(
      await screen.findByRole('button', { name: '停用訪客限制' })
    );
    await screen.findByText('未啟用');
  });

  it.each([
    [
      '機制不完整',
      { ready: false, missing: ['pages_public_refs_update'] },
      /缺少：pages_public_refs_update/,
    ],
    ['伺服器沒有回報', undefined, /無法確認資料庫的自動收回機制/],
  ])('%s時不能啟用', async (_name, revocation, message) => {
    stubSwitch({ enabled: false, revocation });
    render(<RestrictionPanel />);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(enableButton()).toBeDisabled();
  });

  it('確認視窗標明目標環境', async () => {
    stubSwitch({ enabled: true, revocation: READY });
    const confirm = vi.fn().mockResolvedValue(false);
    (window as any).__uepDialogManager = { confirm };
    render(<RestrictionPanel />);
    fireEvent.click(
      await screen.findByRole('button', { name: '停用訪客限制' })
    );
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toContain('目標：本機環境');
  });

  it('確認期間環境被切換就不送出', async () => {
    const puts = stubSwitch({ enabled: true, revocation: READY });
    const confirm = vi.fn(async () => {
      switchEnv('https://eternity-content-api-test.ptyc4076.workers.dev');
      return true;
    });
    (window as any).__uepDialogManager = { confirm };
    render(<RestrictionPanel />);
    fireEvent.click(
      await screen.findByRole('button', { name: '停用訪客限制' })
    );
    await waitFor(() =>
      expect((window as any).__uepToastManager.error).toHaveBeenCalled()
    );
    expect(puts).toEqual([]);
  });
});

describe('單頁切換與寫入結果', () => {
  it('草稿頁設為公開前先確認，取消就不寫入', async () => {
    const puts = stubApi();
    const confirm = vi.fn().mockResolvedValue(false);
    (window as any).__uepDialogManager = { confirm };
    render(<PagesPanel />);
    fireEvent.click(
      await screen.findByRole('switch', {
        name: 'history/a/draft 對訪客公開',
      })
    );
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0][0]).toContain('草稿即使公開');
    expect(puts).toEqual([]);
  });

  it.each([
    ['回應不是 JSON', () => new Response('<html>', { status: 200 })],
    [
      '閘道錯誤',
      () => new Response('{"ok":false,"error":"Proxy"}', { status: 502 }),
    ],
  ])('%s：回報結果未確認並重讀', async (_name, reply) => {
    stubApi();
    const normal = globalThis.fetch;
    const reads = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') return reply();
        if (String(url).includes('/api/admin/visibility')) reads();
        return normal(url, init);
      })
    );
    render(<PagesPanel />);
    fireEvent.click(
      await screen.findByRole('switch', { name: 'history/a 對訪客公開' })
    );
    const toast = (window as any).__uepToastManager.error;
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith('結果未確認，已重新讀取目前狀態')
    );
    expect(toast.mock.calls.join()).not.toContain('沒有任何頁面被變更');
    expect(reads).toHaveBeenCalledTimes(2);
  });
});

describe('單頁寫入回報清單過期', () => {
  it('寫入成功但要求重建時，接著觸發重建', async () => {
    resetPublicRefs();
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response(
          JSON.stringify(
            url.includes('backfill')
              ? { ok: true, data: { processed: 0, done: true } }
              : {
                  ok: true,
                  data: { changed: ['history/a'] },
                  publicRefsStale: true,
                }
          )
        );
      })
    );
    expect(await putVisibility(['history/a'], true)).toEqual({
      status: 'ok',
      changed: 1,
    });
    await waitFor(() =>
      expect(calls).toContain('/api/admin/public-refs/backfill')
    );
  });
});

describe('來源頁清單載入', () => {
  it('讀取失敗後下次開啟會重抓', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"ok":false}', { status: 401 }))
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: [{ id: 'history/a', title: '甲頁', pageType: 'story' }],
            })
          )
      );
    vi.stubGlobal('fetch', fetchMock);
    render(
      <SourcePagesField value={undefined} onChange={vi.fn()} apiBase="" />
    );
    const toggle = () =>
      fireEvent.click(screen.getByRole('button', { name: /指定來源頁|收合/ }));

    toggle();
    await screen.findByText('無法載入頁面清單');
    toggle();
    toggle();
    await screen.findByRole('button', { name: /甲頁/ });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('訪客預覽讀取', () => {
  it('只列出檔案路徑，頁面路徑裡的同名片段不算', () => {
    expect(
      collectAssetKeys({
        id: 'visuals/profiles/characters/a',
        html: '<img src="/api/assets/images/x.png">',
        audioFile: 'audio/A Land.mp3',
      })
    ).toEqual(['audio/A Land.mp3', 'images/x.png']);
  });

  const answer = (body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify(body)))
    );

  it('回應沒有標明訪客預覽時不交出資料', async () => {
    answer({ ok: true, data: { secret: 1 } });
    expect((await fetchAsGuest('/api/content/history/a')).status).toBe('error');
  });

  it('訪客視圖與拒絕分別辨認', async () => {
    answer({ ok: true, data: [], viewer: 'guest', preview: true });
    expect((await fetchAsGuest('/x')).status).toBe('ok');
    answer({ ok: false, error: 'login_required', viewer: 'guest' });
    expect((await fetchAsGuest('/x')).status).toBe('login');
  });
});
