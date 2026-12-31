import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import contract from '../../../../../../workers/content-api/src/__tests__/fixtures/guest-contract.json';

import {
  LOGIN_REQUIRED_EVENT,
  RESTRICTION_STORAGE_KEY,
} from '../../../lib/viewerState';
import ConceptsReader from '../../concepts/ConceptsReader';
import EchoesReader from '../../echoes/EchoesReader';
import HistoryReader from '../../history/HistoryReader';
import StorageReader from '../../storage/StorageReader';
import LoginMask from '../../ui/LoginMask';
import VisualsReader from '../../visuals/VisualsReader';
import { resolveZoneEmptyState } from '../zoneEmptyState';

interface Node {
  id: string;
  slug: string;
  title: string;
  pageType: string;
  sortOrder: number;
  metadata: Record<string, unknown>;
  children?: Node[];
  area?: string;
  status?: string;
}

function node(id: string, pageType: string, extra: Partial<Node> = {}): Node {
  return {
    id,
    slug: id.replace(/^[^/]+\//, ''),
    title: id,
    pageType,
    sortOrder: 0,
    status: 'published',
    metadata: {},
    children: [],
    ...extra,
  };
}

function stub(id: string, pageType: string, children: Node[] = []): Node {
  return node(id, pageType, {
    slug: '',
    title: '',
    metadata: { loginRequired: true },
    children,
  });
}

/** 依網址片段回應；沒列到的一律回空資料 */
function mockApi(routes: Record<string, unknown>) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    const key = Object.keys(routes).find((k) => url.includes(k));
    return new Response(
      JSON.stringify({
        ok: true,
        viewer: 'guest',
        data: key ? routes[key] : null,
      }),
      { status: 200 }
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function contentRequests(fetchMock: ReturnType<typeof mockApi>): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
}

const masks = () =>
  screen.queryAllByRole('button', { name: /^需要登入才能閱讀的內容/ });

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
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

async function clickFirstMaskAndExpectLogin() {
  const listener = vi.fn();
  window.addEventListener(LOGIN_REQUIRED_EVENT, listener);
  masks()[0].click();
  expect(listener).toHaveBeenCalledTimes(1);
  window.removeEventListener(LOGIN_REQUIRED_EVENT, listener);
}

describe('訪客視圖：各區的遮罩存根', () => {
  it('全是遮罩的清單不蓋空狀態告示牌', () => {
    expect(
      resolveZoneEmptyState([stub('masked-1', 'stuff') as never], () => false)
    ).toBeNull();
  });

  it('Storage：房間清單的存根呈現為遮罩，公開條目照常可點', async () => {
    window.history.replaceState(null, '', '/storage?clearing=boxes');
    const fetchMock = mockApi({
      '/storage/tree': [
        node('storage/boxes', 'clearing', {
          title: '箱子',
          children: [
            node('storage/boxes/open', 'stuff', { title: '公開的紙箱' }),
            stub('masked-a', 'stuff'),
          ],
        }),
      ],
    });
    render(<StorageReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開的紙箱')).toBeTruthy();
    await clickFirstMaskAndExpectLogin();
    expect(contentRequests(fetchMock).some((u) => u.includes('masked-'))).toBe(
      false
    );
  });

  it('Echoes：遮罩歌曲不顯示標題；歌曲標題依 spoilerLevel 遮蔽', async () => {
    window.history.replaceState(null, '', '/echoes?page=areas%2Fcat');
    mockApi({
      '/echoes/tree': [
        node('echoes', 'homepage', {
          children: [
            node('echoes/areas', 'cluster', {
              children: [
                node('echoes/areas/cat', 'category', {
                  title: '分類',
                  children: [
                    node('echoes/areas/cat/a', 'song', { title: '可以看的歌' }),
                    node('echoes/areas/cat/b', 'song', {
                      title: '劇透的歌名',
                      metadata: { spoilerLevel: 3 },
                    }),
                    stub('masked-s', 'song'),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
      '/content/echoes/areas/cat': {
        ...node('echoes/areas/cat', 'category', { title: '分類' }),
        content: [],
      },
    });
    render(<EchoesReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('可以看的歌')).toBeTruthy();
    expect(screen.queryByText('劇透的歌名')).toBeNull();
    await clickFirstMaskAndExpectLogin();
  });

  it('Echoes：集群本身是遮罩時仍列出底下公開的分類', async () => {
    window.history.replaceState(null, '', '/echoes?cluster=areas');
    mockApi({
      '/echoes/tree': [
        node('echoes', 'homepage', {
          children: [
            stub('masked-c', 'cluster', [
              node('echoes/areas/cat', 'category', {
                title: '遮罩集群裡的公開分類',
              }),
            ]),
          ],
        }),
      ],
    });
    render(<EchoesReader />);
    await waitFor(() =>
      expect(screen.getByText('遮罩集群裡的公開分類')).toBeTruthy()
    );
  });

  it('Visuals：子分類裡的遮罩畫廊呈現為遮罩卡片', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fpeople');
    mockApi({
      '/visuals/tree': [
        node('visuals', 'homepage', {
          children: [
            node('visuals/profiles', 'division', {
              children: [
                node('visuals/profiles/people', 'subcategory', {
                  title: '人物',
                  children: [
                    node('visuals/profiles/people/a', 'gallery', {
                      title: '公開畫廊',
                    }),
                    stub('masked-g', 'gallery'),
                  ],
                }),
              ],
            }),
          ],
        }),
      ],
    });
    render(<VisualsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開畫廊')).toBeTruthy();
    await clickFirstMaskAndExpectLogin();
  });

  it('Visuals：深連結到不公開的子分類呈現遮罩而不是一直載入', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fsecret');
    mockApi({
      '/visuals/tree': [
        node('visuals', 'homepage', {
          children: [stub('masked-d', 'division')],
        }),
      ],
    });
    render(<VisualsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
  });

  it('Concepts：分類清單的存根呈現為遮罩', async () => {
    window.history.replaceState(null, '', '/concepts?stack=server%2Frecords');
    mockApi({
      '/concepts/tree': [
        node('concepts', 'homepage', {
          children: [
            node('concepts/server/records', 'stack', {
              title: '紀錄',
              children: [
                node('concepts/server/records/open', 'page', {
                  title: '公開條目頁',
                }),
                stub('masked-p', 'page'),
              ],
            }),
          ],
        }),
      ],
    });
    render(<ConceptsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開條目頁')).toBeTruthy();
    await clickFirstMaskAndExpectLogin();
  });

  it('Concepts：攤平後的資料（無 revisions／gate）可直接閱讀', async () => {
    window.history.replaceState(
      null,
      '',
      '/concepts?page=server%2Frecords%2Fopen'
    );
    mockApi({
      '/content/concepts/tree': [
        node('concepts', 'homepage', {
          children: [node('concepts/server/records', 'stack')],
        }),
      ],
      '/content/concepts/server/records/open': node(
        'concepts/server/records/open',
        'page',
        {
          title: '公開條目頁',
          slug: 'server/records/open',
          metadata: { stack_style: 'dossier' },
          ...({
            content: [
              {
                id: 'b1',
                type: 'dossier',
                content: JSON.stringify({
                  variants: [
                    {
                      id: 'v',
                      label: '',
                      subcategories: [
                        {
                          label: '分類',
                          groups: [
                            {
                              label: '',
                              entries: [{ name: '攤平條目' }],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                }),
              },
            ],
          } as Record<string, unknown>),
        }
      ),
    });
    render(<ConceptsReader />);
    await waitFor(() =>
      expect(screen.getAllByText('攤平條目').length).toBeGreaterThan(0)
    );
    expect(masks()).toHaveLength(0);
  });
});

/**
 * 同一份樣本由 content-api 的測試對實際回應斷言：Worker 改了形狀，那邊先紅；
 * 更新樣本後，這裡驗前台仍讀得懂。
 */
describe('訪客視圖：吃 Worker 的契約樣本', () => {
  const serve = (routes: Record<string, unknown>) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const key = Object.keys(routes).find((k) => url.includes(k));
        return new Response(
          JSON.stringify(
            key ? routes[key] : { ok: true, viewer: 'guest', data: null }
          )
        );
      })
    );

  it('Storage：遮罩存根與公開條目', async () => {
    window.history.replaceState(null, '', '/storage?clearing=boxes');
    serve({ '/storage/tree': contract.storageTree });
    render(<StorageReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開的紙箱')).toBeTruthy();
  });

  it('Echoes：歌曲的 spoilerLevel 與遮罩存根', async () => {
    window.history.replaceState(null, '', '/echoes?page=areas%2Fcat');
    serve({
      '/echoes/tree': contract.echoesTree,
      '/content/echoes/areas/cat': contract.echoesCategory,
    });
    render(<EchoesReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('可以看的歌')).toBeTruthy();
    expect(screen.queryByText('劇透的歌名')).toBeNull();
  });

  it('Visuals：公開畫廊與遮罩畫廊', async () => {
    window.history.replaceState(null, '', '/visuals?subcat=profiles%2Fpeople');
    serve({ '/visuals/tree': contract.visualsTree });
    render(<VisualsReader />);
    await waitFor(() => expect(masks()).toHaveLength(1));
    expect(screen.getByText('公開畫廊')).toBeTruthy();
  });

  it('Concepts：樹上的存根與攤平後的條目', async () => {
    window.history.replaceState(
      null,
      '',
      '/concepts?page=server%2Frecords%2Fopen'
    );
    serve({
      '/concepts/tree': contract.conceptsTree,
      '/content/concepts/server/records/open': contract.conceptsPage,
    });
    render(<ConceptsReader />);
    await waitFor(() =>
      expect(screen.getAllByText('可見條目').length).toBeGreaterThan(0)
    );
    expect(screen.queryByText('藏住的條目')).toBeNull();
  });

  it('History：樹上的遮罩與公開段落', async () => {
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fopen');
    serve({
      '/content/history/tree': contract.historyTree,
      '/content/history/c1/a1/open': contract.historyPage,
    });
    render(<HistoryReader />);
    await waitFor(() => expect(screen.getByText('可讀的內文')).toBeTruthy());
    expect(masks().length).toBeGreaterThan(0);
  });

  it('login_required 的回應形狀', () => {
    expect(contract.loginRequired).toEqual({
      ok: false,
      error: 'login_required',
      viewer: 'guest',
    });
  });
});

it('多個遮罩的名稱彼此分得出來', () => {
  render(
    <>
      <LoginMask />
      <LoginMask />
    </>
  );
  const labels = masks().map((el) => el.getAttribute('aria-label'));
  expect(labels).toEqual([
    '需要登入才能閱讀的內容（第 1 項）',
    '需要登入才能閱讀的內容（第 2 項）',
  ]);
});

describe('訪客視圖：History', () => {
  const page = (id: string, title: string, pageType: string) =>
    node(id, pageType, { title, area: 'history' });
  const tree = [
    node('history/c1', 'chapter', {
      title: '第一章',
      children: [
        node('history/c1/a1', 'arc', {
          title: '第一卷',
          children: [
            page('history/c1/a1/open', '公開段落', 'section'),
            stub('masked-next', 'section'),
          ],
        }),
      ],
    }),
  ];
  const routes = {
    '/content/history/tree': tree,
    '/content/history/c1/a1/open': {
      ...page('history/c1/a1/open', '公開段落', 'section'),
      content: [{ id: 'b', type: 'rich_text', content: '<p>可讀的內文</p>' }],
    },
  };
  const onLogin = vi.fn();

  beforeEach(() => {
    onLogin.mockClear();
    window.addEventListener(LOGIN_REQUIRED_EVENT, onLogin);
  });
  afterEach(() => window.removeEventListener(LOGIN_REQUIRED_EVENT, onLogin));

  it('樹上呈現遮罩，「下一篇」指向需要登入', async () => {
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fopen');
    mockApi(routes);
    render(<HistoryReader />);
    await waitFor(() => expect(screen.getByText('可讀的內文')).toBeTruthy());
    expect(masks().length).toBeGreaterThan(0);
    const labels = masks().map((el) => el.getAttribute('aria-label'));
    expect(new Set(labels).size).toBe(labels.length);
    const next = screen.getByRole('button', { name: /需要登入(?!才能)/ });
    next.click();
    expect(onLogin).toHaveBeenCalledTimes(1);
  });

  it('深連結到不公開的頁面：開啟登入視窗', async () => {
    window.history.replaceState(null, '', '/history?page=c1%2Fa1%2Fsecret');
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input);
      return url.includes('/content/history/tree')
        ? new Response(
            JSON.stringify({ ok: true, viewer: 'guest', data: tree })
          )
        : new Response(
            JSON.stringify({
              ok: false,
              error: 'login_required',
              viewer: 'guest',
            }),
            { status: 403 }
          );
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<HistoryReader />);
    await waitFor(() => expect(onLogin).toHaveBeenCalled());
    expect(screen.queryByText('可讀的內文')).toBeNull();
  });
});
