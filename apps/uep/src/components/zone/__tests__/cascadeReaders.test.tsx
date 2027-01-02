import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ConceptsReader from '../../concepts/ConceptsReader';
import EchoesReader from '../../echoes/EchoesReader';
import HistoryReader from '../../history/HistoryReader';
import VisualsReader from '../../visuals/VisualsReader';
import { getProgressManager } from '../../../progress/progressStore';

/**
 * 管理員身分讀到的樹只有各頁自己的旗標，前台要自行把父層的鎖定／隱藏
 * 套到子頁
 */

function node(
  id: string,
  pageType: string,
  children: unknown[] = [],
  extra: Record<string, unknown> = {}
) {
  return {
    id,
    slug: id.replace(/^[^/]+\//, ''),
    title: `T:${id}`,
    pageType,
    sortOrder: 0,
    status: 'synced',
    metadata: {},
    children,
    ...extra,
  };
}

function mockApi(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    const key = Object.keys(routes).find((k) => url.includes(k));
    return new Response(
      JSON.stringify({ ok: true, data: key ? routes[key] : null }),
      { status: 200 }
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const requested = (fetchMock: ReturnType<typeof mockApi>, path: string) =>
  fetchMock.mock.calls.some((call) => String(call[0]).includes(path));

/** 等樹讀完、深連結處理完畢，才能斷言「沒有發出請求」 */
async function settle(fetchMock: ReturnType<typeof mockApi>, path: string) {
  await waitFor(() => expect(requested(fetchMock, path)).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 200));
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete window.__uepViewer;
  vi.stubGlobal('scrollTo', () => {});
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.scrollTo = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('Reader：父層旗標連帶', () => {
  it('Visuals：父層隱藏時 ?subcat= 直達視為不存在', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fpeople');
    mockApi({
      '/visuals/tree': [
        node('visuals', 'homepage', [
          node(
            'visuals/profiles',
            'division',
            [
              node('visuals/profiles/people', 'subcategory', [
                node('visuals/profiles/people/a', 'gallery'),
              ]),
            ],
            { metadata: { hidden: true } }
          ),
        ]),
      ],
    });
    render(<VisualsReader />);
    await waitFor(() =>
      expect(screen.getByText('這個子分類不存在。')).toBeTruthy()
    );
    expect(screen.queryByText('T:visuals/profiles/people')).toBeNull();
  });

  it('Concepts：分類頁隱藏時子頁不列出', async () => {
    window.history.replaceState(null, '', '/concepts?stack=server%2Frecords');
    mockApi({
      '/concepts/tree': [
        node('concepts', 'homepage', [
          node(
            'concepts/server/records',
            'stack',
            [node('concepts/server/records/a', 'type')],
            { metadata: { hidden: true } }
          ),
        ]),
      ],
    });
    render(<ConceptsReader />);
    await waitFor(() => expect(screen.getByText(/0 types/)).toBeTruthy());
    expect(screen.queryByText('T:concepts/server/records/a')).toBeNull();
  });

  it.each([
    ['鎖定', { locked: true }],
    ['隱藏', { hidden: true }],
  ])(
    'Echoes：集群%s時 ?page= 直達不讀取子分類內容',
    async (_label, metadata) => {
      window.history.replaceState(null, '', '/echoes?page=areas%2Fcat');
      const fetchMock = mockApi({
        '/echoes/tree': [
          node('echoes', 'homepage', [
            node(
              'echoes/areas',
              'cluster',
              [node('echoes/areas/cat', 'category')],
              { metadata }
            ),
          ]),
        ],
      });
      render(<EchoesReader />);
      await settle(fetchMock, '/echoes/tree');
      expect(requested(fetchMock, '/content/echoes/areas/cat')).toBe(false);
    }
  );

  it.each([
    ['鎖定', { locked: true }],
    ['隱藏', { hidden: true }],
  ])('History：篇%s時 ?page= 直達不讀取節的內容', async (_label, metadata) => {
    window.history.replaceState(null, '', '/history?page=arc%2Fs');
    const fetchMock = mockApi({
      '/history/tree': [
        node('history/arc', 'arc', [node('history/arc/s', 'section')], {
          metadata,
        }),
      ],
    });
    render(<HistoryReader />);
    await settle(fetchMock, '/history/tree');
    expect(requested(fetchMock, '/content/history/arc/s')).toBe(false);
  });

  it('History：對照組——上層未鎖時 ?page= 會讀取節的內容', async () => {
    window.history.replaceState(null, '', '/history?page=arc%2Fs');
    const fetchMock = mockApi({
      '/history/tree': [
        node('history/arc', 'arc', [node('history/arc/s', 'section')]),
      ],
    });
    render(<HistoryReader />);
    await waitFor(() =>
      expect(requested(fetchMock, '/content/history/arc/s')).toBe(true)
    );
  });

  it('History：鎖定期間的清掃不刪鎖定子頁與依賴它們的完成紀錄', async () => {
    const progress = getProgressManager();
    progress.reset();
    progress.grantFlags([
      'completed:history/arc/s',
      'completed:history/after',
      'completed:history/orphan',
    ]);
    const requires = (flag: string) => ({
      metadata: { gate: { requiresFlags: [flag] } },
    });
    mockApi({
      '/history/tree': [
        node('history/arc', 'arc', [node('history/arc/s', 'section')], {
          metadata: { locked: true },
        }),
        node(
          'history/after',
          'section',
          [],
          requires('completed:history/arc/s')
        ),
        node('history/orphan', 'section', [], requires('completed:never')),
      ],
    });
    render(<HistoryReader />);
    // 依賴不成立的那筆被清掉，代表清掃已經跑過
    await waitFor(() =>
      expect(progress.getState().flags).not.toContain(
        'completed:history/orphan'
      )
    );
    expect(progress.getState().flags).toEqual(
      expect.arrayContaining([
        'completed:history/arc/s',
        'completed:history/after',
      ])
    );
  });
});
