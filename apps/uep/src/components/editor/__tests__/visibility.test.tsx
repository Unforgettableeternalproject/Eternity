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
  (window as any).__uepToast = { success: vi.fn(), error: vi.fn() };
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

describe('啟用開關', () => {
  it('清單未完整重建時，要先勾選確認才能啟用', async () => {
    resetPublicRefs();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (url: string) =>
          new Response(
            JSON.stringify({
              ok: true,
              data: url.includes('guest-restriction')
                ? { enabled: false }
                : { pages: [], publicUnderPrivate: [] },
            })
          )
      )
    );
    render(<RestrictionPanel />);
    await screen.findByText('未啟用');
    const button = screen.getByRole('button', { name: '啟用訪客限制' });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/仍要啟用/));
    expect(button).toBeEnabled();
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
